import {
	CreateInvitationRequest,
	type Invitation,
	type Role,
} from "@portikus/contracts";
import {
	Badge,
	Button,
	Checkbox,
	CONTROL_CLASS,
	ConfirmDialog,
	ConfirmDialogRoot,
	Dialog,
	DialogRoot,
	FIELD_CLASS,
	LABEL_CLASS,
	TextField,
	useToast,
} from "@portikus/ui";
import { useRef, useState } from "react";
import { flushSync } from "react-dom";
import { errorText } from "../../api/request.js";
import { focusField } from "../../second-factor/focusField.js";
import {
	useAccountEmail,
	useCreateInvitation,
	useInvitations,
	useResendInvitation,
	useRevokeInvitation,
} from "../queries.js";
import type { AccountFilters } from "./filters.js";
import { Dash } from "./UsageCells.js";

/** Invitations in the Users view: the only way an SSO account is made (SPEC.md section 24.13). */

const ROLE_LABEL: Record<Role, string> = {
	student: "Student",
	instructor: "Instructor",
	administrator: "Administrator",
};

type Field = "name" | "email" | "username";

const FIELD_ERROR: Record<Field, string> = {
	name: "Enter a name of 1 to 100 characters.",
	email: "Enter an email address.",
	username: "Enter a sign-in name of at most 254 characters, or leave it empty.",
};

/**
 * The Invite dialog. The Users view owns the button or menu item that opens it,
 * and mounts it afresh for each opening, so every invitation starts blank.
 */
export function InviteUser({
	open,
	onOpenChange,
}: {
	open: boolean;
	onOpenChange: (open: boolean) => void;
}) {
	const toast = useToast();
	const create = useCreateInvitation();
	const accountEmail = useAccountEmail();
	const [sendEmail, setSendEmail] = useState(false);
	const [name, setName] = useState("");
	const [email, setEmail] = useState("");
	const [username, setUsername] = useState("");
	const [role, setRole] = useState<Role>("student");
	const [errors, setErrors] = useState<Partial<Record<Field, string>>>({});
	const [attempt, setAttempt] = useState(0);

	function change(next: boolean) {
		if (create.isPending) return;
		onOpenChange(next);
	}

	async function submit() {
		if (create.isPending) return;
		const body = CreateInvitationRequest.safeParse({
			name,
			email,
			role,
			...(username.trim() ? { username } : {}),
			...(accountEmail && sendEmail ? { sendEmail: true } : {}),
		});
		if (!body.success) {
			const found: Partial<Record<Field, string>> = {};
			for (const issue of body.error.issues) {
				const field = issue.path[0] as Field;
				found[field] = FIELD_ERROR[field];
			}
			// Render the invalid state before focus lands, so it is announced.
			flushSync(() => setErrors(found));
			const first = (["name", "email", "username"] as const).find((f) => found[f]);
			focusField(`invite-${first}`);
			return;
		}
		setErrors({});
		setAttempt((n) => n + 1);
		let created: Awaited<ReturnType<typeof create.mutateAsync>>;
		try {
			created = await create.mutateAsync(body.data);
		} catch {
			// The dialog shows create.error.
			return;
		}
		if (body.data.sendEmail && !created.emailed) {
			toast.show({
				tone: "warning",
				title: `${body.data.name} invited, but the email could not be sent`,
				children: "Use Resend in their row to try again.",
			});
		} else {
			toast.show({
				tone: "success",
				title: created.emailed
					? `${body.data.name} invited by email`
					: `${body.data.name} invited`,
			});
		}
		onOpenChange(false);
	}

	return (
		<DialogRoot open={open} onOpenChange={change}>
			<Dialog
				testId="invite-dialog"
				title="Invite someone"
				description="Nobody can sign up on their own. Their first sign-in with a matching email creates the account with this role."
				footer={
					<>
						<Button onClick={() => change(false)}>Cancel</Button>
						<Button
							variant="primary"
							data-testid="invite-submit"
							loading={create.isPending}
							onClick={() => void submit()}
						>
							Invite
						</Button>
					</>
				}
			>
				<form
					className="flex flex-col gap-3"
					onSubmit={(event) => {
						event.preventDefault();
						void submit();
					}}
				>
					<TextField
						id="invite-name"
						label="Name"
						autoComplete="off"
						data-testid="invite-name"
						aria-required="true"
						error={errors.name}
						value={name}
						onChange={(event) => setName(event.target.value)}
					/>
					<TextField
						id="invite-email"
						label="Email"
						type="email"
						autoComplete="off"
						data-testid="invite-email"
						aria-required="true"
						error={errors.email}
						value={email}
						onChange={(event) => setEmail(event.target.value)}
					/>
					<TextField
						id="invite-username"
						label="Sign-in name (optional)"
						autoComplete="off"
						mono
						data-testid="invite-username"
						hint="For Microsoft Entra or LDAP: the user principal name or username they sign in with. Leave empty to match the email."
						error={errors.username}
						value={username}
						onChange={(event) => setUsername(event.target.value)}
					/>
					<div className={FIELD_CLASS}>
						<label className={LABEL_CLASS} htmlFor="invite-role">
							Role
						</label>
						<select
							id="invite-role"
							className={`${CONTROL_CLASS} w-44 cursor-pointer`}
							data-testid="invite-role"
							value={role}
							onChange={(event) => setRole(event.target.value as Role)}
						>
							{(["student", "instructor", "administrator"] as const).map((value) => (
								<option key={value} value={value}>
									{ROLE_LABEL[value]}
								</option>
							))}
						</select>
					</div>
					{accountEmail ? (
						<Checkbox
							label="Email the invitation"
							description="They get a message saying to sign in to Portikus with this email."
							checked={sendEmail}
							onChange={(event) => setSendEmail(event.target.checked)}
						/>
					) : null}
					{/* Enter in a field submits. */}
					<button type="submit" hidden />
				</form>
				{create.error ? (
					<p
						key={attempt}
						className="m-0 mt-3 text-status-error"
						role="alert"
						data-testid="invite-error"
					>
						{errorText(create.error)}
					</p>
				) : null}
			</Dialog>
		</DialogRoot>
	);
}

/**
 * The invitations a filter leaves: the search and role filters apply; a
 * workspace or image filter hides them all, since nobody invited has a workspace.
 */
export function filterInvitations(
	list: Invitation[],
	filters: AccountFilters,
): Invitation[] {
	if (filters.state !== "all" && filters.state !== "none") return [];
	if (filters.image !== "all") return [];
	const needle = filters.text.trim().toLowerCase();
	return list.filter((invitation) => {
		if (filters.role !== "all" && invitation.role !== filters.role) return false;
		if (needle === "") return true;
		return [invitation.displayName, invitation.email, invitation.username].some(
			(field) => field?.toLowerCase().includes(needle),
		);
	});
}

/** Invited people who have not signed in yet, as rows at the end of the Users table. */
export function InvitedRows({ filters }: { filters: AccountFilters }) {
	const invitations = useInvitations();
	const list = filterInvitations(invitations.data?.invitations ?? [], filters);
	return (
		<>
			{list.map((invitation) => (
				<InvitationRow key={invitation.id} invitation={invitation} />
			))}
		</>
	);
}

function InvitationRow({ invitation }: { invitation: Invitation }) {
	const toast = useToast();
	const revoke = useRevokeInvitation();
	const resend = useResendInvitation();
	const accountEmail = useAccountEmail();
	const [open, setOpen] = useState(false);
	const row = useRef<HTMLTableRowElement>(null);
	const name = invitation.displayName;

	function change(next: boolean) {
		if (revoke.isPending) return;
		revoke.reset();
		setOpen(next);
	}

	async function run() {
		if (revoke.isPending) return;
		try {
			// Awaited: the refetch unmounts this row, which drops onSuccess callbacks.
			await revoke.mutateAsync({ id: invitation.id });
		} catch {
			return;
		}
		toast.show({ tone: "success", title: `Invitation for ${name} revoked` });
		setOpen(false);
	}

	async function runResend() {
		if (resend.isPending) return;
		try {
			await resend.mutateAsync({ id: invitation.id });
		} catch (failure) {
			toast.show({
				tone: "danger",
				title: `Invitation for ${name} not sent`,
				children: errorText(failure),
			});
			return;
		}
		toast.show({ tone: "success", title: `Invitation for ${name} sent again` });
	}

	return (
		<tr ref={row} className="align-top" data-testid={`invitation-${invitation.email}`}>
			{/* Nothing to select: bulk actions act on accounts. */}
			<td className="py-2" />
			<td className="py-2 whitespace-normal">
				<div className="pk-cell-stack">
					<span className="pk-cell-primary flex-wrap gap-x-2 gap-y-1">
						<span className="font-semibold text-ink [overflow-wrap:anywhere]">
							{name}
						</span>
						<Badge tone="neutral">Invited</Badge>
					</span>
					<span
						className="pk-cell-secondary block w-0 min-w-full truncate"
						title={invitation.username ?? invitation.email}
					>
						{invitation.username ?? invitation.email}
					</span>
				</div>
			</td>
			<td className="py-2 whitespace-normal">{ROLE_LABEL[invitation.role]}</td>
			<td className="py-2">
				<span className="pk-muted">No workspace</span>
			</td>
			{/* CPU, Network and Storage: nothing to measure before the first sign-in. */}
			{[0, 1, 2].map((n) => (
				<td key={n} className="py-2 text-sm text-ink-muted">
					<Dash meaning="Not signed in yet" />
				</td>
			))}
			<td className="py-2 whitespace-normal">Not signed in yet</td>
			<td className="pk-cell-actions py-2">
				{/* Stacked, so Resend does not widen the column and push Revoke out of the table. */}
				<div className="flex flex-col items-end">
					{accountEmail ? (
						<Button
							size="sm"
							variant="quiet"
							className="pk-row-action"
							aria-label={`Resend the invitation email to ${name}`}
							data-testid="invitation-resend"
							loading={resend.isPending}
							onClick={() => void runResend()}
						>
							Resend
						</Button>
					) : null}
					<Button
						size="sm"
						variant="quiet"
						className="pk-row-action"
						aria-label={`Revoke the invitation for ${name}`}
						data-testid="invitation-revoke"
						onClick={() => change(true)}
					>
						Revoke…
					</Button>
				</div>
				<ConfirmDialogRoot open={open} onOpenChange={change}>
					<ConfirmDialog
						id={`invitation-revoke-${invitation.id}`}
						testId="invitation-revoke-dialog"
						title={`Revoke the invitation for ${name}?`}
						description={
							<>
								<span className="block">
									They will not be able to sign in. You can invite them again later.
								</span>
								{revoke.error ? (
									<span className="mt-2 block text-status-error" role="alert">
										{errorText(revoke.error)}
									</span>
								) : null}
							</>
						}
						confirmLabel="Revoke"
						pending={revoke.isPending}
						onConfirm={() => void run()}
						// The row is gone after a revoke, so focus goes to the table; Cancel returns to Revoke.
						returnFocusTo={() =>
							row.current?.isConnected
								? null
								: document.getElementById("admin-accounts-caption")
						}
					/>
				</ConfirmDialogRoot>
			</td>
		</tr>
	);
}
