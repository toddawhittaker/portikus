import {
	ApiError as ApiErrorBody,
	type StepUpNeed,
	StepUpRequiredError,
} from "@portikus/contracts";
import type { ZodType } from "zod";
import { promptStepUp } from "./stepUpPrompt.js";

/** The fallback sentence when an error carries no message of its own (SPEC.md §28). */
export const SOMETHING_WENT_WRONG = "Something went wrong. Please try again.";

/** Thrown when the API says the session is gone (401), so the app must log in again. */
export class SessionEndedError extends Error {
	constructor() {
		super("Your session has ended. Please sign in again.");
		this.name = "SessionEndedError";
	}
}

/** Thrown for any other error response (SPEC.md §27 error body). */
export class ApiError extends Error {
	readonly status: number;
	readonly code: string | undefined;
	/** What a `STEP_UP_REQUIRED` refusal asks for (SPEC.md section 5.3). */
	readonly stepUp: StepUpNeed | undefined;

	constructor(status: number, message: string, code?: string, stepUp?: StepUpNeed) {
		super(message);
		this.name = "ApiError";
		this.status = status;
		this.code = code;
		this.stepUp = stepUp;
	}
}

/** The person closed the step-up dialog, so the action was not sent again. */
export class StepUpCancelledError extends ApiError {
	constructor() {
		super(403, "Cancelled. Nothing was changed.", "STEP_UP_CANCELLED");
		this.name = "StepUpCancelledError";
	}
}

/** Turn an error response into the error the caller should see (SPEC.md §27). */
export async function toApiError(response: Response): Promise<Error> {
	if (response.status === 401) return new SessionEndedError();
	const body = await response.json().catch(() => null);
	const parsed = ApiErrorBody.safeParse(body);
	const stepUp = StepUpRequiredError.safeParse(body);
	return new ApiError(
		response.status,
		parsed.success ? parsed.data.message : SOMETHING_WENT_WRONG,
		parsed.success ? parsed.data.code : undefined,
		stepUp.success ? stepUp.data.stepUp : undefined,
	);
}

/**
 * Ask for the proof a refusal names. Resolves once it is made; throws the
 * refusal when nothing can ask, and StepUpCancelledError on Cancel.
 */
async function proveFor(refusal: ApiError): Promise<void> {
	const asked = refusal.stepUp ? promptStepUp(refusal.stepUp) : null;
	if (asked === null) throw refusal;
	if (!(await asked)) throw new StepUpCancelledError();
}

/** Calls in flight that may give the session a new ID (SPEC.md section 5.3). */
const sessionChanges = new Set<Promise<Response>>();
/** How many such calls have answered, so a request can tell one answered while it was out. */
let sessionChangesAnswered = 0;

/**
 * Fetch `input`. A step-up proof, and passing a sign-in gate (second factor,
 * password change, acceptable use), give the session a new ID, and a request
 * sent before that answer set the new cookie is refused with 401 (SPEC.md
 * section 5.3). Such a request is sent once more after the change answers,
 * rather than ending the session; a 401 with no change under way is final.
 */
async function sendFollowingNewSession(
	input: string,
	init: RequestInit | undefined,
	changesSession = false,
): Promise<Response> {
	const send = () => fetch(input, { credentials: "same-origin", ...init });
	if (changesSession) {
		const sent = send();
		sessionChanges.add(sent);
		try {
			return await sent;
		} finally {
			sessionChanges.delete(sent);
			sessionChangesAnswered += 1;
		}
	}
	const answeredBefore = sessionChangesAnswered;
	const response = await send();
	if (response.status !== 401) return response;
	if (sessionChanges.size === 0 && sessionChangesAnswered === answeredBefore) {
		return response;
	}
	await Promise.allSettled([...sessionChanges]);
	return send();
}

/**
 * Fetch `input` and parse the response through `schema`. A 204 resolves to
 * undefined, which is why callers of a no-content route pass a schema that
 * accepts it. An action refused for want of a step-up proof asks for one
 * and is sent once more (SPEC.md section 5.3); the refusal came before the
 * action ran, so sending it again does it once.
 */
export async function request<T>(
	schema: ZodType<T>,
	input: string,
	init?: RequestInit,
	options: { changesSession?: boolean } = {},
): Promise<T> {
	const send = () => sendFollowingNewSession(input, init, options.changesSession);
	let response = await send();

	if (!response.ok) {
		const error = await toApiError(response);
		if (!(error instanceof ApiError) || error.code !== "STEP_UP_REQUIRED") throw error;
		await proveFor(error);
		response = await send();
		if (!response.ok) throw await toApiError(response);
	}

	if (response.status === 204) {
		return undefined as T;
	}

	return schema.parse(await response.json());
}

/**
 * Send `body` as JSON and parse the response through `schema`, as `request`
 * does. `keepalive` lets the browser finish the call after the page is gone.
 */
export function sendJson<T>(
	schema: ZodType<T>,
	input: string,
	body: unknown,
	method: "POST" | "PUT" | "PATCH" | "DELETE" = "POST",
	options: { keepalive?: boolean; changesSession?: boolean } = {},
): Promise<T> {
	return request(
		schema,
		input,
		{
			method,
			headers: { "content-type": "application/json" },
			body: JSON.stringify(body),
			...(options.keepalive ? { keepalive: true } : {}),
		},
		{ changesSession: options.changesSession ?? false },
	);
}

/**
 * What to show for a failed call: the API's own sentence, or the fallback.
 * Never a raw exception message, which is not in the user's terms (SPEC.md section 28).
 */
export function errorText(
	error: unknown,
	fallback: string = SOMETHING_WENT_WRONG,
): string {
	if (error instanceof ApiError) return error.message;
	return fallback;
}
