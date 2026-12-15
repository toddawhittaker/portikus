import { mkdtempSync, writeFileSync } from "node:fs";
import { request as httpRequest } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { CookieJar, loginAs } from "@portikus/auth/testing";
import { LogCounts, LogPage } from "@portikus/contracts";
import { dbTest } from "@portikus/db/testing";
import { beforeEach, expect } from "vitest";
import { buildTestServer, useApiWorld } from "../testing/test-support.js";

// The e2e fake reads FAKE_JOURNAL_FILE as the API's journal. journalctl gets
// only PATH and LANG, so a wrapper names the file and the node binary.
const dir = mkdtempSync(join(tmpdir(), "portikus-logs-"));
const journalFile = join(dir, "journal.log");
const FAKE = join(dir, "journalctl");
writeFileSync(
	FAKE,
	`#!/bin/sh\nFAKE_JOURNAL_FILE='${journalFile}' exec '${process.execPath}' '${fileURLToPath(
		new URL("../../../../e2e/fake-journalctl.mjs", import.meta.url),
	)}' "$@"\n`,
	{ mode: 0o755 },
);

let carol: CookieJar;

const world = useApiWorld({ config: { JOURNALCTL_PATH: FAKE } });

beforeEach(async () => {
	writeFileSync(journalFile, "");
	carol = new CookieJar();
	await loginAs(world.app, "carol", carol);
});

function journal(lines: Record<string, unknown>[]): void {
	const at = Date.now() - 60_000;
	writeFileSync(
		journalFile,
		lines
			.map((fields, i) =>
				typeof fields.raw === "string"
					? fields.raw
					: JSON.stringify({
							level: "warn",
							service: "api",
							time: new Date(at + i * 1000).toISOString(),
							...fields,
						}),
			)
			.map((line) => `${line}\n`)
			.join(""),
	);
}

function get(url: string, jar: CookieJar | null = carol) {
	return world.app.inject({
		method: "GET",
		url,
		headers: jar ? { cookie: jar.cookieHeader() } : {},
	});
}

dbTest("only an administrator may read the logs or their counts", async () => {
	const alice = new CookieJar();
	await loginAs(world.app, "alice", alice);
	for (const url of ["/admin/logs", "/admin/logs/counts?range=1h"]) {
		expect((await get(url, null)).statusCode, url).toBe(401);
		expect((await get(url, alice)).statusCode, url).toBe(403);
		expect((await get(url)).statusCode, url).toBe(200);
	}
});

dbTest("lines come newest first, redacted, with the user's name", async () => {
	const carolId = (
		await world.db
			.selectFrom("users")
			.select("id")
			.where("oidc_subject", "=", "carol")
			.executeTakeFirstOrThrow()
	).id;
	journal([
		{ msg: "older", code: "TERMINAL_LIMIT", userId: carolId, token: "secret-token" },
		{ raw: "Started Portikus API." },
		{ level: "debug", msg: "debug" },
		{ level: "error", msg: "newer", req: { headers: { cookie: "sid=abc" } } },
	]);
	const defaults = LogPage.parse((await get("/admin/logs")).json());
	// Error and warn by default; journalctl's --grep drops the rest.
	expect(defaults.lines.map((line) => line.line.msg)).toEqual(["newer", "older"]);
	const res = await get("/admin/logs?level=error,warn,info,debug");
	expect(res.statusCode).toBe(200);
	expect(res.headers["cache-control"]).toBe("no-store");
	const page = LogPage.parse(res.json());
	expect(page.lines.map((line) => line.line.msg)).toEqual(["newer", "debug", "older"]);
	expect(page.lines[2]?.userName).toBe("Carol Admin");
	expect(page.skippedLines).toBe(1);
	expect(page.nextCursor).toBeNull();
	expect(res.body).not.toContain("secret-token");
	expect(res.body).not.toContain("sid=abc");
});

dbTest("an older page keeps the since and until window (issue #703)", async () => {
	const now = Date.now();
	const since = new Date(now - 3_600_000);
	// A millisecond part, so journalctl's whole-second --until lets a later line through.
	const until = new Date(Math.floor((now - 30_000) / 1000) * 1000 + 200);
	const base = now - 200_000;
	journal([
		...Array.from({ length: 5 }, (_, i) => ({
			msg: `old ${i}`,
			time: new Date(since.getTime() - 60_000 + i).toISOString(),
		})),
		...Array.from({ length: 120 }, (_, i) => ({
			msg: `line ${i}`,
			time: new Date(base + i * 1000).toISOString(),
		})),
		{ msg: "too late", time: new Date(until.getTime() + 300).toISOString() },
	]);
	const window = `since=${encodeURIComponent(since.toISOString())}&until=${encodeURIComponent(until.toISOString())}`;
	const first = LogPage.parse((await get(`/admin/logs?${window}`)).json());
	expect(first.lines).toHaveLength(100);
	expect(first.lines[0]?.line.msg).toBe("line 119");
	const res = await get(
		`/admin/logs?${window}&cursor=${encodeURIComponent(first.nextCursor ?? "")}`,
	);
	expect(res.statusCode).toBe(200);
	const next = LogPage.parse(res.json());
	expect(next.lines.map((line) => line.line.msg)).toEqual(
		Array.from({ length: 20 }, (_, i) => `line ${19 - i}`),
	);
	expect(next.nextCursor).toBeNull();
});

dbTest(
	"outbound-limit kernel lines show as network warnings naming the workspace",
	async () => {
		const carolId = (
			await world.db
				.selectFrom("users")
				.select("id")
				.where("oidc_subject", "=", "carol")
				.executeTakeFirstOrThrow()
		).id;
		const workspaceId = crypto.randomUUID();
		await world.db
			.insertInto("workspaces")
			.values({
				id: workspaceId,
				owner_user_id: carolId,
				label: `logs-${workspaceId.slice(0, 8)}`,
				state: "running",
				desired_state: "running",
				agent_address: "10.20.0.5",
			})
			.execute();
		const mac = "MAC=00:16:3e:aa:bb:cc:00:16:3e:dd:ee:ff:08:00";
		journal([
			{ msg: "api line" },
			{
				raw: `kernel:portikus-ws-mail-blocked: IN=incusbr0 OUT=eth0 ${mac} SRC=10.20.0.5 DST=203.0.113.9 PROTO=TCP SPT=41000 DPT=25`,
			},
			{ raw: "kernel:portikus-ws-conn-limit: IN=incusbr0 SRC=10.20.0.77 DPT=443" },
			{ raw: "kernel:usb 1-1: new high-speed USB device SRC=10.20.0.5" },
		]);
		const res = await get("/admin/logs");
		const page = LogPage.parse(res.json());
		expect(page.lines.map((l) => [l.service, l.line.msg])).toEqual([
			["network", "Workspace hit the new-connection limit"],
			["network", "Workspace outbound mail blocked"],
			["api", "api line"],
		]);
		const [unknown, mail] = page.lines;
		expect(unknown?.line.workspaceAddress).toBe("10.20.0.77");
		expect(unknown?.line.workspaceId).toBeUndefined();
		expect(mail?.line).toMatchObject({
			level: "warn",
			workspaceId,
			userId: carolId,
			destinationPort: 25,
		});
		expect(mail?.userName).toBe("Carol Admin");
		expect(res.body).not.toContain("00:16:3e");
		expect(res.body).not.toContain("203.0.113.9");
		expect(res.body).not.toContain("USB");

		const network = LogPage.parse((await get("/admin/logs?service=network")).json());
		expect(network.lines).toHaveLength(2);
		const mine = LogPage.parse(
			(await get(`/admin/logs?service=network&workspace=${workspaceId}`)).json(),
		);
		expect(mine.lines.map((l) => l.line.msg)).toEqual([
			"Workspace outbound mail blocked",
		]);
		const errors = LogPage.parse((await get("/admin/logs?level=error")).json());
		expect(errors.lines).toHaveLength(0);
	},
);

dbTest("filters by text and user, and pages by cursor", async () => {
	journal(Array.from({ length: 120 }, (_, i) => ({ msg: `line ${i}` })));
	const first = LogPage.parse((await get("/admin/logs")).json());
	expect(first.lines).toHaveLength(100);
	expect(first.lines[0]?.line.msg).toBe("line 119");
	const next = LogPage.parse(
		(
			await get(`/admin/logs?cursor=${encodeURIComponent(first.nextCursor ?? "")}`)
		).json(),
	);
	expect(next.lines.map((line) => line.line.msg)).toEqual(
		Array.from({ length: 20 }, (_, i) => `line ${19 - i}`),
	);
	const text = LogPage.parse((await get("/admin/logs?q=LINE%2011")).json());
	expect(text.lines.map((line) => line.line.msg)).toEqual([
		"line 119",
		"line 118",
		"line 117",
		"line 116",
		"line 115",
		"line 114",
		"line 113",
		"line 112",
		"line 111",
		"line 110",
		"line 11",
	]);
});

dbTest("a malformed cursor or unknown field is refused with 400", async () => {
	for (const query of [
		"?cursor=abc",
		"?cursor=--unit%3Dsshd.service",
		"?unit=sshd.service",
	]) {
		const res = await get(`/admin/logs${query}`);
		expect(res.statusCode, query).toBe(400);
		expect(res.json().code).toBe("VALIDATION_FAILED");
	}
	expect((await get("/admin/logs/counts?range=2h")).statusCode).toBe(400);
});

dbTest("a missing journalctl is 503 LOGS_UNAVAILABLE", async () => {
	const other = buildTestServer(world.db, world.mock.issuer);
	await other.ready();
	const jar = new CookieJar();
	await loginAs(other, "carol", jar);
	for (const url of ["/admin/logs", "/admin/logs/counts?range=1h"]) {
		const res = await other.inject({
			method: "GET",
			url,
			headers: { cookie: jar.cookieHeader() },
		});
		expect(res.statusCode, url).toBe(503);
		expect(res.json().code).toBe("LOGS_UNAVAILABLE");
	}
	await other.close();
});

dbTest("counts error and warn lines per bucket", async () => {
	journal([
		{ level: "error" },
		{ level: "fatal" },
		{ level: "warn" },
		{ level: "info" },
	]);
	const counts = LogCounts.parse((await get("/admin/logs/counts?range=7d")).json());
	expect(counts.bucketSeconds).toBe(3600);
	expect(counts.complete).toBe(true);
	const total = counts.buckets.reduce(
		(sum, bucket) => ({ e: sum.e + bucket.errors, w: sum.w + bucket.warnings }),
		{ e: 0, w: 0 },
	);
	expect(total).toEqual({ e: 2, w: 1 });
	expect(counts.oldestAt).not.toBeNull();
});

dbTest("a cancelled request frees its journal read at once", async () => {
	// journalctl hangs until the marker exists, like a long scan of a big journal.
	const marker = join(dir, "released");
	const slow = join(dir, "slow-journalctl");
	writeFileSync(slow, `#!/bin/sh\n[ -e '${marker}' ] && exit 0\nexec sleep 30\n`, {
		mode: 0o755,
	});
	const other = buildTestServer(world.db, world.mock.issuer, { JOURNALCTL_PATH: slow });
	await other.listen({ port: 0, host: "127.0.0.1" });
	try {
		const jar = new CookieJar();
		await loginAs(other, "carol", jar);
		const { port } = other.server.address() as AddressInfo;
		// Fill both read slots, then cancel both, as a browser reload does.
		const cancelled = ["/admin/logs", "/admin/logs/counts?range=1h"].map((path) => {
			const req = httpRequest({ port, path, headers: { cookie: jar.cookieHeader() } });
			req.on("error", () => {});
			req.end();
			return req;
		});
		await new Promise((resolve) => setTimeout(resolve, 500));
		for (const req of cancelled) req.destroy();
		await new Promise((resolve) => setTimeout(resolve, 200));
		writeFileSync(marker, "");
		const res = await other.inject({
			method: "GET",
			url: "/admin/logs",
			headers: { cookie: jar.cookieHeader() },
		});
		expect(res.statusCode).toBe(200);
	} finally {
		await other.close();
	}
});
