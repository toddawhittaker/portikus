import type { ActiveCourseMember } from "@portikus/contracts";
import { ConfirmDialog, ConfirmDialogRoot } from "@portikus/ui";
import { useRemoveMember } from "./queries.js";

/**
 * Removing a member deletes only their place in this course, never their
 * account, and it holds through later launches until lifted (SPEC.md 5.2).
 */
export function RemoveMemberConfirm({
	courseId,
	courseTitle,
	member,
	onClose,
	onRemoved,
	returnFocusTo,
}: {
	courseId: string;
	courseTitle: string;
	member: ActiveCourseMember;
	onClose: () => void;
	/** Called after a removal succeeds, instead of onClose. */
	onRemoved: () => void;
	returnFocusTo: () => HTMLElement | null;
}) {
	const remove = useRemoveMember(courseId);

	return (
		<ConfirmDialogRoot open onOpenChange={(open) => !open && onClose()}>
			<ConfirmDialog
				testId="dialog-remove-member"
				returnFocusTo={returnFocusTo}
				title={`Remove ${member.displayName} from ${courseTitle}?`}
				description={
					<>
						They stay removed, even if they open Portikus from the course again, until
						you lift the removal.
						{remove.isError ? (
							<span
								className="mt-2 block text-status-error"
								role="alert"
								data-testid="remove-member-error"
							>
								Portikus could not remove them. Try again.
							</span>
						) : null}
					</>
				}
				lost={["their place in this course"]}
				survives={["their account", "their workspace and files", "their other courses"]}
				confirmLabel="Remove from course"
				pending={remove.isPending}
				onCancel={onClose}
				onConfirm={() => {
					if (remove.isPending) return;
					remove.mutate(member.userId, { onSuccess: onRemoved });
				}}
			/>
		</ConfirmDialogRoot>
	);
}
