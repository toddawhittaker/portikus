import { mkdtempSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ELEVATED_SESSION_MAX_SECONDS } from "@portikus/auth";
import { CookieJar, csrfHeaders, loginAs } from "@portikus/auth/testing";
import {
	CloseCode,
	MAX_TERMINAL_SOCKETS_PER_USER,
	NOTIFY_FILE_OFF,
} from "@portikus/contracts";
import { dbTest, hasTestDb } from "@portikus/db/testing";
import type { FastifyInstance } from "fastify";
import { afterAll, afterEach, beforeAll, beforeEach, expect, test, vi } from "vitest";
import WebSocket from "ws";
import { HELPER_CLOSE_TIMEOUT_MS } from "../root-shell/pipe.js";
import { SHUTDOWN_GRACE_MS } from "../shutdown.js";
import { failAuditFor } from "../testing/fail-audit.js";
import {
	FAKE_ROOT_PROMPT,
	type FakeRootShell,
	startFakeRootShell,
} from "../testing/fake-root-shell.js";
import { localAdministrator, proveStepUp } from "../testing/step-up.js";
import { buildTestServer, PUBLIC_URL, useApiWorld } from "../testing/test-support.js";
import { terminalSockets } from "../workspaces/terminal-sockets.js";

/**
 * The root-shell routes (ADR 0051; SPEC.md §20.3, §24.11, §24.13): only an
 * administrator opens one, each open and close is audited, the optional
 * alert follows the settings file, and losing the administrator's session
 * ends the shell's whole sign-in session.
 */

const skip = !hasTestDb();
const ORIGIN = new URL(PUBLIC_URL).origin;

let fake: FakeRootShell;
let app: FastifyInstance;
let carol: CookieJar;
let carolId: string;
let notifyFile: string;

const world = useApiWorld({ server: false });

beforeAll(async () => {
	const dir = mkdtempSync(join(tmpdir(), "portikus-root-shell-route-"));
	fake = await startFakeRootShell(join(dir, "helper.sock"));
	notifyFile = join(dir, "notify.json");
});

afterAll(async () => {
	await fake.close();
});

async function start(overrides: Record<string, string> = {}): Promise<void> {
	app = buildTestServer(world.db, world.mock.issuer, {
		ROOT_SHELL_SOCKET: fake.socketPath,
		NOTIFY_FILE: notifyFile,
		...overrides,
	});
	await app.listen({ port: 0, host: "127.0.0.1" });
}

beforeEach(async () => {
	if (skip) return;
	fake.connections.length = 0;
	writeFileSync(notifyFile, JSON.stringify(NOTIFY_FILE_OFF));
	await start();
	carol = new CookieJar();
	await loginAs(app, "carol", carol);
	carolId = (
		await world.db
			.selectFrom("users")
			.select("id")
			.where("oidc_subject", "=", "carol")
			.executeTakeFirstOrThrow()
	).id;
});

afterEach(async () => {
	if (skip) return;
	vi.useRealTimers();
	await app.close();
});

interface Shell {
	ws: WebSocket;
	output: () => string;
	text: string[];
	closed: Promise<number>;
}

/** Open a root shell, or reject with the HTTP status that refused it. */
function openShell(jar: CookieJar, query = "?cols=100&rows=30"): Promise<Shell> {
	const { port } = app.server.address() as AddressInfo;
	const ws = new WebSocket(`ws://127.0.0.1:${port}/admin/root-shell/ws${query}`, {
		headers: { origin: ORIGIN, cookie: jar.cookieHeader() },
	});
	// A refused upgrade also emits error; the promise below reports it.
	ws.on("error", () => {});
	const binary: Buffer[] = [];
	const text: string[] = [];
	ws.on("message", (data: Buffer, isBinary: boolean) => {
		if (isBinary) binary.push(data);
		else text.push(data.toString());
	});
	const closed = new Promise<number>((resolve) => ws.once("close", resolve));
	return new Promise((resolve, reject) => {
		ws.once("open", () =>
			resolve({ ws, text, closed, output: () => Buffer.concat(binary).toString() }),
		);
		ws.once("unexpected-response", (_request, response) => {
			reject({ status: response.statusCode });
			ws.terminate();
		});
	});
}

async function until(found: () => boolean | Promise<boolean>): Promise<void> {
	for (let i = 0; i < 200 && !(await found()); i += 1) {
		await new Promise((resolve) => setTimeout(resolve, 20));
	}
	expect(await found()).toBe(true);
}

async function auditRows(action: string) {
	return world.db
		.selectFrom("audit_events")
		.select(["actor", "target", "result", "metadata"])
		.where("action", "=", action)
		.execute();
}

dbTest("GET /admin/root-shell says whether root shells are on", async () => {
	const on = await app.inject({
		method: "GET",
		url: "/admin/root-shell",
		cookies: {},
		headers: { cookie: carol.cookieHeader() },
	});
	expect(on.json()).toEqual({ enabled: true });
	await app.close();
	await start({ ROOT_SHELL_SOCKET: "" });
	const off = await app.inject({
		method: "GET",
		url: "/admin/root-shell",
		headers: { cookie: carol.cookieHeader() },
	});
	expect(off.json()).toEqual({ enabled: false });
});

dbTest("a student and an instructor get 403 on both routes", async () => {
	const alice = new CookieJar();
	await loginAs(app, "alice", alice);
	for (const role of ["student", "instructor"] as const) {
		await world.db
			.updateTable("users")
			.set({ role })
			.where("oidc_subject", "=", "alice")
			.execute();
		const status = await app.inject({
			method: "GET",
			url: "/admin/root-shell",
			headers: { cookie: alice.cookieHeader() },
		});
		expect(status.statusCode, role).toBe(403);
		await expect(openShell(alice)).rejects.toEqual({ status: 403 });
	}
	expect(fake.connections).toHaveLength(0);
});

dbTest(
	"with root shells off the socket is a 404 and the helper is never asked",
	async () => {
		await app.close();
		await start({ ROOT_SHELL_SOCKET: "" });
		await expect(openShell(carol)).rejects.toEqual({ status: 404 });
		expect(fake.connections).toHaveLength(0);
	},
);

dbTest(
	"an open shell is audited, sends the helper an open frame and echoes input",
	async () => {
		const shell = await openShell(carol);
		await until(() => shell.output().includes(FAKE_ROOT_PROMPT));
		const [opened] = await auditRows("admin.root_shell_opened");
		const shellId = (opened?.metadata as { shellId?: string } | undefined)?.shellId;
		expect(opened).toMatchObject({
			actor: `user:${carolId}`,
			target: shellId,
			result: "ok",
		});
		expect(fake.connections[0]?.open).toEqual({
			shellId,
			actorId: carolId,
			actorName: expect.any(String),
			address: "127.0.0.1",
			cols: 100,
			rows: 30,
		});

		shell.ws.send(JSON.stringify({ type: "input", data: "exit\r" }));
		expect(await shell.closed).toBe(1000);
		expect(shell.text).toContain(JSON.stringify({ type: "exit" }));
		await until(async () => (await auditRows("admin.root_shell_closed")).length === 1);
		const [closed] = await auditRows("admin.root_shell_closed");
		expect(closed).toMatchObject({
			actor: `user:${carolId}`,
			target: shellId,
			metadata: { shellId, reason: "exit", durationSeconds: expect.any(Number) },
		});
	},
);

dbTest("closing the pane is audited as client and only hangs up", async () => {
	const shell = await openShell(carol);
	await until(() => shell.output().includes(FAKE_ROOT_PROMPT));
	shell.ws.close(1000);
	await until(async () => (await auditRows("admin.root_shell_closed")).length === 1);
	const [closed] = await auditRows("admin.root_shell_closed");
	expect(closed?.metadata).toMatchObject({ reason: "client" });
	expect(fake.connections[0]?.endReason).toBeNull();
	expect(terminalSockets.open(carolId)).toBe(0);
});

dbTest("stopping the API ends each shell as api_stopped", async () => {
	const shell = await openShell(carol);
	await until(() => shell.output().includes(FAKE_ROOT_PROMPT));
	await app.close();
	expect(await shell.closed).toBe(1001);
	const [closed] = await auditRows("admin.root_shell_closed");
	expect(closed?.metadata).toMatchObject({ reason: "api_stopped" });
	await start();
});

async function notices(): Promise<string[]> {
	const rows = await world.db
		.selectFrom("notifications")
		.select(["title", "tone"])
		.execute();
	return rows.map((row) => `${row.tone}: ${row.title}`);
}

dbTest("with the open alert off, no administrator is notified", async () => {
	const shell = await openShell(carol);
	await until(() => shell.output().includes(FAKE_ROOT_PROMPT));
	await new Promise((resolve) => setTimeout(resolve, 100));
	expect(await notices()).toEqual([]);
	shell.ws.close();
});

dbTest(
	"with the open alert on, each open warns every administrator, naming the opener and the shell",
	async () => {
		writeFileSync(
			notifyFile,
			JSON.stringify({ ...NOTIFY_FILE_OFF, rootShellOpenedAlert: true }),
		);
		const first = await openShell(carol);
		const second = await openShell(carol);
		await until(async () => (await notices()).length > 1);
		const name = (
			await world.db
				.selectFrom("users")
				.select("display_name")
				.where("id", "=", carolId)
				.executeTakeFirstOrThrow()
		).display_name;
		const opened = await world.db
			.selectFrom("audit_events")
			.select("target")
			.where("action", "=", "admin.root_shell_opened")
			.execute();
		// Distinct titles, so the worker's flood control and grouping send each one out.
		expect((await notices()).sort()).toEqual(
			opened
				.map(
					(row) =>
						`warning: Root shell opened by ${name} (shell ${row.target.slice(0, 8)})`,
				)
				.sort(),
		);
		first.ws.close();
		second.ws.close();
	},
);

dbTest("root shells count toward the per-user terminal socket cap", async () => {
	for (let i = 0; i < MAX_TERMINAL_SOCKETS_PER_USER; i += 1)
		terminalSockets.take(carolId);
	try {
		const shell = await openShell(carol);
		expect(await shell.closed).toBe(CloseCode.TOO_MANY_SOCKETS);
		expect(fake.connections).toHaveLength(0);
		expect(await auditRows("admin.root_shell_opened")).toEqual([]);
	} finally {
		for (let i = 0; i < MAX_TERMINAL_SOCKETS_PER_USER; i += 1)
			terminalSockets.release(carolId);
	}
});

const revocations: Array<[string, () => Promise<unknown>]> = [
	["sign-out", () => world.db.deleteFrom("sessions").execute()],
	[
		"demotion",
		() =>
			world.db
				.updateTable("users")
				.set({ role: "student", granted_role: null })
				.where("id", "=", carolId)
				.execute(),
	],
	[
		"a disabled account",
		() =>
			world.db
				.updateTable("users")
				.set({ disabled_at: new Date().toISOString() })
				.where("id", "=", carolId)
				.execute(),
	],
	[
		"the 12-hour limit on a provider-given role",
		async () => {
			await world.db
				.updateTable("users")
				.set({ provider_role: "administrator", granted_role: null })
				.where("id", "=", carolId)
				.execute();
			await world.db
				.updateTable("sessions")
				.set({
					created_at: new Date(
						Date.now() - ELEVATED_SESSION_MAX_SECONDS * 1000,
					).toISOString(),
				} as never)
				.execute();
		},
	],
];

for (const [why, revoke] of revocations) {
	dbTest(`${why} ends the shell's sign-in session and closes with 4401`, async () => {
		vi.useFakeTimers({ shouldAdvanceTime: true, toFake: ["setInterval"] });
		const shell = await openShell(carol);
		await until(() => shell.output().includes(FAKE_ROOT_PROMPT));
		await revoke();
		vi.advanceTimersByTime(1500);
		expect(await shell.closed).toBe(CloseCode.SESSION_ENDED);
		await until(() => fake.connections[0]?.closed === true);
		expect(fake.connections[0]?.endReason).toBe("session_ended");
		await until(async () => (await auditRows("admin.root_shell_closed")).length === 1);
		const [closed] = await auditRows("admin.root_shell_closed");
		expect(closed?.metadata).toMatchObject({ reason: "session_ended" });
	});
}

dbTest(
	"a shell whose helper is down is refused, and still audited as closed",
	async () => {
		await app.close();
		await start({ ROOT_SHELL_SOCKET: "/nonexistent/root-shell.sock" });
		const shell = await openShell(carol);
		expect(await shell.closed).toBe(CloseCode.SERVER_ERROR);
		await until(async () => (await auditRows("admin.root_shell_closed")).length === 1);
		expect(terminalSockets.open(carolId)).toBe(0);
	},
);

dbTest(
	"a shell whose opened row cannot be written never reaches the helper",
	async () => {
		const restore = await failAuditFor(world.db, "admin.root_shell_opened");
		try {
			const shell = await openShell(carol);
			expect(await shell.closed).toBe(CloseCode.SERVER_ERROR);
		} finally {
			await restore();
		}
		expect(fake.connections).toEqual([]);
		expect(terminalSockets.open(carolId)).toBe(0);
	},
);

dbTest("the opened row carries the upgrade request's ID", async () => {
	const shell = await openShell(carol);
	await until(async () => (await auditRows("admin.root_shell_opened")).length === 1);
	const [opened] = await world.db
		.selectFrom("audit_events")
		.select("request_id")
		.where("action", "=", "admin.root_shell_opened")
		.execute();
	expect(opened?.request_id).toEqual(expect.any(String));
	shell.ws.close();
	await shell.closed;
});

dbTest("a POST with the CSRF header still cannot reach the socket path", async () => {
	const response = await app.inject({
		method: "POST",
		url: "/admin/root-shell/ws",
		headers: csrfHeaders(carol, PUBLIC_URL),
	});
	expect(response.statusCode).toBe(404);
});

dbTest(
	"a browser that leaves during setup gets no shell, and the rows still pair up",
	async () => {
		const { port } = app.server.address() as AddressInfo;
		const ws = new WebSocket(`ws://127.0.0.1:${port}/admin/root-shell/ws`, {
			headers: { origin: ORIGIN, cookie: carol.cookieHeader() },
		});
		ws.on("error", () => {});
		// Gone the moment the upgrade answers, while the opened row is still being written.
		ws.once("upgrade", () => ws.terminate());
		await until(async () => (await auditRows("admin.root_shell_closed")).length === 1);
		const [closed] = await auditRows("admin.root_shell_closed");
		expect(closed?.metadata).toMatchObject({ reason: "client" });
		expect(await auditRows("admin.root_shell_opened")).toHaveLength(1);
		expect(terminalSockets.open(carolId)).toBe(0);
		await until(() => fake.connections.every((one) => one.closed));
	},
);

test("the helper's close timeout fits inside the shutdown grace period", () => {
	expect(HELPER_CLOSE_TIMEOUT_MS).toBeLessThan(SHUTDOWN_GRACE_MS);
});

test.skipIf(skip)(
	"a local-password administrator proves the factor each time, before the helper is asked (SPEC.md section 20.3)",
	async () => {
		const admin = await localAdministrator(app, world.db);
		// Enrolling just now opened a window, which is not enough for a root shell.
		await expect(openShell(admin.jar)).rejects.toEqual({ status: 403 });
		await proveStepUp(app, admin);
		await expect(openShell(admin.jar)).rejects.toEqual({ status: 403 });
		await proveStepUp(app, admin, "backup_key_export");
		await expect(openShell(admin.jar)).rejects.toEqual({ status: 403 });
		expect(fake.connections).toHaveLength(0);

		await proveStepUp(app, admin, "root_shell");
		const shell = await openShell(admin.jar);
		await until(() => fake.connections.length === 1);
		shell.ws.close();
		await shell.closed;
		// The proof was used up: the next open asks again.
		await expect(openShell(admin.jar)).rejects.toEqual({ status: 403 });
		expect(fake.connections).toHaveLength(1);
	},
);

test.skipIf(skip)("the refusal names the root-shell proof", async () => {
	const admin = await localAdministrator(app, world.db);
	const res = await app.inject({
		method: "GET",
		url: "/admin/root-shell/ws",
		headers: {
			origin: ORIGIN,
			cookie: admin.jar.cookieHeader(),
			connection: "upgrade",
			upgrade: "websocket",
			"sec-websocket-version": "13",
			"sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==",
		},
	});
	expect(res.statusCode).toBe(403);
	expect(res.json()).toMatchObject({
		code: "STEP_UP_REQUIRED",
		stepUp: { kind: "every_time", purpose: "root_shell" },
	});
	expect(fake.connections).toHaveLength(0);
});

test.skipIf(skip)(
	"a single sign-on administrator opens the root shell with no step-up; a Portikus-password administrator is asked (SPEC.md section 5.3, ADR 0051)",
	async () => {
		// Carol signs in through the provider as an SSO account and has no Portikus
		// second factor, so she is never asked; her identity provider handles MFA.
		const sso = await openShell(carol);
		await until(() => fake.connections.length === 1);
		sso.ws.close();
		await sso.closed;

		// A Portikus-password administrator, with a factor enrolled, is refused.
		const admin = await localAdministrator(app, world.db);
		await expect(openShell(admin.jar)).rejects.toEqual({ status: 403 });
		expect(fake.connections).toHaveLength(1);
	},
);
