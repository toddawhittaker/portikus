import { readFileSync } from "node:fs";
import { describe, expect, test } from "vitest";

// The workflow is read as text, one job per two-space-indented key under
// "jobs:", so the test needs no YAML parser and pins only the fields it names.
const workflow = readFileSync(
	new URL("../.github/workflows/release.yml", import.meta.url),
	"utf8",
);

function jobBlock(name: string): string {
	const jobs = workflow.slice(workflow.indexOf("\njobs:\n"));
	const match = new RegExp(`\\n  ${name}:\\n([\\s\\S]*?)(?=\\n  [a-z-]+:\\n|$)`).exec(
		jobs,
	);
	if (!match) throw new Error(`release.yml has no job ${name}`);
	return match[1] ?? "";
}

function timeout(block: string): number {
	const match = /^ {4}timeout-minutes: (\d+)$/m.exec(block);
	if (!match) throw new Error("job has no timeout-minutes");
	return Number(match[1]);
}

function needs(block: string): string[] {
	const match = /^ {4}needs: (.+)$/m.exec(block);
	if (!match) return [];
	return (match[1] ?? "")
		.replace(/[[\]]/g, "")
		.split(",")
		.map((n) => n.trim());
}

// The longest the wait can poll, read from the loop itself.
function waitMinutes(block: string): number {
	const match = /seq 1 (\d+)\)/.exec(block);
	if (!match) throw new Error("the image job has no polling loop");
	return Number(match[1]);
}

describe("release workflow image wait (SPEC.md section 21.13)", () => {
	const image = jobBlock("image");
	const build = jobBlock("build");

	test("the image wait is a job of its own that waits for the gate", () => {
		expect(needs(image)).toEqual(["gate"]);
		expect(image).toContain("gh release view");
		expect(image).toContain("infra/workspace-image/VERSION");
		expect(image).toMatch(/if: needs\.gate\.outputs\.release == 'true'/);
	});

	test("the package build no longer polls for the image", () => {
		expect(build).not.toContain("gh release view");
		expect(build).not.toContain("sleep 60");
	});

	test("the package build keeps its full 20 minutes", () => {
		expect(timeout(build)).toBe(20);
	});

	test("the image job's timeout covers its whole polling window", () => {
		expect(waitMinutes(image)).toBe(75);
		expect(timeout(image)).toBeGreaterThan(waitMinutes(image));
	});

	test("the package build starts only after the image wait succeeds", () => {
		expect(needs(build).sort()).toEqual(["gate", "image"]);
		expect(build).toMatch(/if: needs\.gate\.outputs\.release == 'true'/);
	});

	test("the publish steps still depend on the build, so on the image", () => {
		expect(needs(jobBlock("publish"))).toEqual(["build"]);
		expect(needs(jobBlock("apt-repo")).sort()).toEqual(["build", "gate"]);
		expect(jobBlock("apt-repo")).toContain("needs.build.result == 'success'");
		expect(needs(jobBlock("pages"))).toEqual(["apt-repo"]);
	});
});

// The triggers: the lines under the top-level "on:" key, up to the next key.
function triggers(): string[] {
	const match = /^on:\n([\s\S]*?)(?=^\S)/m.exec(workflow);
	if (!match) throw new Error("release.yml has no on: block");
	return [...(match[1] ?? "").matchAll(/^ {2}([a-z_]+):/gm)].map((m) => m[1] ?? "");
}

// Every job, in the order the file lists them.
function jobNames(): string[] {
	const jobs = workflow.slice(workflow.indexOf("\njobs:\n"));
	return [...jobs.matchAll(/^ {2}([a-z-]+):$/gm)].map((m) => m[1] ?? "");
}

// The jobs a job waits for, directly and through the jobs it waits for.
function ancestors(name: string, seen = new Set<string>()): Set<string> {
	for (const parent of needs(jobBlock(name))) {
		if (!seen.has(parent)) {
			seen.add(parent);
			ancestors(parent, seen);
		}
	}
	return seen;
}

describe("release signing runs only from main (SPEC.md sections 21.13 and 24.12)", () => {
	test("no pull request event can start the workflow", () => {
		expect(triggers().sort()).toEqual(["push", "schedule", "workflow_dispatch"]);
		expect(workflow).toMatch(/^ {2}push:\n {4}branches: \[main\]$/m);
	});

	test("the gate job runs only on refs/heads/main", () => {
		expect(jobBlock("gate")).toMatch(/^ {4}if: github\.ref == 'refs\/heads\/main'$/m);
	});

	test("every other job waits, however indirectly, for the gate", () => {
		for (const name of jobNames().filter((n) => n !== "gate")) {
			expect(ancestors(name), `job ${name}`).toContain("gate");
		}
	});

	test("the signing job runs only after a successful gate, in the publish environment", () => {
		const signing = jobBlock("apt-repo");
		expect(needs(signing)).toContain("gate");
		expect(signing).toMatch(/needs\.gate\.result == 'success'/);
		expect(signing).toMatch(/^ {4}environment: publish$/m);
	});

	test("the signing key is read by one step of that job and nowhere else", () => {
		expect(workflow.match(/secrets\.APT_SIGNING_KEY/g)).toHaveLength(1);
		const step =
			/- name: Build and sign the repository\n([\s\S]*?)(?=\n {6}- name:)/.exec(
				jobBlock("apt-repo"),
			);
		expect(step?.[1]).toContain("secrets.APT_SIGNING_KEY");
	});
});

// One step of a job, from its "- name:" line to the next step.
function step(job: string, name: string): string {
	const match = new RegExp(
		`- name: ${name}\\n([\\s\\S]*?)(?=\\n {6}- (?:name|uses|id):|$)`,
	).exec(job);
	if (!match) throw new Error(`no step ${name}`);
	return match[1] ?? "";
}

describe("fresh repository for a signing key rotation (SPEC.md sections 21.13 and 24.12)", () => {
	const signing = jobBlock("apt-repo");
	const fresh = "github.event_name == 'workflow_dispatch' && inputs.fresh_repository";

	test("a manual run can ask for a fresh repository, off unless it does", () => {
		const input = workflow.slice(
			workflow.indexOf("      fresh_repository:"),
			workflow.indexOf("  # The signed index"),
		);
		expect(input).toMatch(/type: boolean/);
		expect(input).toMatch(/default: false/);
	});

	test("a fresh repository is refused on any ref but main, before anything is built from it", () => {
		const refuse = step(signing, "Refuse a fresh repository outside main");
		expect(refuse).toContain("github.ref");
		expect(refuse).toContain("refs/heads/main");
		expect(refuse).toMatch(/exit 1/);
		expect(refuse).toContain(fresh);
		expect(signing.indexOf("Refuse a fresh repository")).toBeLessThan(
			signing.indexOf("Download the published packages"),
		);
	});

	test("only the download of the published repository is skipped", () => {
		expect(step(signing, "Download the published packages")).toContain(
			`if: \${{ !(${fresh}) }}`,
		);
		for (const name of [
			"Wait for an unfinished re-sign",
			"Download the package",
			"Install apt-ftparchive",
			"Build and sign the repository",
		]) {
			expect(step(signing, name), name).not.toContain("fresh_repository");
		}
	});

	test("the published index is never checked with any key but the committed one", () => {
		const download = step(signing, "Download the published packages");
		expect(download.match(/gpgv /g)).toHaveLength(1);
		expect(download).toContain("packaging/portikus-archive-keyring.asc");
	});

	test("a fresh repository needs the new release: signing stops with no package", () => {
		const sign = step(signing, "Build and sign the repository");
		expect(sign).toContain("#debs[@]} = 0");
	});
});

describe("workspace image signature is checked against the committed key (SPEC.md section 21.13)", () => {
	const image = readFileSync(
		new URL("../.github/workflows/workspace-image.yml", import.meta.url),
		"utf8",
	);
	const publish =
		/\n {2}publish:\n([\s\S]*?)(?=\n {2}[a-z-]+:\n|$)/.exec(image)?.[1] ?? "";

	test("the signing step verifies SHA256SUMS.asc with gpgv and the committed archive key", () => {
		const sign = step(publish, "Verify checksums and sign");
		expect(sign).toMatch(/gpgv --keyring \S+ SHA256SUMS\.asc SHA256SUMS/);
		expect(sign).toContain("packaging/portikus-archive-keyring.asc");
		// The throwaway-home gpg --verify only proved the file matched the key that signed it.
		expect(sign).not.toContain("gpg --batch --verify");
	});

	test("the committed key is checked out before the signing step, and nothing else of the tree", () => {
		expect(publish).toContain(
			"sparse-checkout: packaging/portikus-archive-keyring.asc",
		);
		expect(publish.indexOf("actions/checkout")).toBeLessThan(
			publish.indexOf("Verify checksums and sign"),
		);
	});
});
