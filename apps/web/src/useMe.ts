import { COURSE_CLOSED_PATH, MeResponse, STAFF_ONLY_PATH } from "@portikus/contracts";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { ApiError, request, SessionEndedError } from "./api/request.js";
import { editorSettingsKey } from "./editor/settingsQueries.js";
import { claimLocalLayouts, dropLayoutOwner } from "./layout/local.js";
import { paneZoomsFor } from "./layout/paneZoomKeeper.js";

export type MeUser = MeResponse;

export { COURSE_CLOSED_PATH, STAFF_ONLY_PATH };

export type MeState =
	| { status: "loading" }
	| { status: "anonymous" }
	| { status: "forbidden" }
	| { status: "authenticated"; user: MeUser };

/**
 * Reads the current session from `GET /auth/me`. A 401 means nobody is
 * signed in; a 403 means the account exists but has no access to Portikus
 * (SPEC.md §5.2), which the not-authorized page explains.
 */
export function useMe(): MeState {
	const client = useQueryClient();
	const query = useQuery({
		queryKey: ["me"],
		// A 401 here is the normal signed-out answer, not a lost session, so it
		// is caught rather than left to the QueryClient's session handler.
		queryFn: async (): Promise<MeState> => {
			try {
				const user = await request(MeResponse, "/auth/me");
				// Layouts are saved for the signed-in user only (SPEC.md §24.2).
				claimLocalLayouts(user.id);
				// A different user's settings may already be cached, and their queryFn
				// is what seeds the pane zooms, so make it run again.
				if (paneZoomsFor(user.id)) {
					void client.invalidateQueries({ queryKey: editorSettingsKey, exact: true });
				}
				return { status: "authenticated", user };
			} catch (error) {
				if (error instanceof SessionEndedError) {
					dropLayoutOwner();
					return { status: "anonymous" };
				}
				if (error instanceof ApiError && error.status === 403) {
					return { status: "forbidden" };
				}
				throw error;
			}
		},
	});

	if (query.data) return query.data;
	if (query.isError) return { status: "anonymous" };
	return { status: "loading" };
}

/**
 * The page of the first gate still holding this account, or null when none
 * does. The same order as the server's (SPEC.md sections 5.1 and 24.13).
 */
export function gatePath(
	me: MeState,
):
	| "/second-factor"
	| "/change-password"
	| "/acceptable-use"
	| typeof COURSE_CLOSED_PATH
	| typeof STAFF_ONLY_PATH
	| null {
	if (me.status !== "authenticated") return null;
	// First, as on the server: a student meets nothing else while the site is staff only.
	if (me.user.staffOnly) return STAFF_ONLY_PATH;
	if (me.user.secondFactor === "verify") return "/second-factor";
	if (me.user.mustChangePassword) return "/change-password";
	if (me.user.secondFactor === "enrol") return "/second-factor";
	if (me.user.mustAcceptUse) return "/acceptable-use";
	// Every course of this student is closed: downloads only (SPEC.md section 5.2).
	if (me.user.postCourse) return COURSE_CLOSED_PATH;
	return null;
}
