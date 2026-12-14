import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { describe, expect, test } from "vitest";

// The change classifier is the shell loop in the "Detect changed files" step of
// ci.yml. These tests run that loop itself, so they see exactly what CI sees.
const root = new URL("../", import.meta.url).pathname;
const workflow = readFileSync(`${root}.github/workflows/ci.yml`, "utf8");

const start = workflow.indexOf("          app=false\n");
const end = workflow.indexOf('done <<< "$changed"', start);
if (start < 0 || end < 0) throw new Error("the classifier loop is not in ci.yml");
const classifierBody = workflow
	.slice(start, end + 'done <<< "$changed"'.length)
	.split("\n")
	.map((line) => line.slice(10))
	.join("\n");

/** Which jobs a change to each path selects, as the classifier decides. */
function classify(paths: string[]): Map<string, { app: boolean; infra: boolean }> {
	const script = `
classify() {
  changed="$1"
${classifierBody}
  echo "$app $infra"
}
while IFS= read -r p; do printf '%s ' "$p"; classify "$p"; done
`;
	const out = execFileSync("bash", ["-c", script], {
		input: `${paths.join("\n")}\n`,
		encoding: "utf8",
	});
	const result = new Map<string, { app: boolean; infra: boolean }>();
	for (const line of out.trim().split("\n")) {
		const [path, app, infra] = line.split(" ");
		result.set(path as string, { app: app === "true", infra: infra === "true" });
	}
	return result;
}

const tracked = execFileSync("git", ["ls-files"], { cwd: root, encoding: "utf8" })
	.split("\n")
	.filter(Boolean);

/**
 * The infra/ files named in the code of a file outside infra/, with comment-only
 * lines skipped. Only names of single files count; a whole directory read is
 * too broad to list file by file.
 */
function infraReferences(
	sources: { path: string; text: string }[],
	files: string[],
): Map<string, string[]> {
	const infraFiles = files.filter((f) => f.startsWith("infra/"));
	const found = new Map<string, string[]>();
	for (const { path, text } of sources) {
		for (const line of text.split("\n")) {
			if (/^\s*(\/\/|\/\*|\*|#)/.test(line)) continue;
			for (const [name] of line.matchAll(/infra\/[A-Za-z0-9_./-]*[A-Za-z0-9_]/g)) {
				for (const file of infraFiles) {
					if (file !== name) continue;
					found.set(file, [...(found.get(file) ?? []), path]);
				}
			}
		}
	}
	return found;
}

// These name infra paths as data (a list of scripts, text a workflow must
// contain) and never read them.
const namesOnly = new Set([
	"scripts/ci-classifier.test.ts",
	"scripts/check-comment-history.mjs",
	"scripts/check-comment-history.test.ts",
	"scripts/release-workflow.test.ts",
]);
const isSource = (f: string) =>
	!f.startsWith("infra/") &&
	!f.startsWith("docs/") &&
	// Packaging tests run only in the debconf job, which any infra change starts.
	!f.startsWith("packaging/tests/") &&
	!namesOnly.has(f) &&
	/\.(ts|tsx|mjs|js|sh)$/.test(f);

describe("the classifier selects the jobs that read an infra file", () => {
	test("an infra-only change skips the application job", () => {
		const got = classify([
			"infra/ansible/roles/portikus/tasks/main.yml",
			"infra/tofu/main.tf",
			"infra/host/bootstrap.sh",
		]);
		for (const state of got.values())
			expect(state).toEqual({ app: false, infra: true });
	});

	test("a listed infra file selects the application job and the infra job", () => {
		const got = classify([
			"infra/ansible/site.yml",
			"infra/ansible/roles/caddy/templates/Caddyfile.j2",
			"infra/tests/lib.sh",
		]);
		for (const state of got.values()) expect(state).toEqual({ app: true, infra: true });
	});

	test("a docs-only change selects neither", () => {
		const got = classify(["docs/STATUS.md"]);
		expect(got.get("docs/STATUS.md")).toEqual({ app: false, infra: false });
	});
});

describe("infraReferences", () => {
	const files = [
		"infra/ansible/site.yml",
		"infra/ansible/roles/caddy/templates/Caddyfile.j2",
		"infra/ansible/roles/caddy/tasks/main.yml",
		"infra/new/data.json",
	];

	test("a new infra file a test reads is found and, if unlisted, is not selected", () => {
		const refs = infraReferences(
			[
				{
					path: "apps/api/src/new.test.ts",
					text: 'readFileSync(new URL("../../../infra/new/data.json", import.meta.url))',
				},
			],
			files,
		);
		expect([...refs.keys()]).toEqual(["infra/new/data.json"]);
		expect(classify(["infra/new/data.json"]).get("infra/new/data.json")?.app).toBe(
			false,
		);
	});

	test("a directory reference is not counted", () => {
		const refs = infraReferences(
			[{ path: "a.ts", text: 'join(here, "../infra/ansible/roles/caddy")' }],
			files,
		);
		expect(refs.size).toBe(0);
	});

	test("comment lines and names of files that do not exist are skipped", () => {
		const refs = infraReferences(
			[
				{
					path: "a.ts",
					text: [
						"// see infra/ansible/site.yml",
						" * infra/new/data.json",
						"# infra/new/data.json",
						'const x = "infra/ansible/missing.yml";',
					].join("\n"),
				},
			],
			files,
		);
		expect(refs.size).toBe(0);
	});
});

test("every infra file that application sources read selects the application job", () => {
	const sources = tracked
		.filter(isSource)
		.map((path) => ({ path, text: readFileSync(`${root}${path}`, "utf8") }));
	const refs = infraReferences(sources, tracked);
	const states = classify([...refs.keys()]);
	const uncovered = [...refs]
		.filter(([file]) => !states.get(file)?.app)
		.map(([file, readers]) => `${file} (read by ${[...new Set(readers)].join(", ")})`);
	expect(
		uncovered,
		"List these in the infra case of the 'Detect changed files' step of .github/workflows/ci.yml",
	).toEqual([]);
});
