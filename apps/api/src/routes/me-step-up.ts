import { requireUser } from "@portikus/auth";
import {
	type PasskeyOptions,
	StepUpRequest,
	type StepUpResult,
	type StepUpStatus,
} from "@portikus/contracts";
import type { FastifyInstance, FastifyReply } from "fastify";
import { toAuthOptions } from "../auth-options.js";
import type { ServerDeps } from "../deps.js";
import { parseFieldsOr400, sendError } from "../http.js";
import type { SecondFactorThrottle } from "../second-factor-throttle.js";
import { rotateSession } from "../sessions/rotate.js";
import {
	createStepUp,
	grantEveryTimeProof,
	sessionIdOf,
	stepUpState,
} from "../sessions/step-up.js";

/**
 * The step-up proof for sensitive actions (SPEC.md section 5.3): a code or
 * a passkey proved again inside a signed-in session. Success opens a
 * 30-minute window counted from now and gives the session a new ID; with
 * a purpose it also unlocks that every-time action once.
 */
export function registerMeStepUpRoutes(
	app: FastifyInstance,
	deps: ServerDeps,
	throttle: SecondFactorThrottle,
): void {
	const { db, config } = deps;
	const auth = toAuthOptions(config);
	const stepUp = createStepUp(deps, throttle, {
		flow: "step_up",
		enrolMessage: "Set up two-step sign-in first.",
	});

	function notNeeded(reply: FastifyReply) {
		return sendError(
			reply,
			400,
			"VALIDATION_FAILED",
			"This session needs no second-factor check.",
		);
	}

	app.get("/me/step-up", async (request, reply) => {
		const user = requireUser(request);
		const state = await stepUpState(db, sessionIdOf(request));
		const body: StepUpStatus = {
			needed: state.owed,
			windowExpiresAt: state.windowExpiresAt?.toISOString() ?? null,
			passkey: state.owed && (await stepUp.hasPasskey(user.id)),
		};
		return reply.header("cache-control", "no-store").send(body);
	});

	app.post("/me/step-up/passkey/start", async (request, reply) => {
		const user = requireUser(request);
		if (!(await stepUpState(db, sessionIdOf(request))).owed) return notNeeded(reply);
		const options = await stepUp.startPasskey(request, user.id);
		if (options === null) {
			return sendError(
				reply,
				400,
				"NO_PASSKEY",
				"This account has no passkey. Use your authenticator app or a recovery code.",
			);
		}
		const body: PasskeyOptions = options;
		return reply.header("cache-control", "no-store").send(body);
	});

	app.post("/me/step-up", async (request, reply) => {
		const user = requireUser(request);
		// The body may carry a code, so a refusal names only the fields.
		const input = parseFieldsOr400(StepUpRequest, request.body ?? {}, reply);
		if (!input) return reply;
		if (!(await stepUpState(db, sessionIdOf(request))).owed) return notNeeded(reply);
		const checked = await stepUp.pass(request, reply, user.id, input);
		if (checked === "refused") return reply;
		if (checked === "not_needed") return notNeeded(reply);
		// Signed out, or another proof took the ID, while this one was checked.
		if (
			!(await rotateSession(db, auth, request, reply, { secondFactorPassed: true }))
		) {
			return sendError(reply, 401, "UNAUTHORIZED", "authentication required");
		}
		const sessionId = sessionIdOf(request);
		if (input.purpose !== undefined) grantEveryTimeProof(sessionId, input.purpose);
		const { windowExpiresAt } = await stepUpState(db, sessionId);
		if (windowExpiresAt === null) throw new Error("a step-up proof opened no window");
		const body: StepUpResult = {
			windowExpiresAt: windowExpiresAt.toISOString(),
			purpose: input.purpose ?? null,
		};
		return reply.header("cache-control", "no-store").send(body);
	});
}
