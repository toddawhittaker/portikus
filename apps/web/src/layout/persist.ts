/**
 * Loading and saving one project's layout (SPEC.md §7.5). The layout is read
 * on mount and written back at most once a second after a structural change.
 * Each save names the version it was based on; a stale one is refused, and
 * the browser then takes the server's layout. A save from another browser is
 * announced on the workspace socket, and this browser loads it. The selected
 * tab and each open file's cursor and scroll position are browser-local, so
 * they go to localStorage rather than to the server (local.ts).
 */
import { ProjectLayout } from "@portikus/contracts";
import { useToast } from "@portikus/ui";
import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { ApiError, toApiError } from "../api/request.js";
import { sessionEnded } from "../api/sessionEnded.js";
import { terminalsKey } from "../terminal/useTerminals.js";
import { onLayoutAnnounced } from "./announcements.js";
import { readLocalLayout, writeLocalLayout } from "./local.js";
import type { LayoutStore } from "./store.js";
import { emptyLayout, filePaths } from "./tree.js";

const SAVE_DEBOUNCE_MS = 1_000;
const LOCAL_SAVE_DEBOUNCE_MS = 300;
// Browsers refuse a keepalive request once the page's keepalive bodies pass
// 64 KiB in all, so a bigger layout goes as an ordinary request.
const KEEPALIVE_MAX_BYTES = 60 * 1024;

function layoutUrl(workspaceId: string, projectId: string): string {
	return `/workspaces/${workspaceId}/projects/${projectId}/layout`;
}

/**
 * The version an ETag header names, or null. Caddy's gzip turns `"5"` into
 * `"5-gzip"`, so an encoding suffix is accepted.
 */
function versionOf(response: Response): number | null {
	const match = /^"(\d+)(?:-[a-z]+)?"$/.exec(response.headers.get("etag") ?? "");
	return match ? Number(match[1]) : null;
}

/** The saved layout (undefined when there is none) and its version. */
async function readLayout(
	url: string,
): Promise<{ layout: ProjectLayout | undefined; version: number | null }> {
	const response = await fetch(url, { credentials: "same-origin" });
	if (!response.ok) throw await toApiError(response);
	const version = versionOf(response);
	if (response.status === 204) return { layout: undefined, version };
	return { layout: ProjectLayout.parse(await response.json()), version };
}

/** Saves the layout over version `basedOn` and returns the version the server gave it. */
async function sendLayout(
	url: string,
	layout: ProjectLayout,
	basedOn: number | null | undefined,
	keepalive = false,
): Promise<number | null> {
	const body = JSON.stringify(layout);
	const response = await fetch(url, {
		method: "PUT",
		credentials: "same-origin",
		// Leaving the page cancels an ordinary request, so a tab closed just
		// before a reload would come back. keepalive lets the browser finish it.
		keepalive:
			keepalive && new TextEncoder().encode(body).length <= KEEPALIVE_MAX_BYTES,
		headers: {
			"content-type": "application/json",
			"if-match": `"${basedOn ?? 0}"`,
		},
		body,
	});
	if (!response.ok) throw await toApiError(response);
	return versionOf(response);
}

/**
 * Returns true once the saved layout has been read (or found to be missing),
 * so the caller does not reconcile an empty layout over a saved one.
 */
export function useLayoutPersistence(
	workspaceId: string,
	projectId: string,
	store: LayoutStore,
): boolean {
	// The URL whose layout is in, so a switch never reports the old one as loaded.
	const [loadedUrl, setLoadedUrl] = useState<string | null>(null);
	const toast = useToast();
	const queryClient = useQueryClient();

	useEffect(() => {
		let cancelled = false;
		let loaded = false;
		let saving: Promise<number | null> | null = null;
		// The version the save in flight was based on.
		let savingBase: number | null | undefined;
		// The newest version announced for this project.
		let announced = -1;
		const url = layoutUrl(workspaceId, projectId);

		// Put back the selected tab and the editor view states before the saved
		// layout arrives, so its load keeps the tab this browser was on.
		const local = readLocalLayout(projectId);
		if (local) store.getState().restoreLocal(local);

		function failed(error: unknown) {
			if (error instanceof Error && error.name === "SessionEndedError") sessionEnded();
			// Other failures are not worth an error screen: the layout is a
			// convenience, and the next announcement or change tries again.
		}

		/** Take the server's layout when it is newer than the one here. */
		async function loadRemote() {
			try {
				const { layout, version } = await readLayout(url);
				if (cancelled || version === null) return;
				store.getState().loadRemote(layout ?? emptyLayout(), version);
				// Its panes may name terminals this browser has not listed yet.
				void queryClient.invalidateQueries({
					queryKey: terminalsKey(workspaceId, projectId),
				});
			} catch (error) {
				failed(error);
			}
		}

		/** Our own save's echo is not newer than what we hold, so it is ignored. */
		function catchUp() {
			if (!loaded || saving !== null || cancelled) return;
			if (announced > (store.getState().version ?? -1)) void loadRemote();
		}

		async function load() {
			try {
				const { layout, version } = await readLayout(url);
				if (cancelled) return;
				if (layout) store.getState().load(layout, version ?? undefined);
				else if (version !== null) store.getState().setVersion(version);
			} catch (error) {
				failed(error);
			} finally {
				if (!cancelled) {
					loaded = true;
					setLoadedUrl(url);
					catchUp();
				}
			}
		}
		void load();

		const stopListening = onLayoutAnnounced(workspaceId, projectId, (version) => {
			announced = Math.max(announced, version);
			catchUp();
		});

		let timer: ReturnType<typeof setTimeout> | undefined;
		let localTimer: ReturnType<typeof setTimeout> | undefined;
		// Every later change retries the save, so the limit is told only once.
		let limitShown = false;

		/** Keep only the view states of the files still open, in a tab or a split. */
		function saveLocal() {
			localTimer = undefined;
			const state = store.getState();
			// Before the saved layout arrives there are no tabs to compare
			// against, and pruning then would throw away what was remembered.
			if (state.layout.tabs.length === 0) return;
			const open = new Set(state.layout.tabs.flatMap((tab) => filePaths(tab.root)));
			const viewStates: Record<string, unknown> = {};
			for (const [path, viewState] of Object.entries(state.viewStates)) {
				if (open.has(path)) viewStates[path] = viewState;
			}
			writeLocalLayout(projectId, { activeTabId: state.activeTabId, viewStates });
		}

		/**
		 * Sends the layout and returns the version the server gave it, or null.
		 * `base` names the version to save over when the store's is out of date.
		 */
		async function put(base?: number, keepalive = false): Promise<number | null> {
			const state = store.getState();
			const basedOn = base ?? state.version;
			state.clearDirty();
			try {
				const version = await sendLayout(url, state.layout, basedOn, keepalive);
				// After a remount the store holds the layout the new mount read, so
				// this version would mark that tree as current when it is not. Left
				// alone, the announcement or the next save's 412 loads the server's
				// layout (SPEC.md §7.5).
				if (version !== null && !cancelled && store.getState().version === basedOn) {
					store.getState().setVersion(version);
				}
				return version;
			} catch (error) {
				// A keepalive request the browser refused never reached the server,
				// so a page kept in the back-forward cache still owes this save.
				if (keepalive && !(error instanceof ApiError)) store.setState({ dirty: true });
				await saveFailed(error);
				return null;
			}
		}

		async function saveFailed(error: unknown) {
			if (error instanceof ApiError && error.code === "LAYOUT_CHANGED") {
				// Another browser saved first; its layout wins (SPEC.md §7.5).
				if (!cancelled) await loadRemote();
				return;
			}
			// Other failures are retried by the next change; the layout is a
			// convenience, not the user's work. Only the size limit needs
			// the student to act.
			if (error instanceof ApiError && error.code === "LAYOUT_LIMIT" && !limitShown) {
				limitShown = true;
				toast.show({ tone: "warning", title: error.message });
			}
			failed(error);
		}

		function save(keepalive = false) {
			timer = undefined;
			if (!store.getState().dirty) return;
			// A save before the saved layout is read would be based on a version
			// this browser does not know. The load leaves the layout dirty when it
			// added early tabs back, and the change that follows saves it.
			if (!loaded) return;
			// One save at a time, so each names the version the last one made.
			if (saving !== null) {
				if (keepalive) {
					// The page is going, so a timer would never fire: send now, based
					// on the version the save in flight makes (the server adds one per
					// save). If that save fails, this one is refused too.
					void put((savingBase ?? 0) + 1, true);
				} else if (cancelled) {
					// Leaving the project: send the last change after the one in flight,
					// based on the version that save returned, which the store skipped.
					void saving.then((saved) =>
						store.getState().dirty ? put(saved ?? undefined) : undefined,
					);
				} else {
					timer = setTimeout(save, SAVE_DEBOUNCE_MS);
				}
				return;
			}
			savingBase = store.getState().version;
			saving = put(undefined, keepalive).finally(() => {
				saving = null;
				catchUp();
			});
		}

		const unsubscribe = store.subscribe((state) => {
			if (localTimer === undefined) {
				localTimer = setTimeout(saveLocal, LOCAL_SAVE_DEBOUNCE_MS);
			}
			if (!state.dirty || timer !== undefined) return;
			timer = setTimeout(save, SAVE_DEBOUNCE_MS);
		});

		// A drag holds any remote layout until it ends (SPEC.md §7.5). Pane and
		// tab drags and split resizes run on pointer events; a file dragged
		// from the tree is a native drag, which cancels the pointer.
		let pointerDown = false;
		let nativeDrag = false;
		function dragState() {
			const dragging = pointerDown || nativeDrag;
			if (store.getState().dragging !== dragging)
				store.getState().setDragging(dragging);
		}
		const onPointerDown = () => {
			pointerDown = true;
			dragState();
		};
		const onPointerUp = () => {
			pointerDown = false;
			dragState();
		};
		const onDragStart = () => {
			nativeDrag = true;
			dragState();
		};
		const onDragEnd = () => {
			nativeDrag = false;
			pointerDown = false;
			dragState();
		};
		const pointerEvents: Array<[string, () => void]> = [
			["pointerdown", onPointerDown],
			["pointerup", onPointerUp],
			["pointercancel", onPointerUp],
			["dragstart", onDragStart],
			["dragend", onDragEnd],
			["drop", onDragEnd],
		];
		for (const [name, listener] of pointerEvents) {
			document.addEventListener(name, listener, true);
		}

		function flush(keepalive = false) {
			if (timer !== undefined) clearTimeout(timer);
			if (localTimer !== undefined) clearTimeout(localTimer);
			timer = undefined;
			save(keepalive);
			saveLocal();
		}
		const onPageHide = () => flush(true);
		window.addEventListener("pagehide", onPageHide);

		return () => {
			cancelled = true;
			stopListening();
			unsubscribe();
			for (const [name, listener] of pointerEvents) {
				document.removeEventListener(name, listener, true);
			}
			window.removeEventListener("pagehide", onPageHide);
			flush();
		};
	}, [workspaceId, projectId, store, toast, queryClient]);

	return loadedUrl === layoutUrl(workspaceId, projectId);
}
