/**
 * The settings dialog's saves (SPEC.md §13.5): one at a time, in order, so an
 * older answer never lands after a newer one and puts back a value the
 * student has already changed. A change shows at once and goes back to what
 * the server holds if it is refused.
 */
import type { UpdateEditorSettingsRequest } from "@portikus/contracts";
import { useToast } from "@portikus/ui";
import { useEffect, useRef, useState } from "react";
import { useUpdateEditorSettings } from "../editor/settingsQueries.js";

export function useSettingsSaves() {
	const update = useUpdateEditorSettings();
	const queue = useRef<Promise<unknown>>(Promise.resolve());
	const [saving, setSaving] = useState(0);
	const [saved, setSaved] = useState(false);
	const [saveError, setSaveError] = useState<string | null>(null);
	// The draft is only what the student has touched, so a setting they left
	// alone still shows what the server sent once it arrives.
	const [draft, setDraft] = useState<UpdateEditorSettingsRequest>({});
	// A save still in flight when the dialog closes reports its failure as a toast.
	const toast = useToast();
	const mounted = useRef(true);
	useEffect(() => {
		mounted.current = true;
		return () => {
			mounted.current = false;
		};
	}, []);

	function enqueue(
		task: () => Promise<unknown>,
		onError?: () => void,
		onSuccess?: () => void,
	) {
		setSaving((count) => count + 1);
		queue.current = queue.current
			.then(task)
			.then(
				() => {
					setSaved(true);
					setSaveError(null);
					onSuccess?.();
				},
				(failure: unknown) => {
					const message = failure instanceof Error ? failure.message : "";
					if (!mounted.current) {
						toast.show({
							tone: "danger",
							title: "Your settings change was not saved",
							children: message || undefined,
						});
						return;
					}
					setSaved(false);
					setSaveError(message);
					onError?.();
				},
			)
			.finally(() => setSaving((count) => count - 1));
	}

	function send(body: UpdateEditorSettingsRequest, onError?: () => void) {
		enqueue(() => update.mutateAsync(body), onError);
	}

	/** Show the change at once and save it; a refused change goes back to what the server holds. */
	function change(body: UpdateEditorSettingsRequest) {
		setDraft((next) => ({ ...next, ...body }));
		send(body, () =>
			setDraft((next) => {
				const kept = { ...next };
				for (const key of Object.keys(body)) {
					delete kept[key as keyof UpdateEditorSettingsRequest];
				}
				return kept;
			}),
		);
	}

	let savedStatus = "";
	if (saving > 0) savedStatus = "Saving…";
	else if (saved) savedStatus = "Saved";

	return { draft, enqueue, send, change, savedStatus, saveError };
}
