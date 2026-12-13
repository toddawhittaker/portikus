/**
 * The file tree's dialogs (SPEC.md §11.2): new file or folder, rename, Move
 * to, and delete. Move and delete work one node at a time, so a failure stops
 * the rest and is reported once; a node that went leaves the dialog, so
 * confirming again tries the rest.
 */
import type { Project } from "@portikus/contracts";
import { type ReactNode, useCallback, useState } from "react";
import type { useLayoutStore } from "../layout/store.js";
import { filePaths } from "../layout/tree.js";
import { DeleteFileConfirm } from "./DeleteFileConfirm.js";
import { MoveDialog } from "./MoveDialog.js";
import { NameDialog } from "./NameDialog.js";
import { displayName, isDescendant, joinPath, parentOf } from "./paths.js";
import type { FileMutations } from "./queries.js";
import { EMPTY_SELECTION, type FileNode, type Selection } from "./selection.js";
import { useFileViewStore } from "./store.js";

type Dialog =
	| { kind: "none" }
	| { kind: "new"; dir: string; type: "file" | "dir" }
	| { kind: "rename"; node: FileNode }
	| { kind: "delete"; nodes: FileNode[] }
	| { kind: "move"; nodes: FileNode[] };

export function useTreeDialogs({
	workspaceId,
	project,
	layoutStore,
	mutations,
	showHidden,
	moveAsking,
	afterMove,
	fail,
	setSelection,
	targetsFor,
}: {
	workspaceId: string;
	project: Project;
	layoutStore: ReturnType<typeof useLayoutStore>;
	mutations: FileMutations;
	showHidden: boolean;
	/** Resolves false when the student declined to replace a file. */
	moveAsking: (from: string, to: string, isDir: boolean) => Promise<boolean>;
	afterMove: (from: string, to: string) => void;
	fail: (error: unknown) => void;
	setSelection: (update: Selection | ((current: Selection) => Selection)) => void;
	/** The rows an action on `node` applies to. */
	targetsFor: (node: FileNode) => FileNode[];
}) {
	const setExpandedIn = useFileViewStore((state) => state.setExpanded);
	const pruneExpanded = useFileViewStore((state) => state.pruneExpanded);
	const [dialog, setDialog] = useState<Dialog>({ kind: "none" });

	const setOpen = useCallback(
		(path: string, open: boolean) => setExpandedIn(project.id, path, open),
		[project.id, setExpandedIn],
	);

	/** Take a finished node out of an open delete or move dialog. */
	function dropFromDialog(path: string) {
		setDialog((current) =>
			current.kind === "delete" || current.kind === "move"
				? { ...current, nodes: current.nodes.filter((node) => node.path !== path) }
				: current,
		);
	}

	/** A deleted file or folder closes the panes of everything in it, in splits too. */
	const afterRemove = useCallback(
		(path: string) => {
			pruneExpanded(project.id, path);
			const state = layoutStore.getState();
			const open = state.layout.tabs.flatMap((tab) => filePaths(tab.root));
			for (const file of open) {
				if (file === path || isDescendant(file, path)) state.closeFile(file);
			}
		},
		[layoutStore, project.id, pruneExpanded],
	);

	const newIn = useCallback(
		(dir: string, kind: "file" | "dir") => setDialog({ kind: "new", dir, type: kind }),
		[],
	);
	const rename = useCallback(
		(node: FileNode) => setDialog({ kind: "rename", node }),
		[],
	);
	const move = useCallback(
		(node: FileNode) => setDialog({ kind: "move", nodes: targetsFor(node) }),
		[targetsFor],
	);
	const remove = useCallback(
		(node: FileNode) => setDialog({ kind: "delete", nodes: targetsFor(node) }),
		[targetsFor],
	);

	const dialogs: ReactNode = (
		<>
			{dialog.kind === "new" && (
				<NameDialog
					title={dialog.type === "file" ? "New file" : "New folder"}
					description={dialog.dir === "" ? "In the project root." : `In ${dialog.dir}.`}
					label="Name"
					confirmLabel="Create"
					pending={mutations.pending}
					onClose={() => setDialog({ kind: "none" })}
					onSubmit={(name) => {
						const path = joinPath(dialog.dir, name);
						const run =
							dialog.type === "file"
								? mutations.createFile.mutateAsync(path)
								: mutations.createDirectory.mutateAsync(path);
						void run
							.then(() => {
								if (dialog.dir !== "") setOpen(dialog.dir, true);
								setDialog({ kind: "none" });
							})
							.catch(fail);
					}}
				/>
			)}
			{dialog.kind === "rename" && (
				<NameDialog
					title={`Rename ${displayName(dialog.node.name)}`}
					label="New name"
					confirmLabel="Rename"
					initial={dialog.node.name}
					pending={mutations.pending}
					onClose={() => setDialog({ kind: "none" })}
					onSubmit={(name) => {
						const from = dialog.node.path;
						const to = joinPath(parentOf(from), name);
						void moveAsking(from, to, dialog.node.isDir)
							.then((moved) => {
								if (!moved) return;
								afterMove(from, to);
								setDialog({ kind: "none" });
							})
							.catch(fail);
					}}
				/>
			)}
			{dialog.kind === "move" && (
				<MoveDialog
					workspaceId={workspaceId}
					projectId={project.id}
					slug={project.slug}
					nodes={dialog.nodes}
					showHidden={showHidden}
					pending={mutations.pending}
					onClose={() => setDialog({ kind: "none" })}
					onMove={(destination) => {
						// One at a time, so a failure stops the rest and is reported once.
						// A node that went leaves the dialog, so confirming again tries the rest.
						void (async () => {
							try {
								for (const node of dialog.nodes) {
									const to = joinPath(destination, node.name);
									if (await moveAsking(node.path, to, node.isDir)) {
										afterMove(node.path, to);
										dropFromDialog(node.path);
									}
								}
								if (destination !== "") setOpen(destination, true);
								setSelection(EMPTY_SELECTION);
								setDialog({ kind: "none" });
							} catch (error) {
								fail(error);
							}
						})();
					}}
				/>
			)}
			{dialog.kind === "delete" && (
				<DeleteFileConfirm
					nodes={dialog.nodes}
					pending={mutations.pending}
					onClose={() => setDialog({ kind: "none" })}
					onConfirm={() => {
						const paths = dialog.nodes.map((node) => node.path);
						// One at a time, so a failure stops the rest and is reported once.
						// A node that went leaves the dialog, so confirming again tries the rest.
						void (async () => {
							try {
								for (const path of paths) {
									await mutations.remove.mutateAsync(path);
									afterRemove(path);
									dropFromDialog(path);
								}
								setSelection(EMPTY_SELECTION);
								setDialog({ kind: "none" });
							} catch (error) {
								fail(error);
							}
						})();
					}}
				/>
			)}
		</>
	);

	return { newIn, rename, move, remove, dialogs };
}
