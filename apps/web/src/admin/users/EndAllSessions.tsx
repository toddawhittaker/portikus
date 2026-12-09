import { Button, useToast } from "@portikus/ui";
import { useState } from "react";
import { IncidentConfirm } from "../incident/IncidentConfirm.js";
import { useEndAllSessions } from "../incident/queries.js";

const count = new Intl.NumberFormat("en");

/** "Ended 12 sessions and 3 preview sessions." with the right plurals. */
export function endedText(sessions: number, previewSessions: number): string {
	const noun = (n: number, word: string) =>
		`${count.format(n)} ${word}${n === 1 ? "" : "s"}`;
	return `Ended ${noun(sessions, "session")} and ${noun(previewSessions, "preview session")}.`;
}

/**
 * End every session but the caller's, the first step of an incident
 * (SPEC.md sections 5.3 and 20.1). It signs out students, instructors and
 * other administrators and closes every preview. It asks for a second-factor
 * proof every time, and it leaves API keys, accounts and workspaces alone.
 */
export function EndAllSessions() {
	const [asking, setAsking] = useState(false);
	const end = useEndAllSessions();
	const toast = useToast();
	return (
		<>
			<Button
				id="end-all-sessions"
				data-testid="end-all-sessions"
				onClick={() => setAsking(true)}
			>
				End every session…
			</Button>
			{asking ? (
				<IncidentConfirm
					id="end-all-sessions-dialog"
					title="End every session?"
					description="Everyone but you is signed out and every preview closes. Open terminals close within moments. Your own session stays, so you are not signed out. If people sign in through a single sign-on provider, it may sign them straight back in: turn on staff only in Settings, or disable their accounts."
					lost={["Every other sign-in", "Every other preview session"]}
					survives={["Your own session", "API keys", "Accounts and workspaces"]}
					confirmLabel="End every session"
					run={async () => {
						const ended = await end.mutateAsync();
						toast.show({
							tone: "success",
							title: "Every other session has ended",
							children: `${endedText(ended.sessions, ended.previewSessions)} Your own session stays.`,
							// Counts to read and keep, so it waits to be dismissed.
							persistent: true,
						});
					}}
					onClose={() => setAsking(false)}
				/>
			) : null}
		</>
	);
}
