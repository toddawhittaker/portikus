import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { EgressApplyPolicy } from "@portikus/contracts";
import { beforeEach, describe, expect, test, vi } from "vitest";
import { parseEgressEnv } from "./env.js";
import {
	defaultRunner,
	type HelperDeps,
	MAX_REQUEST_BYTES,
	type RunResult,
	runHelper,
} from "./helper.js";

/**
 * A descriptor whose fstat understates its size, as when the controller's
 * side grows the file after the helper's check.
 */
const fsHooks = vi.hoisted(() => ({ reportedSize: null as number | null }));
vi.mock("node:fs/promises", async (importOriginal) => {
	const real = await importOriginal<typeof import("node:fs/promises")>();
	const open: typeof real.open = async (...args) => {
		const fh = await real.open(...args);
		const size = fsHooks.reportedSize;
		if (size !== null) {
			const stat = fh.stat.bind(fh);
			fh.stat = (async () => Object.assign(await stat(), { size })) as typeof fh.stat;
		}
		return fh;
	};
	return { ...real, default: { ...real, open }, open };
});

const ENV_TEXT = [
	"# written by Ansible",
	"EGRESS_BRIDGE=portikus-ws",
	"EGRESS_GATEWAY=10.200.0.1",
	"EGRESS_SUBNET=10.200.0.0/24",
	"EGRESS_UPSTREAM=127.0.0.53",
	"EGRESS_COUNTER_DNS_PORT=5399",
	"EGRESS_DENIED_RANGES=10.0.0.0/8,192.168.0.0/16,198.18.0.0/15",
	"EGRESS_PROXY_UID=999",
	"",
].join("\n");

describe("parseEgressEnv", () => {
	test("reads every key", () => {
		expect(parseEgressEnv(ENV_TEXT)).toEqual({
			bridge: "portikus-ws",
			gateway: "10.200.0.1",
			subnet: "10.200.0.0/24",
			upstream: "127.0.0.53",
			counterDnsPort: 5399,
			deniedRanges: ["10.0.0.0/8", "192.168.0.0/16", "198.18.0.0/15"],
			proxyUid: 999,
		});
	});

	test.each([
		["an unknown key", `${ENV_TEXT}EGRESS_EXTRA=1\n`],
		["a repeated key", `${ENV_TEXT}EGRESS_BRIDGE=portikus-ws\n`],
		["a missing key", ENV_TEXT.replace(/EGRESS_UPSTREAM=.*\n/, "")],
		["a line without =", `${ENV_TEXT}oops\n`],
		["a bridge with a quote", ENV_TEXT.replace("=portikus-ws", '=portikus-ws" drop')],
		[
			"a bridge that is too long",
			ENV_TEXT.replace("=portikus-ws", "=a-very-long-bridge-name"),
		],
		["a subnet that is an address", ENV_TEXT.replace("=10.200.0.0/24", "=10.200.0.1")],
		["a gateway that is a name", ENV_TEXT.replace("=10.200.0.1", "=gateway")],
		["an upstream with a port", ENV_TEXT.replace("=127.0.0.53", "=127.0.0.53#53")],
		["a port out of range", ENV_TEXT.replace("=5399", "=70000")],
		["root as the proxy user", ENV_TEXT.replace("=999", "=0")],
		["a proxy user by name", ENV_TEXT.replace("=999", "=portikus-wsproxy")],
		[
			"a denied range that is not one",
			ENV_TEXT.replace("198.18.0.0/15", "198.18.0.1/15"),
		],
	])("refuses %s", (_what, text) => {
		expect(() => parseEgressEnv(text)).toThrow();
	});
});

interface Call {
	file: string;
	args: string[];
	input?: string;
}

let dir: string;
let deps: HelperDeps;
let calls: Call[];
/** Answer for a call, by "file arg0"; default success. */
let answers: Map<string, RunResult>;
/** Like answers, but each is used for the next such call only. */
let once: Map<string, RunResult>;
let tableLoadedNow: boolean;
/** Snapshot of files at each systemctl call, to check ordering. */
let seenAtCall: Array<{ call: string; dnsmasq: string | null; names: string | null }>;

const state = (f: string) => join(dir, "state", f);
const read = (f: string): string | null =>
	existsSync(state(f)) ? readFileSync(state(f), "utf8") : null;

function policy(over: Partial<EgressApplyPolicy> = {}): EgressApplyPolicy {
	return {
		version: 3,
		mode: "allow-list",
		names: ["github.com", "npmjs.org"],
		ranges: ["203.0.113.0/24"],
		ports: [22, 80, 443],
		blocked: [],
		...over,
	};
}

function writeRequest(body: unknown, requestId = "req-1"): void {
	writeFileSync(deps.requestPath, JSON.stringify({ requestId, ...(body as object) }));
}

function status(): { requestId: string | null; ok: boolean; error: string | null } {
	return JSON.parse(read("status.json") ?? "null");
}

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "egress-helper-"));
	mkdirSync(join(dir, "request"));
	writeFileSync(join(dir, "egress.env"), ENV_TEXT, { mode: 0o644 });
	calls = [];
	answers = new Map();
	once = new Map();
	tableLoadedNow = true;
	seenAtCall = [];
	fsHooks.reportedSize = null;
	deps = {
		requestPath: join(dir, "request", "request.json"),
		stateDir: join(dir, "state"),
		envPath: join(dir, "egress.env"),
		ghcrEnabledPath: join(dir, "ghcr-enabled"),
		cacheOffPath: join(dir, "cache-off"),
		now: () => new Date("2026-09-27T12:00:00Z"),
		allowAnyOwner: true,
		run: async (file, args, input) => {
			calls.push({ file, args, input });
			if (file.endsWith("systemctl")) {
				seenAtCall.push({
					call: args.join(" "),
					dnsmasq: read("dnsmasq.conf"),
					names: read("names.txt"),
				});
			}
			const key = `${file.split("/").pop()} ${args[0]}`;
			if (key === "nft list") return { code: tableLoadedNow ? 0 : 1, stderr: "" };
			const o = once.get(key);
			if (o) {
				once.delete(key);
				return o;
			}
			const a = answers.get(key);
			if (a) return a;
			if (key === "nft -f") tableLoadedNow = true;
			return { code: 0, stderr: "" };
		},
	};
});

const loads = () => calls.filter((c) => c.args[0] === "-f").map((c) => c.input ?? "");
const systemctls = () =>
	calls.filter((c) => c.file === "/usr/bin/systemctl").map((c) => c.args.join(" "));

describe("a request (ADR 0038)", () => {
	test("allow-list: the table, then dnsmasq, then Squid's list, then open connections; then applied and status", async () => {
		writeRequest(policy());
		expect(await runHelper(deps)).toBe(0);

		// No policy applied before: web flows the old table let through directly, then marked ones.
		expect(calls.map((c) => `${c.file} ${c.args[0]}`)).toEqual([
			"/usr/sbin/nft list",
			"/usr/sbin/nft -f",
			"/usr/bin/systemctl restart",
			"/usr/bin/systemctl reload",
			"/usr/sbin/conntrack -D",
			"/usr/sbin/conntrack -D",
			"/usr/sbin/conntrack -D",
		]);
		expect(systemctls()).toEqual([
			"restart portikus-egress-dns.service",
			"reload portikus-workspace-proxy.service",
		]);
		// dnsmasq.conf is in place before its restart; names.txt before Squid's reload, not before dnsmasq's.
		expect(seenAtCall[0]?.dnsmasq).toContain("server=/github.com/127.0.0.53");
		expect(seenAtCall[0]?.names).toBeNull();
		expect(seenAtCall[1]?.names).toBe(".github.com\n.npmjs.org\n");

		expect(loads()[0]).toMatch(/flush set inet portikus_egress learned_v4/);
		expect(JSON.parse(read("applied.json") ?? "")).toEqual({
			policy: policy(),
			appliedAt: "2026-09-27T12:00:00.000Z",
			bridge: "portikus-ws",
			gateway: "10.200.0.1",
		});
		expect(status()).toEqual({
			requestId: "req-1",
			version: 3,
			ok: true,
			error: null,
			at: "2026-09-27T12:00:00.000Z",
		});
		expect(existsSync(deps.requestPath)).toBe(false);
		expect(existsSync(state("request.processing"))).toBe(false);
	});

	test("switching to open stops our dnsmasq and empties Squid's list", async () => {
		writeRequest(policy());
		await runHelper(deps);
		calls = [];
		writeRequest(policy({ version: 4, mode: "open" }), "req-2");
		expect(await runHelper(deps)).toBe(0);
		expect(systemctls()).toEqual([
			"stop portikus-egress-dns.service",
			"reload portikus-workspace-proxy.service",
		]);
		expect(loads()[0]).toMatch(/flush set inet portikus_egress learned_v4/);
		expect(loads()[0]).not.toMatch(/add rule/);
		expect(read("names.txt")).toBe("");
	});

	test("open mode with blocked sites runs our dnsmasq and writes Squid's blocked list and switch (ADR 0043)", async () => {
		writeRequest(
			policy({ mode: "open", names: [], blocked: ["dns.google", "games.com"] }),
		);
		expect(await runHelper(deps)).toBe(0);
		expect(systemctls()).toEqual([
			"restart portikus-egress-dns.service",
			"reload portikus-workspace-proxy.service",
		]);
		expect(seenAtCall[0]?.dnsmasq).toContain("server=/#/127.0.0.53");
		expect(seenAtCall[0]?.dnsmasq).toContain("server=/games.com/127.0.0.1#5399");
		expect(loads()[0]).toMatch(/tcp dport 443 redirect to :3130/);
		expect(read("names.txt")).toBe("");
		expect(read("blocked.txt")).toBe(".dns.google\n.games.com\n");
		expect(read("open.txt")).toBe(".\n");

		// Emptying the list is plain open mode again: our dnsmasq stops, Squid's files empty.
		calls = [];
		writeRequest(policy({ version: 4, mode: "open", names: [], blocked: [] }), "r2");
		expect(await runHelper(deps)).toBe(0);
		expect(systemctls()[0]).toBe("stop portikus-egress-dns.service");
		expect(loads()[0]).not.toMatch(/add rule/);
		expect(read("blocked.txt")).toBe("");
		expect(read("open.txt")).toBe("");
	});

	test("from plain open mode, Squid and dnsmasq are ready before the table redirects to them", async () => {
		writeRequest(policy({ mode: "open", names: [], blocked: ["games.com"] }));
		expect(await runHelper(deps)).toBe(0);
		expect(calls.map((c) => `${c.file} ${c.args[0]}`)).toEqual([
			"/usr/sbin/nft list",
			"/usr/bin/systemctl restart",
			"/usr/bin/systemctl reload",
			"/usr/sbin/nft -f",
			"/usr/sbin/conntrack -D",
			"/usr/sbin/conntrack -D",
		]);

		// Once Squid is in the path, a change loads the table first as usual.
		calls = [];
		writeRequest(
			policy({ version: 4, mode: "open", names: [], blocked: ["a.com", "games.com"] }),
			"r2",
		);
		expect(await runHelper(deps)).toBe(0);
		expect(calls.map((c) => `${c.file} ${c.args[0]}`)[1]).toBe("/usr/sbin/nft -f");
	});

	test("from blocked sites to allow-list, Squid drops its open switch before the table changes", async () => {
		writeRequest(policy({ mode: "open", names: [], blocked: ["games.com"] }));
		expect(await runHelper(deps)).toBe(0);
		calls = [];
		seenAtCall = [];
		writeRequest(policy({ version: 4 }), "r2");
		expect(await runHelper(deps)).toBe(0);
		expect(calls.map((c) => `${c.file} ${c.args[0]}`)).toEqual([
			"/usr/sbin/nft list",
			"/usr/bin/systemctl reload",
			"/usr/sbin/nft -f",
			"/usr/bin/systemctl restart",
			"/usr/sbin/conntrack -D",
		]);
		// Squid's reload already saw the allow-list's files; dnsmasq waits for the table's flush.
		expect(seenAtCall[0]?.names).toBe(".github.com\n.npmjs.org\n");
		expect(read("open.txt")).toBe("");
		expect(loads()[0]).toMatch(/flush set inet portikus_egress learned_v4/);
	});

	test("from blocked sites to allow-list, a Squid that fails to reload leaves the old table", async () => {
		writeRequest(policy({ mode: "open", names: [], blocked: ["games.com"] }));
		expect(await runHelper(deps)).toBe(0);
		calls = [];
		answers.set("systemctl reload", { code: 1, stderr: "bad config" });
		writeRequest(policy({ version: 4 }), "r2");
		expect(await runHelper(deps)).toBe(1);
		expect(loads()).toEqual([]);
		expect(JSON.parse(read("applied.json") ?? "").policy.mode).toBe("open");
	});

	test("a Squid that fails to reload leaves plain open mode's table alone", async () => {
		answers.set("systemctl reload", { code: 1, stderr: "bad config" });
		writeRequest(policy({ mode: "open", names: [], blocked: ["games.com"] }));
		expect(await runHelper(deps)).toBe(1);
		expect(loads()).toEqual([]);
		expect(read("applied.json")).toBeNull();
		expect(status().ok).toBe(false);
	});

	test("the first blocked site forgets the subnet's web connections; later list changes do not", async () => {
		const conntrack = () => calls.filter((c) => c.file === "/usr/sbin/conntrack");
		writeRequest(policy({ mode: "open", names: [] }), "r0");
		await runHelper(deps);
		calls = [];
		writeRequest(policy({ mode: "open", names: [], blocked: ["games.com"] }));
		await runHelper(deps);
		expect(conntrack().map((c) => c.args)).toEqual([
			["-D", "-s", "10.200.0.0/24", "-p", "tcp", "--dport", "80"],
			["-D", "-s", "10.200.0.0/24", "-p", "tcp", "--dport", "443"],
		]);

		calls = [];
		writeRequest(
			policy({ version: 4, mode: "open", names: [], blocked: ["games.com"] }),
			"r2",
		);
		await runHelper(deps);
		expect(conntrack()).toEqual([]);

		calls = [];
		writeRequest(policy({ version: 5, mode: "open", names: [], blocked: [] }), "r3");
		await runHelper(deps);
		expect(conntrack()).toEqual([]);
	});

	test("conntrack finding nothing is fine; conntrack failing fails the request", async () => {
		answers.set("conntrack -D", {
			code: 1,
			stderr: "conntrack v1.4.8 (conntrack-tools): 0 flow entries have been deleted.",
		});
		writeRequest(policy({ mode: "open", names: [], blocked: ["games.com"] }));
		expect(await runHelper(deps)).toBe(0);

		writeRequest(policy({ version: 4, mode: "open", names: [], blocked: [] }), "r2");
		expect(await runHelper(deps)).toBe(0);
		answers.set("conntrack -D", { code: 2, stderr: "Operation not permitted" });
		writeRequest(
			policy({ version: 5, mode: "open", names: [], blocked: ["a.com"] }),
			"r3",
		);
		expect(await runHelper(deps)).toBe(1);
		expect(status().error).toContain("conntrack failed");
	});

	test("blocked sites in allow-list mode are refused", async () => {
		writeRequest(policy({ blocked: ["games.com"] }));
		expect(await runHelper(deps)).toBe(1);
		expect(status().error).toBe("request refused: invalid blocked");
		expect(loads()).toEqual([]);
	});

	test("adding a name keeps learned addresses; removing one flushes them", async () => {
		writeRequest(policy());
		await runHelper(deps);
		calls = [];
		writeRequest(
			policy({ version: 4, names: ["github.com", "npmjs.org", "pypi.org"] }),
			"r2",
		);
		await runHelper(deps);
		expect(loads()[0]).not.toMatch(/flush set inet portikus_egress learned_v4/);
		calls = [];
		writeRequest(policy({ version: 5, names: ["github.com"] }), "r3");
		await runHelper(deps);
		expect(loads()[0]).toMatch(/flush set inet portikus_egress learned_v4/);
	});

	test("after a failed request the next one flushes, whatever it changes", async () => {
		writeRequest(policy());
		await runHelper(deps);
		answers.set("systemctl reload", { code: 1, stderr: "not running" });
		writeRequest(
			policy({ version: 4, names: ["github.com", "npmjs.org", "x.org"] }),
			"r2",
		);
		expect(await runHelper(deps)).toBe(1);
		answers.clear();
		calls = [];
		writeRequest(policy({ version: 5 }), "r3");
		await runHelper(deps);
		expect(loads()[0]).toMatch(/flush set inet portikus_egress learned_v4/);
	});

	test("an nft failure stops before dnsmasq and Squid and keeps the last applied policy", async () => {
		writeRequest(policy());
		await runHelper(deps);
		const before = read("applied.json");
		calls = [];
		answers.set("nft -f", { code: 1, stderr: "Error: syntax error" });
		writeRequest(policy({ version: 4 }), "r2");
		expect(await runHelper(deps)).toBe(1);
		expect(systemctls()).toEqual([]);
		expect(read("applied.json")).toBe(before);
		expect(status()).toMatchObject({ requestId: "r2", ok: false });
		expect(status().error).toMatch(/nft refused the table: Error: syntax error/);
	});

	test("a dnsmasq restart failure stops before Squid and is reported", async () => {
		answers.set("systemctl restart", { code: 1, stderr: "failed" });
		writeRequest(policy());
		expect(await runHelper(deps)).toBe(1);
		expect(systemctls()).toEqual(["restart portikus-egress-dns.service"]);
		expect(read("applied.json")).toBeNull();
		expect(status()).toMatchObject({ requestId: "req-1", ok: false });
	});

	test("no request, table loaded, no applied.json: the loaded table is left alone", async () => {
		writeFileSync(deps.ghcrEnabledPath, "on\n");
		expect(await runHelper(deps)).toBe(0);
		expect(loads()).toEqual([]);
		expect(systemctls()).toEqual([]);
		expect(read("status.json")).toBeNull();
	});

	test("a site that never applied: boot marks the default table, and a later switch re-renders it", async () => {
		tableLoadedNow = false;
		expect(await runHelper(deps)).toBe(0);
		expect(read("default-open")).toBe("");
		expect(loads()[0]).not.toMatch(/redirect to :5001/);
		calls = [];
		writeFileSync(deps.ghcrEnabledPath, "on\n");
		expect(await runHelper(deps)).toBe(0);
		expect(loads()).toHaveLength(1);
		expect(loads()[0]).toMatch(/tcp dport 443 redirect to :5001/);
		expect(loads()[0]).not.toMatch(/forward .*drop/);
		expect(read("applied.json")).toBeNull();
	});

	test("the cache-off marker drops the ghcr redirect even with the switch on", async () => {
		writeFileSync(deps.ghcrEnabledPath, "on\n");
		writeFileSync(deps.cacheOffPath, "off\n");
		writeRequest(policy());
		expect(await runHelper(deps)).toBe(0);
		expect(loads()).toHaveLength(1);
		expect(loads()[0]).not.toMatch(/redirect to :5001/);
	});

	test("a real policy apply removes the default-open marker", async () => {
		tableLoadedNow = false;
		expect(await runHelper(deps)).toBe(0);
		expect(read("default-open")).toBe("");
		writeRequest(policy());
		expect(await runHelper(deps)).toBe(0);
		expect(read("default-open")).toBeNull();
		// Losing applied.json now leaves the restrictive table alone.
		rmSync(state("applied.json"));
		calls = [];
		expect(await runHelper(deps)).toBe(0);
		expect(loads()).toEqual([]);
	});

	test("no request after a policy applied: its table again, names kept, ghcr redirect gone when off", async () => {
		writeFileSync(deps.ghcrEnabledPath, "on\n");
		writeRequest(policy());
		expect(await runHelper(deps)).toBe(0);
		expect(loads()[0]).toMatch(/redirect to :5001/);
		calls = [];
		writeFileSync(deps.ghcrEnabledPath, "off\n");
		expect(await runHelper(deps)).toBe(0);
		expect(loads()).toHaveLength(1);
		expect(loads()[0]).toMatch(/forward iifname "portikus-ws" drop/);
		expect(loads()[0]).not.toMatch(/redirect to :5001/);
		expect(loads()[0]).not.toMatch(/flush set inet portikus_egress learned_v4/);
		expect(read("applied.json")).toMatch(/"version":3/);
	});

	// Setup starts the helper with no request after it rewrites egress.env.
	test("no request after egress.env changed: dnsmasq gets the new upstream and restarts", async () => {
		writeRequest(policy());
		expect(await runHelper(deps)).toBe(0);
		calls = [];
		seenAtCall = [];
		writeFileSync(deps.envPath, ENV_TEXT.replace("=127.0.0.53", "=192.0.2.53"));
		expect(await runHelper(deps)).toBe(0);
		expect(loads()).toHaveLength(1);
		expect(systemctls()).toEqual(["restart portikus-egress-dns.service"]);
		expect(seenAtCall[0]?.dnsmasq).toContain("server=/github.com/192.0.2.53");
		expect(read("applied.json")).toMatch(/"version":3/);
	});

	test("no request with egress.env unchanged: our dnsmasq is not restarted", async () => {
		writeRequest(policy());
		expect(await runHelper(deps)).toBe(0);
		calls = [];
		expect(await runHelper(deps)).toBe(0);
		expect(loads()).toHaveLength(1);
		expect(systemctls()).toEqual([]);
	});
});

describe("the helper refuses a bad request and changes nothing", () => {
	const cases: Array<[string, () => void]> = [
		["text that is not JSON", () => writeFileSync(deps.requestPath, "{nope")],
		["an array", () => writeFileSync(deps.requestPath, "[]")],
		[
			"a missing request id",
			() => writeFileSync(deps.requestPath, JSON.stringify(policy())),
		],
		["a request id with a slash", () => writeRequest(policy(), "../x")],
		["an unknown key", () => writeRequest({ ...policy(), extra: 1 })],
		[
			"a name with a newline",
			() => writeRequest(policy({ names: ["a.com\nserver=/#/8.8.8.8"] })),
		],
		["a name with a slash", () => writeRequest(policy({ names: ["a.com/8.8.8.8"] }))],
		["a name with a space", () => writeRequest(policy({ names: ["a .com"] }))],
		["a wildcard", () => writeRequest(policy({ names: ["*.a.com"] }))],
		["an address as a name", () => writeRequest(policy({ names: ["1.2.3.4"] }))],
		["a duplicate name", () => writeRequest(policy({ names: ["a.com", "a.com"] }))],
		[
			"a range in a built-in denied range",
			() => writeRequest(policy({ ranges: ["10.1.0.0/16"] })),
		],
		[
			"a range in a configured denied range",
			() => writeRequest(policy({ ranges: ["198.18.0.0/24"] })),
		],
		[
			"a range with host bits",
			() => writeRequest(policy({ ranges: ["203.0.113.1/24"] })),
		],
		[
			"a range with a brace",
			() => writeRequest(policy({ ranges: ["203.0.113.0/24 }"] })),
		],
		["port 0", () => writeRequest(policy({ ports: [0] }))],
		["a string port", () => writeRequest({ ...policy(), ports: ["443"] })],
		["an unknown mode", () => writeRequest({ ...policy(), mode: "closed" })],
		[
			"an oversized file",
			() => writeFileSync(deps.requestPath, " ".repeat(MAX_REQUEST_BYTES + 1)),
		],
		[
			"a symbolic link",
			() => {
				writeFileSync(join(dir, "secret"), "root:x:0:0\n");
				symlinkSync(join(dir, "secret"), deps.requestPath);
			},
		],
	];

	test.each(cases)("%s", async (_what, plant) => {
		plant();
		expect(await runHelper(deps)).toBe(1);
		expect(loads()).toEqual([]);
		expect(systemctls()).toEqual([]);
		expect(read("applied.json")).toBeNull();
		expect(read("dnsmasq.conf")).toBeNull();
		expect(status().ok).toBe(false);
		expect(status().error).toMatch(/^request refused: /);
		// Nothing of what the file held is echoed back.
		expect(read("status.json")).not.toMatch(/root:x|8\.8\.8\.8|nope/);
		expect(existsSync(deps.requestPath)).toBe(false);
	});

	test("a refusal answers the request by its id when the id is well formed", async () => {
		writeRequest(policy({ names: ["bad name"] }), "req-9");
		await runHelper(deps);
		expect(status().requestId).toBe("req-9");
	});
});

describe("a leftover request.processing", () => {
	test("a leftover directory is removed so the helper cannot wedge", async () => {
		mkdirSync(state("request.processing"), { recursive: true });
		writeFileSync(join(state("request.processing"), "junk"), "x");
		writeRequest(policy());
		expect(await runHelper(deps)).toBe(0);
		expect(status()).toMatchObject({ requestId: "req-1", ok: true });
		expect(existsSync(state("request.processing"))).toBe(false);
	});

	test("a leftover file is replaced by the new request", async () => {
		mkdirSync(deps.stateDir, { recursive: true });
		writeFileSync(state("request.processing"), "stale");
		writeRequest(policy());
		expect(await runHelper(deps)).toBe(0);
		expect(status()).toMatchObject({ requestId: "req-1", ok: true });
	});
});

describe("the configuration file", () => {
	test("a bad egress.env refuses the request and touches nothing", async () => {
		writeFileSync(deps.envPath, `${ENV_TEXT}EGRESS_EXTRA=1\n`);
		writeRequest(policy());
		expect(await runHelper(deps)).toBe(1);
		expect(calls).toEqual([]);
		expect(status()).toMatchObject({
			ok: false,
			error: "egress.env has an unknown key",
		});
		expect(existsSync(deps.requestPath)).toBe(false);
	});

	test("egress.env not owned by root is refused", async () => {
		// The test runs as an ordinary user, so the real ownership check fails.
		writeRequest(policy());
		expect(await runHelper({ ...deps, allowAnyOwner: false })).toBe(1);
		expect(calls).toEqual([]);
		expect(status().error).toMatch(/owned by root/);
	});

	test("a symbolic link as egress.env is refused", async () => {
		symlinkSync(deps.envPath, join(dir, "link.env"));
		expect(await runHelper({ ...deps, envPath: join(dir, "link.env") })).toBe(1);
		expect(status().error).toMatch(/not a regular file/);
	});
});

describe("at boot, when the table is missing", () => {
	async function applyOnce(p: EgressApplyPolicy): Promise<void> {
		writeRequest(p);
		await runHelper(deps);
		calls = [];
		seenAtCall = [];
		tableLoadedNow = false;
	}

	test("the last applied allow-list is loaded and our dnsmasq is queued, not waited for", async () => {
		await applyOnce(policy());
		expect(await runHelper(deps)).toBe(0);
		expect(loads()).toHaveLength(1);
		expect(loads()[0]).toMatch(
			/add rule inet portikus_egress forward iifname "portikus-ws" drop/,
		);
		expect(loads()[0]).toMatch(/redirect to :5300/);
		expect(systemctls()).toEqual(["restart --no-block portikus-egress-dns.service"]);
	});

	test("a failed allow-list load falls back to dropping all forwarded traffic", async () => {
		await applyOnce(policy());
		let n = 0;
		deps.run = async (file, args, input) => {
			calls.push({ file, args, input });
			if (args[0] === "list") return { code: 1, stderr: "" };
			n += 1;
			return n === 1
				? { code: 1, stderr: "Error: no such device" }
				: { code: 0, stderr: "" };
		};
		expect(await runHelper(deps)).toBe(1);
		const [first, second] = loads();
		expect(first).toMatch(/redirect to :5300/);
		expect(second?.split("\n").filter((l) => l.startsWith("add rule"))).toEqual([
			'add rule inet portikus_egress input iifname "portikus-ws" tcp dport { 5000, 5001 } reject with tcp reset',
			'add rule inet portikus_egress forward iifname "portikus-ws" drop',
		]);
		expect(status().error).toMatch(/workspace forwarding is dropped/);
	});

	test("an unreadable applied.json falls back to drop-all", async () => {
		await applyOnce(policy());
		writeFileSync(state("applied.json"), "{broken");
		expect(await runHelper(deps)).toBe(1);
		expect(loads()).toHaveLength(1);
		expect(
			loads()[0]
				?.split("\n")
				.filter((l) => l.startsWith("add rule")),
		).toEqual([
			'add rule inet portikus_egress input iifname "portikus-ws" tcp dport { 5000, 5001 } reject with tcp reset',
			'add rule inet portikus_egress forward iifname "portikus-ws" drop',
		]);
	});

	test("the last applied open mode loads empty chains and starts no dnsmasq", async () => {
		await applyOnce(policy({ mode: "open" }));
		expect(await runHelper(deps)).toBe(0);
		expect(loads()[0]).not.toMatch(/add rule/);
		expect(systemctls()).toEqual([]);
	});

	test("a failed load after open mode with blocked sites also drops, failing closed", async () => {
		await applyOnce(policy({ mode: "open", names: [], blocked: ["games.com"] }));
		deps.run = async (file, args, input) => {
			calls.push({ file, args, input });
			if (args[0] === "list") return { code: 1, stderr: "" };
			const first = loads().length === 1;
			return first ? { code: 1, stderr: "Error" } : { code: 0, stderr: "" };
		};
		expect(await runHelper(deps)).toBe(1);
		expect(loads()[1]).toMatch(/forward iifname "portikus-ws" drop/);
	});

	test("an applied.json from before blocked sites still loads as open mode", async () => {
		await applyOnce(policy({ mode: "open", names: [] }));
		const old = JSON.parse(read("applied.json") ?? "");
		delete old.policy.blocked;
		writeFileSync(state("applied.json"), JSON.stringify(old));
		expect(await runHelper(deps)).toBe(0);
		expect(loads()[0]).not.toMatch(/add rule/);
		expect(read("blocked.txt")).toBe("");
	});

	test("a site that never applied loads the default open table at boot", async () => {
		tableLoadedNow = false;
		expect(await runHelper(deps)).toBe(0);
		expect(loads()).toHaveLength(1);
		expect(loads()[0]).not.toMatch(/forward .*drop/);
		expect(read("applied.json")).toBeNull();
	});

	test("an unusable egress.env after an allow-list drops forwarding on the recorded bridge", async () => {
		await applyOnce(policy());
		writeFileSync(deps.envPath, "garbage\n");
		expect(await runHelper(deps)).toBe(1);
		expect(loads()).toHaveLength(1);
		expect(
			loads()[0]
				?.split("\n")
				.filter((l) => l.startsWith("add rule")),
		).toEqual([
			'add rule inet portikus_egress input iifname "portikus-ws" tcp dport { 5000, 5001 } reject with tcp reset',
			'add rule inet portikus_egress forward iifname "portikus-ws" drop',
		]);
		expect(status().error).toMatch(/workspace forwarding is dropped/);
	});

	test("an unusable egress.env after open mode loads nothing", async () => {
		await applyOnce(policy({ mode: "open" }));
		writeFileSync(deps.envPath, "garbage\n");
		expect(await runHelper(deps)).toBe(1);
		expect(loads()).toEqual([]);
	});

	test("an unusable egress.env on a site that never applied loads nothing", async () => {
		tableLoadedNow = false;
		writeFileSync(deps.envPath, "garbage\n");
		expect(await runHelper(deps)).toBe(1);
		expect(loads()).toEqual([]);
	});

	test("an unusable egress.env with the table still loaded changes nothing", async () => {
		await applyOnce(policy());
		tableLoadedNow = true;
		writeFileSync(deps.envPath, "garbage\n");
		expect(await runHelper(deps)).toBe(1);
		expect(loads()).toEqual([]);
	});

	const droppedRules = () =>
		loads()[0]
			?.split("\n")
			.filter((l) => l.startsWith("add rule"));

	test("a recorded bridge that fails the bridge pattern is not used; the default bridge is dropped", async () => {
		await applyOnce(policy());
		const applied = JSON.parse(read("applied.json") ?? "");
		writeFileSync(
			state("applied.json"),
			JSON.stringify({ ...applied, bridge: 'ws" accept' }),
		);
		writeFileSync(deps.envPath, "garbage\n");
		expect(await runHelper(deps)).toBe(1);
		expect(loads()).toHaveLength(1);
		expect(droppedRules()).toEqual([
			'add rule inet portikus_egress input iifname "portikus-ws" tcp dport { 5000, 5001 } reject with tcp reset',
			'add rule inet portikus_egress forward iifname "portikus-ws" drop',
		]);
	});

	test("an unusable egress.env after an allow-list with no recorded bridge drops the default bridge", async () => {
		await applyOnce(policy());
		const { bridge: _b, ...applied } = JSON.parse(read("applied.json") ?? "");
		writeFileSync(state("applied.json"), JSON.stringify(applied));
		writeFileSync(deps.envPath, "garbage\n");
		expect(await runHelper(deps)).toBe(1);
		expect(droppedRules()).toEqual([
			'add rule inet portikus_egress input iifname "portikus-ws" tcp dport { 5000, 5001 } reject with tcp reset',
			'add rule inet portikus_egress forward iifname "portikus-ws" drop',
		]);
		expect(status().error).toMatch(/workspace forwarding is dropped/);
	});

	test("an unusable egress.env with a corrupt applied.json fails closed on the default bridge", async () => {
		await applyOnce(policy({ mode: "open" }));
		writeFileSync(state("applied.json"), "{not json");
		writeFileSync(deps.envPath, "garbage\n");
		expect(await runHelper(deps)).toBe(1);
		expect(droppedRules()).toEqual([
			'add rule inet portikus_egress input iifname "portikus-ws" tcp dport { 5000, 5001 } reject with tcp reset',
			'add rule inet portikus_egress forward iifname "portikus-ws" drop',
		]);
		expect(status().error).toMatch(/workspace forwarding is dropped/);
	});

	test("a pending request is applied after the restore", async () => {
		await applyOnce(policy());
		writeRequest(policy({ version: 4, mode: "open" }), "boot-req");
		expect(await runHelper(deps)).toBe(0);
		expect(loads()).toHaveLength(2);
		expect(status()).toMatchObject({ requestId: "boot-req", ok: true });
	});

	// Our dnsmasq starts after Incus, which waits for this run: a blocking
	// call would hang the boot until the helper's start timeout.
	test("a pending request at boot only queues its service changes", async () => {
		await applyOnce(policy());
		writeRequest(policy({ version: 4, names: ["github.com"] }), "boot-req");
		expect(await runHelper(deps)).toBe(0);
		expect(systemctls()).toEqual([
			"restart --no-block portikus-egress-dns.service",
			"restart --no-block portikus-egress-dns.service",
			"reload --no-block portikus-workspace-proxy.service",
		]);
	});

	test("a pending switch to open at boot queues the stop too", async () => {
		await applyOnce(policy());
		writeRequest(policy({ version: 4, mode: "open" }), "boot-req");
		expect(await runHelper(deps)).toBe(0);
		expect(systemctls()).toEqual([
			"restart --no-block portikus-egress-dns.service",
			"stop --no-block portikus-egress-dns.service",
			"reload --no-block portikus-workspace-proxy.service",
		]);
	});

	test("a failed restore still takes the pending request and answers it", async () => {
		await applyOnce(policy({ mode: "open" }));
		answers.set("nft -f", { code: 1, stderr: "Error: no such file" });
		writeRequest(policy({ version: 4, mode: "open" }), "boot-req");
		expect(await runHelper(deps)).toBe(1);
		// Left in place, the request would make the path unit start the helper again at once.
		expect(existsSync(deps.requestPath)).toBe(false);
		expect(status()).toMatchObject({ requestId: "boot-req", ok: false });
		expect(status().error).toMatch(/nft refused the table/);
	});
});

describe("once the table is loaded", () => {
	test("service changes wait for systemd", async () => {
		writeRequest(policy());
		await runHelper(deps);
		expect(systemctls().every((c) => !c.includes("--no-block"))).toBe(true);
	});
});

describe("the request size cap", () => {
	test("a file that grows past the cap after its size was checked is refused before any policy command", async () => {
		const body = JSON.stringify({ requestId: "big", ...policy() });
		writeFileSync(deps.requestPath, `${body}${" ".repeat(MAX_REQUEST_BYTES)}`);
		fsHooks.reportedSize = body.length;
		expect(await runHelper(deps)).toBe(1);
		expect(loads()).toEqual([]);
		expect(systemctls()).toEqual([]);
		expect(read("applied.json")).toBeNull();
		expect(status()).toMatchObject({ ok: false, error: "request refused: too large" });
	});

	test("a request of exactly the cap is read whole", async () => {
		const body = JSON.stringify({ requestId: "full", ...policy() });
		writeFileSync(deps.requestPath, body.padEnd(MAX_REQUEST_BYTES, " "));
		expect(await runHelper(deps)).toBe(0);
		expect(status()).toMatchObject({ requestId: "full", ok: true });
	});
});

const MARKED = ["-D", "-s", "10.200.0.0/24", "-m", "0x00200000/0x00200000"];
/** The subnet's web connections, forgotten when the old table may have let them past Squid. */
const WEB = [
	["-D", "-s", "10.200.0.0/24", "-p", "tcp", "--dport", "80"],
	["-D", "-s", "10.200.0.0/24", "-p", "tcp", "--dport", "443"],
];
const conntracks = () =>
	calls.filter((c) => c.file === "/usr/sbin/conntrack").map((c) => c.args);
const addRules = (script: string | undefined) =>
	(script ?? "").split("\n").filter((l) => l.startsWith("add rule"));
const DROP_ALL_RULES = [
	'add rule inet portikus_egress input iifname "portikus-ws" tcp dport { 5000, 5001 } reject with tcp reset',
	'add rule inet portikus_egress forward iifname "portikus-ws" drop',
];

describe("a step that fails after the new table loaded", () => {
	// A looser policy than the one applied: a name added, so its failure must not leave x.org reachable.
	const looser = () =>
		policy({
			version: 4,
			names: ["github.com", "npmjs.org", "x.org"],
			ports: [80, 443],
		});

	async function applyAllowList(): Promise<string | null> {
		writeRequest(policy());
		expect(await runHelper(deps)).toBe(0);
		calls = [];
		return read("applied.json");
	}

	test.each([
		["our dnsmasq's restart", "systemctl restart"],
		["Squid's reload", "systemctl reload"],
		["the conntrack update", "conntrack -D"],
	])(
		"a failed %s drops all, then restores the previous policy whole",
		async (_what, key) => {
			const before = await applyAllowList();
			once.set(key, { code: 2, stderr: "boom" });
			writeRequest(looser(), "r2");
			expect(await runHelper(deps)).toBe(1);

			const [failed, dropped, restored, ...rest] = loads();
			expect(failed).toContain("ports { 80, 443 }");
			expect(addRules(dropped)).toEqual(DROP_ALL_RULES);
			expect(restored).toContain("ports { 22, 80, 443 }");
			expect(restored).toMatch(/flush set inet portikus_egress learned_v4/);
			expect(rest).toEqual([]);
			// The previous policy's services are back before its table opens anything.
			const afterDrop = calls
				.slice(calls.findIndex((c) => c.input === dropped) + 1)
				.map((c) => `${c.file.split("/").pop()} ${c.args[0]}`);
			expect(afterDrop).toEqual([
				"systemctl restart",
				"systemctl reload",
				"nft -f",
				"conntrack -D",
			]);
			expect(read("names.txt")).toBe(".github.com\n.npmjs.org\n");
			expect(read("dnsmasq.conf")).not.toContain("x.org");
			expect(read("applied.json")).toBe(before);
			expect(read("applying")).toBeNull();
			expect(status()).toMatchObject({ requestId: "r2", version: 4, ok: false });
			expect(status().error).toMatch(/boom; the previous policy is back in force$/);
		},
	);

	test("when the previous policy cannot be restored either, drop-all stays and the guard is told", async () => {
		const before = await applyAllowList();
		answers.set("systemctl reload", { code: 1, stderr: "bad config" });
		writeRequest(looser(), "r2");
		expect(await runHelper(deps)).toBe(1);
		expect(addRules(loads().at(-1))).toEqual(DROP_ALL_RULES);
		expect(loads()).toHaveLength(2);
		expect(read("applied.json")).toBe(before);
		expect(read("applying")).not.toBeNull();
		expect(status().error).toMatch(
			/bad config; workspace forwarding is dropped until a policy applies$/,
		);
	});

	test("a failure after the previous table is back loads drop-all again", async () => {
		await applyAllowList();
		answers.set("conntrack -D", { code: 2, stderr: "Operation not permitted" });
		writeRequest(looser(), "r2");
		expect(await runHelper(deps)).toBe(1);
		expect(loads()).toHaveLength(4);
		expect(addRules(loads()[3])).toEqual(DROP_ALL_RULES);
		expect(read("applying")).not.toBeNull();
	});

	test("when drop-all will not load either, the marker stays for the guard and both errors are reported", async () => {
		await applyAllowList();
		once.set("systemctl reload", { code: 1, stderr: "bad config" });
		let n = 0;
		const run = deps.run;
		deps.run = async (file, args, input) => {
			if (args[0] === "-f" && ++n === 2) {
				calls.push({ file, args, input });
				return { code: 1, stderr: "Error: out of memory" };
			}
			return run(file, args, input);
		};
		writeRequest(looser(), "r2");
		expect(await runHelper(deps)).toBe(1);
		expect(read("applying")).not.toBeNull();
		expect(status().error).toMatch(
			/^systemctl reload .*bad config; rolling back failed too \(nft refused the table: Error: out of memory\); the guard drops workspace forwarding$/,
		);
	});

	test("with no applied.json and no default-open marker there is nothing to restore: drop-all", async () => {
		once.set("systemctl reload", { code: 1, stderr: "bad config" });
		writeRequest(policy());
		expect(await runHelper(deps)).toBe(1);
		expect(loads()).toHaveLength(2);
		expect(addRules(loads()[1])).toEqual(DROP_ALL_RULES);
		expect(systemctls()).toEqual([
			"restart portikus-egress-dns.service",
			"reload portikus-workspace-proxy.service",
		]);
		expect(read("applying")).not.toBeNull();
	});

	test("an unreadable applied.json is not restored: drop-all", async () => {
		await applyAllowList();
		writeFileSync(state("applied.json"), "{broken");
		once.set("systemctl reload", { code: 1, stderr: "bad config" });
		writeRequest(looser(), "r2");
		expect(await runHelper(deps)).toBe(1);
		expect(addRules(loads().at(-1))).toEqual(DROP_ALL_RULES);
		expect(read("applying")).not.toBeNull();
	});

	test("a site that never applied gets the default open table back", async () => {
		tableLoadedNow = false;
		expect(await runHelper(deps)).toBe(0);
		calls = [];
		once.set("systemctl reload", { code: 1, stderr: "bad config" });
		writeRequest(policy());
		expect(await runHelper(deps)).toBe(1);
		expect(addRules(loads()[1])).toEqual(DROP_ALL_RULES);
		expect(addRules(loads()[2])).toEqual([]);
		expect(read("default-open")).toBe("");
		expect(read("applied.json")).toBeNull();
		expect(read("applying")).toBeNull();
		expect(status().error).toMatch(/the previous policy is back in force$/);
	});

	test("a table nft refuses changes nothing, so nothing is rolled back", async () => {
		await applyAllowList();
		answers.set("nft -f", { code: 1, stderr: "Error: syntax error" });
		writeRequest(looser(), "r2");
		expect(await runHelper(deps)).toBe(1);
		expect(loads()).toHaveLength(1);
		expect(read("applying")).toBeNull();
	});
});

describe("the in-progress marker the guard reads", () => {
	test("exists while the new table loads and the services follow it, and is gone once applied", async () => {
		const seen: boolean[] = [];
		const run = deps.run;
		deps.run = async (file, args, input) => {
			if (args[0] === "-f" || file.endsWith("systemctl"))
				seen.push(existsSync(state("applying")));
			return run(file, args, input);
		};
		writeRequest(policy());
		expect(await runHelper(deps)).toBe(0);
		expect(seen).toEqual([true, true, true]);
		expect(read("applying")).toBeNull();
	});

	test("a marker left by a killed run: a run with no request drops all and leaves the marker", async () => {
		writeRequest(policy());
		expect(await runHelper(deps)).toBe(0);
		writeFileSync(state("applying"), "");
		calls = [];
		writeFileSync(deps.ghcrEnabledPath, "on\n");
		expect(await runHelper(deps)).toBe(0);
		// The table a killed apply left may be a half-applied allow-list.
		const dropped = loads();
		expect(dropped).toHaveLength(1);
		expect(addRules(dropped[0])).toEqual(DROP_ALL_RULES);
		// The marker stays, so the next real apply restores normally.
		expect(read("applying")).not.toBeNull();
	});

	test("a marker left by a killed run: a failed drop-all fails the run, and the guard still has the marker", async () => {
		writeRequest(policy());
		expect(await runHelper(deps)).toBe(0);
		writeFileSync(state("applying"), "");
		calls = [];
		answers.set("nft -f", { code: 1, stderr: "nft broke" });
		expect(await runHelper(deps)).toBe(1);
		expect(status().error).toMatch(/nft broke/);
		expect(read("applying")).not.toBeNull();
	});

	test("a marker left by a killed run: the next request flushes and forgets marked connections", async () => {
		writeRequest(policy());
		expect(await runHelper(deps)).toBe(0);
		writeFileSync(state("applying"), "");
		calls = [];
		writeRequest(policy({ version: 4 }), "r2");
		expect(await runHelper(deps)).toBe(0);
		expect(loads()[0]).toMatch(/flush set inet portikus_egress learned_v4/);
		expect(conntracks()).toEqual([...WEB, MARKED]);
		expect(read("applying")).toBeNull();
	});

	test("a restore at boot brings the applied policy's table and files back together, and clears it", async () => {
		writeRequest(policy());
		expect(await runHelper(deps)).toBe(0);
		writeFileSync(state("applying"), "");
		tableLoadedNow = false;
		expect(await runHelper(deps)).toBe(0);
		expect(read("applying")).toBeNull();
	});
});

describe("a tighter allow-list forgets the connections it accepted by mark", () => {
	async function start(p: EgressApplyPolicy): Promise<void> {
		writeRequest(p);
		expect(await runHelper(deps)).toBe(0);
		calls = [];
	}
	async function change(p: EgressApplyPolicy): Promise<void> {
		writeRequest(p, "r2");
		expect(await runHelper(deps)).toBe(0);
	}

	test("removing a port", async () => {
		await start(policy());
		await change(policy({ version: 4, ports: [80, 443] }));
		expect(conntracks()).toEqual([MARKED]);
	});

	test("removing a name", async () => {
		await start(policy());
		await change(policy({ version: 4, names: ["github.com"] }));
		expect(conntracks()).toEqual([MARKED]);
	});

	test("switching from open mode, where a mark from an earlier allow-list may survive", async () => {
		await start(policy({ mode: "open", names: [] }));
		await change(policy({ version: 4 }));
		expect(conntracks()).toEqual([...WEB, MARKED]);
	});

	test("after a failed request, whatever the next one changes", async () => {
		await start(policy());
		answers.set("nft -f", { code: 1, stderr: "Error" });
		writeRequest(policy({ version: 4 }), "r2");
		expect(await runHelper(deps)).toBe(1);
		answers.clear();
		calls = [];
		await change(policy({ version: 5 }));
		expect(conntracks()).toEqual([...WEB, MARKED]);
	});

	test("conntrack finding no marked connection is fine", async () => {
		await start(policy());
		answers.set("conntrack -D", {
			code: 1,
			stderr: "conntrack v1.4.8 (conntrack-tools): 0 flow entries have been deleted.",
		});
		await change(policy({ version: 4, ports: [443] }));
		expect(status().ok).toBe(true);
	});

	test.each([
		["adding a name", { names: ["github.com", "npmjs.org", "x.org"] }],
		["adding a port", { ports: [22, 80, 443, 8080] }],
		// A range's accept sets no mark, so the forward chain checks it on every packet.
		["removing a range", { ranges: [] }],
		["changing nothing", {}],
	])("not %s", async (_what, over) => {
		await start(policy());
		await change(policy({ version: 4, ...over }));
		expect(conntracks()).toEqual([]);
	});

	test("not when leaving the allow-list for open mode", async () => {
		await start(policy());
		await change(policy({ version: 4, mode: "open", names: [] }));
		expect(conntracks()).toEqual([]);
	});
});

describe("web connections Squid already carries finish when the policy tightens (SPEC.md 23.6)", () => {
	const blocks = (over: Partial<EgressApplyPolicy> = {}) =>
		policy({ mode: "open", names: [], blocked: ["games.com"], ...over });
	async function from(p: EgressApplyPolicy): Promise<void> {
		writeRequest(p);
		expect(await runHelper(deps)).toBe(0);
		calls = [];
	}
	async function to(p: EgressApplyPolicy): Promise<void> {
		writeRequest(p, "r2");
		expect(await runHelper(deps)).toBe(0);
	}

	test("blocked sites to allow-list: proxied web flows are kept, marked direct flows still cut", async () => {
		await from(blocks());
		await to(policy({ version: 4 }));
		expect(conntracks()).toEqual([MARKED]);
	});

	test("a longer blocked list keeps proxied web flows", async () => {
		await from(blocks());
		await to(blocks({ version: 4, blocked: ["games.com", "video.com"] }));
		expect(conntracks()).toEqual([]);
	});

	test("blocked sites to plain open mode keeps proxied web flows", async () => {
		await from(blocks());
		await to(policy({ version: 4, mode: "open", names: [], blocked: [] }));
		expect(conntracks()).toEqual([]);
	});

	test("plain open mode to allow-list cuts the direct web flows", async () => {
		await from(policy({ mode: "open", names: [] }));
		await to(policy({ version: 4 }));
		expect(conntracks()).toEqual([...WEB, MARKED]);
	});

	test("plain open mode to blocked sites cuts the direct web flows", async () => {
		await from(policy({ mode: "open", names: [] }));
		await to(blocks({ version: 4 }));
		expect(conntracks()).toEqual(WEB);
	});

	test("after a failed request the old table is not known, so direct web flows are cut", async () => {
		await from(blocks());
		answers.set("nft -f", { code: 1, stderr: "Error" });
		writeRequest(blocks({ version: 4, blocked: ["a.com"] }), "rf");
		expect(await runHelper(deps)).toBe(1);
		answers.clear();
		calls = [];
		await to(blocks({ version: 5, blocked: ["b.com"] }));
		expect(conntracks()).toEqual(WEB);
	});
});

describe("the command runner", () => {
	// At boot `nft list table` exits at once when the table is missing; a
	// write to its closed input must not crash the helper and leave
	// workspaces open.
	test("survives a command that exits before reading its input", async () => {
		const r = await defaultRunner()("/bin/false", [], "x".repeat(1 << 20));
		expect(r.code).not.toBe(0);
	});
});
