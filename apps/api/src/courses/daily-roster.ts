import { notifyAdministrators } from "@portikus/db";
import { errorMessage } from "@portikus/observability";
import { type RosterDeps, type RosterSyncOutcome, syncCourseRoster } from "./roster.js";

const TICK_MS = 10 * 60_000;
/** Consecutive failed days that raise the administrator alert. */
const ALERT_AFTER_FAILED_DAYS = 2;

/**
 * The most recent 04:00 in the server's local time that is not after
 * `now`. A course is due when the daily job has not tried it since then, so
 * a restart neither skips a day nor tries twice (SPEC.md 5.2).
 */
export function latestFourAm(now: Date): Date {
	const at = new Date(now);
	at.setHours(4, 0, 0, 0);
	if (at.getTime() > now.getTime()) at.setDate(at.getDate() - 1);
	return at;
}

interface DueCourse {
	id: string;
	title: string;
	platform_name: string;
}

/**
 * Open courses with a roster URL that the daily job has not tried since the
 * latest 04:00. A sync by hand does not count, so it cannot hold off the
 * daily attempt or its two-day alert.
 */
function dueCourses(deps: RosterDeps, now: Date): Promise<DueCourse[]> {
	return deps.db
		.selectFrom("lti_contexts")
		.select(["id", "title", "platform_name"])
		.where("nrps_url", "is not", null)
		.where("closed_at", "is", null)
		.where((eb) =>
			eb.or([
				eb("roster_daily_at", "is", null),
				eb("roster_daily_at", "<", latestFourAm(now)),
			]),
		)
		.orderBy("id")
		.execute();
}

/**
 * Count the day's outcome. Any success resets the count; a failure adds a
 * day, and reaching two days alerts the administrators once, not again
 * while the course stays failed. A roster refused for leaving no
 * instructor alerts on its own, at most once a day because the course is
 * not due again until the next 04:00. A stale stop counts neither way.
 */
async function countOutcome(
	deps: RosterDeps,
	course: DueCourse,
	outcome: RosterSyncOutcome,
): Promise<void> {
	if (outcome === "stale" || outcome === "unavailable") return;
	if (outcome === "ok") {
		await deps.db
			.updateTable("lti_contexts")
			.set({ roster_failed_days: 0 })
			.where("id", "=", course.id)
			.where("roster_failed_days", "<>", 0)
			.execute();
		return;
	}
	const name = `${course.title} (${course.platform_name})`;
	await deps.db.transaction().execute(async (trx) => {
		const row = await trx
			.updateTable("lti_contexts")
			.set((eb) => ({ roster_failed_days: eb("roster_failed_days", "+", 1) }))
			.where("id", "=", course.id)
			.returning("roster_failed_days")
			.executeTakeFirstOrThrow();
		if (outcome === "no_instructor") {
			await notifyAdministrators(trx, {
				tone: "warning",
				title: "Course roster refused",
				body: `The LMS roster for ${name} lists no instructor who has opened Portikus, so Portikus kept the course's members as they were. Check the course's instructors in the LMS.`,
			});
		}
		if (row.roster_failed_days === ALERT_AFTER_FAILED_DAYS) {
			await notifyAdministrators(trx, {
				tone: "warning",
				title: "Course roster not syncing",
				body: `The daily roster sync for ${name} has failed two days in a row. The course keeps its last good roster until a sync succeeds.`,
			});
		}
	});
}

/**
 * One tick of the daily roster sync (SPEC.md 5.2, ADR 0058): each due
 * course in turn through the same sync an instructor starts, as the
 * platform. Closed courses are skipped. A course whose sync throws is
 * logged and left for the next tick.
 */
export async function dailyRosterTick(
	deps: RosterDeps,
	now: Date = new Date(),
): Promise<void> {
	for (const course of await dueCourses(deps, now)) {
		try {
			// Marked before the attempt, so a course whose sync throws waits for the next day.
			await deps.db
				.updateTable("lti_contexts")
				.set({ roster_daily_at: now.toISOString() })
				.where("id", "=", course.id)
				.execute();
			const { outcome } = await syncCourseRoster(deps, course.id, "platform");
			await countOutcome(deps, course, outcome);
		} catch (error) {
			deps.log.error(
				{ courseId: course.id, error: errorMessage(error) },
				"daily roster sync error",
			);
		}
	}
}

/** The timer that checks every ten minutes for courses due a sync; returns the stop function. */
export function startDailyRosterTimer(deps: RosterDeps): () => void {
	let busy = false;
	const timer = setInterval(() => {
		if (busy) return;
		busy = true;
		dailyRosterTick(deps)
			.catch((error: unknown) =>
				deps.log.error({ error: errorMessage(error) }, "daily roster sync error"),
			)
			.finally(() => {
				busy = false;
			});
	}, TICK_MS);
	timer.unref();
	return () => clearInterval(timer);
}
