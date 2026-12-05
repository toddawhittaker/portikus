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
