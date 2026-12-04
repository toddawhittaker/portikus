import { createApiKey } from "@portikus/auth";
import { CookieJar, loginAs } from "@portikus/auth/testing";
import type { ApiKeyScope } from "@portikus/contracts";
import { dbDescribe } from "@portikus/db/testing";
import { expect, test } from "vitest";
import { OPERATIONS, operationByKey } from "../catalog/index.js";
import { ROUTE_POLICY } from "../route-policy.js";
import { MATRIX_MOCK_USERS, useApiWorld } from "../testing/test-support.js";

/**
 * `GET /openapi.json` and its HEAD twin (SPEC.md sections 24.13 and 27): the
 * exposed operations, for any valid key of either staff role and every
 * scope, or a signed-in administrator or instructor; never a student.
 */

const world = useApiWorld({ users: MATRIX_MOCK_USERS });

const STAFF = [
	["administrator", "carol"],
	["instructor", "ivy"],
] as const;
const SCOPES: readonly ApiKeyScope[] = ["read", "write", "destructive"];
const METHODS = ["GET", "HEAD"] as const;

async function session(user: string): Promise<{ cookie: string; id: string }> {
	const jar = new CookieJar();
	await loginAs(world.app, user, jar);
	const cookie = jar.cookieHeader();
	const me = await world.app.inject({
		method: "GET",
		url: "/auth/me",
		headers: { cookie },
	});
	return { cookie, id: me.json().id };
}

function ask(method: (typeof METHODS)[number], headers: Record<string, string>) {
	return world.app.inject({ method, url: "/openapi.json", headers });
}

async function keyFor(user: string, scope: ApiKeyScope): Promise<string> {
	const holder = await session(user);
	const made = await createApiKey(world.db, holder.id, {
		name: "docs",
		scope,
		periodDays: 30,
	});
	if (!made.ok) throw new Error(made.reason);
	return made.secret;
}

test("the document is a door for keys and a staff route, not a catalog operation", () => {
	for (const method of METHODS) {
		expect(ROUTE_POLICY[`${method} /openapi.json`]?.access).toBe("staff");
		// Not an operation, so a key reaches it by being a key, whatever its scope.
		expect(operationByKey(`${method} /openapi.json`)).toBeUndefined();
	}
	expect(Object.keys(OPERATIONS)).not.toContain("GET /openapi.json");
});

dbDescribe("GET and HEAD /openapi.json", () => {
	test.each(
		STAFF.flatMap(([role, user]) =>
			SCOPES.map((scope) => [role, user, scope] as const),
		),
	)(
		"the %s's %s-scope key gets the document with GET and HEAD",
		async (_role, user, scope) => {
			const authorization = `Bearer ${await keyFor(user, scope)}`;
			const got = await ask("GET", { authorization });
			expect(got.statusCode).toBe(200);
			expect(got.json().openapi).toBe("3.1.0");
			expect(Object.keys(got.json().paths).length).toBeGreaterThan(0);
			expect(got.json().components.securitySchemes.cookieAuth.name).toBeTruthy();
			// The same document each time.
			expect((await ask("GET", { authorization })).body).toBe(got.body);
			const head = await ask("HEAD", { authorization });
			expect(head.statusCode).toBe(200);
			expect(head.body).toBe("");
		},
	);

	test.each(METHODS)(
		"a key is not turned away by a student's cookie (%s)",
		async (method) => {
			const student = await session("alice");
			const authorization = `Bearer ${await keyFor("carol", "read")}`;
			const res = await ask(method, { authorization, cookie: student.cookie });
			expect(res.statusCode).toBe(200);
		},
	);

	test.each(METHODS)(
		"a revoked key gets 401, whatever cookie comes with it (%s)",
		async (method) => {
			const admin = await session("carol");
			const authorization = `Bearer ${await keyFor("carol", "read")}`;
			await world.db
				.updateTable("api_keys")
				.set({ revoked_at: new Date().toISOString() })
				.where("user_id", "=", admin.id)
				.execute();
			expect((await ask(method, { authorization })).statusCode).toBe(401);
			expect(
				(await ask(method, { authorization, cookie: admin.cookie })).statusCode,
			).toBe(401);
		},
	);

	test.each(METHODS)("an expired key gets 401 (%s)", async (method) => {
		const authorization = `Bearer ${await keyFor("ivy", "write")}`;
		const holder = await session("ivy");
		await world.db
			.updateTable("api_keys")
			.set({ expires_at: new Date(Date.now() - 60_000).toISOString() })
			.where("user_id", "=", holder.id)
			.execute();
		expect((await ask(method, { authorization })).statusCode).toBe(401);
	});

	test.each(
		STAFF.flatMap(([role, user]) =>
			METHODS.map((method) => [role, user, method] as const),
		),
	)("a signed-in %s session gets the document (%s)", async (_role, user, method) => {
		const { cookie } = await session(user);
		const res = await ask(method, { cookie });
		expect(res.statusCode).toBe(200);
		if (method === "GET") expect(res.json().openapi).toBe("3.1.0");
	});

	test.each(METHODS)("a student session gets 403 (%s)", async (method) => {
		const { cookie } = await session("alice");
		const res = await ask(method, { cookie });
		expect(res.statusCode).toBe(403);
		if (method === "GET") expect(res.json().code).toBe("FORBIDDEN");
	});

	test.each(METHODS)("nobody signed in gets 401 (%s)", async (method) => {
		expect((await ask(method, {})).statusCode).toBe(401);
	});
});
