import { createApiKey } from "@portikus/auth";
import { CookieJar, loginAs } from "@portikus/auth/testing";
import { dbDescribe } from "@portikus/db/testing";
import { expect, test } from "vitest";
import { MATRIX_MOCK_USERS, useApiWorld } from "../testing/test-support.js";

/**
 * `GET /openapi.json` (SPEC.md section 27): the exposed operations, for any
 * valid key or a signed-in administrator or instructor, never a student.
 */

const world = useApiWorld({ users: MATRIX_MOCK_USERS });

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

function get(headers: Record<string, string>) {
	return world.app.inject({ method: "GET", url: "/openapi.json", headers });
}

dbDescribe("GET /openapi.json", () => {
	test("a key of any scope gets the document, the same each time", async () => {
		const ivy = await session("ivy");
		const made = await createApiKey(world.db, ivy.id, {
			name: "docs",
			scope: "read",
			periodDays: 30,
		});
		if (!made.ok) throw new Error(made.reason);
		const first = await get({ authorization: `Bearer ${made.secret}` });
		expect(first.statusCode).toBe(200);
		const doc = first.json();
		expect(doc.openapi).toBe("3.1.0");
		expect(Object.keys(doc.paths).length).toBeGreaterThan(0);
		expect(doc.components.securitySchemes.cookieAuth.name).toBeTruthy();
		const second = await get({ authorization: `Bearer ${made.secret}` });
		expect(second.body).toBe(first.body);
	});

	test.each(["carol", "ivy"])(
		"a signed-in staff session (%s) gets the document",
		async (user) => {
			const { cookie } = await session(user);
			const res = await get({ cookie });
			expect(res.statusCode).toBe(200);
			expect(res.json().openapi).toBe("3.1.0");
		},
	);

	test("a student session gets 403", async () => {
		const { cookie } = await session("alice");
		const res = await get({ cookie });
		expect(res.statusCode).toBe(403);
		expect(res.json().code).toBe("FORBIDDEN");
	});

	test("nobody signed in gets 401", async () => {
		expect((await get({})).statusCode).toBe(401);
	});
});
