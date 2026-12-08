import type { AdminUser } from "@portikus/contracts";
import { useToast } from "@portikus/ui";
import { errorText } from "../../api/request.js";
import { ConfirmByLabelDialog } from "../ConfirmByLabelDialog.js";
import { useRemoveSsoUser } from "../queries.js";

/**
 * Remove a single sign-on or LDAP account for good (SPEC.md sections 20.1,
 * 24.13): typed by name, since it cannot be undone.
 */
export function RemoveSsoUserDialog({
	user,
	open,
	onOpenChange,
}: {
	user: AdminUser;
	open: boolean;
	onOpenChange: (open: boolean) => void;
}) {
	const toast = useToast();
	const remove = useRemoveSsoUser();
	const name = user.displayName;

	function setOpen(next: boolean) {
		if (remove.isPending) return;
		remove.reset();
		onOpenChange(next);
	}

	async function run() {
		if (remove.isPending) return;
		try {
			await remove.mutateAsync({ userId: user.id });
		} catch {
			// The dialog shows remove.error.
			return;
		}
		toast.show({ tone: "success", title: `${name} removed` });
		onOpenChange(false);
	}

	return (
		<ConfirmByLabelDialog
			open={open}
			onOpenChange={setOpen}
			testId="sso-remove-dialog"
			title={`Remove ${name}?`}
			description={
				<>
					<span className="block">
						The account is disabled for good: it never signs in again and cannot be
						enabled again. Their sessions end and their API keys are revoked. The
						workspace stays for you to archive.
					</span>
					<span className="mt-2 block">
						Remove an account when someone else now has its sign-in ID. If the people
						are the same, carry the accounts over on the Sign-in tab instead.
					</span>
					{remove.error ? (
						<span
							className="mt-2 block text-status-error"
							role="alert"
							data-testid="sso-remove-error"
						>
							{errorText(remove.error)}
						</span>
					) : null}
				</>
			}
			confirmLabel="Remove"
			label={name}
			pending={remove.isPending}
			onConfirm={() => void run()}
		/>
	);
}
