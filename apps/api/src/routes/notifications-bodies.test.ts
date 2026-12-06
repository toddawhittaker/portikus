import {
	CookieJar,
	csrfHeaders,
	loginAs,
	type MockOidcProvider,
	startMockOidcProvider,
} from "@portikus/auth/testing";
import { recordNotification } from "@portikus/db";
import { createTestDb, dbDescribe, type TestDb } from "@portikus/db/testing";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, beforeEach, expect, test } from "vitest";
import { buildTestServer, PUBLIC_URL } from "../testing/test-support.js";

// SPEC.md sections 8.5 and 24.1: notification bodies are strict, and the form
// parser refuses what the JSON parser refuses.
let testDb: TestDb;
let mock: MockOidcProvider;
let app: FastifyInstance;

beforeAll(async () => {
	testDb = await createTestDb();
	mock = await startMockOidcProvider({
		redirectUris: [`${PUBLIC_URL}/auth/callback`],
	});
});

afterAll(async () => {
	await testDb.close();
	await mock.close();
});

beforeEach(async () => {
	await testDb.truncate();
	app = buildTestServer(testDb.db, mock.issuer);
	await app.ready();
	return async () => {
		await app.close();
	};
});

async function signIn(name: string): Promise<CookieJar> {
	const jar = new CookieJar();
	await loginAs(app, name, jar);
	return jar;
}

async function userId(name: string): Promise<string> {
	const rows = await testDb.db.selectFrom("users").select(["id", "email"]).execute();
	const row = rows.find((r) => r.email?.startsWith(name));
	if (!row) throw new Error(`no user ${name}`);
	return row.id;
}

async function count(): Promise<number> {
	const rows = await testDb.db.selectFrom("notifications").select("id").execute();
	return rows.length;
}

function send(
	jar: CookieJar,
	method: "POST" | "PATCH" | "DELETE",
	url: string,
	body: { json?: unknown; raw?: string; type?: string } = {},
) {
	return app.inject({
		method,
		url,
		headers: {
			...csrfHeaders(jar, PUBLIC_URL),
			...(body.type ? { "content-type": body.type } : {}),
		},
		...(body.json !== undefined ? { payload: body.json as object } : {}),
		...(body.raw !== undefined ? { payload: body.raw } : {}),
	});
}

dbDescribe("notification request bodies are strict", () => {
	test("create refuses an unknown field and writes nothing", async () => {
		const jar = await signIn("alice");
		const res = await send(jar, "POST", "/me/notifications", {
			json: { tone: "neutral", title: "Hi", userId: "someone-else" },
		});
		expect(res.statusCode).toBe(400);
		expect(await count()).toBe(0);
	});

	test.each(["id", "kept", "readAt", "read_at", "user_id", "triage", "createdAt"])(
		"create refuses a protected column %s",
		async (key) => {
			const jar = await signIn("alice");
			const res = await send(jar, "POST", "/me/notifications", {
				json: { tone: "neutral", title: "Hi", [key]: "x" },
			});
			expect(res.statusCode).toBe(400);
			expect(await count()).toBe(0);
		},
	);

	test("create refuses a reserved key, as JSON and as a form", async () => {
		const jar = await signIn("alice");
		const asJson = await send(jar, "POST", "/me/notifications", {
			type: "application/json",
			raw: '{"tone":"neutral","title":"Hi","__proto__":{"kept":true}}',
		});
		expect(asJson.statusCode).toBe(400);
		const asForm = await send(jar, "POST", "/me/notifications", {
			type: "application/x-www-form-urlencoded",
			raw: "tone=neutral&title=Hi&__proto__=x",
		});
		expect(asForm.statusCode).toBe(400);
		expect(await count()).toBe(0);
	});

	test("create still accepts the body the browser sends, owned by the session", async () => {
		const jar = await signIn("alice");
		const res = await send(jar, "POST", "/me/notifications", {
			json: { tone: "success", title: "Saved", body: "All done" },
		});
		expect(res.statusCode).toBe(201);
		const rows = await testDb.db.selectFrom("notifications").selectAll().execute();
		expect(rows).toHaveLength(1);
		expect(rows[0]?.user_id).toBe(await userId("alice"));
		expect(rows[0]?.kept).toBe(false);
	});

	test("patch refuses an unknown field and changes nothing", async () => {
		const jar = await signIn("alice");
		const row = await recordNotification(testDb.db, await userId("alice"), {
			tone: "neutral",
			title: "One",
			body: "",
		});
		const res = await send(jar, "PATCH", `/me/notifications/${row.id}`, {
			json: { read: true, userId: "someone-else" },
		});
		expect(res.statusCode).toBe(400);
		const after = await testDb.db
			.selectFrom("notifications")
			.select("read_at")
			.where("id", "=", row.id)
			.executeTakeFirstOrThrow();
		expect(after.read_at).toBeNull();
	});

	test("read-all and clear accept an empty body or {} and nothing else", async () => {
		const jar = await signIn("alice");
		const me = await userId("alice");
		await recordNotification(testDb.db, me, {
			tone: "neutral",
			title: "One",
			body: "",
		});

		for (const [method, url] of [
			["POST", "/me/notifications/read-all"],
			["DELETE", "/me/notifications"],
		] as const) {
			const withField = await send(jar, method, url, { json: { all: true } });
			expect(withField.statusCode, `${method} ${url} with a field`).toBe(400);
			const reserved = await send(jar, method, url, {
				type: "application/json",
				raw: '{"__proto__":{"user_id":"x"}}',
			});
			expect(reserved.statusCode, `${method} ${url} reserved`).toBe(400);
			const row = await testDb.db
				.selectFrom("notifications")
				.select("read_at")
				.executeTakeFirst();
			expect(row, "nothing written or deleted").toBeDefined();
			expect(row?.read_at).toBeNull();
		}

		expect(
			(await send(jar, "POST", "/me/notifications/read-all", { json: {} })).statusCode,
		).toBe(204);
		expect(
			(await send(jar, "DELETE", "/me/notifications", { json: {} })).statusCode,
		).toBe(204);
		expect((await send(jar, "POST", "/me/notifications/read-all")).statusCode).toBe(
			204,
		);
		expect((await send(jar, "DELETE", "/me/notifications")).statusCode).toBe(204);
	});
});

dbDescribe("the form-body parser applies the reserved-key policy", () => {
	test("a form post with a __proto__ field is refused with 400, like JSON", async () => {
		const jar = await signIn("alice");
		const res = await send(jar, "POST", "/auth/logout", {
			type: "application/x-www-form-urlencoded",
			raw: "__proto__=x",
		});
		expect(res.statusCode).toBe(400);
		// The session was not ended.
		expect(await testDb.db.selectFrom("sessions").select("id").execute()).toHaveLength(
			1,
		);
	});

	test("an ordinary form post still works", async () => {
		const jar = await signIn("alice");
		const res = await send(jar, "POST", "/auth/logout", {
			type: "application/x-www-form-urlencoded",
			raw: "next=%2F",
		});
		expect(res.statusCode).toBe(303);
	});
});
