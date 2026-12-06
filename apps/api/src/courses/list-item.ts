import { type CourseListItem, CourseProfile } from "@portikus/contracts";

/** A course row as both course lists answer it, the instructor's and the administrator's. */
export function courseListItem(row: {
	id: string;
	title: string;
	platform_name: string;
	profile: string;
	closed_at: Date | null;
}): CourseListItem {
	return {
		id: row.id,
		title: row.title,
		platformName: row.platform_name,
		profile: CourseProfile.parse(row.profile),
		closedAt: row.closed_at === null ? null : new Date(row.closed_at).toISOString(),
	};
}
