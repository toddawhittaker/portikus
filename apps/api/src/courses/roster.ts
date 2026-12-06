import {
	approvedOrigins,
	courseIssuer,
	fetchNrpsMembers,
	NrpsError,
	type NrpsMember,
	requestNrpsToken,
} from "@portikus/auth";
import type {
	CourseRoster,
	RosterSyncResponse,
	RosterSyncResult,
} from "@portikus/contracts";
import { type Database, recordAudit } from "@portikus/db";
import type { FastifyBaseLogger } from "fastify";
import type { Kysely, Transaction } from "kysely";
import type { LtiDeps } from "../lti/deps.js";

/** NRPS may leave a name out; the Course page still needs something to show. */
export const UNNAMED_MEMBER = "Name not shared";

/** The course columns roster sync reads. */
export interface RosterCourse {
	id: string;
	/** The LMS's own id of the course. */
	context_id: string;
	platform_issuer: string;
	platform_client_id: string | null;
	nrps_url: string | null;
	roster_synced_at: Date | null;
	roster_sync_result: string | null;
	/** Moved by every launch into the course, so a sync can tell it is stale. */
	updated_at: Date;
}

export interface RosterDeps {
	db: Kysely<Database>;
	lti: LtiDeps | undefined;
	/** The egress proxy every outbound request goes through (ADR 0027). */
	proxyUrl: string | null;
	log: FastifyBaseLogger;
}

interface RosterSource {
	tokenUrl: string;
	clientId: string;
	membershipsUrl: string;
	toolKeyPem: string;
	/** Whether the memberships URL is on one of the registration's origins (SPEC.md 24.1). */
	approved: boolean;
}

/**
 * How one sync ended. `stale` means a launch changed the course while the
 * roster was fetched, twice in a row, so nothing was applied or recorded;
 * `unavailable` means the course cannot sync at all.
 */
export type RosterSyncOutcome = RosterSyncResult | "stale" | "unavailable";

export interface RosterSyncRun {
	response: RosterSyncResponse;
	outcome: RosterSyncOutcome;
}

type Counts = Omit<RosterSyncResponse, "roster">;

// One API process serves every request, so a map in memory is enough to
// keep a second sync of the same course from starting (ADR 0058).
const inFlight = new Map<string, Promise<RosterSyncRun>>();

const NO_CHANGES: Counts = { matched: 0, notStarted: 0, removed: 0, roleChanged: 0 };

export function selectRosterCourse(db: Kysely<Database>, courseId: string) {
	return db
		.selectFrom("lti_contexts")
		.select([
			"id",
			"context_id",
			"platform_issuer",
			"platform_client_id",
			"nrps_url",
			"roster_synced_at",
			"roster_sync_result",
			"updated_at",
		])
		.where("id", "=", courseId);
}

/**
 * What a sync of this course needs, or null when sync is unavailable: no
 * tool key, no launch has stored the client id and memberships URL yet, or
 * the platform has no token URL (ADR 0058).
 */
function rosterSource(
	lti: LtiDeps | undefined,
	course: RosterCourse,
): RosterSource | null {
	if (!lti?.toolKeyPem || !course.nrps_url || !course.platform_client_id) return null;
	const platform = lti.platforms.find(
		(p) =>
			p.issuer === course.platform_issuer && p.clientId === course.platform_client_id,
	);
	if (!platform?.authTokenUrl) return null;
	return {
		tokenUrl: platform.authTokenUrl,
		clientId: course.platform_client_id,
		membershipsUrl: course.nrps_url,
		toolKeyPem: lti.toolKeyPem,
		approved: approvedOrigins(platform).includes(new URL(course.nrps_url).origin),
	};
}

export function courseRoster(
	lti: LtiDeps | undefined,
	course: RosterCourse,
): CourseRoster {
	return {
		available: rosterSource(lti, course) !== null,
		syncedAt: course.roster_synced_at
			? new Date(course.roster_synced_at).toISOString()
			: null,
		result: (course.roster_sync_result as RosterSyncResult | null) ?? null,
	};
}

/** One membership and the LTI subjects that identify it at the course's platform. */
export interface MembershipSubjects {
	userId: string;
	role: string;
	subjects: string[];
}

/**
 * The LTI subjects of each user at the course's platform: the user's own
 * when they are a course account of this platform, and the linked course
 * account's (ADR 0026).
 */
async function subjectsOf(
	db: Kysely<Database>,
	platformIssuer: string,
	userIds: string[],
): Promise<Map<string, string[]>> {
	const subjects = new Map<string, string[]>(userIds.map((id) => [id, []]));
	if (userIds.length === 0) return subjects;
	const ltiIssuer = courseIssuer(platformIssuer);
	const rows = await db
		.selectFrom("users as u")
		.leftJoin("account_links as al", (join) =>
			join
				.onRef("al.user_id", "=", "u.id")
				.on("al.platform_issuer", "=", platformIssuer),
		)
		.leftJoin("users as cu", (join) =>
			join
				.onRef("cu.id", "=", "al.course_user_id")
				.on("cu.oidc_issuer", "=", ltiIssuer),
		)
		.select([
			"u.id",
			"u.oidc_issuer",
			"u.oidc_subject",
			"cu.oidc_subject as linked_subject",
		])
		.where("u.id", "in", userIds)
		.execute();
	for (const row of rows) {
		const list = subjects.get(row.id) ?? [];
		if (row.oidc_issuer === ltiIssuer) list.push(row.oidc_subject);
		if (row.linked_subject !== null) list.push(row.linked_subject);
	}
	return subjects;
}

/** Each membership of the course with its user's subjects at the course's platform. */
export async function membershipSubjects(
	db: Kysely<Database>,
	courseId: string,
	platformIssuer: string,
): Promise<MembershipSubjects[]> {
	const rows = await db
		.selectFrom("lti_memberships")
		.select(["user_id", "role"])
		.where("context_id", "=", courseId)
		.execute();
	const subjects = await subjectsOf(
		db,
		platformIssuer,
		rows.map((row) => row.user_id),
	);
	return rows.map((row) => ({
		userId: row.user_id,
		role: row.role,
		subjects: subjects.get(row.user_id) ?? [],
	}));
}

/** The subjects of everyone removed from the course; a sync never lists them again. */
async function removedSubjects(
	db: Kysely<Database>,
	courseId: string,
	platformIssuer: string,
): Promise<Set<string>> {
	const rows = await db
		.selectFrom("lti_membership_removals")
		.select("user_id")
		.where("context_id", "=", courseId)
		.execute();
	const subjects = await subjectsOf(
		db,
		platformIssuer,
		rows.map((row) => row.user_id),
	);
	return new Set([...subjects.values()].flat());
}

/** Which result a failed fetch records; no detail of the LMS's answer is kept. */
function failureResult(error: unknown): RosterSyncResult {
	if (!(error instanceof NrpsError)) return "fetch_failed";
	if (error.kind === "token_failed") return "token_failed";
	if (error.kind === "http_error") return "fetch_failed";
	return "invalid";
}

/**
 * Apply an active, non-empty roster in one transaction (ADR 0058): delete
 * every membership whose subject is gone, instructors too; set each kept
 * membership's course role; replace the not-started rows. Accounts, their
 * roles and workspaces are never touched (ADR 0025). A roster that would
 * leave no launched instructor is refused before anything is written, so
 * one bad LMS answer cannot lock every instructor out of the course.
 */
async function applyRoster(
	trx: Transaction<Database>,
	course: RosterCourse,
	active: NrpsMember[],
	actor: string,
	now: string,
): Promise<Counts | "no_instructor"> {
	const roster = new Map(active.map((member) => [member.userId, member]));
	const memberships = await membershipSubjects(trx, course.id, course.platform_issuer);
	const onRoster = new Set<string>();
	const gone: string[] = [];
	const kept: { userId: string; role: string; newRole: NrpsMember["role"] }[] = [];
	for (const membership of memberships) {
		const entry = membership.subjects
			.map((subject) => roster.get(subject))
			.find((member) => member !== undefined);
		if (!entry) {
			gone.push(membership.userId);
			continue;
		}
		for (const subject of membership.subjects) onRoster.add(subject);
		kept.push({
			userId: membership.userId,
			role: membership.role,
			newRole: entry.role,
		});
	}
	if (!kept.some((membership) => membership.newRole === "instructor")) {
		return "no_instructor";
	}

	let roleChanged = 0;
	for (const membership of kept) {
		if (membership.newRole === membership.role) continue;
		await trx
			.updateTable("lti_memberships")
			.set({ role: membership.newRole })
			.where("context_id", "=", course.id)
			.where("user_id", "=", membership.userId)
			.execute();
		roleChanged += 1;
	}

	if (gone.length > 0) {
		await trx
			.deleteFrom("lti_memberships")
			.where("context_id", "=", course.id)
			.where("user_id", "in", gone)
			.execute();
	}
	for (const userId of gone) {
		await recordAudit(trx, {
			actor,
			target: userId,
			action: "course.member_removed",
			result: "ok",
			metadata: { contextId: course.id, source: "roster" },
		});
	}

	const removed = await removedSubjects(trx, course.id, course.platform_issuer);
	const notStarted = active.filter(
		(member) => !onRoster.has(member.userId) && !removed.has(member.userId),
	);
	await trx
		.deleteFrom("lti_roster_members")
		.where("context_id", "=", course.id)
		.execute();
	if (notStarted.length > 0) {
		await trx
			.insertInto("lti_roster_members")
			.values(
				notStarted.map((member) => ({
					context_id: course.id,
					subject: member.userId,
					display_name: member.name ?? UNNAMED_MEMBER,
					role: member.role,
				})),
			)
			.execute();
	}

	const counts: Counts = {
		matched: kept.length,
		notStarted: notStarted.length,
		removed: gone.length,
		roleChanged,
	};
	await trx
		.updateTable("lti_contexts")
		.set({ roster_synced_at: now, roster_sync_result: "ok" })
		.where("id", "=", course.id)
		.execute();
	// Counts only: no names or subjects (ADR 0012).
	await recordAudit(trx, {
		actor,
		target: course.id,
		action: "course.roster_synced",
		result: "ok",
		metadata: { result: "ok", ...counts },
	});
	return counts;
}

/** Record a sync that applied nothing; `roster_synced_at` is when the last sync ran. */
async function recordFailure(
	trx: Transaction<Database>,
	courseId: string,
	result: RosterSyncResult,
	status: number | null,
	actor: string,
	now: string,
): Promise<void> {
	await trx
		.updateTable("lti_contexts")
		.set({ roster_synced_at: now, roster_sync_result: result })
		.where("id", "=", courseId)
		.execute();
	await recordAudit(trx, {
		actor,
		target: courseId,
		action: "course.roster_synced",
		result: "failed",
		metadata: { result, ...(status !== null ? { status } : {}) },
	});
}

interface FetchFailure {
	result: RosterSyncResult;
	status: number | null;
}

/**
 * The course's whole roster, or why it could not be had. A memberships URL
 * outside the registration's approved origins gets no token request, so the
 * roster credential never reaches it (SPEC.md 24.1).
 */
async function fetchRoster(
	source: RosterSource,
	contextId: string,
	proxyUrl: string | null,
): Promise<NrpsMember[] | FetchFailure> {
	if (!source.approved) return { result: "invalid", status: null };
	try {
		const accessToken = await requestNrpsToken({
			tokenUrl: source.tokenUrl,
			clientId: source.clientId,
			toolKeyPem: source.toolKeyPem,
			proxyUrl,
		});
		return await fetchNrpsMembers({
			membershipsUrl: source.membershipsUrl,
			accessToken,
			contextId,
			proxyUrl,
		});
	} catch (error) {
		return {
			result: failureResult(error),
			status: error instanceof NrpsError ? error.status : null,
		};
	}
}

/** Whether a launch changed the course's roster source or memberships since `before` was read. */
function changedSince(before: RosterCourse, now: RosterCourse): boolean {
	return (
		before.nrps_url !== now.nrps_url ||
		before.platform_client_id !== now.platform_client_id ||
		new Date(before.updated_at).getTime() !== new Date(now.updated_at).getTime()
	);
}

interface Applied {
	result: RosterSyncResult;
	status: number | null;
	counts: Counts;
}

/**
 * One fetch and, under the course lock, its result applied or recorded.
 * Every launch moves the course's `updated_at` in the same transaction as
 * its membership, so a roster fetched before a launch is stale and applies
 * nothing (ADR 0058).
 */
async function attemptSync(
	deps: RosterDeps,
	courseId: string,
	actor: string,
): Promise<RosterSyncRun | "stale"> {
	const { db, lti, proxyUrl, log } = deps;
	const before = await selectRosterCourse(db, courseId).executeTakeFirstOrThrow();
	const source = rosterSource(lti, before);
	if (!source) {
		return {
			response: { roster: courseRoster(lti, before), ...NO_CHANGES },
			outcome: "unavailable",
		};
	}
	const fetched = await fetchRoster(source, before.context_id, proxyUrl);

	const applied = await db
		.transaction()
		.execute(async (trx): Promise<Applied | "stale"> => {
			const locked = await selectRosterCourse(trx, courseId)
				.forUpdate()
				.executeTakeFirstOrThrow();
			if (changedSince(before, locked)) return "stale";
			const now = new Date().toISOString();
			const failed = async (result: RosterSyncResult, status: number | null) => {
				await recordFailure(trx, courseId, result, status, actor, now);
				return { result, status, counts: NO_CHANGES };
			};
			if (!Array.isArray(fetched)) return failed(fetched.result, fetched.status);
			const active = fetched.filter((member) => member.status === "Active");
			if (active.length === 0) return failed("empty", null);
			const counts = await applyRoster(trx, locked, active, actor, now);
			if (counts === "no_instructor") return failed(counts, null);
			return { result: "ok", status: null, counts };
		});
	if (applied === "stale") return "stale";
	if (applied.result === "ok") {
		log.info({ courseId, ...applied.counts }, "roster synced");
	} else {
		log.warn(
			{ courseId, result: applied.result, status: applied.status },
			"roster sync failed",
		);
	}
	return {
		response: await finished(deps, courseId, applied.counts),
		outcome: applied.result,
	};
}

/** A sync that finds the course changed under it fetches once more, then gives up quietly. */
async function runSync(
	deps: RosterDeps,
	courseId: string,
	actor: string,
): Promise<RosterSyncRun> {
	for (let attempt = 0; attempt < 2; attempt += 1) {
		const run = await attemptSync(deps, courseId, actor);
		if (run !== "stale") return run;
	}
	deps.log.info({ courseId, result: "stale" }, "roster sync skipped");
	return { response: await finished(deps, courseId, NO_CHANGES), outcome: "stale" };
}

async function finished(
	deps: RosterDeps,
	courseId: string,
	counts: Counts,
): Promise<RosterSyncResponse> {
	const course = await selectRosterCourse(deps.db, courseId).executeTakeFirstOrThrow();
	return { roster: courseRoster(deps.lti, course), ...counts };
}

/**
 * Sync one course's roster from its LMS. A second call while one runs gets
 * the running sync's answer. Never rejects for an LMS failure; that is
 * recorded as the course's `roster_sync_result`.
 */
export function syncCourseRoster(
	deps: RosterDeps,
	courseId: string,
	actor: string,
): Promise<RosterSyncRun> {
	const running = inFlight.get(courseId);
	if (running) return running;
	const run = runSync(deps, courseId, actor).finally(() => inFlight.delete(courseId));
	inFlight.set(courseId, run);
	return run;
}
