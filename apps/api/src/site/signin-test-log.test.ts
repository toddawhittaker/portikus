import { OidcError } from "@portikus/auth";
import type { FastifyRequest } from "fastify";
import { expect, test, vi } from "vitest";
import { finishSigninTest, type SigninTestMarker } from "./signin.js";

/** A failed test sign-in leaves one safe log line (STACK.md section 15, ADR 0012). */

const ADMIN_ID = "6f1c1f1e-7a3e-4c55-9a0e-0d3f6f1c1f1e";
const marker: SigninTestMarker = {
	adminId: ADMIN_ID,
	trialId: null,
	connector: "entra",
};

// Values the log must never carry.
const SECRETS = [
	"planted-auth-code-8c1",
	"planted-state-value-3f2",
	"planted-nonce-value-9d4",
	"planted-verifier-7b5",
	"planted-id-token-6a1",
];

function setup() {
	const warn = vi.fn();
	const request = {
		user: { id: ADMIN_ID, role: "administrator" },
		log: { warn },
		headers: {},
		ip: "127.0.0.1",
	} as unknown as FastifyRequest;
	return { warn, request };
}

test("a provider failure on a test sign-in logs once, with only safe fields", async () => {
	const { warn, request } = setup();
	// The library's error keeps only the cause's name and code; plant secrets in the
	// message too, to show the log does not repeat the message.
	const cause = Object.assign(new Error(`bad code ${SECRETS[0]}`), {
		code: "OAUTH_INVALID_RESPONSE",
	});
	const error = new OidcError(`the login could not be completed ${SECRETS[4]}`, {
		cause,
	});
	const oidc = { completeLogin: vi.fn().mockRejectedValue(error) };
	const db = {
		insertInto: () => ({ values: () => ({ execute: async () => [] }) }),
	};
	const callbackUrl = new URL(
		`https://portikus.example/auth/callback?code=${SECRETS[0]}&state=${SECRETS[1]}`,
	);
	const state = { verifier: SECRETS[3], state: SECRETS[1], nonce: SECRETS[2] };

	const to = await finishSigninTest(
		{ db, oidc, auth: {} } as never,
		request,
		callbackUrl,
		state as never,
		marker,
	);

	expect(to).toBe("/admin/signin?test=failed");
	expect(warn).toHaveBeenCalledTimes(1);
	const [fields, message] = warn.mock.calls[0] as [Record<string, unknown>, string];
	expect(fields).toEqual({
		reason: "signin_test_failed",
		errorName: "Error",
		errorCode: "OAUTH_INVALID_RESPONSE",
		connector: "entra",
	});
	const logged = JSON.stringify([fields, message]);
	for (const secret of SECRETS) expect(logged).not.toContain(secret);
});
