import { Button, useToast } from "@portikus/ui";
import { useState } from "react";
import { IncidentConfirm } from "../incident/IncidentConfirm.js";
import { useExportAudit } from "../incident/queries.js";
import type { AuditFilters } from "./queries.js";

/** True when any filter is set, so the file is a part of the trail and says so. */
function isFiltered(filters: AuditFilters): boolean {
	return Boolean(filters.workspace || filters.user || filters.action);
}

/**
 * Download the audit trail as a JSON Lines file (SPEC.md sections 20.1 and
 * 24.11): every event that matches the filters now applied, not only the page
 * shown. It asks for a second-factor proof every time, and Portikus records
 * that the file was made.
 */
export function ExportButton({ filters }: { filters: AuditFilters }) {
	const [asking, setAsking] = useState(false);
	const exporting = useExportAudit();
	const toast = useToast();
	const filtered = isFiltered(filters);
	return (
		<>
			<Button
				iconStart="download"
				id="audit-export"
				data-testid="audit-export"
				onClick={() => setAsking(true)}
			>
				Download
				<span className="sr-only"> audit events as a file</span>
			</Button>
			{asking ? (
				<IncidentConfirm
					id="audit-export-dialog"
					title="Download the audit trail?"
					description={
						filtered
							? "The file holds every audit event that matches the filters now applied, newest first, not only the page shown. It names people and records what they did, so keep it somewhere private. Portikus records that you made it."
							: "The file holds every audit event, newest first, not only the page shown. It names people and records what they did, so keep it somewhere private. Portikus records that you made it."
					}
					confirmLabel="Download"
					run={async () => {
						const name = await exporting.mutateAsync(filters);
						toast.show({
							tone: "success",
							title: "Audit trail downloaded",
							children: `Your browser saved ${name}.`,
						});
					}}
					onClose={() => setAsking(false)}
				/>
			) : null}
		</>
	);
}
