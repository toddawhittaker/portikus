import { spawnSync } from "node:child_process";
import {
	chmodSync,
	copyFileSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	writeFileSync,
} from "node:fs";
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
const buildDeb = `${fixtures}build-deb.sh`;

describe("pinned-versions pins", () => {
	test("reads Caddy, xcaddy, every plugin, the image date, Dex, both Go pins, Node and distrobuilder from the files", () => {
		const { out, status } = run("pins", site, variables, buildDeb);
		expect(status).toBe(0);
		expect(out.trim().split("\n")).toEqual([
			"caddy\tcaddy\t-\tv2.11.4",
			"xcaddy\txcaddy\t-\tv0.4.7",
			"plugin\tcloudflare\tgithub.com/caddy-dns/cloudflare\tv0.2.4",
			"plugin\troute53\tgithub.com/caddy-dns/route53\tv1.6.2",
			"plugin\tdigitalocean\tgithub.com/caddy-dns/digitalocean\tv0.0.0-20250606074528-04bde2867106",
			"plugin\thetzner\tgithub.com/caddy-dns/hetzner/v2\tv2.0.1",
			"image\tdebian\t-\t20261130-2678",
			"dex\tdex\t-\tv2.45.1",
			"go\tdex\t-\tgo1.27.5",
			"go\tcaddy\t-\tgo1.27.5",
			"node\tnode\t-\t24.22.2",
			"distrobuilder\tdistrobuilder\t-\t86713967673400934b605a0a24f45ceb5c371082",
		]);
	});

	test("still finds every pin in the real files, so a reformat cannot silence the check", () => {
		const { out, status } = run(
			"pins",
			`${repo}infra/ansible/site.yml`,
			`${repo}infra/tofu/modules/platform-vm/variables.tf`,
			`${repo}scripts/build-deb.sh`,
		);
		expect(status).toBe(0);
		const kinds = out
			.trim()
			.split("\n")
			.map((line) => line.split("\t")[0]);
		expect(kinds.filter((kind) => kind === "caddy")).toHaveLength(1);
		expect(kinds.filter((kind) => kind === "xcaddy")).toHaveLength(1);
		expect(kinds.filter((kind) => kind === "image")).toHaveLength(1);
		expect(kinds.filter((kind) => kind === "dex")).toHaveLength(1);
		expect(kinds.filter((kind) => kind === "go")).toHaveLength(2);
		expect(kinds.filter((kind) => kind === "node")).toHaveLength(1);
		expect(kinds.filter((kind) => kind === "distrobuilder")).toHaveLength(1);
		const listed = readFileSync(`${repo}infra/ansible/site.yml`, "utf8").match(
			/^ *- \{ name: .*module: .*version: .* \}/gm,
		);
		expect(kinds.filter((kind) => kind === "plugin")).toHaveLength(
			listed?.length ?? -1,
		);
	});

	test("fails when a pin is missing", () => {
		const { status, err } = run("pins", variables, variables, variables);
		expect(status).not.toBe(0);
		expect(err).toContain("no caddy_version");
	});

	test("fails when a Go toolchain pin is missing from the role defaults", () => {
		const dir = mkdtempSync(join(tmpdir(), "pinned-versions-"));
		copyFileSync(site, join(dir, "site.yml"));
		const { status, err } = run("pins", join(dir, "site.yml"), variables, buildDeb);
		expect(status).not.toBe(0);
		expect(err).toContain("no dex_go_toolchain");
	});

	test("fails when the bundled Node line is missing from the build script", () => {
		const { status, err } = run("pins", site, variables, variables);
		expect(status).not.toBe(0);
		expect(err).toContain("no NODE_VERSION");
	});
});

describe("pinned-versions report", () => {
	test("lists every pin that is behind, with both versions and a release link", () => {
		const { out, status } = run(
			"report",
			site,
			variables,
			buildDeb,
			`${fixtures}behind`,
		);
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

	test("reports Dex behind, with the release link", () => {
		const { out } = run("report", site, variables, buildDeb, `${fixtures}behind`);
		expect(out).toContain("**Dex**");
		expect(out).toContain("pinned v2.45.1, latest v2.46.1");
		expect(out).toContain("https://github.com/dexidp/dex/releases/tag/v2.46.1");
	});

	test("compares Go only within the pinned minor line, newest by number", () => {
		const { out } = run("report", site, variables, buildDeb, `${fixtures}behind`);
		expect(out).toContain("**Go for the Dex build**");
		expect(out).toContain("**Go for the Caddy build**");
		// go1.27.10, not go1.28.1, the go1.28rc1 candidate, or go1.27.9 (which sorts last as text).
		expect(out).toContain("pinned go1.27.5, latest go1.27.10");
		expect(out).toContain(
			"`caddy_go_toolchain` in `infra/ansible/roles/caddy/defaults/main.yml`",
		);
		expect(out).not.toContain("go1.28");
	});

	test("fails when the Go list has no release in the pinned minor line", () => {
		const dir = mkdtempSync(join(tmpdir(), "pinned-versions-"));
		for (const name of readdirSync(`${fixtures}current`)) {
			copyFileSync(`${fixtures}current/${name}`, join(dir, name));
		}
		writeFileSync(join(dir, "go.json"), '[{"version":"go1.28.1"}]');
		const { status, err } = run("report", site, variables, buildDeb, dir);
		expect(status).not.toBe(0);
		expect(err).toContain("no Go 1.27 release");
	});

	test("compares Node only within its own major line, newest by number", () => {
		const { out } = run("report", site, variables, buildDeb, `${fixtures}behind`);
		expect(out).toContain("**Node 24**");
		// v24.23.0, not v25.4.0, v27 alpha, or v24.9.0 (which sorts last as text).
		expect(out).toContain("pinned 24.22.2, latest 24.23.0");
		expect(out).not.toContain("25.4.0");
		expect(out).not.toContain("27.0.0");
	});

	test("reports distrobuilder when the pinned commit lacks the latest release tag", () => {
		const { out } = run("report", site, variables, buildDeb, `${fixtures}behind`);
		expect(out).toContain("**distrobuilder**");
		expect(out).toContain(
			"pinned commit 867139676734 does not contain latest release v3.5.0",
		);
		expect(out).toContain("https://github.com/lxc/distrobuilder/releases/tag/v3.5.0");
	});

	test("stays quiet about distrobuilder, Node, Dex and Go when they are current", () => {
		const { out } = run("report", site, variables, buildDeb, `${fixtures}current`);
		expect(out).not.toMatch(/Dex|Node|Go|distrobuilder/);
	});

	test("links a pseudo-version's commits, not a release tag it does not have", () => {
		const { out } = run("report", site, variables, buildDeb, `${fixtures}behind`);
		expect(out).toContain("https://github.com/caddy-dns/digitalocean/commits");
		expect(out).not.toContain("digitalocean/releases");
	});

	test("leaves a plugin that is current out of the list", () => {
		const { out } = run("report", site, variables, buildDeb, `${fixtures}behind`);
		expect(out).not.toContain("route53");
	});

	test("prints nothing when every pin is current", () => {
		const { out, status } = run(
			"report",
			site,
			variables,
			buildDeb,
			`${fixtures}current`,
		);
		expect(status).toBe(0);
		expect(out).toBe("");
	});

	test("treats an identical distrobuilder commit as current", () => {
		const dir = mkdtempSync(join(tmpdir(), "pinned-versions-"));
		for (const name of readdirSync(`${fixtures}current`)) {
			copyFileSync(`${fixtures}current/${name}`, join(dir, name));
		}
		writeFileSync(
			join(dir, "distrobuilder-compare.json"),
			'{ "status": "identical", "ahead_by": 0, "behind_by": 0 }',
		);
		const { out, status } = run("report", site, variables, buildDeb, dir);
		expect(status).toBe(0);
		expect(out).toBe("");
	});

	test("fails when the Node index has no release in the pinned major line", () => {
		const dir = mkdtempSync(join(tmpdir(), "pinned-versions-"));
		for (const name of readdirSync(`${fixtures}current`)) {
			copyFileSync(`${fixtures}current/${name}`, join(dir, name));
		}
		writeFileSync(join(dir, "node.json"), '[{"version":"v25.4.0"}]');
		const { status, err } = run("report", site, variables, buildDeb, dir);
		expect(status).not.toBe(0);
		expect(err).toContain("no Node 24 release");
	});

	test("fails instead of reporting current when an upstream answer is missing", () => {
		const { status, err } = run("report", site, variables, buildDeb, fixtures);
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

	test("passes the package build script to the fetch and the report", () => {
		expect(workflow).toContain("build_deb=scripts/build-deb.sh");
		expect(workflow).toContain('fetch "$site" "$variables" "$build_deb" "$upstream"');
		expect(workflow).toContain('report "$site" "$variables" "$build_deb" "$upstream"');
	});

	test("only reports: it never edits files or opens a pull request", () => {
		expect(workflow).not.toMatch(/gh pr |git (commit|push)|sed -i/);
	});
});
