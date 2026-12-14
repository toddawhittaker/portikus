import type {
	PlatformSettings,
	UpdateLimitsRequest,
	WorkspaceLimits,
} from "@portikus/contracts";
import { Button, Dialog, DialogRoot } from "@portikus/ui";
import { useState } from "react";
import { DraftFields } from "./DraftFields.js";
import { hostLimitRefused, hostUnknownRefused } from "./hostRefusal.js";

/** The terminals unit's own TasksMax, which a higher process limit does not raise (SPEC.md section 19.3). */
const TERMINALS_TASKS_MAX = 1700;

export type LimitKey = keyof UpdateLimitsRequest;

const LIMIT_FIELDS: {
	key: LimitKey;
	label: string;
	unit?: string;
	min: number;
	max: number;
	hint: string;
}[] = [
	{ key: "cpu", label: "CPUs", min: 1, max: 64, hint: "At most the host's CPU count." },
	{
		key: "memoryMiB",
		label: "Memory",
		unit: "MiB",
		min: 512,
		max: 262144,
		hint: "Below what the workspace uses now, the kernel stops its largest process.",
	},
	{
		key: "processes",
		label: "Processes",
		min: 500,
		max: 32768,
		hint: `Above ${TERMINALS_TASKS_MAX.toLocaleString("en-US")}, terminals keep their own limit of ${TERMINALS_TASKS_MAX.toLocaleString("en-US")}.`,
	},
	{
		key: "networkUpMbit",
		label: "Upload",
		unit: "Mbit/s",
		min: 1,
		max: 10000,
		hint: "Previews the student shares count too.",
	},
	{
		key: "networkDownMbit",
		label: "Download",
		unit: "Mbit/s",
		min: 1,
		max: 10000,
		hint: "Cached Docker pulls count too.",
	},
];

export type LimitDrafts = Record<LimitKey, string>;

/** The site's limits in the dialog's units; null where unset or unreadable. */
export type SiteLimits = Record<LimitKey, number | null>;

/**
 * The site values a blank field falls back to, from the Workspace limits on
 * the Settings tab (SPEC.md section 19.4); null until the settings load.
 */
export function siteLimits(
	settings:
		| Pick<
				PlatformSettings,
				| "workspaceCpu"
				| "workspaceMemoryMiB"
				| "workspaceProcesses"
				| "workspaceNetworkUpMbit"
				| "workspaceNetworkDownMbit"
		  >
		| undefined,
): SiteLimits | null {
	if (!settings) return null;
	return {
		cpu: settings.workspaceCpu,
		memoryMiB: settings.workspaceMemoryMiB,
		processes: settings.workspaceProcesses,
		networkUpMbit: settings.workspaceNetworkUpMbit,
		networkDownMbit: settings.workspaceNetworkDownMbit,
	};
}

const count = (n: number) => n.toLocaleString("en-US");

/** "4 GiB" or "3.7 GiB" from MiB, one decimal at most. */
function gibText(mib: number): string {
	return `${count(Math.round((mib / 1024) * 10) / 10)} GiB`;
}

/** "4,096 MiB (4 GiB)"; below a GiB, MiB alone. */
export function memoryText(mib: number): string {
	return mib < 1024 ? `${count(mib)} MiB` : `${count(mib)} MiB (${gibText(mib)})`;
}

/** One limit as a phrase: "2 CPUs", "4 GiB memory", "2,000 processes", "10 Mbit/s upload". */
export function limitPhrase(key: LimitKey, value: number): string {
	if (key === "cpu") return `${count(value)} ${value === 1 ? "CPU" : "CPUs"}`;
	if (key === "memoryMiB") return `${gibText(value)} memory`;
	if (key === "networkUpMbit") return `${count(value)} Mbit/s upload`;
	if (key === "networkDownMbit") return `${count(value)} Mbit/s download`;
	return `${count(value)} processes`;
}

function siteHint(key: LimitKey, site: SiteLimits | null): string | null {
	const value = site?.[key] ?? null;
	if (value === null) return null;
	if (key === "networkUpMbit" || key === "networkDownMbit") {
		return `Site value: ${count(value)} Mbit/s.`;
	}
	return `Site value: ${key === "memoryMiB" ? memoryText(value) : count(value)}.`;
}

/**
 * The request body for the drafts, or the errors by field. A blank field
 * sends null, so the workspace uses the site's value.
 */
export function limitsRequest(
	drafts: LimitDrafts,
): { body: UpdateLimitsRequest } | { errors: Partial<Record<LimitKey, string>> } {
	const body = {} as UpdateLimitsRequest;
	const errors: Partial<Record<LimitKey, string>> = {};
	for (const field of LIMIT_FIELDS) {
		const text = drafts[field.key].trim();
		if (text === "") {
			body[field.key] = null;
			continue;
		}
		const value = /^\d+$/.test(text) ? Number(text) : Number.NaN;
		if (!(value >= field.min && value <= field.max)) {
			errors[field.key] =
				`Enter a whole number from ${field.min} to ${field.max}, or leave it blank.`;
		} else {
			body[field.key] = value;
		}
	}
	if (Object.keys(errors).length > 0) return { errors };
	return { body };
}

/** The drafts a dialog opens with: each limit, blank where the site's value applies. */
export function limitDrafts(config: WorkspaceLimits | null): LimitDrafts {
	return {
		cpu: config?.cpu === undefined ? "" : String(config.cpu),
		memoryMiB: config?.memoryMiB === undefined ? "" : String(config.memoryMiB),
		processes: config?.processes === undefined ? "" : String(config.processes),
		networkUpMbit:
			config?.networkUpMbit === undefined ? "" : String(config.networkUpMbit),
		networkDownMbit:
			config?.networkDownMbit === undefined ? "" : String(config.networkDownMbit),
	};
}

/**
 * The box a server refusal is about: the limit the host refused, or for a
 * refusal while the host's size is unknown, the first of CPUs and Memory the
 * person has changed from what the dialog opened with.
 */
function refusedField(
	message: string,
	current: WorkspaceLimits | null,
	drafts: LimitDrafts,
): LimitKey | null {
	const limit = hostLimitRefused(message);
	if (limit !== null) return limit;
	if (!hostUnknownRefused(message)) return null;
	const opened = limitDrafts(current);
	return (
		(["cpu", "memoryMiB"] as const).find((key) => drafts[key].trim() !== opened[key]) ??
		null
	);
}

/** Set one workspace's CPU, memory, process and network limits (SPEC.md sections 19.4, 20.1). */
export function LimitsDialog({
	open,
	onOpenChange,
	current,
	ownerName,
	site,
	pending,
	serverError,
	onSave,
}: {
	open: boolean;
	onOpenChange: (open: boolean) => void;
	current: WorkspaceLimits | null;
	ownerName: string;
	/** What a blank field falls back to, once the Health report has loaded. */
	site: SiteLimits | null;
	pending: boolean;
	serverError: string | null;
	onSave: (body: UpdateLimitsRequest) => void;
}) {
	const [drafts, setDrafts] = useState<LimitDrafts>(() => limitDrafts(current));
	const [errors, setErrors] = useState<Partial<Record<LimitKey, string>>>({});
	// The refusal an edit to its own box has answered, so a corrected box stops showing it.
	const [answered, setAnswered] = useState<string | null>(null);
	// The box a refusal belongs to is fixed when it arrives, so later edits to other
	// boxes, or putting this one back, neither clear it nor move it to the footer.
	const [attached, setAttached] = useState<{
		message: string;
		key: LimitKey | null;
	} | null>(null);
	if (serverError !== (attached?.message ?? null)) {
		// A new error is a new refusal, whatever an edit answered before it.
		setAnswered(null);
		setAttached(
			serverError === null
				? null
				: { message: serverError, key: refusedField(serverError, current, drafts) },
		);
	}
	const refused = attached?.message === serverError ? (attached?.key ?? null) : null;
	const refusal: Partial<Record<LimitKey, string>> =
		serverError !== null && refused !== null && serverError !== answered
			? { [refused]: serverError }
			: {};

	function save() {
		setAnswered(null);
		const result = limitsRequest(drafts);
		if ("errors" in result) {
			setErrors(result.errors);
			return;
		}
		setErrors({});
		onSave(result.body);
	}

	return (
		<DialogRoot open={open} onOpenChange={onOpenChange}>
			<Dialog
				testId="limits-dialog"
				title={`Limits for ${ownerName}'s workspace`}
				description="The most CPU, memory, processes, upload and download this workspace may use. Leave a field blank to use the site value."
				footer={
					<>
						<Button onClick={() => onOpenChange(false)}>Cancel</Button>
						<Button
							variant="primary"
							data-testid="limits-save"
							loading={pending}
							onClick={save}
						>
							Save
						</Button>
					</>
				}
			>
				<DraftFields
					idPrefix="limits"
					fields={LIMIT_FIELDS}
					drafts={drafts}
					setDrafts={(update) => {
						const next = typeof update === "function" ? update(drafts) : update;
						setDrafts(next);
						if (refused !== null && next[refused] !== drafts[refused]) {
							setAnswered(serverError);
						}
					}}
					errors={{ ...errors, ...refusal }}
					hint={(key) =>
						[siteHint(key, site), LIMIT_FIELDS.find((f) => f.key === key)?.hint]
							.filter(Boolean)
							.join(" ")
					}
					// Only the input is narrow; the label and hint use the dialog's width.
					fieldClassName="[&_input]:w-40"
					layoutClassName="flex flex-col gap-4"
					serverError={refused === null ? serverError : null}
				/>
			</Dialog>
		</DialogRoot>
	);
}
