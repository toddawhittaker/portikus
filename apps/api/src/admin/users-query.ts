import { isCourseIssuer, platformIssuerOf } from "@portikus/auth";
import {
	type AdminUser,
	type AdminUsersQuery,
	type SortDirection,
	type SortKey,
	sortRows,
	type UsageWindow,
	type UsageWindowMinutes,
} from "@portikus/contracts";

/** "SSO", or "Course: <platform host>", as the Users table's search reads it. */
function sourceText(issuer: string | null): string {
	if (!issuer || !isCourseIssuer(issuer)) return "SSO";
	const platform = platformIssuerOf(issuer);
	try {
		return `Course: ${new URL(platform).host}`;
	} catch {
		return `Course: ${platform}`;
	}
}

function isCourseAccount(user: AdminUser): boolean {
	return user.issuer ? isCourseIssuer(user.issuer) : false;
}

function matchesText(user: AdminUser, needle: string): boolean {
	return [
		user.displayName,
		user.email,
		user.preferredUsername,
		sourceText(user.issuer),
		user.workspace?.label,
		user.workspace?.id,
	].some((field) => field?.toLowerCase().includes(needle));
}

function matchesState(
	workspace: AdminUser["workspace"],
	state: AdminUsersQuery["state"],
): boolean {
	if (!state) return true;
	if (state === "none") return !workspace;
	return workspace?.state === state;
}

function matchesImage(
	workspace: AdminUser["workspace"],
	image: AdminUsersQuery["image"],
): boolean {
	if (!image) return true;
	const current = workspace?.image.current;
	return image === "current" ? current === true : current === false;
}

function matches(user: AdminUser, query: AdminUsersQuery): boolean {
	const workspace = user.workspace;
	if (query.pending) return Boolean(workspace?.pendingOperation);
	if (!query.archived && user.markers.archived) return false;
	if (!matchesState(workspace, query.state)) return false;
	if (query.role && user.role !== query.role) return false;
	if (query.unlinkedCourse && (!isCourseAccount(user) || user.markers.linked)) {
		return false;
	}
	if (!matchesImage(workspace, query.image)) return false;
	const needle = query.q?.trim().toLowerCase() ?? "";
	return needle === "" || matchesText(user, needle);
}

/** The window the usage columns show and sort by when the query names none. */
const DEFAULT_USAGE_WINDOW: UsageWindowMinutes = "5";

type Column = NonNullable<AdminUsersQuery["sort"]>;

/** The Role column's words, so the sort reads as the table does. */
function roleKey(user: AdminUser): string {
	if (user.role === "administrator") {
		return user.grantedRole === "administrator"
			? "Administrator (granted)"
			: "Administrator (from SSO)";
	}
	if (user.role === "instructor") {
		return user.grantedRole === "instructor" ? "Instructor (granted)" : "Instructor";
	}
	return "Student";
}

/** Connected now beats any past time, and more connections beat fewer. */
function activityKey(user: AdminUser): number | null {
	const workspace = user.workspace;
	if (!workspace) return null;
	if (workspace.activeConnections > 0) {
		return Number.MAX_SAFE_INTEGER - 1_000_000 + workspace.activeConnections;
	}
	return workspace.lastActiveConnectionAt
		? Date.parse(workspace.lastActiveConnectionAt)
		: null;
}

/** Download plus upload in Mbit/s, or null when the window has neither. */
function networkKey(window: UsageWindow | null | undefined): number | null {
	if (!window || (window.downMbit === null && window.upMbit === null)) return null;
	return (window.downMbit ?? 0) + (window.upMbit ?? 0);
}

function sortKey(column: Column, user: AdminUser, window: UsageWindowMinutes): SortKey {
	switch (column) {
		case "role":
			return roleKey(user);
		case "workspace":
			return user.workspace
				? (user.workspace.pendingOperation ?? user.workspace.state)
				: null;
		case "activity":
			return activityKey(user);
		case "cpu":
			return user.workspace?.usage?.windows[window]?.cpuPercent ?? null;
		case "network":
			return networkKey(user.workspace?.usage?.windows[window]);
		case "storage":
			return user.workspace?.usage?.storage?.totalBytes ?? null;
		case "account":
			return null;
	}
}

function sortUsers(
	users: AdminUser[],
	column: Column,
	direction: SortDirection,
	window: UsageWindowMinutes,
): AdminUser[] {
	if (column === "account") {
		return direction === "ascending" ? users : [...users].reverse();
	}
	return sortRows(users, (user) => sortKey(column, user, window), direction);
}

/**
 * One page of the Users list. `all` is every account, already marked and in
 * name order with shared emails together, so the markers never depend on
 * the page. Without `limit` the whole matching list returns.
 */
export function queryAdminUsers(
	all: readonly AdminUser[],
	query: AdminUsersQuery,
): { users: AdminUser[]; total: number } {
	const matching = all.filter((user) => matches(user, query));
	const sorted = sortUsers(
		matching,
		query.sort ?? "account",
		query.dir ?? "ascending",
		query.window ?? DEFAULT_USAGE_WINDOW,
	);
	const offset = query.offset ?? 0;
	const end = query.limit === undefined ? undefined : offset + query.limit;
	return { users: sorted.slice(offset, end), total: sorted.length };
}
