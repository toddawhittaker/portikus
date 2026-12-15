/**
 * Current password and the new one twice, for a Dex local password
 * (SPEC.md section 5.3). The change page and Settings, Password
 * both use it.
 */
import { Button, TextField } from "@portikus/ui";
import { useMutation } from "@tanstack/react-query";
import { useState } from "react";
import { flushSync } from "react-dom";
import { z } from "zod";
import { ApiError, errorText, sendJson } from "../api/request.js";
import { focusField } from "../second-factor/focusField.js";

/** The server's minimum (contracts ChangePasswordRequest). */
const MIN_PASSWORD_LENGTH = 15;
const MAX_PASSWORD_BYTES = 72;

export const NEW_PASSWORD_HINT = `At least ${MIN_PASSWORD_LENGTH} characters. A few unrelated words make a strong one.`;

type Field = "current" | "next" | "confirm";
type Errors = Partial<Record<Field, string>>;

const FIELDS: readonly Field[] = ["current", "next", "confirm"];

/** What is wrong with a new password and its repeat, before anything is sent. */
export function checkNewPassword(
	next: string,
	confirm: string,
): { next?: string; confirm?: string } {
	// Count code points, as the server does, not UTF-16 units.
	if ([...next].length < MIN_PASSWORD_LENGTH) {
		return { next: `Use at least ${MIN_PASSWORD_LENGTH} characters.` };
	}
	if (new TextEncoder().encode(next).length > MAX_PASSWORD_BYTES) {
		return {
			next: "That is too long. Use at most 72 bytes; accented letters and symbols count as more than one.",
		};
	}
	if (confirm !== next) return { confirm: "The two new passwords do not match." };
	return {};
}

/** The errors a draft has before anything is sent. */
export function checkPasswords(current: string, next: string, confirm: string): Errors {
	const errors: Errors = {};
	if (current === "") errors.current = "Enter your current password.";
	const found = checkNewPassword(next, confirm);
	if (found.next) {
		errors.next = found.next;
	} else if (next === current) {
		errors.next = "Choose a password different from the current one.";
	} else if (found.confirm) {
		errors.confirm = found.confirm;
	}
	return errors;
}

export function ChangePasswordForm({
	idPrefix,
	oneTime = false,
	onChanged,
	onSubmitStart,
}: {
	idPrefix: string;
	/** On the forced change page, where the current password may be a one-time one. */
	oneTime?: boolean;
	onChanged: () => void | Promise<void>;
	/** Called as each submit starts, so a caller can clear an old status. */
	onSubmitStart?: () => void;
}) {
	const [current, setCurrent] = useState("");
	const [next, setNext] = useState("");
	const [confirm, setConfirm] = useState("");
	const [errors, setErrors] = useState<Errors>({});
	const change = useMutation({
		mutationFn: (body: { currentPassword: string; newPassword: string }) =>
			sendJson(z.undefined(), "/me/password", body, "POST", { changesSession: true }),
		// Both passwords are in the variables; drop them as soon as nothing watches them.
		gcTime: 0,
	});
	// Kept here so the mutation can be reset, and its variables dropped, once it settles.
	const [failure, setFailure] = useState<unknown>(null);

	function showErrors(found: Errors) {
		// Render the invalid state before focus lands, so it is announced.
		flushSync(() => setErrors(found));
		const first = FIELDS.find((field) => found[field]);
		if (!first) return;
		focusField(`${idPrefix}-${first}`);
	}

	async function submit() {
		if (change.isPending) return;
		onSubmitStart?.();
		const found = checkPasswords(current, next, confirm);
		if (oneTime && found.current) {
			found.current = "Enter your current or one-time password.";
		}
		if (Object.keys(found).length > 0) {
			setFailure(null);
			showErrors(found);
			return;
		}
		setErrors({});
		setFailure(null);
		try {
			await change.mutateAsync({ currentPassword: current, newPassword: next });
		} catch (error) {
			setFailure(error);
			if (error instanceof ApiError && error.code === "WRONG_PASSWORD") {
				showErrors({ current: error.message });
			} else if (error instanceof ApiError && error.code === "VALIDATION_FAILED") {
				showErrors({ next: error.message });
			}
			return;
		} finally {
			change.reset();
		}
		setCurrent("");
		setNext("");
		setConfirm("");
		await onChanged();
	}

	const error = failure;
	const onField =
		error instanceof ApiError &&
		(error.code === "WRONG_PASSWORD" || error.code === "VALIDATION_FAILED");

	return (
		<form
			className="grid gap-4"
			noValidate
			onSubmit={(event) => {
				event.preventDefault();
				void submit();
			}}
		>
			<TextField
				id={`${idPrefix}-current`}
				label={oneTime ? "Current or one-time password" : "Current password"}
				hint={
					oneTime
						? "If an administrator gave you a one-time password, enter it here."
						: undefined
				}
				type="password"
				autoComplete="current-password"
				value={current}
				error={errors.current}
				onChange={(event) => setCurrent(event.target.value)}
			/>
			<TextField
				id={`${idPrefix}-next`}
				label="New password"
				type="password"
				autoComplete="new-password"
				hint={NEW_PASSWORD_HINT}
				value={next}
				error={errors.next}
				onChange={(event) => setNext(event.target.value)}
			/>
			<TextField
				id={`${idPrefix}-confirm`}
				label="New password again"
				type="password"
				autoComplete="new-password"
				value={confirm}
				error={errors.confirm}
				onChange={(event) => setConfirm(event.target.value)}
			/>
			{error && !onField ? (
				<p role="alert" className="pk-text-body m-0 text-status-error">
					{errorText(error, "Your password was not changed. Try again.")}
				</p>
			) : null}
			<div>
				<Button type="submit" variant="primary" loading={change.isPending}>
					Change password
				</Button>
			</div>
		</form>
	);
}
