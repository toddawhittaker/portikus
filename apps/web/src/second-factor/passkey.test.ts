import { startAuthentication } from "@simplewebauthn/browser";
import { afterEach, expect, test, vi } from "vitest";
import { json, stubFetch } from "../test-utils.js";
import { passkeyAssertion } from "./passkey.js";

vi.mock("@simplewebauthn/browser", () => ({
	browserSupportsWebAuthn: () => true,
	startAuthentication: vi.fn(async () => ({
		id: "key",
		rawId: "key",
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
