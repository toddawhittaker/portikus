import { type StepUpPurpose, StepUpStatus } from "@portikus/contracts";
import { useQuery } from "@tanstack/react-query";
import { request, StepUpCancelledError } from "../api/request.js";
import { promptStepUp } from "../api/stepUpPrompt.js";

/** The session's step-up state (SPEC.md section 5.3); a proof refreshes it. */
export const STEP_UP_STATUS_KEY = ["me", "step-up"];

function fetchStatus(): Promise<StepUpStatus> {
	return request(StepUpStatus, "/me/step-up");
}

/** A proof made in this session within the last 30 minutes still holds. */
export function windowOpen(
	status: StepUpStatus | undefined,
	now = Date.now(),
): boolean {
	if (!status?.windowExpiresAt) return false;
	return Date.parse(status.windowExpiresAt) > now;
}

export function useStepUpStatus(enabled: boolean) {
	// The window closes with time, not with any change here, so never trust a cached answer.
	return useQuery({
		queryKey: STEP_UP_STATUS_KEY,
		queryFn: fetchStatus,
		enabled,
		staleTime: 0,
	});
}

/**
 * Ask for the proof before an action that cannot show a refusal in time:
 * every time for an every-time purpose, otherwise only while the window is
 * closed. Sessions that owe no proof (SSO, course launch) go straight on.
 * Throws StepUpCancelledError on Cancel.
 */
export async function confirmFirst(purpose?: StepUpPurpose): Promise<void> {
	const status = await fetchStatus();
	if (!status.needed) return;
	if (purpose === undefined && windowOpen(status)) return;
	const asked = promptStepUp(
		purpose === undefined ? { kind: "window" } : { kind: "every_time", purpose },
	);
	if (asked !== null && !(await asked)) throw new StepUpCancelledError();
}
