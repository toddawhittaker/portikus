import { startAuthentication } from "@simplewebauthn/browser";
import { afterEach, expect, test, vi } from "vitest";
import { z } from "zod";
import { request } from "../api/request.js";
import { json, stubFetch } from "../test-utils.js";
import { passkeyAssertion, registerPasskey, verifyWithPasskey } from "./passkey.js";

vi.mock("@simplewebauthn/browser", () => ({
	browserSupportsWebAuthn: () => true,
	startAuthentication: vi.fn(async () => ({
		id: "key",
		rawId: "key",
		type: "public-key",
	})),
	startRegistration: vi.fn(async () => ({
		id: "new",
		rawId: "new",
		type: "public-key",
	})),
}));

afterEach(() => vi.unstubAllGlobals());

test("passkeyAssertion asks the given path for a challenge and answers it with the passkey", async () => {
	const asked: string[] = [];
	stubFetch((url, init) => {
		asked.push(`${init?.method} ${url}`);
		return json(200, { challenge: "c" });
	});

	const credential = await passkeyAssertion("/me/links/passkey/start");

	expect(asked).toEqual(["POST /me/links/passkey/start"]);
	expect(startAuthentication).toHaveBeenCalledWith({ optionsJSON: { challenge: "c" } });
	expect(credential).toEqual({ id: "key", rawId: "key", type: "public-key" });
});

test("a refused challenge request never reaches the passkey prompt", async () => {
	vi.mocked(startAuthentication).mockClear();
	stubFetch(() => json(401, { error: { code: "unauthenticated", message: "no" } }));

	await expect(passkeyAssertion("/me/api-keys/passkey/start")).rejects.toBeDefined();
	expect(startAuthentication).not.toHaveBeenCalled();
});

/**
 * Start `gate`, and while its answer is held, a session check that the server
 * refuses once with 401, as it refuses a request carrying the cookie the gate
 * replaced (SPEC.md section 5.3). Resolves to the check's result.
 */
async function checkWhileOut(
	gatePath: string,
	gateAnswer: Response,
	gate: () => Promise<unknown>,
): Promise<unknown> {
	let answerGate: (response: Response) => void = () => {};
	const sent: string[] = [];
	const checks = () => sent.filter((url) => url === "/auth/me").length;
	stubFetch((url) => {
		sent.push(url);
		if (url === gatePath) {
			return new Promise<Response>((resolve) => {
				answerGate = resolve;
			});
		}
		if (url === "/auth/me") {
			return checks() === 1
				? json(401, { code: "UNAUTHORIZED", message: "no session" })
				: json(200, { ok: true });
		}
		return json(200, { challenge: "c" });
	});
	const done = gate();
	await vi.waitFor(() => expect(sent).toContain(gatePath));
	const check = request(z.object({ ok: z.boolean() }), "/auth/me");
	await vi.waitFor(() => expect(checks()).toBe(1));
	answerGate(gateAnswer);
	await done;
	const result = await check;
	expect(checks()).toBe(2);
	return result;
}

test("a request refused while the passkey sign-in check is out is sent once more", async () => {
	await expect(
		checkWhileOut(
			"/me/second-factor/webauthn/verify",
			json(204, null),
			verifyWithPasskey,
		),
	).resolves.toEqual({ ok: true });
});

test("a request refused while a first passkey is being added is sent once more", async () => {
	await expect(
		checkWhileOut(
			"/me/second-factor/webauthn",
			json(200, { recoveryCodes: ["one"] }),
			registerPasskey,
		),
	).resolves.toEqual({ ok: true });
});
