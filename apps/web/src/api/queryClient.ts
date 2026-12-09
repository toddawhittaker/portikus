import { MutationCache, QueryCache, QueryClient } from "@tanstack/react-query";
import { ApiError, SessionEndedError } from "./request.js";
import { sessionEnded } from "./sessionEnded.js";

/** Codes the server answers while a session gate holds the account (SPEC.md section 5.3). */
const GATE_CODES = new Set([
	"SECOND_FACTOR_REQUIRED",
	"PASSWORD_CHANGE_REQUIRED",
	"ACCEPTABLE_USE_REQUIRED",
	// Also the 409 of a share or live help start in a closed course; refetching
	// the session then changes nothing, so it is harmless.
	"COURSE_CLOSED",
	// Staff only was turned on mid-session (SPEC.md section 5.1).
	"STAFF_ONLY",
]);

/**
 * One QueryClient for the app. Every query and mutation goes through
 * `request`, so a lost session (401) can be handled in one place.
 */
export function createQueryClient(): QueryClient {
	const handle = (error: unknown) => {
		if (error instanceof SessionEndedError) sessionEnded();
		// A gate that closed mid-session (a new statement): refetch the session,
		// so the router sends the page to the gate (SPEC.md section 5.1).
		if (error instanceof ApiError && GATE_CODES.has(error.code ?? "")) {
			void client.invalidateQueries({ queryKey: ["me"], exact: true });
		}
	};
	const client = new QueryClient({
		queryCache: new QueryCache({ onError: handle }),
		mutationCache: new MutationCache({ onError: handle }),
		defaultOptions: {
			queries: {
				// A lost session is not worth retrying, and neither is a 404.
				retry: false,
				refetchOnWindowFocus: true,
				staleTime: 5_000,
			},
		},
	});
	return client;
}
