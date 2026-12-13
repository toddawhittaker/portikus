import { STALE_AFTER_DAYS } from "@portikus/contracts";

/** What the marker rules need to know about one account. */
export interface MarkerInput {
	id: string;
	email: string | null;
	/** The last sign-in, or null when none was ever recorded. */
	lastLoginAt: Date | null;
	createdAt: Date;
}

export interface AccountFlags {
	duplicateEmail: boolean;
	stale: boolean;
	/** Never signed in, but too new to call stale. */
	notSignedInYet: boolean;
}

const DAY_MS = 24 * 60 * 60 * 1000;

function emailKey(email: string | null): string | null {
	if (email === null) return null;
	const key = email.trim().toLowerCase();
	return key === "" ? null : key;
}

/** The accounts sharing each email, in their given order; one pass. */
function byEmailKey<T extends { email: string | null }>(
	users: readonly T[],
): Map<string, T[]> {
	const groups = new Map<string, T[]>();
	for (const user of users) {
		const key = emailKey(user.email);
		if (key === null) continue;
		const group = groups.get(key);
		if (group) group.push(user);
		else groups.set(key, [user]);
	}
	return groups;
}

/** What the stale rule needs from a group: its size and its newest sign-in. */
interface GroupSummary {
	size: number;
	/** How many in the group ever signed in. */
	signedIn: number;
	newest: number | null;
}

function summarize(group: readonly MarkerInput[]): GroupSummary {
	let signedIn = 0;
	let newest: number | null = null;
	for (const user of group) {
		const at = user.lastLoginAt?.getTime();
		if (at === undefined) continue;
		signedIn += 1;
		if (newest === null || at > newest) newest = at;
	}
	return { size: group.length, signedIn, newest };
}

/**
 * Duplicate and stale flags for every account, keyed by id. An account is
 * stale when it has not signed in for STALE_AFTER_DAYS days (counted from its
 * creation when it never signed in), or when another account with the same
 * email signed in more recently.
 */
export function accountFlags(
	users: readonly MarkerInput[],
	now: Date,
): Map<string, AccountFlags> {
	const summaries = new Map<string, GroupSummary>();
	for (const [key, group] of byEmailKey(users)) summaries.set(key, summarize(group));

	const cutoff = now.getTime() - STALE_AFTER_DAYS * DAY_MS;
	const flags = new Map<string, AccountFlags>();
	for (const user of users) {
		const key = emailKey(user.email);
		const group = (key === null ? undefined : summaries.get(key)) ?? summarize([user]);
		const mine = user.lastLoginAt?.getTime() ?? null;
		// Another account signed in later than this one, or at all if this one never did.
		const newerTwin =
			mine === null ? group.signedIn > 0 : group.newest !== null && group.newest > mine;
		const lastSeen = mine ?? user.createdAt.getTime();
		const stale = lastSeen < cutoff || newerTwin;
		flags.set(user.id, {
			duplicateEmail: group.size > 1,
			stale,
			notSignedInYet: mine === null && !stale,
		});
	}
	return flags;
}

/**
 * Keep the given order, but pull every account that shares an email up
 * beside the first of them, so duplicates sit next to each other.
 */
export function groupByEmail<T extends { email: string | null }>(
	users: readonly T[],
): T[] {
	const groups = byEmailKey(users);
	const out: T[] = [];
	for (const user of users) {
		const key = emailKey(user.email);
		if (key === null) {
			out.push(user);
			continue;
		}
		const group = groups.get(key);
		if (!group) continue;
		out.push(...group);
		// Placed with the first of them; the rest are skipped.
		groups.delete(key);
	}
	return out;
}
