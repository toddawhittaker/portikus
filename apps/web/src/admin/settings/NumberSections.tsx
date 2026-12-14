import type { UpdatePlatformSettingsRequest } from "@portikus/contracts";
import { Checkbox, Icon } from "@portikus/ui";
import type { FormEvent, ReactNode } from "react";
import { useSiteLimits } from "../health/queries.js";
import { Notice } from "../Notice.js";
import { usePlatformSettings } from "../queries.js";
import { useDraft, type Values } from "./draft.js";
import { GuardPreview, NetworkPreview } from "./GuardPreview.js";
import {
	FLAG_SETTINGS,
	type FlagKey,
	NUMBER_SETTINGS,
	type NumberKey,
	networkRateErrors,
	networkRefusalField,
	numberBody,
	savedFlags,
	savedTexts,
	withUnit,
} from "./numberSettings.js";
import { PerWorkspaceNote } from "./PerWorkspaceNote.js";
import { footerState, SaveFooter } from "./SaveFooter.js";
import { SectionCard, SectionGroup, SectionNotLoaded } from "./SectionCard.js";
import { NotSaved, SettingRow, SettingRowSkeleton, SettingRows } from "./SettingRow.js";
import { useFocusFirstError, useSaveSettings } from "./save.js";
import { SECTIONS, type SettingsSection } from "./sections.js";
import { useReportUnsaved } from "./unsaved.js";

/** Each number field's id, which is also its test id. */
const fieldId = (key: string) => `settings-${key}`;

const STOP_KEYS = [
	"shutdownGraceSeconds",
	"idleStopMinutes",
	"keepRunningMaxHours",
] as const satisfies readonly NumberKey[];

/** The guard's groups; their names are fixed by SPEC.md section 19.4. */
const GUARD_GROUPS = [
	{
		id: "guard-cpu",
		title: "Slow down heavy CPU use",
		keys: ["cpuGuardThresholdPercent", "cpuThrottleSharePercent"],
	},
	{
		id: "guard-memory",
		title: "Flag high memory",
		keys: ["memoryGuardThresholdPercent"],
	},
] as const satisfies readonly GuardGroup[];

/** The rules most sites leave at their defaults, closed until asked for. */
const ADVANCED_GROUPS = [
	{
		id: "guard-lift",
		title: "Give full speed back",
		keys: ["cpuIdleLiftMinutes", "cpuIdleLiftPercent"],
	},
	{
		id: "guard-hold",
		title: "Keep repeat cases slowed",
		keys: ["cpuThrottleHoldAfter", "cpuThrottleHoldHours"],
	},
] as const satisfies readonly GuardGroup[];

interface GuardGroup {
	id: string;
	title: string;
	keys: readonly NumberKey[];
}

const GUARD_KEYS = [
	"guardWindowMinutes",
	...GUARD_GROUPS.flatMap((group) => group.keys),
	...ADVANCED_GROUPS.flatMap((group) => group.keys),
] as const satisfies readonly NumberKey[];

/** The network guard's boxes, by group; its names follow the CPU guard's. */
const NETWORK_GROUPS = [
	{
		id: "network-trip",
		title: "Count it as heavy",
		keys: [
			"networkGuardWindowMinutes",
			"networkGuardUpThresholdMbit",
			"networkGuardDownThresholdMbit",
		],
	},
	{
		id: "network-rate",
		title: "Slow it to",
		keys: ["networkThrottleUpMbit", "networkThrottleDownMbit"],
	},
	{
		id: "network-lift",
		title: "Give full speed back",
		keys: ["networkGuardLiftMinutes"],
	},
] as const satisfies readonly GuardGroup[];

const NETWORK_KEYS = NETWORK_GROUPS.flatMap((group) => group.keys);

/** The site's workspace limits, by group (SPEC.md section 19.4). */
const LIMIT_GROUPS = [
	{
		id: "limits-running",
		title: "While a workspace runs",
		keys: [
			"workspaceCpu",
			"workspaceMemoryMiB",
			"workspaceProcesses",
			"workspaceNetworkUpMbit",
			"workspaceNetworkDownMbit",
		],
		description:
			"Running workspaces pick up a change within a minute. A limit set on one workspace's panel overrides these.",
	},
	{
		id: "limits-new",
		title: "When a workspace is created",
		keys: ["workspaceHomeGiB", "workspaceDockerGiB"],
		description:
			"New workspaces only. A workspace that already exists keeps its size until you raise it from its Edit quotas.",
	},
] as const satisfies readonly (GuardGroup & { description: string })[];

const LIMIT_KEYS = LIMIT_GROUPS.flatMap((group) => group.keys);

/** What a section's layout draws with: its rows, tick boxes and the live boxes' text. */
interface LayoutParts<K extends NumberKey, F extends FlagKey> {
	row: (key: K) => ReactNode;
	/** The box's current text, saved or not, for a preview that follows the edits. */
	value: (key: K) => string | undefined;
	flag: (key: F) => ReactNode;
	/** A tick box as it stands, saved or not. */
	on: (key: F) => boolean;
}

/**
 * A section of number settings: the form, its rows and its footer. `layout`
 * places the rows, so the guard can put them in groups. `flags` are tick
 * boxes saved with the numbers; `check` finds a refusal that needs two boxes.
 */
function NumberSection<K extends NumberKey, F extends FlagKey = never>({
	section,
	description,
	more,
	keys,
	flags = [],
	saveLabel,
	announceLoadFailure,
	check,
	fieldOfRefusal,
	layout,
}: {
	section: SettingsSection;
	description: ReactNode;
	more?: ReactNode;
	keys: readonly K[];
	flags?: readonly F[];
	saveLabel: string;
	announceLoadFailure: boolean;
	check?: (value: (key: K) => string | undefined) => Partial<Record<K, string>>;
	/** The box a server refusal is about, so it is marked there instead of only in the footer. */
	fieldOfRefusal?: (message: string) => K | null;
	layout: (parts: LayoutParts<K, F>) => ReactNode;
}) {
	const settings = usePlatformSettings();
	const texts = savedTexts(keys, settings.data as Record<K, number> | undefined);
	const ticks = savedFlags(flags, settings.data as Record<F, boolean> | undefined);
	const saved: Values | undefined = texts && ticks ? { ...texts, ...ticks } : undefined;
	const draft = useDraft(saved);
	const save = useSaveSettings();
	const focusFirstError = useFocusFirstError(draft.errors, fieldId);
	useReportUnsaved(section.title, draft.changed.length);

	function submit(event: FormEvent) {
		event.preventDefault();
		if (draft.changed.length === 0 || save.pending) return;
		const numeric = draft.changed.filter((key): key is K & string =>
			keys.includes(key as K),
		);
		const result = numberBody(numeric, (key) => String(draft.value(key) ?? ""));
		const refused =
			"errors" in result
				? result.errors
				: check?.((key) => String(draft.value(key) ?? ""));
		if (refused && Object.keys(refused).length > 0) {
			draft.refuse(refused);
			focusFirstError();
			return;
		}
		const body: Record<string, number | boolean | undefined> =
			"body" in result ? { ...result.body } : {};
		for (const key of flags) {
			if (draft.isChanged(key)) body[key] = draft.value(key) === true;
		}
		save.send(body as unknown as UpdatePlatformSettingsRequest, {
			...draft,
			fail(message: string) {
				const key = fieldOfRefusal?.(message) ?? null;
				if (key === null) return draft.fail(message);
				draft.refuse({ [key]: message } as Partial<Record<K, string>>);
				focusFirstError();
			},
		});
	}

	if (!saved) {
		return (
			<SectionNotLoaded
				section={section}
				description={description}
				read={settings}
				announce={announceLoadFailure}
				// The same layout with each row's shape, so nothing moves when the values arrive.
				skeleton={layout({
					row: (key) => <SettingRowSkeleton key={key} />,
					value: () => undefined,
					flag: (key) => <SettingRowSkeleton key={key} />,
					on: () => false,
				})}
			/>
		);
	}

	const row = (key: K) => {
		const setting = NUMBER_SETTINGS[key];
		return (
			<SettingRow
				key={key}
				id={fieldId(key)}
				label={setting.label}
				description={setting.description}
				more={setting.more}
				unit={setting.unit}
				meta={setting.meta}
				inputMode={setting.inputMode}
				value={String(draft.value(key) ?? "")}
				was={draft.isChanged(key) ? withUnit(String(saved[key]), setting.unit) : null}
				error={draft.errors[key]}
				onChange={(value) => draft.edit(key, value)}
			/>
		);
	};
	const flag = (key: F) => {
		const setting = FLAG_SETTINGS[key];
		return (
			<Checkbox
				key={key}
				label={setting.label}
				description={
					<>
						{setting.description}
						{draft.isChanged(key) ? (
							<NotSaved was={saved[key] === true ? "on" : "off"} />
						) : null}
					</>
				}
				checked={draft.value(key) === true}
				onChange={(event) => draft.edit(key, event.target.checked)}
			/>
		);
	};
	const firstError = keys.find((key) => draft.errors[key]);
	return (
		<SectionCard section={section} description={description} more={more}>
			<form className="grid min-w-0 gap-5" noValidate onSubmit={submit}>
				{layout({
					row,
					value: (key) => String(draft.value(key) ?? ""),
					flag,
					on: (key) => draft.value(key) === true,
				})}
				<SaveFooter
					id={section.id}
					count={draft.changed.length}
					state={footerState({
						count: draft.changed.length,
						firstError: firstError ? NUMBER_SETTINGS[firstError].label : null,
						failure: draft.failure,
						justSaved: draft.justSaved,
					})}
					saveLabel={saveLabel}
					pending={save.pending}
					onDiscard={draft.discard}
				/>
			</form>
		</SectionCard>
	);
}

export function StopSection() {
	return (
		<NumberSection
			section={SECTIONS.stop}
			description="A running workspace stops at whichever of these comes first, unless its owner chose Keep running."
			more={<PerWorkspaceNote />}
			keys={STOP_KEYS}
			saveLabel="Save stop times"
			// The first section speaks for all four that share one read.
			announceLoadFailure
			layout={({ row }) => <SettingRows>{STOP_KEYS.map(row)}</SettingRows>}
		/>
	);
}

export function GuardSection() {
	return (
		<NumberSection
			section={SECTIONS.guard}
			description="Slows a workspace that keeps its CPUs busy for a long time, and flags one that stays near its memory limit."
			more={
				<>
					Use is averaged, so a short burst such as a build barely counts.{" "}
					<PerWorkspaceNote />
				</>
			}
			keys={GUARD_KEYS}
			saveLabel="Save resource guard"
			announceLoadFailure={false}
			layout={({ row, value }) => (
				<>
					<GuardPreview value={value} />
					<SettingRows>{row("guardWindowMinutes")}</SettingRows>
					{GUARD_GROUPS.map((group) => (
						<SectionGroup key={group.id} id={group.id} title={group.title}>
							<SettingRows>{group.keys.map(row)}</SettingRows>
						</SectionGroup>
					))}
					<AdvancedRules>
						{ADVANCED_GROUPS.map((group) => (
							<SectionGroup key={group.id} id={group.id} title={group.title}>
								<SettingRows>{group.keys.map(row)}</SettingRows>
							</SectionGroup>
						))}
					</AdvancedRules>
				</>
			)}
		/>
	);
}

/**
 * Slows one direction of a workspace's network when it stays heavy
 * (SPEC.md section 19.4, ADR 0089). The tick box turns the guard off for the
 * whole site; the numbers stay saved while it is off.
 */
export function NetworkGuardSection() {
	return (
		<NumberSection
			section={SECTIONS.network}
			description="Slows the upload or the download of a workspace that keeps its network busy for a long time, such as seeding a torrent or pulling a large dataset on repeat."
			more="Only the direction that was heavy is slowed, so a heavy download does not slow git push or the coding agent. The workspace's owner is told, and so is every administrator, without a name. Docker pulls count toward a download, cached or not."
			keys={NETWORK_KEYS}
			flags={NETWORK_FLAGS}
			saveLabel="Save network guard"
			announceLoadFailure={false}
			check={networkRateErrors}
			fieldOfRefusal={networkRefusalField}
			layout={({ row, value, flag, on }) => (
				<>
					<NetworkPreview value={value} enabled={on("networkGuardEnabled")} />
					{flag("networkGuardEnabled")}
					{NETWORK_GROUPS.map((group) => (
						<SectionGroup key={group.id} id={group.id} title={group.title}>
							<SettingRows>{group.keys.map(row)}</SettingRows>
						</SectionGroup>
					))}
				</>
			)}
		/>
	);
}

const NETWORK_FLAGS = ["networkGuardEnabled"] as const satisfies readonly FlagKey[];

/**
 * The limits every workspace gets unless its own panel says otherwise
 * (SPEC.md section 19.4), and the sizes a new workspace's volumes start at.
 */
export function WorkspaceLimitsSection() {
	const hostCpus = useSiteLimits().data?.host?.cpuCount ?? null;
	return (
		<NumberSection
			section={SECTIONS.limits}
			description="What each workspace may use: CPUs, memory, processes, upload and download, and the size of a new workspace's home and Docker volumes."
			more={<PerWorkspaceNote />}
			keys={LIMIT_KEYS}
			saveLabel="Save workspace limits"
			announceLoadFailure={false}
			fieldOfRefusal={(message) =>
				message.startsWith("This host has only") ? "workspaceCpu" : null
			}
			check={(value) => {
				const cpus = Number(value("workspaceCpu"));
				return hostCpus !== null && cpus > hostCpus
					? {
							workspaceCpu: `This host has only ${hostCpus} ${hostCpus === 1 ? "CPU" : "CPUs"}.`,
						}
					: {};
			}}
			layout={({ row }) => (
				<>
					{LIMIT_GROUPS.map((group) => (
						<SectionGroup
							key={group.id}
							id={group.id}
							title={group.title}
							description={group.description}
						>
							<SettingRows>{group.keys.map(row)}</SettingRows>
						</SectionGroup>
					))}
				</>
			)}
		/>
	);
}

/**
 * How long student data is kept (SPEC.md section 25.10). Changing it
 * asks for step-up, which the request layer prompts for. Due students who
 * could not be warned are kept, and counted here so email gets fixed.
 */
export function RetentionSection() {
	const unwarned = usePlatformSettings().data?.retentionUnwarnedCount ?? 0;
	return (
		<NumberSection
			section={SECTIONS.retention}
			description="Each day, students past this period are emailed 30 days ahead with the date and a link to download their projects, then their account, workspace and projects are deleted."
			more="Changing the period never deletes anyone at once: a shorter period starts a fresh 30-day notice. Nobody is deleted without an email the mail server accepted. To keep one student's data, set a retention hold on their account on the Users tab. Saving asks you to confirm it is you."
			keys={RETENTION_KEYS}
			saveLabel="Save student data"
			announceLoadFailure={false}
			layout={({ row }) => (
				<>
					{unwarned > 0 ? <UnwarnedNotice count={unwarned} /> : null}
					<SettingRows>{RETENTION_KEYS.map(row)}</SettingRows>
				</>
			)}
		/>
	);
}

const RETENTION_KEYS = [
	"studentRetentionMonths",
] as const satisfies readonly NumberKey[];

function UnwarnedNotice({ count }: { count: number }) {
	return (
		<Notice tone="warning" testId="settings-retention-unwarned">
			{count === 1 ? "1 student is" : `${count} students are`} due for deletion but
			cannot be warned until email works, so their data is kept. Check{" "}
			<a className="pk-link" href={`#${SECTIONS.mail.id}`}>
				Email and alerts
			</a>
			: account email must be on, with a mail server set.
		</Notice>
	);
}

/**
 * When a slowed workspace gets full speed back and when it is held: closed
 * at first. A refused box inside opens it when focus moves to the box
 * (useFocusFirstError), so the box the save footer names is never hidden.
 */
function AdvancedRules({ children }: { children: ReactNode }) {
	return (
		<details className="group grid gap-3" data-testid="guard-advanced">
			<summary className="pk-focus-ring inline-flex min-h-8 w-fit cursor-pointer list-none items-center gap-1.5 rounded-xs text-md font-semibold text-ink [&::-webkit-details-marker]:hidden @max-[30rem]/card:min-h-11">
				<Icon
					name="chevron-right"
					size="sm"
					className="flex-none group-open:rotate-90"
				/>
				Advanced rules
				<span className="sr-only">,</span>
				<span className="ms-1 font-normal text-ink-muted">
					Return to full speed, and holds
				</span>
			</summary>
			<div className="mt-3 grid gap-5">{children}</div>
		</details>
	);
}
