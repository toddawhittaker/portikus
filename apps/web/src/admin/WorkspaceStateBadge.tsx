import {
	DesiredState,
	type PendingOperation,
	WorkspaceState,
} from "@portikus/contracts";
import {
	Badge,
	StateBadge,
	type DesiredState as UiDesiredState,
	type WorkspaceState as UiWorkspaceState,
} from "@portikus/ui";
import { PENDING_LABEL } from "../shell/StatusBar.js";

type Same<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;
// The ui package cannot import contracts, so its copy of the states is checked here.
const uiStatesMatchContracts: Same<UiWorkspaceState, WorkspaceState> &
	Same<UiDesiredState, DesiredState> = true;
void uiStatesMatchContracts;

/**
 * A state the badge knows is drawn as one; anything newer shows its raw name.
 * A pending rebuild or reset wins, drawn like the student's status.
 */
export function WorkspaceStateBadge({
	state,
	desiredState,
	pendingOperation,
	statusRole,
}: {
	state: string;
	desiredState: string;
	pendingOperation?: PendingOperation | null;
	/** In a table cell or inside a status wrapper, so it is not its own live region. */
	statusRole?: boolean;
}) {
	const known = WorkspaceState.safeParse(state);
	if (pendingOperation) {
		return (
			<StateBadge
				state={known.data ?? "starting"}
				moving={true}
				plain={true}
				label={PENDING_LABEL[pendingOperation]}
				statusRole={statusRole}
			/>
		);
	}
	if (!known.success) return <Badge tone="neutral">{state}</Badge>;
	return (
		<StateBadge
			state={known.data}
			// An ordinary state is a dot and a word; only an error is a filled badge.
			plain={known.data !== "error"}
			statusRole={statusRole}
			desiredState={DesiredState.safeParse(desiredState).data}
		/>
	);
}
