/**
 * Opening a file a reply names (SPEC.md §10.8). The chat is given what the
 * page already knows about the project's files, from the file tree's
 * listings and Git status in the query cache, so no request is made per
 * name. A known file opens where the "files changed" list opens one: its
 * diff when Git sees it changed, the editor otherwise, or the editor at a
 * line when the reply names one.
 */
import type { GitStatus, TreeResponse } from "@portikus/contracts";
import { type InfiniteData, useQueryClient } from "@tanstack/react-query";
import {
	createContext,
	type ReactNode,
	useContext,
	useEffect,
	useMemo,
	useState,
} from "react";
import { LayoutStoreContext } from "../layout/store.js";
import { type FileRef, type KnownFiles, knownFiles, parseFileRef } from "./fileRefs.js";

export interface ChatFiles {
	slug: string | undefined;
	known: KnownFiles;
	open: (ref: FileRef, changed: boolean) => void;
}

const ChatFilesContext = createContext<ChatFiles | null>(null);

export const ChatFilesProvider = ChatFilesContext.Provider;

/** The project's known files, kept current as the tree and Git status refetch. */
function useKnownFiles(workspaceId: string, projectId: string): KnownFiles {
	const client = useQueryClient();
	const [version, setVersion] = useState(0);
	useEffect(
		() =>
			client.getQueryCache().subscribe((event) => {
				const [kind, workspace, project] = event.query.queryKey;
				if (
					event.type === "updated" &&
					(kind === "files" || kind === "git-status") &&
					workspace === workspaceId &&
					project === projectId
				) {
					setVersion((current) => current + 1);
				}
			}),
		[client, workspaceId, projectId],
	);
	// biome-ignore lint/correctness/useExhaustiveDependencies: version is the cache's change signal
	return useMemo(() => {
		const cache = client.getQueryCache();
		const listings: [string, TreeResponse[]][] = [];
		for (const query of cache.findAll({
			queryKey: ["files", workspaceId, projectId],
		})) {
			const data = query.state.data as InfiniteData<TreeResponse> | undefined;
			const dir = query.queryKey[3];
			if (data && typeof dir === "string") listings.push([dir, data.pages]);
		}
		// The HEAD status, not a session comparison, whose key is longer.
		const git = cache
			.findAll({ queryKey: ["git-status", workspaceId, projectId] })
			.find((query) => query.queryKey.length === 4 && query.state.data)?.state.data as
			| GitStatus
			| undefined;
		return knownFiles(listings, git);
	}, [client, workspaceId, projectId, version]);
}

/** What a chat's replies need to open the files they name; null outside a work area. */
export function useChatFiles(
	workspaceId: string,
	projectId: string,
	slug: string | undefined,
): ChatFiles | null {
	const layout = useContext(LayoutStoreContext);
	const known = useKnownFiles(workspaceId, projectId);
	return useMemo(
		() =>
			layout === null
				? null
				: {
						slug,
						known,
						open: ({ path, line }, changed) =>
							layout
								.getState()
								.openFile(
									path,
									line !== undefined ? { line } : changed ? { diff: true } : undefined,
								),
					},
		[layout, slug, known],
	);
}

/**
 * Text a reply wrote like a path: a button that opens the file when the
 * project has it, the text as it was otherwise. The name says the action
 * and the text as written, so what is seen is what is spoken.
 */
export function FileMention({ text, children }: { text: string; children: ReactNode }) {
	const files = useContext(ChatFilesContext);
	const ref = files === null ? null : parseFileRef(text, files.slug);
	if (files === null || ref === null || !files.known.files.has(ref.path)) {
		return <>{children}</>;
	}
	return (
		<button
			type="button"
			className="pk-chat-file pk-focus-ring"
			aria-label={`Open ${text.trim()}`}
			onClick={() => files.open(ref, files.known.changed.has(ref.path))}
		>
			{children}
		</button>
	);
}
