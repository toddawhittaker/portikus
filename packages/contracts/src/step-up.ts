import { z } from "zod";
import { PasskeyCredential } from "./auth.js";

/**
 * The step-up proof for sensitive actions (SPEC.md section 5.3). Most listed
 * actions accept a proof made in the same session within the last 30
 * minutes ("window"); exporting the backup key, opening the root shell and
 * the incident actions take a single-use proof made just before, every time
 * ("every_time").
 */
export const StepUpKind = z.enum(["window", "every_time"]);
export type StepUpKind = z.infer<typeof StepUpKind>;

/**
 * The actions that ask for their own proof every time: the backup key, the
 * root shell and the four incident actions (audit export, audit retention
 * hold, end every session, staff only).
 */
export const StepUpPurpose = z.enum([
	"backup_key_export",
	"root_shell",
	"audit_export",
	"audit_hold",
	"end_sessions",
	"staff_only",
]);
export type StepUpPurpose = z.infer<typeof StepUpPurpose>;

/** What a refused action needs: any recent proof, or a proof made for this purpose. */
export const StepUpNeed = z.discriminatedUnion("kind", [
	z.object({ kind: z.literal("window") }),
	z.object({ kind: z.literal("every_time"), purpose: StepUpPurpose }),
]);
export type StepUpNeed = z.infer<typeof StepUpNeed>;

/** The 403 body of an action refused for want of a step-up proof. */
export const StepUpRequiredError = z.object({
	code: z.literal("STEP_UP_REQUIRED"),
	message: z.string(),
	stepUp: StepUpNeed,
});
export type StepUpRequiredError = z.infer<typeof StepUpRequiredError>;

/** `GET /me/step-up`: whether this session must prove its factor, and until when a proof holds. */
export const StepUpStatus = z.object({
	/** False for SSO and course-launch sessions, whose second factor lives at the provider. */
	needed: z.boolean(),
	/** When the current window closes; null when no proof is open. */
	windowExpiresAt: z.string().datetime().nullable(),
	/** The account has a passkey, so the dialog may offer one. */
	passkey: z.boolean(),
});
export type StepUpStatus = z.infer<typeof StepUpStatus>;

/**
 * `POST /me/step-up`: a code (authenticator or recovery) or a passkey
 * answer from `POST /me/step-up/passkey/start`, exactly one. With a
 * purpose, the proof also unlocks that every-time action once.
 */
export const StepUpRequest = z
	.object({
		purpose: StepUpPurpose.optional(),
		code: z.string().trim().min(1).max(64).optional(),
		credential: PasskeyCredential.optional(),
	})
	.strict()
	.refine((body) => (body.code === undefined) !== (body.credential === undefined), {
		message: "Send a code or a passkey, exactly one.",
	});
export type StepUpRequest = z.infer<typeof StepUpRequest>;

/** `POST /me/step-up` succeeded: the session has a new ID and an open window. */
export const StepUpResult = z.object({
	windowExpiresAt: z.string().datetime(),
	/** Echoes the request's purpose: that action is unlocked once, for about a minute. */
	purpose: StepUpPurpose.nullable(),
});
export type StepUpResult = z.infer<typeof StepUpResult>;
