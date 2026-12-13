import { type AdminEgressView, EGRESS_LIMITS } from "@portikus/contracts";
import { Button, Toggletip } from "@portikus/ui";
import { AdminGroup } from "../AdminSection.js";
import type { EntryDraft } from "./EntryDialog.js";
import { RowActions, useRowRemoval } from "./RowRemoval.js";
import "./network.css";
import { TableBox } from "../TableBox.js";

/** The administrator's own host names and address ranges, with labels. */
export function EntriesPart({
	view,
	onEdit,
}: {
	view: AdminEgressView;
	onEdit: (draft: EntryDraft) => void;
}) {
	const removal = useRowRemoval({
		view,
		kind: "remove",
		done: "removed",
		headingId: "egress-entries-title",
		id: "egress-remove-confirm",
		testId: "egress-remove-dialog",
		title: (value) => `Remove ${value}?`,
		description:
			view.mode === "allow-list"
				? "Workspaces stop reaching it within seconds, unless a preset also covers it."
				: "Open mode is on, so nothing changes for workspaces until you switch to allow-list.",
	});
	const hosts = view.entries.filter((entry) => entry.kind === "host").length;
	const ranges = view.entries.length - hosts;

	return (
		<AdminGroup
			level={4}
			id="egress-entries-title"
			title="Your hosts and ranges"
			help={
				<Toggletip label="ranges">
					A range, such as 203.0.113.0/24, allows every address in it. It cannot overlap
					a private network, because those stay blocked.
				</Toggletip>
			}
			description={`Anything a preset does not cover, such as your college's own sites. ${hosts} of ${EGRESS_LIMITS.hosts} host names and ${ranges} of ${EGRESS_LIMITS.ranges} ranges used.`}
			actions={
				<Button
					iconStart="plus"
					data-testid="egress-add"
					onClick={() => onEdit({ kind: "host", value: "", label: "" })}
				>
					Add…
				</Button>
			}
		>
			{view.entries.length === 0 ? (
				<p className="m-0 text-sm text-ink-muted" data-testid="egress-entries-empty">
					No hosts or ranges yet. Add a host name such as api.example.edu, or allow one
					from the refused names or the host test.
				</p>
			) : (
				<TableBox label="Your hosts and ranges">
					<table className="pk-table pk-host-table" data-testid="egress-entries">
						<caption className="sr-only">Your hosts and ranges</caption>
						<thead>
							<tr>
								<th scope="col">Host or range</th>
								<th scope="col">Label</th>
								<th scope="col">
									<span className="sr-only">Actions</span>
								</th>
							</tr>
						</thead>
						<tbody>
							{view.entries.map((entry) => (
								<tr key={entry.id} data-testid="egress-entry-row">
									<td>
										<span className="pk-host-value font-mono">{entry.value}</span>
										{entry.kind === "range" ? (
											<span className="ml-2 text-xs text-ink-muted">range</span>
										) : null}
									</td>
									<td className="text-ink-muted">{entry.label || "No label"}</td>
									<td className="pk-host-actions text-right whitespace-nowrap">
										<RowActions
											value={entry.value}
											onEdit={() =>
												onEdit({
													id: entry.id,
													kind: entry.kind,
													value: entry.value,
													label: entry.label,
												})
											}
											onRemove={() => removal.ask(entry)}
										/>
									</td>
								</tr>
							))}
						</tbody>
					</table>
				</TableBox>
			)}
			{removal.confirm}
		</AdminGroup>
	);
}
