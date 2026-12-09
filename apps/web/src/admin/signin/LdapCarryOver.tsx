import { type AdminSignin, LdapCarryOver as CarryOverBody } from "@portikus/contracts";
import {
	Button,
	Checkbox,
	ConfirmDialog,
	ConfirmDialogRoot,
	TextField,
	useToast,
} from "@portikus/ui";
import { type FormEvent, useEffect, useRef, useState } from "react";
import { errorText } from "../../api/request.js";
import { AdminGroup } from "../AdminSection.js";
import { Notice } from "../Notice.js";
import { useAdminSignin, useLdapCarryOver } from "./queries.js";
import { openTrial } from "./ssoForm.js";

const HOST_ID = "ldap-carry-host";
const DN_ID = "ldap-carry-dn";
const SAME_ID = "ldap-carry-same";
const RESULT_ID = "ldap-carry-result";

const INTRO =
	"Setup refuses a new directory server or user base DN while LDAP accounts belong to the current one, so nobody from the new directory can reach an account that is not theirs. If the new directory holds the same people, carry the accounts over here first. If not, remove the old accounts on the Users tab instead.";
const AFTER =
	"Run sudo portikus setup with the new values right after. LDAP sign-in is refused until you do; the local administrator's password always works.";

/** The carry-over is drawn: LDAP is the provider in force and no sign-in trial is open. */
export function carryOverShown(data: AdminSignin | undefined): boolean {
	return data?.current?.provider === "ldap" && openTrial(data.job) === null;
}

/**
 * Carrying LDAP accounts over to a new directory server or user base DN
 * before setup applies it (SPEC.md sections 20.1, 24.13). Shown only while
 * LDAP is the provider in force and no sign-in trial is open.
 */
export function LdapCarryOver() {
	const signin = useAdminSignin();
	const data = signin.data;
	if (!data || !carryOverShown(data)) return null;
	return (
		<AdminGroup
			id="admin-signin-ldap"
			title="Moving to a new directory?"
			description="Carry LDAP accounts over before setup changes the server or user base DN."
			testId="admin-signin-ldap"
		>
			<CarryOverForm currentHost={data.current?.ldapHost ?? null} />
		</AdminGroup>
	);
}

interface Form {
	host: string;
	userBaseDn: string;
	samePeople: boolean;
}

/** The field ids with what is wrong in each, in the order the form shows them. */
function validate(form: Form): Record<string, string> {
	const parsed = CarryOverBody.safeParse({ ...form, samePeople: true });
	const errors: Record<string, string> = {};
	if (!parsed.success) {
		for (const issue of parsed.error.issues) {
			const id = issue.path[0] === "host" ? HOST_ID : DN_ID;
			errors[id] ??= issue.message;
		}
	}
	if (!form.samePeople) {
		errors[SAME_ID] =
			"Tick this only if the new directory holds the same people. If not, remove the old accounts on the Users tab instead.";
	}
	return errors;
}

function CarryOverForm({ currentHost }: { currentHost: string | null }) {
	const toast = useToast();
	const carry = useLdapCarryOver();
	const [form, setForm] = useState<Form>({
		host: "",
		userBaseDn: "",
		samePeople: false,
	});
	const [errors, setErrors] = useState<Record<string, string>>({});
	const [confirming, setConfirming] = useState(false);
	const [failure, setFailure] = useState<string | null>(null);
	const [done, setDone] = useState<{ accounts: number; host: string } | null>(null);
	const focusError = useRef(false);
	const resultRef = useRef<HTMLDivElement>(null);

	useEffect(() => {
		if (!focusError.current) return;
		focusError.current = false;
		const first = Object.keys(errors)[0];
		const target =
			first === SAME_ID
				? document.querySelector<HTMLInputElement>(
						`[data-testid="ldap-carry-same"] input`,
					)
				: first
					? document.getElementById(first)
					: null;
		target?.focus();
	}, [errors]);

	useEffect(() => {
		if (done) resultRef.current?.focus();
	}, [done]);

	function change(next: Partial<Form>, id: string) {
		setForm((now) => ({ ...now, ...next }));
		setFailure(null);
		setErrors((now) => {
			if (!(id in now)) return now;
			const { [id]: _, ...rest } = now;
			return rest;
		});
	}

	function submit(event: FormEvent) {
		event.preventDefault();
		const found = validate(form);
		setErrors(found);
		setFailure(null);
		if (Object.keys(found).length > 0) {
			focusError.current = true;
			return;
		}
		setConfirming(true);
	}

	function confirm() {
		if (carry.isPending) return;
		const body = CarryOverBody.parse({ ...form, samePeople: true });
		carry.mutate(body, {
			onSuccess: ({ accounts }) => {
				setConfirming(false);
				setDone({ accounts, host: body.host });
				setForm({ host: "", userBaseDn: "", samePeople: false });
				toast.show({ tone: "success", title: "LDAP accounts carried over" });
			},
			onError: (error) => {
				setConfirming(false);
				setFailure(errorText(error));
			},
		});
	}

	const accountsText = (n: number) =>
		n === 1 ? "1 LDAP account" : `${n} LDAP accounts`;

	return (
		<form className="grid gap-5" noValidate onSubmit={submit}>
			<p className="pk-text-compact m-0">{INTRO}</p>
			{done ? (
				<div
					ref={resultRef}
					tabIndex={-1}
					role="status"
					className="pk-focus-ring"
					data-testid="ldap-carry-done"
				>
					<Notice tone="warning" id={RESULT_ID}>
						{accountsText(done.accounts)} now belong to {done.host}. {AFTER}
					</Notice>
				</div>
			) : null}
			<div className="grid max-w-[40rem] gap-5">
				<TextField
					id={HOST_ID}
					label="New directory server"
					mono
					hint={
						currentHost
							? `In use now: ${currentHost}. A host name, optionally with :port; 636 when none is given.`
							: "A host name, optionally with :port; 636 when none is given."
					}
					error={errors[HOST_ID]}
					value={form.host}
					autoComplete="off"
					spellCheck={false}
					onChange={(event) => change({ host: event.target.value }, HOST_ID)}
				/>
				<TextField
					id={DN_ID}
					label="New user base DN"
					mono
					hint="Where the people are, such as ou=People,dc=example,dc=edu. Give it even if only the server changes."
					error={errors[DN_ID]}
					value={form.userBaseDn}
					autoComplete="off"
					spellCheck={false}
					onChange={(event) => change({ userBaseDn: event.target.value }, DN_ID)}
				/>
				<div className="grid gap-1" data-testid="ldap-carry-same">
					<Checkbox
						label="These are the same people"
						description="Every LDAP account moves to the new directory, so the same IDs sign in to the same accounts."
						checked={form.samePeople}
						errorId={errors[SAME_ID] ? SAME_ID : undefined}
						onChange={(event) => change({ samePeople: event.target.checked }, SAME_ID)}
					/>
					{errors[SAME_ID] ? (
						<p
							id={SAME_ID}
							className="pk-text-compact m-0 text-status-error"
							role="alert"
						>
							{errors[SAME_ID]}
						</p>
					) : null}
				</div>
			</div>
			<div className="grid gap-2">
				<div className="pk-actions">
					<Button
						type="submit"
						variant="primary"
						data-testid="ldap-carry-submit"
						aria-describedby="ldap-carry-note"
					>
						Carry accounts over
					</Button>
				</div>
				<p id="ldap-carry-note" className="pk-text-compact pk-muted m-0">
					{AFTER}
				</p>
				{failure ? (
					<p
						className="pk-text-compact m-0 text-status-error [overflow-wrap:anywhere]"
						role="alert"
						data-testid="ldap-carry-error"
					>
						{failure}
					</p>
				) : null}
			</div>
			<ConfirmDialogRoot
				open={confirming}
				onOpenChange={(open) =>
					open || carry.isPending ? undefined : setConfirming(false)
				}
			>
				{confirming ? (
					<ConfirmDialog
						id="ldap-carry-confirm"
						testId="ldap-carry-confirm"
						destructive={false}
						title={`Carry LDAP accounts over to ${form.host.trim()}?`}
						description={`Every LDAP account moves to the new directory now. ${AFTER}`}
						confirmLabel="Carry accounts over"
						pending={carry.isPending}
						onConfirm={confirm}
					/>
				) : null}
			</ConfirmDialogRoot>
		</form>
	);
}
