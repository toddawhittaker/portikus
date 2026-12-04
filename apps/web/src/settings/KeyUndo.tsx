import type { KeyStaffChange } from "@portikus/contracts";
import { Checkbox } from "@portikus/ui";
import { useState } from "react";
import { errorText } from "../api/request.js";
import { plural, timeAgo } from "../text.js";
import "./apiKeys.css";

/**
 * What a revoke or expire offers to undo (SPEC.md section 20.4, "Staff
 * changes made with a key"): the staff changes the key or keys made that are
 * still in effect, each with a box ticked by default, and afterwards what
 * could not be undone. The owner's pane and the administrators' tab share it.
 */

const ROLE_NOUN = { administrator: "an administrator", instructor: "an instructor" };

/** One line naming the change, such as "Made Ada Lovelace an instructor". */
export function changeText(change: KeyStaffChange): string {
	switch (change.kind) {
		case "role_grant":
			return `Made ${change.displayName} ${ROLE_NOUN[change.role]}`;
		case "invitation":
			return `Invited ${change.displayName} as ${ROLE_NOUN[change.role]}`;
		case "reenable":
			return `Turned ${change.displayName}'s ${change.role} account back on`;
	}
}

/** The people's choices: every change starts ticked, so only the ones left off are kept. */
export function useUndoChoices() {
	const [off, setOff] = useState<ReadonlySet<number>>(new Set());
	return {
		isTicked: (id: number) => !off.has(id),
		toggle: (id: number) =>
			setOff((now) => {
				const next = new Set(now);
				if (!next.delete(id)) next.add(id);
				return next;
			}),
		reset: () => setOff(new Set()),
		/** The ids to send as `undo`. */
		chosen: (changes: readonly KeyStaffChange[]) =>
			changes.filter((change) => !off.has(change.id)).map((change) => change.id),
	};
}

/** "Revoke key", or "Revoke key and undo 2 changes" when some are ticked. */
export function withUndo(label: string, count: number): string {
	return count === 0 ? label : `${label} and undo ${plural(count, "change")}`;
}

/** The list the confirm shows. Says nothing at all when there is nothing to undo. */
export function KeyUndoSection({
	changes,
	loading,
	error,
	choices,
	many,
	keyName,
}: {
	changes: readonly KeyStaffChange[];
	loading: boolean;
	error: unknown;
	choices: ReturnType<typeof useUndoChoices>;
	/** True when the action reaches more than one key. */
	many: boolean;
	/** The name of the key that made a change, shown when several keys are reached. */
	keyName?: (keyId: string) => string | undefined;
}) {
	const now = Date.now();
	return (
		<>
			{/* Always mounted, so a screen reader hears the list arrive. */}
			<p role="status" className="sr-only">
				{!loading && changes.length > 0
					? `${plural(changes.length, "staff change")} can be undone.`
					: ""}
			</p>
			{loading ? (
				<p className="pk-text-compact m-0 text-ink-muted">
					Checking what {many ? "these keys" : "this key"} changed…
				</p>
			) : null}
			{!loading && error ? (
				<p className="pk-text-compact m-0 text-status-error" role="alert">
					{errorText(
						error,
						"Could not check what the key changed. You can still stop it; nothing will be undone.",
					)}
				</p>
			) : null}
			{!loading && !error && changes.length > 0 ? (
				<fieldset className="pk-undo">
					<legend className="pk-text-body m-0 p-0 font-medium text-ink">
						Staff changes made with {many ? "these keys" : "this key"}
					</legend>
					<p className="pk-text-compact m-0 text-ink-muted">
						These are still in effect. Tick the ones to undo: it takes the role back,
						cancels the invitation, or turns the account off again.
					</p>
					<ul className="pk-undo-list">
						{changes.map((change) => {
							const by = many ? keyName?.(change.keyId) : undefined;
							return (
								<li key={change.id}>
									<Checkbox
										label={changeText(change)}
										description={[
											change.email,
											timeAgo(change.at, now),
											by ? `with ${by}` : null,
										]
											.filter(Boolean)
											.join(" · ")}
										checked={choices.isTicked(change.id)}
										onChange={() => choices.toggle(change.id)}
									/>
								</li>
							);
						})}
					</ul>
				</fieldset>
			) : null}
		</>
	);
}

/** The words after a revoke or expire: what was undone, in one sentence. */
export function undoneText(count: number): string {
	return count === 0 ? "" : ` Undid ${plural(count, "change")}.`;
}

/** What could not be undone, with the server's reason for each. Not shown when all went through. */
export function UndoProblems({
	items,
}: {
	items: readonly { id: number; label: string; message: string }[];
}) {
	// Always mounted, so the problems are read out when they fill in, even under a modal (SPEC.md section 25.8).
	return (
		<div role="alert" aria-live="assertive" data-testid="api-keys-not-undone-region">
			{items.length === 0 ? null : (
				<div className="pk-undo-problems" data-testid="api-keys-not-undone">
					<p className="pk-text-body m-0 font-medium text-ink">
						{plural(items.length, "change")} could not be undone.
					</p>
					<ul className="pk-text-compact m-0 grid gap-1 pl-4 text-ink-muted">
						{items.map((item) => (
							<li key={item.id}>
								<span className="text-ink">{item.label}.</span> {item.message}
							</li>
						))}
					</ul>
				</div>
			)}
		</div>
	);
}

/** Pair each refusal with the change it was about. */
export function problemsOf(
	result: { notUndone: readonly { id: number; message: string }[] },
	changes: readonly KeyStaffChange[],
): { id: number; label: string; message: string }[] {
	return result.notUndone.map(({ id, message }) => {
		const change = changes.find((candidate) => candidate.id === id);
		return { id, label: change ? changeText(change) : "A change", message };
	});
}
