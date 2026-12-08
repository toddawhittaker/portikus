import { reinstallRunLine, type Terminal } from "@portikus/contracts";
import { useContext } from "react";
import { LayoutStoreContext } from "../layout/store.js";
import { queueTerminalInput } from "../terminal/pendingInput.js";
import { useTerminals } from "../terminal/useTerminals.js";

/** What the terminal Run now opens is called. */
const REINSTALL_TERMINAL_NAME = "Reinstall packages";

/**
 * **Run now** for the reinstall list (SPEC.md §22.3): a new terminal in the
 * open project, with the keyboard in it, that is sent
 * `sudo apt install -y <names>` once its shell is attached. The browser types
 * the line; the API is only asked for an ordinary new terminal (SPEC.md
 * §10.2). Nothing is created unless every name is a Debian package name. A
 * failed create is the terminals hook's own toast.
 */
export function useRunReinstall(
	workspaceId: string,
	projectId: string | undefined,
): (names: string[]) => Promise<void> {
	const layout = useContext(LayoutStoreContext);
	const terminals = useTerminals(workspaceId, projectId ?? "", false);
	return async (names) => {
		const line = reinstallRunLine(names);
		if (line === null || layout === null || !projectId) return;
		let created: Terminal;
		try {
			created = await terminals.create({ name: REINSTALL_TERMINAL_NAME });
		} catch {
			return;
		}
		// Queued before the pane exists, so its first output finds the line.
		queueTerminalInput(created.id, line);
		layout.getState().addTab(created.id);
		layout.getState().setFocused(created.id);
		terminals.refetch();
	};
}
