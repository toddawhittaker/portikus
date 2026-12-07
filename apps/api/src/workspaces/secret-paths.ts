import { type GitStatus, isSecretPath, type TreeResponse } from "@portikus/contracts";

export { isSecretPath };

/**
 * The secret filter on a shared project (SPEC.md §5.2, ADR 0057). It is a
 * deny list by name, so a secret under another name stays visible.
 */

/** A listing of `dir` without its secret entries. */
export function filterTree(dir: string, tree: TreeResponse): TreeResponse {
	return {
		...tree,
		entries: tree.entries.filter(
			(entry) => !isSecretPath(dir === "" ? entry.name : `${dir}/${entry.name}`),
		),
	};
}

/** Git status without any entry that names a secret, before or after a rename. */
export function filterGitStatus(status: GitStatus): GitStatus {
	return {
		...status,
		entries: status.entries.filter(
			(entry) =>
				!isSecretPath(entry.path) &&
				(entry.origPath === undefined || !isSecretPath(entry.origPath)),
		),
		ignored: status.ignored.filter((path) => !isSecretPath(path)),
	};
}
