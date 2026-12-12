import type { ServerMessage } from "@portikus/contracts";

/** Tells one owner socket a project's layout moved to `version`. */
export type LayoutListener = (projectId: string, version: number) => void;

/**
 * The owner's open workspace sockets, so a layout save can tell the owner's
 * other browsers (SPEC.md §7.5). Administrator sockets are never added, so
 * announcements reach the owner only (SPEC.md §24).
 */
export interface WorkspaceHub {
	/** Adds an owner socket's listener; the returned function removes it. */
	add(workspaceId: string, listener: LayoutListener): () => void;
	announceLayout(workspaceId: string, projectId: string, version: number): void;
}

export function layoutMessage(projectId: string, version: number): string {
	const message: ServerMessage = { type: "layout", projectId, version };
	return JSON.stringify(message);
}

export function createWorkspaceHub(): WorkspaceHub {
	const listeners = new Map<string, Set<LayoutListener>>();

	return {
		add(workspaceId, listener) {
			let set = listeners.get(workspaceId);
			if (!set) {
				set = new Set();
				listeners.set(workspaceId, set);
			}
			set.add(listener);
			return () => {
				const current = listeners.get(workspaceId);
				if (!current) return;
				current.delete(listener);
				if (current.size === 0) listeners.delete(workspaceId);
			};
		},
		announceLayout(workspaceId, projectId, version) {
			for (const listener of listeners.get(workspaceId) ?? []) {
				listener(projectId, version);
			}
		},
	};
}
