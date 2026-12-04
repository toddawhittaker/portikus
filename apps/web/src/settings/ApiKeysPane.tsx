import type { ApiKey, CreatedApiKey } from "@portikus/contracts";
import { Badge, Button, ConfirmDialog, ConfirmDialogRoot } from "@portikus/ui";
import { useState } from "react";
import { flushSync } from "react-dom";
import { errorText } from "../api/request.js";
import { useStepUpStatus, windowOpen } from "../step-up/stepUpStatus.js";
import {
	useMyApiKeys,
	useMyKeyStaffChanges,
	useRenewApiKey,
	useRevokeApiKey,
} from "./apiKeyQueries.js";
import {
	canRenew,
	expiryText,
	keyDay,
	lastUsedText,
	SCOPE_TEXT,
	STATE_TEXT,
} from "./apiKeyText.js";
import { CreateApiKeyForm } from "./CreateApiKeyForm.js";
import { useShowSetting } from "./controls.js";
import {
	KeyUndoSection,
	problemsOf,
	UndoProblems,
	undoneText,
	useUndoChoices,
	withUndo,
} from "./KeyUndo.js";
import { NEW_SECRET_HEADING_ID, NewApiKeySecret } from "./NewApiKeySecret.js";
import { RotateApiKeyDialog } from "./RotateApiKeyDialog.js";
import "./apiKeys.css";

const INTRO_ID = "settings-section-api-keys-intro";
const CREATE_ID = "api-key-create";
const CREATE_TITLE_ID = "api-key-create-title";

function focusById(id: string) {
	document.getElementById(id)?.focus();
}

function rowHeadingId(key: ApiKey) {
	return `api-key-row-${key.id}`;
}

/** The new secret on screen, and whether it replaced an old one. */
interface Shown {
	created: CreatedApiKey;
	renewed: boolean;
}

type Problems = Parameters<typeof UndoProblems>[0]["items"];

/**
 * Settings, API keys, for administrators and instructors only (SPEC.md
 * sections 24.8 and 24.13): the owner's keys with renew, renew with a new
 * secret and revoke, and the form that makes one. A secret is shown once.
 */
export function ApiKeysPane({
	highlightId,
	needsSecondFactor: localPassword,
	canUndo = false,
}: {
	highlightId: string | null;
	/** A Dex local-password account proves its second factor to create a key. */
	needsSecondFactor: boolean;
	/** Only an administrator can undo a staff change, so only they are offered the list (SPEC.md section 20.4). */
	canUndo?: boolean;
}) {
	const keys = useMyApiKeys();
	// A proof from the last 30 minutes covers key changes, so the forms skip their own (SPEC.md 5.3).
	const stepUp = useStepUpStatus(localPassword);
	const needsSecondFactor = localPassword && !windowOpen(stepUp.data);
	const [creating, setCreating] = useState(false);
	const [shown, setShown] = useState<Shown | null>(null);
	const [status, setStatus] = useState("");
	const [problems, setProblems] = useState<Problems>([]);
	useShowSetting(highlightId, keys.isSuccess);

	function show(created: CreatedApiKey, renewed: boolean) {
		flushSync(() => {
			setCreating(false);
			setShown({ created, renewed });
		});
		focusById(NEW_SECRET_HEADING_ID);
	}

	const list = keys.data?.keys ?? [];

	return (
		<section
			className="pk-keys relative grid gap-6"
			aria-labelledby="settings-section-api-keys"
		>
			{/* The section list already shows which section is open. */}
			<h2 id="settings-section-api-keys" className="sr-only">
				API keys
			</h2>
			<p
				id={INTRO_ID}
				tabIndex={-1}
				className="pk-text-body m-0 text-ink-muted outline-none"
			>
				An API key lets a tool such as Claude Code or Codex use Portikus as you, through
				its MCP server or its API. It can do only what you can, and no more than its
				access allows. Treat it like a password.
			</p>

			{shown ? (
				<NewApiKeySecret
					created={shown.created}
					renewed={shown.renewed}
					onDone={() => {
						flushSync(() => setShown(null));
						focusById(rowHeadingId(shown.created.key));
					}}
				/>
			) : null}

			<div
				id="settings-control-api-keys-list"
				tabIndex={-1}
				className="grid gap-3 outline-none"
			>
				<h3 id="api-keys-list-title" className="pk-text-heading m-0 text-ink">
					Your API keys
				</h3>
				{keys.isPending ? (
					<p className="pk-text-body m-0 text-ink-muted">Loading your keys…</p>
				) : keys.isError ? (
					<p className="pk-text-body m-0 text-status-error" role="alert">
						{errorText(
							keys.error,
							"Your API keys could not be loaded. Close Settings and try again.",
						)}
					</p>
				) : list.length === 0 ? (
					<p className="pk-text-body m-0 text-ink-muted" data-testid="api-keys-empty">
						You have no API keys yet.
					</p>
				) : (
					<ul className="pk-key-list" aria-labelledby="api-keys-list-title">
						{list.map((key) => (
							<KeyRow
								key={key.id}
								apiKey={key}
								needsSecondFactor={needsSecondFactor}
								canUndo={canUndo}
								onStatus={(text, left = []) => {
									setStatus(text);
									setProblems(left);
								}}
								onNewSecret={(created) => show(created, true)}
							/>
						))}
					</ul>
				)}
				{/* Always mounted, so a screen reader hears each renewal and revocation. */}
				<div role="status" aria-live="polite">
					<p
						className="pk-text-compact m-0 text-ink-muted"
						data-testid="api-keys-status"
					>
						{status}
					</p>
				</div>
				<UndoProblems items={problems} />
			</div>

			<div
				id="settings-control-api-key-create"
				tabIndex={-1}
				className="grid gap-3 outline-none"
			>
				<h3
					id={CREATE_TITLE_ID}
					tabIndex={-1}
					className="pk-text-heading m-0 text-ink outline-none"
				>
					Create an API key
				</h3>
				{creating && keys.isSuccess ? (
					<CreateApiKeyForm
						periods={keys.data.periods}
						needsSecondFactor={needsSecondFactor}
						onCreated={(created) => show(created, false)}
						onCancel={() => {
							flushSync(() => setCreating(false));
							focusById(CREATE_ID);
						}}
					/>
				) : (
					<div className="pk-actions">
						<Button
							id={CREATE_ID}
							variant="secondary"
							iconStart="plus"
							disabled={!keys.isSuccess}
							onClick={() => {
								setStatus("");
								setProblems([]);
								// The button goes away; the heading keeps focus in place.
								flushSync(() => setCreating(true));
								focusById(CREATE_TITLE_ID);
							}}
						>
							Create an API key
						</Button>
					</div>
				)}
			</div>
		</section>
	);
}

/** One key: what it is, its state, and what its owner can still do with it. */
function KeyRow({
	apiKey: key,
	needsSecondFactor,
	canUndo,
	onStatus,
	onNewSecret,
}: {
	apiKey: ApiKey;
	needsSecondFactor: boolean;
	canUndo: boolean;
	onStatus: (text: string, problems?: Problems) => void;
	onNewSecret: (created: CreatedApiKey) => void;
}) {
	const renew = useRenewApiKey();
	const revoke = useRevokeApiKey();
	const [confirm, setConfirm] = useState<"rotate" | "revoke" | null>(null);
	const staff = useMyKeyStaffChanges(key.id, canUndo && confirm === "revoke");
	const choices = useUndoChoices();
	const changes = canUndo && !staff.isError ? (staff.data?.changes ?? []) : [];
	const checking = canUndo && confirm === "revoke" && staff.isFetching;
	const undoing = choices.chosen(changes);
	const state = STATE_TEXT[key.state];
	const lastUsed = lastUsedText(key.lastUsedAt, Date.now());
	const headingId = rowHeadingId(key);
	const error = renew.error ?? revoke.error;

	function runRenew() {
		onStatus("");
		renew.mutate(key.id, {
			onSuccess: (renewed) =>
				onStatus(
					renewed.expiresAt === null
						? `${key.name} renewed. It never expires.`
						: `${key.name} renewed. It now expires ${keyDay(renewed.expiresAt)}.`,
				),
		});
	}

	function runRevoke() {
		revoke.mutate(
			{ id: key.id, undo: undoing },
			{
				onSuccess: (result) => {
					setConfirm(null);
					onStatus(
						`${key.name} revoked.${undoneText(result.undone.length)}`,
						problemsOf(result, changes),
					);
				},
			},
		);
	}

	return (
		<li
			className="pk-key-row"
			data-state={key.state}
			data-testid={`api-key-${key.prefix}`}
		>
			<div className="pk-key-head">
				<h4
					id={headingId}
					tabIndex={-1}
					className="pk-key-name pk-text-body m-0 font-medium text-ink outline-none"
				>
					{key.name}
				</h4>
				<Badge tone={state.tone} data-testid="api-key-state">
					{state.label}
				</Badge>
			</div>
			<dl className="pk-key-facts pk-text-compact">
				<div>
					<dt>Starts with</dt>
					<dd className="pk-mono-small">{key.prefix}</dd>
				</div>
				<div>
					<dt>Access</dt>
					<dd>{SCOPE_TEXT[key.scope].label}</dd>
				</div>
				<div>
					<dt>
						{key.state === "revoked"
							? "Stopped"
							: key.state === "expired"
								? "Expired"
								: "Expires"}
					</dt>
					<dd data-testid="api-key-expiry">{expiryText(key)}</dd>
				</div>
				<div>
					<dt>Last used</dt>
					<dd>{lastUsed}</dd>
				</div>
			</dl>
			{key.state === "revoked" ? null : (
				<div className="pk-actions">
					{canRenew(key) ? (
						<>
							<Button
								size="sm"
								variant="secondary"
								aria-describedby={headingId}
								loading={renew.isPending}
								onClick={runRenew}
							>
								Renew
							</Button>
							<Button
								size="sm"
								variant="secondary"
								aria-describedby={headingId}
								onClick={() => {
									setConfirm("rotate");
								}}
							>
								Renew with a new secret…
							</Button>
						</>
					) : null}
					<Button
						size="sm"
						variant="danger-secondary"
						aria-describedby={headingId}
						onClick={() => {
							revoke.reset();
							choices.reset();
							setConfirm("revoke");
						}}
					>
						Revoke…
					</Button>
				</div>
			)}
			{error && confirm === null ? (
				<p className="pk-text-body m-0 text-status-error" role="alert">
					{errorText(error, "That did not work. Try again.")}
				</p>
			) : null}
			<RotateApiKeyDialog
				apiKey={key}
				lastUsed={lastUsed}
				open={confirm === "rotate"}
				needsSecondFactor={needsSecondFactor}
				onClose={() => setConfirm(null)}
				onRotated={(created) => {
					setConfirm(null);
					onNewSecret(created);
				}}
				// The new secret's heading holds focus; pulling it back to the row would lose it.
				returnFocusTo={() =>
					document.getElementById(NEW_SECRET_HEADING_ID)
						? null
						: document.getElementById(headingId)
				}
			/>
			<ConfirmDialogRoot
				open={confirm === "revoke"}
				onOpenChange={(open) => !open && !revoke.isPending && setConfirm(null)}
			>
				<ConfirmDialog
					testId="api-key-revoke-confirm"
					title={`Revoke ${key.name}?`}
					description={
						<>
							Anything using the key starting{" "}
							<span className="pk-mono-small">{key.prefix}</span> stops working at once.
							A revoked key can never be renewed. This cannot be undone.
						</>
					}
					confirmLabel={withUndo("Revoke key", undoing.length)}
					disabled={checking}
					disabledReason={checking ? "Checking what this key changed…" : undefined}
					pending={revoke.isPending}
					onConfirm={runRevoke}
					returnFocusTo={() => document.getElementById(headingId)}
				>
					{canUndo ? (
						<KeyUndoSection
							changes={changes}
							loading={checking}
							error={staff.error}
							choices={choices}
							many={false}
						/>
					) : null}
					{revoke.error ? (
						<p className="pk-text-body m-0 text-status-error" role="alert">
							{errorText(revoke.error, "The key was not revoked. Try again.")}
						</p>
					) : null}
				</ConfirmDialog>
			</ConfirmDialogRoot>
		</li>
	);
}
