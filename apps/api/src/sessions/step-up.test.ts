import { CookieJar, csrfHeaders, loginAs, SoftPasskey } from "@portikus/auth/testing";
import { dbDescribe } from "@portikus/db/testing";
import { expect, test } from "vitest";
import { PUBLIC_URL, useApiWorld } from "../testing/test-support.js";

/**
 * The second-factor step inside a signed-in action (SPEC.md section 24.13).
 * A passkey challenge answers only the session and flow that asked for it,
 * and only once. The link flow's own cases are in routes/links.test.ts.
 */

const world = useApiWorld();

async function post(jar: CookieJar, url: string, payload: object = {}) {
	const res = await world.app.inject({
		method: "POST",
		url,
		headers: csrfHeaders(jar, PUBLIC_URL),
		payload,
	});
	// Like a browser, keep the new cookie a gate or step-up sets (SPEC.md section 5.3).
	jar.capture(res);
	return res;
}

/** The Dex local-password administrator, enrolled with a software passkey. */
async function localAdminWithPasskey(): Promise<{ jar: CookieJar; key: SoftPasskey }> {
	const jar = new CookieJar();
	await loginAs(world.app, "admin", jar);
	const key = new SoftPasskey(PUBLIC_URL);
	const start = await post(jar, "/me/second-factor/webauthn/start");
	const done = await post(jar, "/me/second-factor/webauthn", {
		credential: key.register(start.json()),
		label: "Laptop",
	});
	expect(done.statusCode).toBe(200);
	await world.db
		.updateTable("users")
		.set({ role: "administrator", granted_role: "administrator" })
		.where("role", "<>", "administrator")
		.execute();
	return { jar, key };
}

dbDescribe("passkey challenges per flow", () => {
	test("a challenge made in one session does not answer another", async () => {
		const { jar, key } = await localAdminWithPasskey();
		// A second session of the same account passes the sign-in gate with the passkey.
		const other = new CookieJar();
		await loginAs(world.app, "admin", other);
		const gate = await post(other, "/me/second-factor/webauthn/verify/start");
		const verified = await post(other, "/me/second-factor/webauthn/verify", {
			credential: key.authenticate(gate.json()),
		});
		expect(verified.statusCode).toBe(204);

		const start = await post(jar, "/me/api-keys/passkey/start");
		const res = await post(other, "/me/api-keys", {
			name: "Laptop",
			credential: key.authenticate(start.json()),
		});
		expect(res.statusCode).toBe(400);
		expect(res.json().code).toBe("PASSKEY_EXPIRED");
	});

	test("a challenge is used once", async () => {
		const { jar, key } = await localAdminWithPasskey();
		const start = await post(jar, "/me/api-keys/passkey/start");
		const credential = key.authenticate(start.json());
		expect(
			(await post(jar, "/me/api-keys", { name: "One", credential })).statusCode,
		).toBe(201);
		const again = await post(jar, "/me/api-keys", { name: "Two", credential });
		expect(again.statusCode).toBe(400);
		expect(again.json().code).toBe("PASSKEY_EXPIRED");
	});
});
