import { createApiKey } from "@portikus/auth";
import { CookieJar, csrfHeaders, loginAs } from "@portikus/auth/testing";
import type { ApiKeyScope } from "@portikus/contracts";
import { dbDescribe } from "@portikus/db/testing";
import { describe, expect, test } from "vitest";
import { assistantTools, resolveCall } from "../assistant/tools.js";
import { findOperations } from "../mcp/find.js";
import { MATRIX_MOCK_USERS, PUBLIC_URL, useApiWorld } from "../testing/test-support.js";
import { OPERATIONS, operationByName } from "./index.js";

/**
 * Portikus decides each operation's risk class, and an operation that writes
 * or queues work is never `read` (SPEC.md section 20.4; #2468, #2461). A read
 * key and a read-only Diagnose conversation must not be able to start work.
 */

/**
 * `read` operations whose route is not a GET. Empty, and it stays empty: a new
 * entry needs a stated reason that the route changes and queues nothing.
 */
const READ_EXCEPTIONS: readonly string[] = [];

describe("the risk class of a read operation", () => {
	test("every `read` operation is a GET, apart from a pinned list that is empty", () => {
		const offenders = Object.entries(OPERATIONS)
			.filter(([key, op]) => op.risk === "read" && !key.startsWith("GET "))
			.map(([key]) => key)
			.filter((key) => !READ_EXCEPTIONS.includes(key));
		expect(offenders).toEqual([]);
	});

	test("the pinned list names only operations that exist and are `read`", () => {
		for (const key of READ_EXCEPTIONS) {
			expect(OPERATIONS[key]?.risk, key).toBe("read");
		}
	});

	test("workspaces.refresh_processes is a change, and the process list stays a read", () => {
		expect(operationByName("workspaces.refresh_processes")?.operation.risk).toBe(
			"change",
		);
		expect(operationByName("workspaces.list_processes")?.operation.risk).toBe("read");
	});
});

describe("a read-only assistant conversation (Diagnose)", () => {
	const caller = { role: "administrator", readOnly: true } as const;

	test("is not offered refresh, and cannot run it by name", () => {
		const { named } = assistantTools(caller);
		for (const { operation } of named.values()) {
			expect(operation.name).not.toBe("workspaces.refresh_processes");
		}
		const found = findOperations("refresh processes", {
			role: "administrator",
			scope: "read",
		});
		expect(JSON.stringify(found)).not.toContain("workspaces.refresh_processes");
		const call = resolveCall(
			{
				name: "run_operation",
				input: {
					operation: "workspaces.refresh_processes",
					input: { path: { id: "00000000-0000-4000-8000-000000000001" } },
				},
			},
			caller,
		);
		expect(call.kind).toBe("answer");
		expect(call).toMatchObject({ isError: true });
	});

	test("a regular conversation resolves refresh, to be approved before it runs", () => {
		const call = resolveCall(
			{
				name: "run_operation",
				input: {
					operation: "workspaces.refresh_processes",
					input: { path: { id: "00000000-0000-4000-8000-000000000001" } },
				},
			},
			{ role: "administrator", readOnly: false },
		);
		expect(call.kind).toBe("operation");
	});
});

dbDescribe("an API key calling refresh_processes", () => {
	const world = useApiWorld({ users: MATRIX_MOCK_USERS, agent: "read-risk-agent" });
	const THEN = "2026-01-01T00:00:00.000Z";

	async function signIn(user: string): Promise<{ jar: CookieJar; id: string }> {
		const jar = new CookieJar();
		await loginAs(world.app, user, jar);
		const me = await world.app.inject({
			method: "GET",
			url: "/auth/me",
			headers: { cookie: jar.cookieHeader() },
		});
		return { jar, id: me.json().id };
	}

	async function keyFor(userId: string, scope: ApiKeyScope): Promise<string> {
		const made = await createApiKey(world.db, userId, {
			name: `${scope} key`,
			scope,
			periodDays: 30,
		});
		if (!made.ok) throw new Error(`no key: ${made.reason}`);
		return made.secret;
	}

	/** A running workspace with an existing snapshot request of a known time. */
	async function runningWorkspace(): Promise<string> {
		const alice = await signIn("alice");
		const id = (
			await world.app.inject({
				method: "POST",
				url: "/workspaces",
				headers: csrfHeaders(alice.jar, PUBLIC_URL),
			})
		).json().id as string;
		await world.db
			.updateTable("workspaces")
			.set({
				state: "running",
				agent_address: "127.0.0.1",
				agent_token: "read-risk-agent",
				updated_at: new Date().toISOString(),
			})
			.where("id", "=", id)
			.execute();
		await world.db
			.insertInto("workspace_process_snapshots")
			.values({ workspace_id: id, requested_at: THEN })
			.execute();
		return id;
	}

	async function requestedAt(id: string): Promise<string> {
		const row = await world.db
			.selectFrom("workspace_process_snapshots")
			.select("requested_at")
			.where("workspace_id", "=", id)
			.executeTakeFirstOrThrow();
		return new Date(row.requested_at).toISOString();
	}

	function refresh(secret: string, id: string) {
		return world.app.inject({
			method: "POST",
			url: `/admin/workspaces/${id}/processes/refresh`,
			headers: { authorization: `Bearer ${secret}` },
			payload: {},
		});
	}

	test("a read key gets SCOPE_REQUIRED and the request time does not change", async () => {
		const id = await runningWorkspace();
		const admin = await signIn("carol");
		const res = await refresh(await keyFor(admin.id, "read"), id);
		expect(res.statusCode).toBe(403);
		expect(res.json().code).toBe("SCOPE_REQUIRED");
		expect(await requestedAt(id)).toBe(THEN);
	});

	test("a read key still reads the existing snapshot", async () => {
		const id = await runningWorkspace();
		const admin = await signIn("carol");
		const res = await world.app.inject({
			method: "GET",
			url: `/admin/workspaces/${id}/processes`,
			headers: { authorization: `Bearer ${await keyFor(admin.id, "read")}` },
		});
		expect(res.statusCode).toBe(200);
	});

	test("a write key can queue a refresh", async () => {
		const id = await runningWorkspace();
		const admin = await signIn("carol");
		const res = await refresh(await keyFor(admin.id, "write"), id);
		expect(res.statusCode).toBe(202);
		expect(await requestedAt(id)).not.toBe(THEN);
	});
});
