import {
	type AuthenticationResponseJSON,
	accountNeedsSecondFactor,
	checkPasskey,
	checkSecondFactor,
	createChallengeStore,
	hashSessionToken,
	isRecoveryCodeShape,
	listPasskeys,
	passkeyAuthenticationOptions,
	relyingParty,
	secondFactorApplies,
	secondFactorKey,
	useRecoveryCode,
} from "@portikus/auth";
import type { ApiConfig } from "@portikus/config";
import type {
	ApiError,
	PasskeyCredential,
	PasskeyOptions,
	StepUpNeed,
	StepUpPurpose,
	StepUpRequiredError,
} from "@portikus/contracts";
import { type Database, recordAudit } from "@portikus/db";
import type { FastifyReply, FastifyRequest, preHandlerAsyncHookHandler } from "fastify";
import type { Kysely } from "kysely";
import type { z } from "zod";
import type { SecondFactorThrottle } from "../second-factor-throttle.js";
import { stableSessionKey } from "./rotate.js";
import { requestMetadata } from "./start-session.js";

/**
 * A second-factor check inside a signed-in action (SPEC.md section 24.13):
 * an account with a Dex local password proves a code or a passkey again
 * before the action, throttled like the sign-in gate. Other accounts owe
 * nothing. Each flow keeps its own passkey challenges, apart from the
 * gate's, so a challenge made for one never answers another.
 */

/** Which action the check guards; recorded on its audit rows. */
export type StepUpFlow = "link" | "api_key" | "step_up";

interface StepUpProof {
	code?: string | undefined;
	credential?: Credential | undefined;
}

type Credential = z.infer<typeof PasskeyCredential>;

type StepUpResult = "passed" | "not_needed" | "refused";

export interface StepUp {
	/** What the account owes: a check, an enrolment first, or nothing. */
	owed(userId: string): Promise<"verify" | "enrol" | null>;
	hasPasskey(userId: string): Promise<boolean>;
	/** Check the code or passkey; on a refusal the reply is already sent. */
	pass(
		request: FastifyRequest,
		reply: FastifyReply,
		userId: string,
		proof: StepUpProof,
	): Promise<StepUpResult>;
	/** A passkey challenge for this session and account, or null when it has no passkey. */
	startPasskey(request: FastifyRequest, userId: string): Promise<PasskeyOptions | null>;
}

function fail(
	reply: FastifyReply,
	status: number,
	code: ApiError["code"],
	message: string,
) {
	return reply.status(status).send({ code, message });
}

/** The session the request came with, as stored. */
export function sessionIdOf(request: FastifyRequest): string {
	// The auth plugin sets the token with the user, so a signed-in route has it.
	return hashSessionToken(request.sessionToken ?? "");
}

/**
 * A step-up proof holds for 30 minutes from when it was made, never
 * extended by activity (SPEC.md section 5.3, after NIST SP 800-63B).
 */
export const STEP_UP_WINDOW_MS = 30 * 60 * 1000;
/** How long a single-use proof for an every-time action waits to be used. */
const EVERY_TIME_PROOF_MS = 60 * 1000;

export interface StepUpState {
	/** This session must prove its factor before a listed action. */
	owed: boolean;
	/** When the open window closes; null when none is open. */
	windowExpiresAt: Date | null;
	/** The session row no longer exists: the session was signed out or replaced. */
	sessionGone?: true;
}

/**
 * Whether a session owes step-up proofs, and its window. Only a session the
 * second-factor check covers, that has passed it, owes them: SSO and course
 * launches rely on their provider, and a session still at the sign-in gate
 * is held there. The gate's own proof opens the first window.
 */
export async function stepUpState(
	db: Kysely<Database>,
	sessionId: string,
): Promise<StepUpState> {
	const row = await db
		.selectFrom("sessions")
		.innerJoin("users", "users.id", "sessions.user_id")
		.select([
			"sessions.second_factor_at",
			"sessions.method",
			"users.oidc_issuer",
			"users.oidc_subject",
		])
		.select((eb) =>
			eb
				.exists(
					eb
						.selectFrom("user_second_factors")
						.select("user_second_factors.id")
						.whereRef("user_second_factors.user_id", "=", "users.id"),
				)
				.as("has_factor"),
		)
		.where("sessions.id", "=", sessionId)
		.executeTakeFirst();
	if (!row) return { owed: false, windowExpiresAt: null, sessionGone: true };
	if (row.second_factor_at === null || !row.has_factor || !secondFactorApplies(row)) {
		return { owed: false, windowExpiresAt: null };
	}
	const closes = new Date(row.second_factor_at).getTime() + STEP_UP_WINDOW_MS;
	return { owed: true, windowExpiresAt: closes > Date.now() ? new Date(closes) : null };
}

/**
 * Single-use proofs for the every-time actions, by session and purpose: one
 * lapse time per proof, oldest first, so two proofs made before either is
 * used unlock two uses rather than one.
 */
const everyTimeProofs = new Map<string, number[]>();

function proofKey(sessionId: string, purpose: StepUpPurpose): string {
	return `${stableSessionKey(sessionId)}:${purpose}`;
}

/** The proofs of `key` that have not lapsed. */
function liveProofs(key: string, now: number): number[] {
	return (everyTimeProofs.get(key) ?? []).filter((lapses) => lapses > now);
}

/**
 * For tests only: the keys (`<session key>:<purpose>`) that still hold a
 * proof nobody has used. Read-only; a test fixture that reuses session IDs
 * checks that none of its sessions are left here.
 */
export function everyTimeProofKeysForTests(): string[] {
	const now = Date.now();
	return [...everyTimeProofs.keys()].filter((key) => liveProofs(key, now).length > 0);
}

/** Unlock one more use of an every-time action for this session. */
export function grantEveryTimeProof(sessionId: string, purpose: StepUpPurpose): void {
	const now = Date.now();
	for (const key of everyTimeProofs.keys()) {
		if (liveProofs(key, now).length === 0) everyTimeProofs.delete(key);
	}
	const key = proofKey(sessionId, purpose);
	everyTimeProofs.set(key, [...liveProofs(key, now), now + EVERY_TIME_PROOF_MS]);
}

/** Use up one of this session's proofs for the action; false when none is in time. */
function takeEveryTimeProof(sessionId: string, purpose: StepUpPurpose): boolean {
	const key = proofKey(sessionId, purpose);
	const [oldest, ...rest] = liveProofs(key, Date.now());
	if (rest.length > 0) everyTimeProofs.set(key, rest);
	else everyTimeProofs.delete(key);
	return oldest !== undefined;
}

/** Answer a refusal that the web turns into the step-up dialog. */
function refuseStepUp(reply: FastifyReply, need: StepUpNeed) {
	const body: StepUpRequiredError = {
		code: "STEP_UP_REQUIRED",
		message:
			need.kind === "window"
				? "Confirm it is you with your second factor to continue."
				: "Confirm it is you with your second factor each time you do this.",
		stepUp: need,
	};
	return reply.status(403).header("cache-control", "no-store").send(body);
}

/**
 * Check a listed action's step-up proof (SPEC.md section 5.3). API keys
 * proved the factor when they were made, so they pass. A session whose row
 * is gone since the request was authenticated (signed out or replaced
 * mid-request) is refused with 401. Returns whether
 * the action may go on; on a refusal the reply is already sent.
 */
export async function requireStepUp(
	db: Kysely<Database>,
	request: FastifyRequest,
	reply: FastifyReply,
	need: StepUpNeed,
): Promise<boolean> {
	if (request.apiKey || !request.user || !request.sessionToken) return true;
	const sessionId = sessionIdOf(request);
	const state = await stepUpState(db, sessionId);
	if (state.sessionGone) {
		fail(reply, 401, "UNAUTHORIZED", "authentication required");
		return false;
	}
	if (!state.owed) return true;
	const proved =
		need.kind === "window"
			? state.windowExpiresAt !== null
			: takeEveryTimeProof(sessionId, need.purpose);
	if (proved) return true;
	refuseStepUp(reply, need);
	return false;
}

/** The route policy's step-up check as a preHandler. */
export function stepUpPreHandler(
	db: Kysely<Database>,
	need: StepUpNeed,
): preHandlerAsyncHookHandler {
	return async function checkStepUp(request, reply) {
		await requireStepUp(db, request, reply, need);
	};
}

export function createStepUp(
	deps: { db: Kysely<Database>; config: ApiConfig },
	throttle: SecondFactorThrottle,
	options: {
		flow: StepUpFlow;
		/** Shown to an account that must set up a second factor before this action. */
		enrolMessage: string;
		/** A request with no code or passkey passes on this session's open step-up window. */
		acceptsWindow?: boolean;
	},
): StepUp {
	const { db, config } = deps;
	const { flow } = options;
	const key = secondFactorKey(config.SECOND_FACTOR_KEY);
	const rp = relyingParty(config.PUBLIC_URL);
	const challenges = createChallengeStore();

	/** One challenge per session, flow and account, so it answers only that action. */
	function challengeKey(request: FastifyRequest, userId: string): string {
		return `${stableSessionKey(sessionIdOf(request))}:${flow}:${userId}`;
	}

	async function hasPasskey(userId: string): Promise<boolean> {
		return (await listPasskeys(db, userId)).length > 0;
	}

	async function owed(userId: string): Promise<"verify" | "enrol" | null> {
		const row = await db
			.selectFrom("users")
			.select(["oidc_issuer", "oidc_subject"])
			.select((eb) =>
				eb
					.exists(
						eb
							.selectFrom("user_second_factors")
							.select("user_second_factors.id")
							.whereRef("user_second_factors.user_id", "=", "users.id"),
					)
					.as("has_factor"),
			)
			.where("id", "=", userId)
			.executeTakeFirst();
		if (!row || !accountNeedsSecondFactor(row)) return null;
		return row.has_factor ? "verify" : "enrol";
	}

	/** An authenticator or recovery code, throttled like the sign-in gate. */
	async function passCode(
		request: FastifyRequest,
		reply: FastifyReply,
		userId: string,
		code: string,
	): Promise<"passed" | "refused"> {
		const allowance = await throttle.allow(request, reply, userId, {
			sessionId: stableSessionKey(sessionIdOf(request)),
			eligible: isRecoveryCodeShape(code),
			passkeys: () => hasPasskey(userId),
		});
		if (!allowance) return "refused";
		const result =
			allowance.kind === "counted"
				? await checkSecondFactor(db, key, userId, code)
				: await useRecoveryCode(db, userId, code);
		await recordAudit(db, {
			actor: `user:${userId}`,
			target: userId,
			action: result.ok ? "auth.second_factor_verified" : "auth.second_factor_failed",
			result: result.ok ? "ok" : "failed",
			metadata: {
				...requestMetadata(request),
				...(result.ok ? { method: result.method } : {}),
				...(allowance.kind === "bypass" ? { bypass: true } : {}),
				flow,
			},
		});
		if (!result.ok) {
			fail(
				reply,
				403,
				"WRONG_CODE",
				"That code is not right. Try the newest code from your app, or a recovery code.",
			);
			return "refused";
		}
		// A bypass holds no receipt, so nothing on that path gives a count back.
		if (allowance.kind === "counted") await throttle.giveBack(allowance.receipt);
		return "passed";
	}

	/** A passkey answer to this session's challenge, checked against this account's passkeys only. */
	async function passPasskey(
		request: FastifyRequest,
		reply: FastifyReply,
		userId: string,
		credential: Credential,
	): Promise<"passed" | "refused"> {
		// As at the gate, a passkey may pass a refused count (ADR 0053).
		const allowance = await throttle.allow(request, reply, userId, {
			sessionId: stableSessionKey(sessionIdOf(request)),
			eligible: true,
			passkeys: async () => true,
		});
		if (!allowance) return "refused";
		const challenge = challenges.take(challengeKey(request, userId));
		if (challenge === null) {
			// No passkey was checked, so this request's own try is returned.
			if (allowance.kind === "counted") await throttle.giveBack(allowance.receipt);
			fail(
				reply,
				400,
				"PASSKEY_EXPIRED",
				"That took too long. Try your passkey again.",
			);
			return "refused";
		}
		const result = await checkPasskey(
			db,
			rp,
			userId,
			credential as unknown as AuthenticationResponseJSON,
			challenge,
		);
		await recordAudit(db, {
			actor: `user:${userId}`,
			target: userId,
			action: result.ok ? "auth.second_factor_verified" : "auth.second_factor_failed",
			result: result.ok ? "ok" : "failed",
			metadata: {
				...requestMetadata(request),
				kind: "webauthn",
				...(result.ok
					? { method: "webauthn", factorId: result.factorId }
					: { reason: result.reason }),
				...(allowance.kind === "bypass" ? { bypass: true } : {}),
				flow,
			},
		});
		if (!result.ok) {
			fail(
				reply,
				403,
				"WRONG_PASSKEY",
				"That passkey did not work. Try again, or use your authenticator app or a recovery code.",
			);
			return "refused";
		}
		if (allowance.kind === "counted") await throttle.giveBack(allowance.receipt);
		return "passed";
	}

	return {
		owed,
		hasPasskey,
		async pass(request, reply, userId, proof) {
			const status = await owed(userId);
			if (status === null) return "not_needed";
			if (status === "enrol") {
				fail(reply, 403, "SECOND_FACTOR_REQUIRED", options.enrolMessage);
				return "refused";
			}
			if (proof.credential !== undefined) {
				return passPasskey(request, reply, userId, proof.credential);
			}
			if (proof.code === undefined && options.acceptsWindow) {
				const state = await stepUpState(db, sessionIdOf(request));
				if (state.owed && state.windowExpiresAt !== null) return "passed";
				refuseStepUp(reply, { kind: "window" });
				return "refused";
			}
			if (proof.code === undefined) {
				fail(
					reply,
					403,
					"SECOND_FACTOR_REQUIRED",
					"Enter a code from your authenticator app, or a recovery code.",
				);
				return "refused";
			}
			return passCode(request, reply, userId, proof.code);
		},
		async startPasskey(request, userId) {
			const passkeys = await listPasskeys(db, userId);
			if (passkeys.length === 0) return null;
			const passkeyOptions = await passkeyAuthenticationOptions(
				rp,
				passkeys.map((p) => p.passkey),
			);
			challenges.put(challengeKey(request, userId), passkeyOptions.challenge);
			return { ...passkeyOptions };
		},
	};
}
