import {
	AGENT_KEY_UPLOAD_MAX_BYTES,
	AGENT_KEY_UPLOAD_MAX_ROWS,
	type AgentKeyProvider,
	type AgentKeyRow,
	type AgentKeyUploadRow,
} from "@portikus/contracts";
import {
	Button,
	ConfirmDialog,
	ConfirmDialogRoot,
	FileInput,
	Select,
	useToast,
} from "@portikus/ui";
import { useState } from "react";
import { errorText } from "../../api/request.js";
import { dateTimeText } from "../../course/time.js";
import { plural } from "../../text.js";
import { AdminGroup as Group } from "../AdminSection.js";
import { Notice } from "../Notice.js";
import { useAgentKeys, useRevokeAgentKey, useUploadAgentKeys } from "./queries.js";

/**
 * Students' own coding-agent provider keys (SPEC.md section 10.6): upload a
 * CSV of keys for one provider, see who has one by its last four characters,
 * and revoke. A key reaches only its owner's own coding agents.
 */

const PROVIDER_LABEL: Record<AgentKeyProvider, string> = {
	anthropic: "Anthropic (Claude Code)",
	openai: "OpenAI (Codex)",
};

const OUTCOME_LABEL: Record<AgentKeyUploadRow["outcome"], string> = {
	issued: "Stored",
	replaced: "Replaced",
	refused: "Refused",
};

/** The provider-side caps, as both providers' documentation stated them on 8 December 2026. */
export const CAP_TEXT =
	"Portikus cannot cap a student's spending; set a hard limit at the provider before you upload a key. Anthropic has no limit on a single key: give each student a Claude Console workspace of their own, never the default workspace, set its monthly spend limit, and create the key in it. Once the limit is reached Anthropic refuses that student's requests. For OpenAI, set a monthly hard limit on each key, or on a project per student with Enforce a hard limit on; once it is reached OpenAI refuses the requests, though a little spending can pass the limit first. Checked against both providers' documentation on 8 December 2026.";

export const REVOKE_TEXT =
	"Revoking removes the key from Portikus. A coding agent already running keeps it until you revoke it at the provider.";

const FILE_HINT = `A CSV file with the header login,key and one row per student: their email or Portikus username, then their key. At most ${AGENT_KEY_UPLOAD_MAX_ROWS} rows and 64 KB. Uploading a key for a student who has one replaces it.`;

const UPLOAD_STATUS = "agent-keys-upload-status";

function uploadText(rows: AgentKeyUploadRow[]): string {
	const stored = rows.filter((r) => r.outcome !== "refused").length;
	const refused = rows.length - stored;
	return `${plural(stored, "key", "keys")} stored, ${plural(refused, "row", "rows")} refused.`;
}

export function AgentKeysGroup() {
	return (
		<Group
			id="ai-agent-keys-title"
			title="Coding agent keys"
			description="Keys the institution pays for, one per student, for Claude Code and Codex in that student's own workspace. A student without a key uses their own account."
			testId="ai-agent-keys-group"
		>
			<div className="grid gap-4">
				<Notice tone="warning" testId="agent-keys-caps">
					{CAP_TEXT}
				</Notice>
				<UploadForm />
				<KeyList />
			</div>
		</Group>
	);
}

function UploadForm() {
	const upload = useUploadAgentKeys();
	const [provider, setProvider] = useState<AgentKeyProvider | "">("");
	const [file, setFile] = useState<File | null>(null);
	const [providerError, setProviderError] = useState<string | null>(null);
	const [fileError, setFileError] = useState<string | null>(null);
	// A new key remounts the file field, so a sent file is not kept in the page.
	const [fileField, setFileField] = useState(0);
	// Kept here, not in the mutation, which is reset so the file's keys leave the cache.
	const [result, setResult] = useState<AgentKeyUploadRow[] | null>(null);
	const [failure, setFailure] = useState<string | null>(null);

	async function submit(event: React.FormEvent) {
		event.preventDefault();
		if (upload.isPending) return;
		const noProvider = provider === "" ? "Choose a provider." : null;
		const badFile = !file
			? "Choose a CSV file."
			: file.size > AGENT_KEY_UPLOAD_MAX_BYTES
				? "The file is larger than 64 KB."
				: null;
		setProviderError(noProvider);
		setFileError(badFile);
		if (provider === "" || !file || badFile) return;
		const csv = await file.text();
		setFailure(null);
		upload.mutate(
			{ provider, csv },
			{
				onSuccess: (data) => {
					setResult(data.rows);
					setFile(null);
					setFileField((n) => n + 1);
				},
				onError: (error) => setFailure(errorText(error)),
				onSettled: () => upload.reset(),
			},
		);
	}

	return (
		<form className="grid gap-3" onSubmit={(event) => void submit(event)} noValidate>
			<Select
				id="agent-keys-provider"
				label="Provider"
				placeholder="Choose a provider"
				value={provider}
				error={providerError ?? undefined}
				onValueChange={(value) => {
					setProvider(value as AgentKeyProvider);
					setProviderError(null);
				}}
				options={(["anthropic", "openai"] as const).map((value) => ({
					value,
					label: PROVIDER_LABEL[value],
				}))}
			/>
			<FileInput
				key={fileField}
				id="agent-keys-file"
				label="CSV file"
				hint={FILE_HINT}
				accept=".csv,text/csv"
				data-testid="agent-keys-file"
				error={fileError ?? undefined}
				onChange={(event) => {
					setFile(event.target.files?.[0] ?? null);
					setFileError(null);
				}}
			/>
			<div className="flex flex-wrap items-center gap-3">
				<Button
					type="submit"
					variant="primary"
					data-testid="agent-keys-upload"
					loading={upload.isPending}
					aria-describedby={UPLOAD_STATUS}
				>
					Upload keys
				</Button>
			</div>
			<div id={UPLOAD_STATUS} role="status" className="grid gap-2">
				{failure ? (
					<p className="m-0 text-sm text-status-error" data-testid="agent-keys-problem">
						{failure}
					</p>
				) : result ? (
					<p className="m-0 text-sm" data-testid="agent-keys-result">
						{uploadText(result)}
					</p>
				) : null}
			</div>
			{result ? <UploadRows rows={result} /> : null}
		</form>
	);
}

function UploadRows({ rows }: { rows: AgentKeyUploadRow[] }) {
	return (
		<section
			className="pk-table-wrap pk-focus-ring max-h-80 overflow-auto"
			aria-label="What the upload did with each row"
			// biome-ignore lint/a11y/noNoninteractiveTabindex: a scrolled region the keyboard must reach (WCAG 2.1.1)
			tabIndex={0}
		>
			<table
				className="pk-table [&_tbody_:is(th,td)]:whitespace-normal"
				data-testid="agent-keys-upload-rows"
			>
				<caption className="sr-only">What the upload did with each row</caption>
				<thead>
					<tr>
						<th scope="col">Row</th>
						<th scope="col">Login</th>
						<th scope="col">Result</th>
					</tr>
				</thead>
				<tbody>
					{rows.map((row) => (
						<tr key={row.line} data-testid={`agent-keys-row-${row.line}`}>
							<th scope="row">{row.line}</th>
							<td className="break-all">{row.login || "—"}</td>
							<td>
								<span
									className={
										row.outcome === "refused"
											? "pk-tag pk-tag--error"
											: "pk-tag gap-1 border-transparent bg-status-running-soft text-status-running"
									}
								>
									{OUTCOME_LABEL[row.outcome]}
								</span>{" "}
								{row.reason ??
									(row.keyHint ? (
										<>
											key ending <span className="font-mono">{row.keyHint}</span>
										</>
									) : null)}
							</td>
						</tr>
					))}
				</tbody>
			</table>
		</section>
	);
}

function KeyList() {
	const keys = useAgentKeys();
	const revoke = useRevokeAgentKey();
	const toast = useToast();
	const [revoking, setRevoking] = useState<AgentKeyRow | null>(null);

	if (keys.isError) {
		return (
			<p className="m-0 text-status-error" role="alert">
				{errorText(keys.error)}
			</p>
		);
	}
	if (!keys.data) {
		return (
			<p className="pk-muted m-0" aria-busy="true">
				Loading keys…
			</p>
		);
	}
	const rows = keys.data.keys;

	function confirm(row: AgentKeyRow) {
		revoke.mutate(
			{ userId: row.userId, provider: row.provider },
			{
				onSuccess: () => {
					setRevoking(null);
					toast.show({ tone: "success", title: `Key revoked for ${row.name}` });
				},
			},
		);
	}

	return (
		<div className="grid gap-2">
			<h4 className="m-0 text-md font-semibold">Stored keys</h4>
			<p className="pk-muted m-0 text-sm">{REVOKE_TEXT}</p>
			{rows.length === 0 ? (
				<p className="pk-muted m-0" data-testid="agent-keys-empty">
					No student has a key, so institution-paid coding agents are off.
				</p>
			) : (
				<div className="pk-table-wrap">
					<table
						className="pk-table [&_tbody_:is(th,td)]:whitespace-normal"
						data-testid="agent-keys-list"
					>
						<caption className="sr-only">Stored coding agent keys</caption>
						<thead>
							<tr>
								<th scope="col">Student</th>
								<th scope="col">Provider</th>
								<th scope="col">Key</th>
								<th scope="col">Issued</th>
								<th scope="col">
									<span className="sr-only">Actions</span>
								</th>
							</tr>
						</thead>
						<tbody>
							{rows.map((row) => (
								<tr
									key={`${row.userId} ${row.provider}`}
									data-testid={`agent-key-${row.userId}-${row.provider}`}
								>
									<th scope="row">
										<span className="block">{row.name}</span>
										{row.email ? (
											<span className="pk-muted block break-all text-sm">
												{row.email}
											</span>
										) : null}
									</th>
									<td>{PROVIDER_LABEL[row.provider]}</td>
									<td>
										<span className="sr-only">ending </span>
										<span className="font-mono">…{row.keyHint}</span>
									</td>
									<td>{dateTimeText(row.issuedAt)}</td>
									<td>
										<Button
											size="sm"
											data-testid="agent-key-revoke"
											aria-label={`Revoke ${row.name}'s ${PROVIDER_LABEL[row.provider]} key`}
											onClick={() => {
												revoke.reset();
												setRevoking(row);
											}}
										>
											Revoke…
										</Button>
									</td>
								</tr>
							))}
						</tbody>
					</table>
				</div>
			)}
			{revoking ? (
				<ConfirmDialogRoot
					open
					onOpenChange={(open) => {
						if (!open && !revoke.isPending) setRevoking(null);
					}}
				>
					<ConfirmDialog
						testId="dialog-revoke-agent-key"
						title={`Revoke ${revoking.name}'s key?`}
						description={
							<>
								{REVOKE_TEXT}
								{revoke.isError ? (
									<span className="mt-2 block text-status-error" role="alert">
										{errorText(revoke.error)}
									</span>
								) : null}
							</>
						}
						lost={[
							`The ${PROVIDER_LABEL[revoking.provider]} key ending ${revoking.keyHint}, for new coding agents`,
						]}
						survives={[
							"A coding agent already running, until the key is revoked at the provider",
						]}
						confirmLabel="Revoke key"
						pending={revoke.isPending}
						onCancel={() => setRevoking(null)}
						onConfirm={() => confirm(revoking)}
					/>
				</ConfirmDialogRoot>
			) : null}
		</div>
	);
}
