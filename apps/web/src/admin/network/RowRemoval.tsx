import type { AdminEgressView } from "@portikus/contracts";
import { Button, ConfirmDialog, ConfirmDialogRoot, useToast } from "@portikus/ui";
import { type ReactNode, useRef, useState } from "react";
import { egressErrorText, isStale, useEgressWrite } from "./queries.js";

interface Row {
	id: string;
	value: string;
}

/**
 * The Remove confirmation a network list shares: it asks, removes, toasts,
 * and on success puts focus on the list's heading, since the row and its
 * button are gone.
 */
export function useRowRemoval({
	view,
	kind,
	done,
	headingId,
	id,
	testId,
	title,
	description,
}: {
	view: AdminEgressView;
	kind: "remove" | "block-remove";
	/** What the toast says happened, such as "removed". */
	done: string;
	headingId: string;
	id: string;
	testId: string;
	title: (value: string) => string;
	description: string;
}): { ask: (row: Row) => void; confirm: ReactNode } {
	const write = useEgressWrite();
	const toast = useToast();
	// The confirmation keeps the policy version it opened with, so a later poll
	// cannot hide another administrator's change from the API's stale-version check
	// (SPEC.md section 20.1). A stale refusal reloads the policy and sets the
	// version to null, which then means the reloaded one, so the retry the message
	// asks for carries it.
	const [removing, setRemoving] = useState<{ row: Row; version: number | null } | null>(
		null,
	);
	const removed = useRef(false);

	function remove() {
		if (!removing) return;
		write.mutate(
			{ kind, version: removing.version ?? view.version, id: removing.row.id },
			{
				onSuccess: () => {
					toast.show({ tone: "success", title: `${removing.row.value} ${done}` });
					removed.current = true;
					setRemoving(null);
				},
				onError: (failure) => {
					if (isStale(failure)) {
						setRemoving((current) => current && { ...current, version: null });
					}
				},
			},
		);
	}

	const confirm = (
		<ConfirmDialogRoot
			open={removing !== null}
			onOpenChange={(open) => {
				if (!open) {
					setRemoving(null);
					write.reset();
				}
			}}
		>
			{removing ? (
				<ConfirmDialog
					id={id}
					testId={testId}
					title={title(removing.row.value)}
					description={description}
					confirmLabel="Remove"
					pending={write.isPending}
					onConfirm={remove}
					returnFocusTo={() => {
						if (!removed.current) return null;
						removed.current = false;
						return document.getElementById(headingId);
					}}
				>
					{write.isError ? (
						<p className="m-0 text-sm text-status-error" role="alert">
							{egressErrorText(write.error)}
						</p>
					) : null}
				</ConfirmDialog>
			) : null}
		</ConfirmDialogRoot>
	);

	return {
		ask: (row) => {
			removed.current = false;
			setRemoving({ row: { id: row.id, value: row.value }, version: view.version });
		},
		confirm,
	};
}

/** A list row's Edit and Remove buttons, named for the row's value. */
export function RowActions({
	value,
	onEdit,
	onRemove,
}: {
	value: string;
	onEdit: () => void;
	onRemove: () => void;
}) {
	return (
		<>
			<Button
				size="sm"
				variant="quiet"
				className="pk-row-action"
				aria-label={`Edit ${value}`}
				onClick={onEdit}
			>
				Edit
			</Button>
			<Button
				size="sm"
				variant="quiet"
				className="pk-row-action"
				aria-label={`Remove ${value}`}
				onClick={onRemove}
			>
				Remove
			</Button>
		</>
	);
}
