import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "vitest";

const script = new URL("./pinned-versions.sh", import.meta.url).pathname;
const fixtures = new URL("./fixtures/pinned-versions/", import.meta.url).pathname;
const repo = new URL("../", import.meta.url).pathname;

function run(...args: string[]) {
	const result = spawnSync("bash", [script, ...args], { encoding: "utf8" });
	return { out: result.stdout, err: result.stderr, status: result.status };
}

const site = `${fixtures}site.yml`;
const variables = `${fixtures}variables.tf`;

describe("pinned-versions pins", () => {
	test("reads Caddy, xcaddy, every plugin and the image date from the files", () => {
		const { out, status } = run("pins", site, variables);
		expect(status).toBe(0);
		expect(out.trim().split("\n")).toEqual([
			"caddy\tcaddy\t-\tv2.11.4",
			"xcaddy\txcaddy\t-\tv0.4.7",
			"plugin\tcloudflare\tgithub.com/caddy-dns/cloudflare\tv0.2.4",
			"plugin\troute53\tgithub.com/caddy-dns/route53\tv1.6.2",
			"plugin\tdigitalocean\tgithub.com/caddy-dns/digitalocean\tv0.0.0-20250606074528-04bde2867106",
			"plugin\thetzner\tgithub.com/caddy-dns/hetzner/v2\tv2.0.1",
			"image\tdebian\t-\t20261130-2678",
		]);
	});

	test("still finds every pin in the real files, so a reformat cannot silence the check", () => {
		const { out, status } = run(
			"pins",
			`${repo}infra/ansible/site.yml`,
			`${repo}infra/tofu/modules/platform-vm/variables.tf`,
		);
		expect(status).toBe(0);
		const kinds = out
			.trim()
			.split("\n")
			.map((line) => line.split("\t")[0]);
		expect(kinds.filter((kind) => kind === "caddy")).toHaveLength(1);
		expect(kinds.filter((kind) => kind === "xcaddy")).toHaveLength(1);
		expect(kinds.filter((kind) => kind === "image")).toHaveLength(1);
		const listed = readFileSync(`${repo}infra/ansible/site.yml`, "utf8").match(
			/^ *- \{ name: .*module: .*version: .* \}/gm,
		);
		expect(kinds.filter((kind) => kind === "plugin")).toHaveLength(
			listed?.length ?? -1,
		);
	});

	test("fails when a pin is missing", () => {
		const { status, err } = run("pins", variables, variables);
		expect(status).not.toBe(0);
		expect(err).toContain("no caddy_version");
	});
});

describe("pinned-versions report", () => {
	test("lists every pin that is behind, with both versions and a release link", () => {
		const { out, status } = run("report", site, variables, `${fixtures}behind`);
		expect(status).toBe(0);
		expect(out).toContain("pinned v2.11.4, latest v2.12.0");
		expect(out).toContain("https://github.com/caddyserver/caddy/releases/tag/v2.12.0");
		expect(out).toContain("pinned v0.4.7, latest v0.4.8");
		expect(out).toContain(
			"https://github.com/caddy-dns/cloudflare/releases/tag/v0.3.0",
		);
		expect(out).toContain("https://github.com/caddy-dns/hetzner/releases/tag/v2.1.0");
		expect(out).toContain("pinned 20261130-2678, latest 20261205-2700");
		expect(out).toContain(
			"https://cloud.debian.org/images/cloud/trixie/20261205-2700/",
		);
	});

	test("links a pseudo-version's commits, not a release tag it does not have", () => {
		const { out } = run("report", site, variables, `${fixtures}behind`);
		expect(out).toContain("https://github.com/caddy-dns/digitalocean/commits");
		expect(out).not.toContain("digitalocean/releases");
	});

	test("leaves a plugin that is current out of the list", () => {
		const { out } = run("report", site, variables, `${fixtures}behind`);
		expect(out).not.toContain("route53");
	});

	test("prints nothing when every pin is current", () => {
		const { out, status } = run("report", site, variables, `${fixtures}current`);
		expect(status).toBe(0);
		expect(out).toBe("");
	});

	test("fails instead of reporting current when an upstream answer is missing", () => {
		const { status, err } = run("report", site, variables, fixtures);
		expect(status).not.toBe(0);
		expect(err).toContain("missing upstream answer");
	});
});

describe("pinned-versions sync", () => {
	// A gh that prints $OPEN_ISSUE for `issue list` and logs every other call.
	function sync(body: string, openIssue: string) {
		const dir = mkdtempSync(join(tmpdir(), "pinned-versions-"));
		const log = join(dir, "calls");
		writeFileSync(join(dir, "body.md"), body);
		writeFileSync(
			join(dir, "gh"),
			'#!/bin/sh\nif [ "$1 $2" = "issue list" ]; then printf %s "$OPEN_ISSUE"; else echo "$@" >>"$CALLS"; fi\n',
		);
		chmodSync(join(dir, "gh"), 0o755);
		const result = spawnSync("bash", [script, "sync", join(dir, "body.md")], {
			encoding: "utf8",
			env: {
				...process.env,
				PATH: `${dir}:${process.env.PATH}`,
				OPEN_ISSUE: openIssue,
				CALLS: log,
			},
		});
		let calls = "";
		try {
			calls = readFileSync(log, "utf8");
		} catch {
			// No call was made.
		}
		return { status: result.status, calls };
	}

	test("opens the issue when pins are behind and none is open", () => {
		const { status, calls } = sync("- Caddy is behind\n", "");
		expect(status).toBe(0);
		expect(calls).toMatch(
			/^issue create --title Hand-pinned components behind upstream /,
		);
	});

	test("rewrites the open issue when pins are still behind", () => {
		const { calls } = sync("- Caddy is behind\n", "42");
		expect(calls).toMatch(/^issue edit 42 --body-file /);
		expect(calls).not.toContain("issue create");
	});

	test("closes the open issue once every pin is current", () => {
		const { status, calls } = sync("", "42");
		expect(status).toBe(0);
		expect(calls).toMatch(/^issue close 42 --comment /);
		expect(calls).not.toContain("issue edit");
	});

	test("does nothing when every pin is current and no issue is open", () => {
		const { status, calls } = sync("", "");
		expect(status).toBe(0);
		expect(calls).toBe("");
	});
});

describe("pinned-versions workflow", () => {
	const workflow = readFileSync(
		new URL("../.github/workflows/pinned-versions.yml", import.meta.url),
		"utf8",
	);

	test("runs monthly and by hand, with the least permissions it needs", () => {
		expect(workflow).toMatch(/^ {2}schedule:\n {4}- cron: "\d+ \d+ \d+ \* \*"$/m);
		expect(workflow).toContain("workflow_dispatch:");
		expect(workflow).toMatch(/^permissions:\n {2}contents: read\n {2}issues: write\n/m);
	});

	test("hands the issue to the script, so closing is tested", () => {
		expect(workflow).toContain(
			'bash scripts/pinned-versions.sh sync "$RUNNER_TEMP/body.md"',
		);
	});

	test("only reports: it never edits files or opens a pull request", () => {
		expect(workflow).not.toMatch(/gh pr |git (commit|push)|sed -i/);
	});
});
