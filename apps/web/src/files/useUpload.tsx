/**
 * Uploads into the file tree (SPEC.md §11.2): the hidden picker, files
 * dropped from the desktop, the checks done before anything is sent, and the
 * Replace offer after a name clash. An upload never overwrites unasked.
 */
import { MAX_UPLOAD_BYTES } from "@portikus/contracts";
import { Button, useToast } from "@portikus/ui";
import { type ChangeEvent, useCallback, useRef } from "react";
import { fileErrorToast, isFileExists, tooLargeToast } from "./errors.js";
import { displayName, joinPath, nameError } from "./paths.js";
import type { FileMutations } from "./queries.js";

/** How many uploads are in flight at once, so a big drop stays polite. */
const UPLOAD_CONCURRENCY = 4;

/** Run `job` over `items`, never more than `limit` of them at once. */
async function runWithLimit<T>(
	items: readonly T[],
	limit: number,
	job: (item: T) => Promise<void>,
): Promise<void> {
	const queue = [...items];
	const workers = Array.from({ length: Math.min(limit, queue.length) }, async () => {
		for (let next = queue.shift(); next !== undefined; next = queue.shift()) {
			await job(next);
		}
	});
	await Promise.all(workers);
}

/**
 * Puts focus back on the control it was on, if that control still takes it:
 * a mounted but hidden or disabled element ignores `focus()`. Returns whether
 * focus landed.
 */
function restoreOpener(opener: Element | null): boolean {
	if (
		!(opener instanceof HTMLElement) ||
		!opener.isConnected ||
		opener === document.body
	) {
		return false;
	}
	opener.focus();
	return document.activeElement === opener;
}

/** Whether focus is on the page body or inside the toast stack, so taking it steals nothing. */
function focusIsAdrift(): boolean {
	const active = document.activeElement;
	return (
		!active || active === document.body || active.closest(".pk-toast-viewport") !== null
	);
}

export function useUpload(
	/** The mutations object is new on every render; the handlers read it through a ref. */
	mutations: FileMutations,
	fail: (error: unknown) => void,
	/** Puts focus on the tree row for a path, or on the tree's own stop when that row is not drawn. */
	focusRow: (path: string) => void,
) {
	const toast = useToast();
	const input = useRef<HTMLInputElement | null>(null);
	const pickedDir = useRef<string>("");
	const mutationsRef = useRef<FileMutations>(mutations);
	mutationsRef.current = mutations;

	const uploadOne: (
		dir: string,
		file: File,
		replace: boolean,
		opener: Element | null,
	) => Promise<void> = useCallback(
		async (
			dir: string,
			file: File,
			replace: boolean,
			opener: Element | null,
		): Promise<void> => {
			try {
				await mutationsRef.current.upload.mutateAsync({
					path: joinPath(dir, file.name),
					file,
					replace,
				});
			} catch (error) {
				// A clash is the one failure with an obvious next step.
				if (!replace && isFileExists(error)) {
					const returnFocus = () => {
						if (!restoreOpener(opener)) focusRow(joinPath(dir, file.name));
					};
					// Choosing Replace answers the question, so the toast goes with it.
					const dismiss = toast.show({
						...fileErrorToast(error),
						// Escape, the close button and a pointer swipe all dismiss the toast and leave focus on the empty toast stack; a click elsewhere does not.
						onDismiss: () => {
							// Radix moves focus to the stack as it closes, so look once that has happened.
							setTimeout(() => {
								if (focusIsAdrift()) returnFocus();
							}, 0);
						},
						actions: (
							<Button
								size="sm"
								variant="secondary"
								data-testid="upload-replace"
								onClick={() => {
									dismiss();
									// The toast held focus and is gone, so focus would fall to the page (SPEC.md section 25.8).
									returnFocus();
									void uploadOne(dir, file, true, opener);
								}}
							>
								Replace
							</Button>
						),
					});
					return;
				}
				fail(error);
			}
		},
		[fail, focusRow, toast],
	);

	const uploadInto = useCallback(
		(dir: string, files: FileList | File[]) => {
			const accepted: File[] = [];
			for (const file of Array.from(files)) {
				// The browser hands over the name the disk had; check it here too.
				const bad = nameError(file.name);
				if (bad) {
					toast.show({
						tone: "danger",
						title: `${displayName(file.name)} cannot be uploaded`,
						children: bad,
					});
					continue;
				}
				if (file.size > MAX_UPLOAD_BYTES) {
					toast.show(tooLargeToast());
					continue;
				}
				accepted.push(file);
			}
			// What had focus when the upload began (the menu button, or whatever held it
			// when files were dropped) is where it goes back to; the page body is no place.
			const opener = document.activeElement;
			void runWithLimit(accepted, UPLOAD_CONCURRENCY, (file) =>
				uploadOne(dir, file, false, opener),
			);
		},
		[toast, uploadOne],
	);

	/** Open the picker for `dir`; the menu that asked has already closed. */
	const pickUpload = useCallback((dir: string) => {
		pickedDir.current = dir;
		input.current?.click();
	}, []);

	/** Props for the one hidden file input that serves every upload action. */
	const inputProps = {
		ref: input,
		onChange: (event: ChangeEvent<HTMLInputElement>) => {
			const files = event.target.files;
			if (files && files.length > 0) uploadInto(pickedDir.current, files);
			event.target.value = "";
		},
	};

	return { uploadInto, pickUpload, inputProps };
}
