import { ConfirmDialog, ConfirmDialogRoot } from "@portikus/ui";
import { type ReactNode, useRef, useState } from "react";
import { errorText, StepUpCancelledError } from "../../api/request.js";

/**
 * The confirmation every incident action shares (SPEC.md sections 5.3 and
 * 20.1): the destructive style, then `run`, which meets the every-time proof
 * on its way. Cancelling the proof leaves this open as it was; any other
 * failure is read inside it, with the choice still there to try again.
 * Success closes it, and focus returns to what opened it.
 */
export function IncidentConfirm({
	id,
	title,
	description,
	lost,
	survives,
	confirmLabel,
	run,
	onClose,
}: {
	id: string;
	title: string;
	description: ReactNode;
	lost?: ReactNode[];
	survives?: ReactNode[];
	confirmLabel: string;
	/** Does the action; it resolves once the action is done. */
	run: () => Promise<unknown>;
	onClose: () => void;
}) {
	const [pending, setPending] = useState(false);
	const [error, setError] = useState<string | null>(null);
	// Counts failures, so a second identical message is announced again.
	const failures = useRef(0);

	async function confirm() {
		if (pending) return;
		setPending(true);
		setError(null);
		try {
			await run();
			onClose();
		} catch (failure) {
			setPending(false);
			if (failure instanceof StepUpCancelledError) return;
			failures.current += 1;
			setError(errorText(failure));
		}
	}

	return (
		<ConfirmDialogRoot
			open
			onOpenChange={(open) => {
				if (!open && !pending) onClose();
			}}
		>
			<ConfirmDialog
				id={id}
				testId={id}
				title={title}
				description={description}
				lost={lost}
				survives={survives}
				confirmLabel={confirmLabel}
				pending={pending}
				cancelDisabled={pending}
				cancelDisabledReason="Working…"
				onConfirm={() => void confirm()}
			>
				{error ? (
					<p
						key={failures.current}
						className="m-0 text-status-error"
						role="alert"
						data-testid="incident-error"
					>
						{error}
					</p>
				) : null}
			</ConfirmDialog>
		</ConfirmDialogRoot>
	);
}
