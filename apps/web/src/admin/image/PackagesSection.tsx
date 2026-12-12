import {
	AdminPackagesResponse,
	PACKAGE_SURVEY_MIN_SURVEYED,
} from "@portikus/contracts";
import { Badge, Skeleton, Toggletip } from "@portikus/ui";
import { useQuery } from "@tanstack/react-query";
import { ApiError, request } from "../../api/request.js";
import { AdminGroup } from "../AdminSection.js";
import { TableBox } from "../TableBox.js";

/** "27 September 2026" for a survey day, which is a UTC date. */
export function surveyDay(day: string): string {
	return new Date(`${day}T00:00:00Z`).toLocaleDateString("en-GB", {
		day: "numeric",
		month: "long",
		year: "numeric",
		timeZone: "UTC",
	});
}

/**
 * "Packages students add" on the Workspace image tab, beside the actions that
 * act on its candidates (SPEC.md §20.1, ADR 0042):
 * site-wide counts from the latest survey day, never a workspace's own list.
 */
export function PackagesSection() {
	const survey = useQuery({
		queryKey: ["admin", "packages"],
		queryFn: () => request(AdminPackagesResponse, "/admin/packages"),
	});
	return (
		<AdminGroup id="image-packages-title" title="Packages students add">
			{survey.isError ? (
				<p className="pk-error m-0 text-status-error" role="alert">
					{survey.error instanceof ApiError
						? survey.error.message
						: "The package survey could not be loaded."}
				</p>
			) : !survey.data ? (
				// About the height of a short table, so the page does not jump when it loads.
				<div aria-busy="true" data-testid="packages-loading">
					<p className="sr-only">Loading the package survey…</p>
					<Skeleton variant="block" height={120} />
				</div>
			) : (
				<PackagesTable survey={survey.data} />
			)}
		</AdminGroup>
	);
}

export function PackagesTable({ survey }: { survey: AdminPackagesResponse }) {
	if (survey.day === null || survey.packages.length === 0) {
		return (
			<p className="pk-muted m-0 text-sm" data-testid="packages-empty">
				{survey.day === null
					? "No workspace has been surveyed yet."
					: survey.surveyed < PACKAGE_SURVEY_MIN_SURVEYED
						? `Not enough workspaces surveyed on ${surveyDay(survey.day)}. Packages show once at least ${PACKAGE_SURVEY_MIN_SURVEYED} are surveyed in a day.`
						: `No surveyed workspace had added a package on ${surveyDay(survey.day)}.`}
			</p>
		);
	}
	const surveyed = `${survey.surveyed} workspace${survey.surveyed === 1 ? "" : "s"} surveyed on ${surveyDay(survey.day)}`;
	return (
		<TableBox label="Packages added with sudo apt">
			<table className="pk-table" data-testid="packages-table">
				<caption className="pk-text-label pk-muted text-left">
					Packages added with sudo apt, out of {surveyed}.
				</caption>
				<thead>
					<tr>
						<th scope="col">
							<span className="-my-1 inline-flex items-center gap-1">
								Package
								<Toggletip label="Base-image candidate">
									A package added in at least 2 surveyed workspaces, and in at least a
									third of them, on the latest survey day. Consider putting it in the
									next base image.
								</Toggletip>
							</span>
						</th>
						<th scope="col">Workspaces</th>
						<th scope="col">First seen</th>
						<th scope="col">Last seen</th>
					</tr>
				</thead>
				<tbody>
					{survey.packages.map((row) => (
						<tr key={row.package} data-testid="packages-row">
							<th scope="row" className="font-mono font-normal">
								{row.package}
								{row.candidate ? (
									<Badge tone="neutral" className="ml-2">
										Base-image candidate
									</Badge>
								) : null}
							</th>
							<td className="pk-num">
								{row.workspaces} of {survey.surveyed}
							</td>
							<td>
								<time dateTime={row.firstSeen}>{surveyDay(row.firstSeen)}</time>
							</td>
							<td>
								<time dateTime={row.lastSeen}>{surveyDay(row.lastSeen)}</time>
							</td>
						</tr>
					))}
				</tbody>
			</table>
		</TableBox>
	);
}
