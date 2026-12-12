/**
 * The files server state (SPEC.md §11.2, §13.5). Two halves share one URL
 * helper: the tree keeps one query per directory, so expanding a directory
 * fetches it and every change refetches only the directory it happened in;
 * the editor keeps one query per open file, and writes it conditionally on
 * the etag the browser last read so stale content cannot overwrite a newer
 * file on disk.
 */
import {
	ExtractProgress,
	ExtractResponse,
	TreeResponse,
	WriteFileResponse,
} from "@portikus/contracts";
import {
	type InfiniteData,
	type UseMutationResult,
	useInfiniteQuery,
	useMutation,
	useQuery,
	useQueryClient,
} from "@tanstack/react-query";
import { z } from "zod";
import { ApiError, request, sendJson, toApiError } from "../api/request.js";
import { isFileExists } from "./errors.js";
import { isDescendant, parentOf } from "./paths.js";

const base = (workspaceId: string, projectId: string) =>
	`/workspaces/${workspaceId}/projects/${projectId}`;

export const fileKeys = {
	tree: (workspaceId: string, projectId: string, dir: string) =>
		["files", workspaceId, projectId, dir] as const,
	file: (workspaceId: string, projectId: string, path: string) =>
		["file", workspaceId, projectId, path] as const,
	diff: (workspaceId: string, projectId: string, path: string) =>
		["git-diff", workspaceId, projectId, path] as const,
	git: (workspaceId: string, projectId: string, hidden: boolean) =>
		["git-status", workspaceId, projectId, hidden] as const,
	/** The student's own file actions, so a project too large to watch can refresh after them. */
	actions: (workspaceId: string, projectId: string) =>
		["file-action", workspaceId, projectId] as const,
};

function treeUrl(
	workspaceId: string,
	projectId: string,
	dir: string,
	after: string | undefined,
): string {
	const url = `${base(workspaceId, projectId)}/tree?path=${encodeURIComponent(dir)}`;
	return after === undefined ? url : `${url}&after=${encodeURIComponent(after)}`;
}

/** Every page fetched so far as one listing; `truncated` means more can be fetched. */
export function joinPages(
	data: InfiniteData<TreeResponse, string | undefined>,
): TreeResponse {
	const last = data.pages.at(-1);
	return {
		entries: data.pages.flatMap((page) => page.entries),
		truncated: last?.truncated ?? false,
	};
}

/** The URL of one file, for reading and writing. */
function fileUrl(workspaceId: string, projectId: string, path: string): string {
	return `${base(workspaceId, projectId)}/file?path=${encodeURIComponent(path)}`;
}

/** The same file with the flag that makes the browser save it to disk. */
export function fileDownloadUrl(
	workspaceId: string,
	projectId: string,
	path: string,
): string {
	return `${fileUrl(workspaceId, projectId, path)}&download=1`;
}

/**
 * The same file as an image or PDF the page can show. `version`, the
 * file's etag, makes a changed file a new address, so the browser reloads it.
 */
export function fileInlineUrl(
	workspaceId: string,
	projectId: string,
	path: string,
	version?: string,
): string {
	const inline = `${fileUrl(workspaceId, projectId, path)}&inline=1`;
	return version ? `${inline}&v=${encodeURIComponent(version)}` : inline;
}

/**
 * Start a download once the API says it is under the size cap. The check
 * adds up file sizes without zipping, so a refusal is explained in the page
 * rather than shown as a failed download. `checkUrl` is a download
 * URL with `check=1`.
 */
export async function startDownload(
	href: string,
	checkUrl: string,
	name: string,
): Promise<void> {
	const response = await fetch(checkUrl, { credentials: "same-origin" });
	if (!response.ok) throw await toApiError(response);
	const link = document.createElement("a");
	link.href = href;
	link.download = name;
	document.body.append(link);
	link.click();
	link.remove();
}

/** The size check for a download of one file or folder; "" is the project. */
export function downloadCheckUrl(
	workspaceId: string,
	projectId: string,
	path: string,
): string {
	return `${directoryDownloadUrl(workspaceId, projectId, path)}&check=1`;
}

/** The link that downloads one directory as a zip; "" is the whole project. */
export function directoryDownloadUrl(
	workspaceId: string,
	projectId: string,
	path: string,
): string {
	return `${base(workspaceId, projectId)}/download?path=${encodeURIComponent(path)}`;
}

/**
 * Longest selection link sent. Servers refuse a request line much past
 * 16 KiB with a bare 431, which would tell the student nothing.
 */
const MAX_DOWNLOAD_URL_LENGTH = 12 * 1024;

/**
 * The link that downloads several selected files and folders as one zip,
 * one `path` per selection (SPEC.md §11.2). Pass it, with `&check=1`
 * added, to startDownload as the size check. Null when the names are too
 * long to fit in one link.
 */
export function selectionDownloadUrl(
	workspaceId: string,
	projectId: string,
	paths: readonly string[],
): string | null {
	const search = new URLSearchParams();
	for (const path of paths) search.append("path", path);
	const href = `${base(workspaceId, projectId)}/download?${search.toString()}`;
	return href.length > MAX_DOWNLOAD_URL_LENGTH ? null : href;
}

/** How often a running extraction's progress is asked for. */
const EXTRACT_PROGRESS_MS = 1000;

/**
 * Entries written so far by a running "Extract here", polled while the
 * caller is mounted (SPEC.md §11.2). `total` is 0 until unzip has started.
 */
export function useExtractProgress(workspaceId: string, projectId: string) {
	return useQuery({
		queryKey: ["extract-progress", workspaceId, projectId] as const,
		queryFn: () =>
			request(ExtractProgress, `${base(workspaceId, projectId)}/extract/progress`),
		refetchInterval: EXTRACT_PROGRESS_MS,
		gcTime: 0,
	});
}

/**
 * One directory listing, fetched while the directory is mounted. Nothing
 * polls any more: the project events socket refetches the listing when
 * something in that directory changes (SPEC.md §11.4, useProjectEvents.ts).
 * A directory past the page size loads its next page on `fetchNextPage`,
 * and a refetch reloads every page already shown.
 */
export function useTree(
	workspaceId: string,
	projectId: string,
	dir: string,
	enabled = true,
) {
	return useInfiniteQuery({
		enabled,
		queryKey: fileKeys.tree(workspaceId, projectId, dir),
		queryFn: ({ pageParam }) =>
			request(TreeResponse, treeUrl(workspaceId, projectId, dir, pageParam)),
		initialPageParam: undefined as string | undefined,
		getNextPageParam: (page) => page.next,
		select: joinPages,
	});
}

export interface FileMutations {
	createFile: UseMutationResult<WriteFileResponse, Error, string>;
	createDirectory: UseMutationResult<unknown, Error, string>;
	move: UseMutationResult<
		undefined,
		Error,
		{ from: string; to: string; replace?: boolean }
	>;
	remove: UseMutationResult<undefined, Error, string>;
	upload: UseMutationResult<
		WriteFileResponse,
		Error,
		{ path: string; file: File; replace?: boolean }
	>;
	/** "Extract here" on a zip; resolves to the new folder. */
	extract: UseMutationResult<ExtractResponse, Error, string>;
	pending: boolean;
}

/**
 * Every change the tree can make. Each one refetches the directory it
 * touched; a move refetches both ends. A directory that is gone, or that
 * moved, takes its cached listings with it, so nothing stale is left to
 * draw if it comes back.
 */
export function useFileMutations(
	workspaceId: string,
	projectId: string,
): FileMutations {
	const client = useQueryClient();
	const url = (path: string) => fileUrl(workspaceId, projectId, path);

	function invalidate(...dirs: string[]) {
		for (const dir of new Set(dirs)) {
			void client.invalidateQueries({
				queryKey: fileKeys.tree(workspaceId, projectId, dir),
			});
		}
	}

	/** Forget the listing for `dir` and for every directory inside it. */
	function forgetSubtree(dir: string) {
		client.removeQueries({
			predicate: (query) => {
				const key = query.queryKey;
				if (key[0] !== "files" || key[1] !== workspaceId || key[2] !== projectId) {
					return false;
				}
				const cached = key[3];
				return (
					typeof cached === "string" && (cached === dir || isDescendant(cached, dir))
				);
			},
		});
	}

	/** The reads of the file at `path` and of every file under it. */
	function filesUnder(path: string) {
		return {
			predicate: (query: { queryKey: readonly unknown[] }) => {
				const key = query.queryKey;
				if (key[0] !== "file" || key[1] !== workspaceId || key[2] !== projectId) {
					return false;
				}
				const cached = key[3];
				return (
					typeof cached === "string" && (cached === path || isDescendant(cached, path))
				);
			},
		};
	}

	// A moved or deleted file may be open in an editor tab, so its query is
	// refetched: the tab then sees the new content, or that the file is gone
	// (SPEC.md §13.3).
	function invalidateOpenFiles(path: string) {
		void client.invalidateQueries(filesUnder(path));
	}

	// A create must not overwrite what is already there, so it is conditional
	// on the file not existing (SPEC.md §13.5).
	const mutationKey = fileKeys.actions(workspaceId, projectId);

	const createFile = useMutation({
		mutationKey,
		mutationFn: (path: string) =>
			request(WriteFileResponse, url(path), {
				method: "PUT",
				headers: {
					"if-none-match": "*",
					"content-type": "application/octet-stream",
				},
				body: new Blob([]),
			}),
		onSuccess: (_data, path) => invalidate(parentOf(path)),
	});

	const createDirectory = useMutation({
		mutationKey,
		mutationFn: (path: string) =>
			sendJson(z.unknown(), `${base(workspaceId, projectId)}/mkdir`, { path }),
		onSuccess: (_data, path) => invalidate(parentOf(path)),
	});

	const move = useMutation({
		mutationKey,
		mutationFn: ({
			from,
			to,
			replace,
		}: {
			from: string;
			to: string;
			replace?: boolean;
		}) =>
			sendJson(z.undefined(), `${base(workspaceId, projectId)}/move`, {
				from,
				to,
				...(replace ? { replace } : {}),
			}),
		onSuccess: (_data, { from, to, replace }) => {
			forgetSubtree(from);
			invalidateOpenFiles(from);
			// A replaced file may be open too; its tab must show the new content.
			// Its cached read is of the file the move overwrote, and the tab that
			// moved onto it remounts before a refetch lands (its unmount cancels
			// one already in flight), so that read is dropped rather than kept to
			// be taken for a change on disk (SPEC.md §13.3).
			if (replace) void client.resetQueries(filesUnder(to));
			invalidate(parentOf(from), parentOf(to));
		},
	});

	const remove = useMutation({
		mutationKey,
		mutationFn: (path: string) =>
			request(z.undefined(), url(path), { method: "DELETE" }),
		onSuccess: (_data, path) => {
			forgetSubtree(path);
			invalidateOpenFiles(path);
			invalidate(parentOf(path));
		},
	});

	// An upload never silently replaces a file: the agent requires a condition
	// on every write, and "must not exist" is the safe one here. A clash comes
	// back as 409 and the tree offers to replace instead (SPEC.md §11.2, §13.5).
	const upload = useMutation({
		mutationKey,
		mutationFn: ({
			path,
			file,
			replace,
		}: {
			path: string;
			file: File;
			replace?: boolean;
		}) =>
			request(WriteFileResponse, url(path), {
				method: "PUT",
				headers: {
					...(replace ? { "if-match": "*" } : { "if-none-match": "*" }),
					"content-type": "application/octet-stream",
				},
				body: file,
			}),
		onSuccess: (_data, { path }) => invalidate(parentOf(path)),
	});

	// Left out of `pending`: a large zip takes minutes, and the tree's
	// dialogs need not wait for it.
	const extract = useMutation({
		mutationKey,
		mutationFn: (path: string) =>
			sendJson(ExtractResponse, `${base(workspaceId, projectId)}/extract`, { path }),
		onSuccess: (_data, path) => invalidate(parentOf(path)),
	});

	return {
		createFile,
		createDirectory,
		move,
		remove,
		upload,
		extract,
		pending:
			createFile.isPending ||
			createDirectory.isPending ||
			move.isPending ||
			remove.isPending ||
			upload.isPending,
	};
}

/** What the editor needs about one file. */
export interface FileContent {
	text: string;
	etag: string;
	size: number;
	/** The file is past the editor limit, so only the download flow is offered. */
	tooLarge?: boolean;
	/** The file is not text, so it opens in the viewer (SPEC.md §13.2). */
	binary?: boolean;
}

/** Thrown when a write lost a race with another writer (SPEC.md §13.5). */
export class FileConflictError extends Error {
	/** The file's etag as it is on disk now. */
	readonly etag: string;

	constructor(etag: string) {
		super("This file changed on disk since it was opened.");
		this.name = "FileConflictError";
		this.etag = etag;
	}
}

/**
 * Said when the server answers without an etag. Without one the next write
 * would send an empty If-Match and be refused, so the editor says so rather
 * than saving into a dead end.
 */
const NO_READ_ETAG =
	"The server did not say which version of this file it sent, so it cannot be saved safely.";

const NO_WRITE_ETAG =
	"The server did not say which version it saved, so this file cannot be saved safely.";

/** How long a read or save the workspace's busy relays refused is tried again. */
const BUSY_RELAY_LIMIT_MS = 30_000;

/** The wait after the first refusal, doubled each time up to the cap. */
const BUSY_RELAY_FIRST_WAIT_MS = 250;
const BUSY_RELAY_MAX_WAIT_MS = 2_000;

/**
 * A workspace streams at most four file reads and writes through the API at
 * once and refuses a fifth with 429 TOO_MANY_RELAYS (SPEC.md §24.2). The
 * refusal comes before the API reads a byte of a write or the agent is
 * called, so trying again is safe for a read and for a save. Opening more
 * files at once than four, as a rename across up to 20 files does (§13.6),
 * waits for a slot with a growing, jittered pause for up to 30 seconds
 * instead of failing the read; a save made meanwhile waits the same way.
 */
async function whileRelaysBusy<T>(
	attempt: () => Promise<T>,
	signal?: AbortSignal,
): Promise<T> {
	const started = Date.now();
	for (let failures = 0; ; failures++) {
		try {
			return await attempt();
		} catch (error) {
			if (!(error instanceof ApiError) || error.code !== "TOO_MANY_RELAYS") {
				throw error;
			}
			const ceiling = Math.min(
				BUSY_RELAY_FIRST_WAIT_MS * 2 ** failures,
				BUSY_RELAY_MAX_WAIT_MS,
			);
			// Half to all of the step, so refused reads do not all come back together.
			const wait = ceiling * (0.5 + Math.random() / 2);
			if (signal?.aborted || Date.now() - started + wait > BUSY_RELAY_LIMIT_MS) {
				throw error;
			}
			await new Promise((resolve) => setTimeout(resolve, wait));
		}
	}
}

/**
 * One file's text. Nothing polls any more: an edit made by a coding agent or
 * a shell arrives on the project events socket, which refetches this file
 * (SPEC.md §11.4, §13.3).
 */
export function useFile(workspaceId: string, projectId: string, path: string) {
	return useQuery({
		queryKey: fileKeys.file(workspaceId, projectId, path),
		queryFn: async ({ signal }): Promise<FileContent> => {
			const response = await whileRelaysBusy(async () => {
				const answer = await fetch(fileUrl(workspaceId, projectId, path), {
					credentials: "same-origin",
					signal,
				});
				if (answer.status === 429) throw await toApiError(answer);
				return answer;
			}, signal);
			const size = Number(response.headers.get("content-length") ?? 0);
			if (response.status === 413) {
				return { text: "", etag: "", size: 0, tooLarge: true };
			}
			if (!response.ok) throw await toApiError(response);
			const etag = response.headers.get("etag");
			if (!etag) throw new Error(NO_READ_ETAG);
			const contentType = response.headers.get("content-type") ?? "";
			if (!contentType.startsWith("text/")) {
				return { text: "", etag, size, binary: true };
			}
			return { text: await response.text(), etag, size };
		},
	});
}

export interface SaveFileInput {
	text: string;
	/**
	 * The etag this text was edited from, or null to create the file again
	 * because it was deleted on disk while it was open (SPEC.md §13.3).
	 */
	etag: string | null;
}

/** The headers that make a write conditional: replace a version, or create. */
function writeHeaders(etag: string | null): Record<string, string> {
	return {
		...(etag === null ? { "if-none-match": "*" } : { "if-match": etag }),
		"content-type": "text/plain; charset=utf-8",
	};
}

/** Write a file, conditional on its etag; a 412 becomes a FileConflictError. */
export function useSaveFile(workspaceId: string, projectId: string, path: string) {
	const queryClient = useQueryClient();
	return useMutation({
		mutationKey: fileKeys.actions(workspaceId, projectId),
		// A saved file changes its diff, and this is the quickest way to say
		// so; the project events socket would get there a moment later.
		onSuccess: () => {
			void queryClient.invalidateQueries({
				queryKey: fileKeys.diff(workspaceId, projectId, path),
			});
		},
		mutationFn: async ({ text, etag }: SaveFileInput): Promise<{ etag: string }> => {
			const response = await whileRelaysBusy(async () => {
				const answer = await fetch(fileUrl(workspaceId, projectId, path), {
					method: "PUT",
					credentials: "same-origin",
					headers: writeHeaders(etag),
					body: text,
				});
				if (answer.status === 429) throw await toApiError(answer);
				return answer;
			});
			if (response.status === 412) {
				throw new FileConflictError(response.headers.get("etag") ?? "");
			}
			if (!response.ok) throw await toApiError(response);
			const parsed = WriteFileResponse.safeParse(
				await response.json().catch(() => null),
			);
			if (!parsed.success) throw new Error(NO_WRITE_ETAG);
			return { etag: parsed.data.etag };
		},
	});
}

/**
 * Write the file outside React Query, for the unmount path: `keepalive` lets
 * the request outlive the page, so closing the tab while the autosave is
 * still waiting does not lose the last keystrokes (SPEC.md §13.5).
 */
export function flushWrite(
	workspaceId: string,
	projectId: string,
	path: string,
	text: string,
	etag: string | null,
): void {
	void fetch(fileUrl(workspaceId, projectId, path), {
		method: "PUT",
		credentials: "same-origin",
		headers: writeHeaders(etag),
		body: text,
		keepalive: true,
	}).catch(() => {});
}

/** Make `dir`; a folder that is already there is fine. Its parent must exist. */
async function ensureDirectory(
	workspaceId: string,
	projectId: string,
	dir: string,
): Promise<void> {
	try {
		await sendJson(z.unknown(), `${base(workspaceId, projectId)}/mkdir`, { path: dir });
	} catch (error) {
		if (!isFileExists(error)) throw error;
	}
}

/**
 * Write `body` at the first of `paths` that is free, and return it; no file is
 * overwritten. `prepare` runs before each try, to make the path's folder.
 */
async function writeFirstFree(
	workspaceId: string,
	projectId: string,
	paths: readonly string[],
	body: Blob,
	prepare?: (path: string) => Promise<void>,
): Promise<string> {
	let lastError: unknown;
	for (const path of paths) {
		try {
			await prepare?.(path);
			await request(WriteFileResponse, fileUrl(workspaceId, projectId, path), {
				method: "PUT",
				headers: {
					"if-none-match": "*",
					"content-type": "application/octet-stream",
				},
				body,
			});
			return path;
		} catch (error) {
			if (!isFileExists(error)) throw error;
			lastError = error;
		}
	}
	throw lastError;
}

/**
 * Save a pasted picture at the first of `paths` that is free, and return it, creating `.portikus/pastes` first because
 * mkdir needs its parent to exist. A folder that is already there is fine;
 * the file itself is never overwritten (SPEC.md §11.2, §13.5).
 */
export async function savePastedImage(
	workspaceId: string,
	projectId: string,
	paths: readonly string[],
	image: Blob,
): Promise<string> {
	for (const dir of [".portikus", ".portikus/pastes"]) {
		await ensureDirectory(workspaceId, projectId, dir);
	}
	return writeFirstFree(workspaceId, projectId, paths, image);
}

/**
 * Save a file dropped on a terminal at the first of `paths` that is free, and
 * return it. Each path is `.portikus/pastes/<stamp>/<name>`; the stamp folder
 * is made first, and the same limits apply as for any upload (SPEC.md §9.6,
 * §11.2, §13.5).
 */
export async function saveDroppedFile(
	workspaceId: string,
	projectId: string,
	paths: readonly string[],
	file: Blob,
): Promise<string> {
	for (const dir of [".portikus", ".portikus/pastes"]) {
		await ensureDirectory(workspaceId, projectId, dir);
	}
	return writeFirstFree(workspaceId, projectId, paths, file, (path) =>
		ensureDirectory(workspaceId, projectId, parentOf(path)),
	);
}
