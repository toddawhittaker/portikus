import { type StepUpNeed, type StepUpPurpose, StepUpResult } from "@portikus/contracts";
import { ConfirmDialog, ConfirmDialogRoot } from "@portikus/ui";
import { useQueryClient } from "@tanstack/react-query";
import { type ReactNode, useEffect, useLayoutEffect, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { errorText, sendJson } from "../api/request.js";
import { setStepUpPrompt } from "../api/stepUpPrompt.js";
import { focusField } from "../second-factor/focusField.js";
import { passkeyAssertion } from "../second-factor/passkey.js";
import { MISSING_CODE, StepUpFields } from "../settings/StepUpFields.js";
import { createStepUpQueue } from "./stepUpQueue.js";
import { STEP_UP_STATUS_KEY } from "./stepUpStatus.js";

const CODE_ID = "step-up-code";

/** Why an every-time action asks, by purpose, in the person's terms (SPEC.md section 5.3). */
const EVERY_TIME_REASON: Record<StepUpPurpose, string> = {
	backup_key_export:
		"For your security, confirm it's you before exporting the backup key. The key unlocks every backup, so Portikus asks each time.",
	root_shell:
		"For your security, confirm it's you before opening a root shell. Portikus asks each time you open one.",
	audit_export:
		"For your security, confirm it's you before downloading the audit trail. It records everyone's sign-ins and changes, so Portikus asks each time.",
	audit_hold:
		"For your security, confirm it's you before changing the audit retention hold. It decides whether old audit records are kept, so Portikus asks each time.",
	end_sessions:
		"For your security, confirm it's you before ending every session. It signs everyone else out, so Portikus asks each time.",
	staff_only:
		"For your security, confirm it's you before changing staff-only mode. It decides whether students can use Portikus, so Portikus asks each time.",
};

/** Why the dialog asks, in the person's terms (SPEC.md section 5.3). */
export function stepUpReason(need: StepUpNeed): string {
	if (need.kind === "window") {
		return "For your security, confirm it's you before making this change. It covers changes like this for the next 30 minutes.";
	}
	return EVERY_TIME_REASON[need.purpose];
}

/**
 * Prove the account's second factor again, with a code, a recovery code or
 * a passkey (SPEC.md section 5.3). A wrong code stays on the field, so it is
 * read with its label (SPEC.md section 25.8).
 */
export function StepUpDialog({
	need,
	onDone,
}: {
	need: StepUpNeed;
	/** True once the proof is made; false when the person cancels. */
	onDone: (proved: boolean) => void;
}) {
	const client = useQueryClient();
	const [code, setCode] = useState("");
	const [codeError, setCodeError] = useState<string | undefined>();
	const [pending, setPending] = useState(false);
	const pendingNow = useRef(false);
	const closed = useRef(false);
	pendingNow.current = pending;
	const purpose = need.kind === "every_time" ? { purpose: need.purpose } : {};

	// The dialog's own Escape handling starts in an effect, after the dialog is
	// already on the page, so an early Escape would reach the dialog beneath it
	// (SPEC.md section 25.8). Listening from the layout phase closes that gap.
	useLayoutEffect(() => {
		const onKeyDown = (event: KeyboardEvent) => {
			if (event.key !== "Escape") return;
			event.stopImmediatePropagation();
			event.preventDefault();
			if (pendingNow.current || closed.current) return;
			closed.current = true;
			onDone(false);
		};
		window.addEventListener("keydown", onKeyDown, true);
		return () => window.removeEventListener("keydown", onKeyDown, true);
	}, [onDone]);

	// The alert dialog focuses Cancel as it opens; the code is what most people type next.
	useEffect(() => {
		const timer = setTimeout(() => document.getElementById(CODE_ID)?.focus());
		return () => clearTimeout(timer);
	}, []);

	async function prove(proof: object) {
		await sendJson(StepUpResult, "/me/step-up", { ...purpose, ...proof }, "POST", {
			changesSession: true,
		});
		void client.invalidateQueries({ queryKey: STEP_UP_STATUS_KEY, exact: true });
		onDone(true);
	}

	async function confirm() {
		if (pending) return;
		if (code.trim() === "") {
			flushSync(() => setCodeError(MISSING_CODE));
			focusField(CODE_ID);
			return;
		}
		setCodeError(undefined);
		setPending(true);
		try {
			await prove({ code: code.trim() });
		} catch (failure) {
			setPending(false);
			flushSync(() => setCodeError(errorText(failure, "That code did not work.")));
			focusField(CODE_ID);
		}
	}

	async function passkey() {
		if (pending) return;
		setPending(true);
		try {
			await prove({ credential: await passkeyAssertion("/me/step-up/passkey/start") });
		} catch (failure) {
			setPending(false);
			throw failure;
		}
	}

	return (
		<ConfirmDialogRoot open onOpenChange={(open) => !open && !pending && onDone(false)}>
			<ConfirmDialog
				id="pk-step-up"
				testId="step-up-dialog"
				title="Confirm it's you"
				description={stepUpReason(need)}
				confirmLabel="Confirm"
				destructive={false}
				pending={pending}
				cancelDisabled={pending}
				cancelDisabledReason="Checking your code…"
				onConfirm={() => void confirm()}
			>
				<StepUpFields
					codeId={CODE_ID}
					code={code}
					codeError={codeError}
					onCodeChange={setCode}
					onSubmit={() => void confirm()}
					legendHidden
					passkeyLabel="Confirm with a passkey"
					passkeyTestId="step-up-passkey"
					onPasskey={passkey}
				/>
			</ConfirmDialog>
		</ConfirmDialogRoot>
	);
}

/**
 * Registers the dialog as the app's way to ask for a step-up proof, so any
 * guarded action refused with STEP_UP_REQUIRED asks and is sent once more.
 */
export function StepUpProvider({ children }: { children: ReactNode }) {
	const [ask, setAsk] = useState<{
		id: number;
		need: StepUpNeed;
		settle: (proved: boolean) => void;
	} | null>(null);

	useEffect(() => {
		let asked = 0;
		setStepUpPrompt(
			createStepUpQueue((need, settle) => {
				asked += 1;
				setAsk({ id: asked, need, settle });
			}),
		);
		return () => setStepUpPrompt(null);
	}, []);

	return (
		<>
			{children}
			{ask ? (
				<StepUpDialog
					key={ask.id}
					need={ask.need}
					onDone={(proved) => {
						setAsk(null);
						ask.settle(proved);
					}}
				/>
			) : null}
		</>
	);
}
