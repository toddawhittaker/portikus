import { ConfirmDialog, ConfirmDialogRoot } from "@portikus/ui";
import { errorText } from "../api/request.js";

/**
 * Lifting a removal lets a student back into the course the next time they
 * open Portikus from it (SPEC.md section 5.2). For the Course page and the
 * administrator's Courses group alike.
 */
export function LiftRemovalConfirm({
	courseTitle,
	displayName,
	pending,
	error,
	onConfirm,
	onCancel,
	returnFocusTo,
}: {
	courseTitle: string;
	displayName: string;
	pending: boolean;
	error: unknown;
	onConfirm: () => void;
	onCancel: () => void;
	returnFocusTo?: () => HTMLElement | null;
}) {
	return (
		<ConfirmDialogRoot open onOpenChange={(open) => !open && onCancel()}>
			<ConfirmDialog
				testId="dialog-lift-removal"
				destructive={false}
				returnFocusTo={returnFocusTo}
				title={`Lift the removal of ${displayName} from ${courseTitle}?`}
				description={
					<>
						They rejoin the course the next time they open Portikus from it. Until then
						they are not listed here.
						{error ? (
							<span
								className="mt-2 block text-status-error"
								role="alert"
								data-testid="lift-removal-error"
							>
								{errorText(error, "Portikus could not lift the removal. Try again.")}
							</span>
						) : null}
					</>
				}
				confirmLabel="Lift removal"
				pending={pending}
				onCancel={onCancel}
				onConfirm={() => {
					if (!pending) onConfirm();
				}}
			/>
		</ConfirmDialogRoot>
	);
}
