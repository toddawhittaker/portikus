/**
 * The part of a project's layout that belongs to this browser rather than to
 * the saved document: which tab is selected and where the cursor and scroll
 * sit in each open file (SPEC.md §7.5 says the selected tab is browser-local).
 * It lives in localStorage, which some browsers refuse, so every
 * access is guarded.
 */

export interface LocalLayout {
	activeTabId: string | null;
	/** Monaco's own view state per project-relative path, opaque to us. */
	viewStates: Record<string, unknown>;
}

const PREFIX = "portikus.layout.";
// The signed-in user whose layouts this browser keeps. In localStorage so
// every tab sees a sign-out or a new sign-in, not only the tab it happened in.
const OWNER = "portikus.layoutOwner";
// The user this tab loaded for, so a tab left open across a sign-out writes nothing.
let tabUser: string | null = null;

function key(projectId: string): string {
	return `${PREFIX}${projectId}`;
}

export function readLocalLayout(projectId: string): LocalLayout | null {
	try {
		const raw = localStorage.getItem(key(projectId));
		if (raw === null) return null;
		const parsed: unknown = JSON.parse(raw);
		if (typeof parsed !== "object" || parsed === null) return null;
		const record = parsed as Partial<LocalLayout>;
		const activeTabId =
			typeof record.activeTabId === "string" ? record.activeTabId : null;
		const viewStates =
			typeof record.viewStates === "object" && record.viewStates !== null
				? (record.viewStates as Record<string, unknown>)
				: {};
		return { activeTabId, viewStates };
	} catch {
		// Unreadable or corrupt: the student simply starts on the first tab.
		return null;
	}
}

export function writeLocalLayout(projectId: string, state: LocalLayout): void {
	try {
		// A tab closing or redirecting after a sign-out would otherwise write its layout back.
		if (tabUser === null || localStorage.getItem(OWNER) !== tabUser) return;
		localStorage.setItem(key(projectId), JSON.stringify(state));
	} catch {
		// A full or blocked store only costs the cursor position.
	}
}

/**
 * Forget every project's browser-local layout. Called at sign-out so the next
 * person to use this browser does not inherit the last one's open tabs and
 * cursor positions (SPEC.md §24.2).
 */
export function clearLocalLayouts(): void {
	try {
		localStorage.removeItem(OWNER);
		const doomed: string[] = [];
		for (let at = 0; at < localStorage.length; at += 1) {
			const name = localStorage.key(at);
			if (name?.startsWith(PREFIX)) doomed.push(name);
		}
		for (const name of doomed) localStorage.removeItem(name);
	} catch {
		// A blocked store has nothing to clear.
	}
}

/**
 * Record that this tab belongs to the signed-in user, and that their layouts
 * are the ones this browser keeps. Called whenever the app learns who is
 * signed in, so a failed sign-out leaves saving working (SPEC.md §24.2).
 */
export function claimLocalLayouts(userId: string): void {
	// A tab already showing another user's project keeps that user, so it can
	// never write their layout into this user's storage once the owner changes.
	tabUser ??= userId;
	try {
		localStorage.setItem(OWNER, userId);
	} catch {
		// A blocked store saves nothing anyway.
	}
}

/**
 * Forget who owns this browser's layouts, without touching the layouts. Called
 * when `/auth/me` answers 401: a tab that gets there is about to flush, and
 * with no owner it writes nothing, even if a request already in flight at
 * sign-out had claimed the owner again (SPEC.md §24.2).
 */
export function dropLayoutOwner(): void {
	try {
		localStorage.removeItem(OWNER);
	} catch {
		// A blocked store saves nothing anyway.
	}
}
