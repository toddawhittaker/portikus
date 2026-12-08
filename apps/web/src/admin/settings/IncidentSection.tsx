import { Skeleton, useToast } from "@portikus/ui";
import { type ReactNode, useState } from "react";
import { IncidentConfirm } from "../incident/IncidentConfirm.js";
import {
	type SWITCHES,
	useIncidentSettings,
	useSetIncidentSwitch,
} from "../incident/queries.js";
import { Notice } from "../Notice.js";
import { SectionCard, SectionNotLoaded } from "./SectionCard.js";
import { SettingRows } from "./SettingRow.js";
import { SECTIONS } from "./sections.js";

const SECTION = SECTIONS.incident;
const DESCRIPTION =
	"Switches for an emergency. Each one takes effect as soon as you confirm it, is saved on its own, and asks for your second factor every time.";

/** What one switch says, in each direction, in words an administrator can act on. */
interface SwitchCopy {
	label: string;
	hint: string;
	/** Shown while the switch is on, so the state is read and not only seen. */
	active: string;
	on: { title: string; description: string; confirm: string; done: string };
	off: { title: string; description: string; confirm: string; done: string };
}

const COPY: Record<keyof typeof SWITCHES, SwitchCopy> = {
	auditHold: {
		label: "Keep audit records past 365 days",
		hint: "Each day Portikus deletes audit records older than 365 days. While this hold is on, it deletes none.",
		active:
			"The hold is on: no audit record is being deleted, however old. Turn it off to let the daily deletion resume.",
		on: {
			title: "Pause audit deletion?",
			description:
				"While the hold is on, Portikus keeps every audit record, including the ones older than 365 days that it deletes each day. Nothing already deleted comes back. Turn the hold off to let the daily deletion resume.",
			confirm: "Turn on hold",
			done: "Audit retention hold is on",
		},
		off: {
			title: "Resume audit deletion?",
			description:
				"The daily deletion of audit records older than 365 days starts again at its next run, and deletes every record already past that age. Records deleted cannot be brought back.",
			confirm: "Turn off hold",
			done: "Audit retention hold is off",
		},
	},
	staffOnly: {
		label: "Open Portikus to staff only",
		hint: "Students are turned away from every page and tool, their open terminals close, and previews stop. Administrators and instructors work as usual.",
		active:
			"Staff only is on: students see a message and Sign out, nothing else. Turn it off to let them back in.",
		on: {
			title: "Open Portikus to staff only?",
			description:
				"Every student is turned away at once. They stay signed in but see only a message and Sign out, their open terminals and previews close, and new ones are refused. Workspaces keep running and nothing is deleted. Administrators and instructors are not affected.",
			confirm: "Turn on staff only",
			done: "Staff only is on",
		},
		off: {
			title: "Let students back in?",
			description:
				"Students can use Portikus again the next time they load a page or return to the window. Their workspaces and files are as they left them.",
			confirm: "Turn off staff only",
			done: "Staff only is off",
		},
	},
};

/**
 * Incident controls (SPEC.md sections 20.1, 5.3 and 24.11): the audit
 * retention hold and the staff-only switch. Neither is saved by a page Save:
 * each asks to be confirmed and then for a fresh second-factor proof, so each
 * saves on its own. Neither is offered to an API key or the assistant.
 */
export function IncidentSection() {
	const incident = useIncidentSettings();
	if (!incident.data) {
		return (
			<SectionNotLoaded
				section={SECTION}
				description={DESCRIPTION}
				read={incident}
				announce={false}
				skeleton={<Skeleton variant="block" height="9rem" />}
			/>
		);
	}
	return (
		<SectionCard section={SECTION} description={DESCRIPTION}>
			<SettingRows>
				<SwitchRow
					which="auditHold"
					saved={incident.data.auditRetentionHold}
					testId="incident-audit-hold"
				/>
				<SwitchRow
					which="staffOnly"
					saved={incident.data.staffOnly}
					testId="incident-staff-only"
				/>
			</SettingRows>
		</SectionCard>
	);
}

/** One switch: it shows what is saved, and a change waits for the confirmation. */
function SwitchRow({
	which,
	saved,
	testId,
}: {
	which: keyof typeof SWITCHES;
	saved: boolean;
	testId: string;
}) {
	const copy = COPY[which];
	const [asking, setAsking] = useState<boolean | null>(null);
	const set = useSetIncidentSwitch(which);
	const toast = useToast();
	const hintId = `${testId}-hint`;
	const words = asking === null ? null : asking ? copy.on : copy.off;
	let confirm: ReactNode = null;
	if (words && asking !== null) {
		confirm = (
			<IncidentConfirm
				id={`${testId}-dialog`}
				title={words.title}
				description={words.description}
				confirmLabel={words.confirm}
				run={async () => {
					await set.mutateAsync(asking);
					toast.show({ tone: "success", title: words.done });
				}}
				onClose={() => setAsking(null)}
			/>
		);
	}
	return (
		<div className="grid max-w-[60rem] gap-2 py-3" data-testid={testId}>
			<label className="pk-switch font-medium">
				<input
					type="checkbox"
					role="switch"
					aria-checked={saved}
					aria-describedby={hintId}
					data-testid={`${testId}-switch`}
					// The saved position: it moves only once the change is confirmed and proved.
					checked={saved}
					onChange={(event) => setAsking(event.target.checked)}
				/>
				<span>{copy.label}</span>
			</label>
			<p id={hintId} className="m-0 max-w-[60ch] text-sm leading-[18px] text-ink-muted">
				{copy.hint}
			</p>
			{saved ? (
				<Notice tone="warning" testId={`${testId}-active`}>
					{copy.active}
				</Notice>
			) : null}
			{confirm}
		</div>
	);
}
