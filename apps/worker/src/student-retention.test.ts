import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { NOTIFY_FILE_OFF, type NotifySmtp } from "@portikus/contracts";
import {
	createTestDb,
	hasTestDb,
	insertTestLtiMembership,
	insertTestLtiUser,
	insertTestUser,
	type TestDb,
} from "@portikus/db/testing";
import type { MailTransportFactory } from "@portikus/observability";
import { collectingLogger } from "@portikus/observability/testing";
import { sql } from "kysely";
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "vitest";
import { ControllerClientError } from "./controller-client.js";
import { FakeControllerClient } from "./fake-controller.js";
import {
	type RetentionDeps,
	retentionWarningMessage,
	runStudentRetention,
	startStudentRetention,
} from "./student-retention.js";

/**
 * Student data retention (SPEC.md sections 24.9 and 25.10): a student in no
 * open course, with no staff role and no hold, is emailed 30 days before
 * their data's retention ends and deleted once that warning is 30 days old.
 * The database decides the dates with its own clock, so these tests move
 * the stored dates back instead of the clock forward.
 */

const skip = !hasTestDb();
const smtp: NotifySmtp = {
	host: "smtp.example.edu",
	port: 587,
	username: "portikus",
	password: "smtp-pass",
	from: "Portikus <portikus@example.edu>",
};
const PUBLIC_URL = "https://portikus.school.edu";

let tdb: TestDb;
let dir: string;
let notifyFile: string;
let controller: FakeControllerClient;
let mail: { to: string; subject: string; text: string }[];
let mailFails: boolean;

const factory = (() => ({
	sendMail: async (message: { to: string; subject: string; text: string }) => {
		if (mailFails) throw Object.assign(new Error("550 no"), { code: "EENVELOPE" });
		mail.push(message);
		return {};
	},
	close: () => {},
})) as unknown as MailTransportFactory;

function deps(extra: Partial<RetentionDeps> = {}): RetentionDeps {
	return {
		db: tdb.db,
		controller,
		logger: collectingLogger("debug").logger,
		mail: { notifyFile, transportFactory: factory },
		publicUrl: PUBLIC_URL,
		stopTimeoutSeconds: 30,
		...extra,
	};
}

beforeAll(async () => {
	if (skip) return;
	tdb = await createTestDb();
	dir = await mkdtemp(join(tmpdir(), "retention-"));
	notifyFile = join(dir, "notify.json");
});

afterAll(async () => {
	if (skip) return;
	await tdb.close();
	await rm(dir, { recursive: true, force: true });
});

beforeEach(async () => {
	if (skip) return;
	await tdb.truncate();
	await writeFile(notifyFile, JSON.stringify({ ...NOTIFY_FILE_OFF, smtp }));
	await tdb.db
		.insertInto("settings")
		.values({ id: 1, shutdown_grace_seconds: 600, account_email_enabled: true })
		.execute();
	controller = new FakeControllerClient();
	mail = [];
	mailFails = false;
});

let courseCount = 0;

/** A student-role course account in one course, closed `closedDaysAgo` days ago or still open. */
async function student(
	options: {
		closedDaysAgo?: number | null;
		email?: string | null;
		role?: "student" | "instructor" | "administrator";
	} = {},
): Promise<string> {
	const id = await insertTestLtiUser(tdb.db, undefined, {
		role: options.role ?? "student",
		email: options.email === undefined ? `s${courseCount}@example.edu` : options.email,
	});
	await joinCourse(
		id,
		options.closedDaysAgo === undefined ? 800 : options.closedDaysAgo,
	);
	return id;
}

/** Add a membership in a new course, closed `closedDaysAgo` days ago, or open when null. */
async function joinCourse(
	userId: string,
	closedDaysAgo: number | null,
	role: "student" | "instructor" = "student",
): Promise<string> {
	const course = await insertTestLtiMembership(tdb.db, userId, {
		contextId: `course-${++courseCount}`,
		role,
	});
	if (closedDaysAgo !== null) await closeCourse(course, closedDaysAgo);
	return course;
}

async function closeCourse(course: string, daysAgo: number): Promise<void> {
	await sql`update lti_contexts set closed_at = now() - make_interval(days => ${daysAgo})
		where id = ${course}`.execute(tdb.db);
}

async function setMonths(months: number): Promise<void> {
	await tdb.db
		.updateTable("settings")
		.set({ student_retention_months: months })
		.where("id", "=", 1)
		.execute();
}

/** Move the recorded warning back, as if `days` had passed since it was sent. */
async function ageWarning(userId: string, days: number): Promise<void> {
	await sql`update users set retention_warned_at = retention_warned_at - make_interval(days => ${days})
		where id = ${userId}`.execute(tdb.db);
}

async function warnedAt(userId: string): Promise<Date | null | undefined> {
	const row = await tdb.db
		.selectFrom("users")
		.select("retention_warned_at")
		.where("id", "=", userId)
		.executeTakeFirst();
	return row?.retention_warned_at;
}

async function exists(userId: string): Promise<boolean> {
	return (await warnedAt(userId)) !== undefined;
}

/** A workspace with a project, a share, a recovery point and usage counts. */
async function giveWorkspace(userId: string, instance: string): Promise<void> {
	const ws = await tdb.db
		.insertInto("workspaces")
		.values({
			label: instance,
			owner_user_id: userId,
			incus_instance_name: instance,
			state: "stopped",
		})
		.returning("id")
		.executeTakeFirstOrThrow();
	const project = await sql<{ id: string }>`insert into projects
		(workspace_id, slug, name, path, source)
		values (${ws.id}, 'p', 'P', '/home/student/projects/p', 'new') returning id`.execute(
		tdb.db,
	);
	const projectId = project.rows[0]?.id;
	await sql`insert into project_shares (project_id, ends_at, ended_at)
		values (${projectId}, now() + interval '1 hour', now())`.execute(tdb.db);
	await sql`insert into recovery_points
		(id, project_id, workspace_id, reason, created_by, size_bytes, sha256, fingerprint, expires_at)
		values (gen_random_uuid(), ${projectId}, ${ws.id}, 'periodic', 'worker', 1, 'x', 'f',
			now() + interval '7 days')`.execute(tdb.db);
	await sql`insert into notifications (user_id, tone, title, body)
		values (${userId}, 'neutral', 't', 'b')`.execute(tdb.db);
	await sql`insert into agent_usage_days (user_id, boot_id, day, agent, model)
		values (${userId}, gen_random_uuid(), current_date, 'claude', 'm')`.execute(tdb.db);
	await sql`insert into ai_usage_days (day, user_id, purpose, model)
		values (current_date, ${userId}, 'assistant', 'm')`.execute(tdb.db);
}

async function countFor(
	table: string,
	column: string,
	userId: string,
): Promise<number> {
	const { rows } = await sql<{
		n: string;
	}>`select count(*) as n from ${sql.table(table)}
		where ${sql.ref(column)} = ${userId}`.execute(tdb.db);
	return Number(rows[0]?.n);
}

async function rowCount(table: string): Promise<number> {
	const { rows } = await sql<{
		n: string;
	}>`select count(*) as n from ${sql.table(table)}`.execute(tdb.db);
	return Number(rows[0]?.n);
}

async function auditRows() {
	return tdb.db
		.selectFrom("audit_events")
		.select(["actor", "target", "action", "result", "metadata"])
		.where("action", "=", "account.retention_delete")
		.execute();
}

describe.skipIf(skip)("which students the job reaches", () => {
	test("skips open courses, staff, holds, instructor memberships, local accounts and anyone not yet due", async () => {
		const due = await student();
		const open = await student({ closedDaysAgo: null });
		const alsoOpen = await student();
		await joinCourse(alsoOpen, null);
		const instructor = await student({ role: "instructor" });
		const admin = await student({ role: "administrator" });
		const teaches = await student();
		await joinCourse(teaches, 900, "instructor");
		const held = await student();
		await tdb.db
			.updateTable("users")
			.set({ retention_hold: true })
			.where("id", "=", held)
			.execute();
		const recent = await student({ closedDaysAgo: 30 });
		const local = await insertTestUser(tdb.db, { email: "local@example.edu" });

		const result = await runStudentRetention(deps());

		expect(result).toEqual({
			cleared: 0,
			warned: 1,
			unwarned: 0,
			deleted: 0,
			failed: 0,
		});
		expect(await warnedAt(due)).toBeInstanceOf(Date);
		for (const id of [
			open,
			alsoOpen,
			instructor,
			admin,
			teaches,
			held,
			recent,
			local,
		]) {
			expect(await warnedAt(id), id).toBeNull();
		}
	});

	test("a student removed from a course counts from the removal", async () => {
		const removed = await insertTestLtiUser(tdb.db, undefined, {
			email: "gone@example.edu",
		});
		const course = await insertTestLtiMembership(tdb.db, removed, { contextId: "c-r" });
		await sql`delete from lti_memberships where user_id = ${removed}`.execute(tdb.db);
		await sql`insert into lti_membership_removals (context_id, user_id, removed_at)
			values (${course}, ${removed}, now() - interval '800 days')`.execute(tdb.db);

		expect((await runStudentRetention(deps())).warned).toBe(1);
		expect(await warnedAt(removed)).toBeInstanceOf(Date);
	});

	test("is warned only once the due date is within 30 days", async () => {
		await setMonths(2);
		const soon = await student({ closedDaysAgo: 45 });
		const later = await student({ closedDaysAgo: 10 });
		await runStudentRetention(deps());
		expect(await warnedAt(soon)).toBeInstanceOf(Date);
		expect(await warnedAt(later)).toBeNull();
	});
});

describe.skipIf(skip)("the warning", () => {
	test("emails the date and the download-only view link, and leaves an in-app notice", async () => {
		const id = await student({ email: "pat@example.edu" });
		await runStudentRetention(deps());

		expect(mail).toHaveLength(1);
		expect(mail[0]?.to).toBe("pat@example.edu");
		expect(mail[0]?.subject).toBe("Your Portikus work will be deleted");
		expect(mail[0]?.text).toContain("https://portikus.school.edu/course-closed");
		const date = new Date(Date.now() + 30 * 86_400_000).toISOString().slice(0, 10);
		expect(mail[0]?.text).toContain(`on or after ${date} (UTC)`);
		const notices = await tdb.db
			.selectFrom("notifications")
			.select(["tone", "title", "body"])
			.where("user_id", "=", id)
			.execute();
		expect(notices).toEqual([
			expect.objectContaining({ tone: "warning", title: "Your work will be deleted" }),
		]);
		expect(notices[0]?.body).toContain(date);
	});

	test("names the due date when it is more than 30 days away", () => {
		const message = retentionWarningMessage(
			"https://portikus.school.edu/",
			new Date("2027-03-04T10:00:00Z"),
		);
		expect(message.text).toBe(
			[
				"Your courses on Portikus at portikus.school.edu have ended.",
				"Your account, workspace and projects will be deleted on or after 2027-03-04 (UTC).",
				"",
				"To keep your work, download your projects before then:",
				"https://portikus.school.edu/course-closed",
				"",
				"If you think this is a mistake, ask your instructor or administrator.",
			].join("\n"),
		);
	});

	test("is sent once, not every day", async () => {
		await student();
		await runStudentRetention(deps());
		await runStudentRetention(deps());
		expect(mail).toHaveLength(1);
	});
});

describe.skipIf(skip)("deletion", () => {
	test("a due student is warned, kept for 30 days, then deleted with every row and volume", async () => {
		const id = await student();
		await giveWorkspace(id, "ws-gone");
		const other = await student({ closedDaysAgo: null });
		await giveWorkspace(other, "ws-kept");

		expect((await runStudentRetention(deps())).warned).toBe(1);
		await ageWarning(id, 29);
		expect((await runStudentRetention(deps())).deleted).toBe(0);
		expect(await exists(id)).toBe(true);

		await ageWarning(id, 1);
		const result = await runStudentRetention(deps());

		expect(result.deleted).toBe(1);
		expect(controller.calls).toEqual([
			{ method: "stop", args: ["ws-gone", 30] },
			{ method: "deleteWorkspace", args: ["ws-gone"] },
		]);
		expect(await exists(id)).toBe(false);
		expect(await countFor("workspaces", "owner_user_id", id)).toBe(0);
		expect(await countFor("notifications", "user_id", id)).toBe(0);
		expect(await countFor("agent_usage_days", "user_id", id)).toBe(0);
		expect(await countFor("ai_usage_days", "user_id", id)).toBe(0);
		expect(await countFor("lti_memberships", "user_id", id)).toBe(0);
		// The other student's workspace, project, share and recovery point stay.
		expect(await rowCount("projects")).toBe(1);
		expect(await rowCount("project_shares")).toBe(1);
		expect(await rowCount("recovery_points")).toBe(1);
		expect(await rowCount("ai_usage_days")).toBe(1);
		expect(await exists(other)).toBe(true);
		expect(await auditRows()).toEqual([
			{
				actor: "worker",
				target: id,
				action: "account.retention_delete",
				result: "ok",
				metadata: null,
			},
		]);
	});

	test("an instance already gone at stop still deletes the rest", async () => {
		const id = await student();
		await giveWorkspace(id, "ws-missing");
		controller.stopResult = new ControllerClientError("NOT_FOUND", "gone");
		await runStudentRetention(deps());
		await ageWarning(id, 30);
		expect((await runStudentRetention(deps())).deleted).toBe(1);
		expect(await exists(id)).toBe(false);
	});

	test("a controller failure keeps every row and tries again the next day", async () => {
		const id = await student();
		await giveWorkspace(id, "ws-busy");
		await runStudentRetention(deps());
		await ageWarning(id, 31);
		controller.deleteWorkspaceError = new ControllerClientError(
			"OPERATION_FAILED",
			"running",
		);

		expect((await runStudentRetention(deps())).failed).toBe(1);
		expect(await exists(id)).toBe(true);
		expect(await countFor("workspaces", "owner_user_id", id)).toBe(1);
		expect(await auditRows()).toEqual([]);

		controller.deleteWorkspaceError = null;
		expect((await runStudentRetention(deps())).deleted).toBe(1);
	});

	test("a student who joins an open course in between loses the warning and is not deleted", async () => {
		const id = await student();
		await runStudentRetention(deps());
		const course = await joinCourse(id, null);
		await ageWarning(id, 31);

		const result = await runStudentRetention(deps());
		expect(result.cleared).toBe(1);
		expect(result.deleted).toBe(0);
		expect(await warnedAt(id)).toBeNull();

		// When that course closes, the clock starts again and a new warning is needed.
		await closeCourse(course, 800);
		expect((await runStudentRetention(deps())).warned).toBe(1);
		expect(await exists(id)).toBe(true);
	});

	test("a warning older than the student's latest close does not count", async () => {
		const id = await student();
		await runStudentRetention(deps());
		await ageWarning(id, 40);
		// A course opened and closed again within a day, after the warning.
		await joinCourse(id, 35);
		await setMonths(1);

		const result = await runStudentRetention(deps());
		expect(result).toMatchObject({ warned: 1, deleted: 0 });
		expect(await exists(id)).toBe(true);
	});

	test("a hold set after the warning keeps the account", async () => {
		const id = await student();
		await runStudentRetention(deps());
		await ageWarning(id, 31);
		await tdb.db
			.updateTable("users")
			.set({ retention_hold: true })
			.where("id", "=", id)
			.execute();
		expect((await runStudentRetention(deps())).deleted).toBe(0);
		expect(await exists(id)).toBe(true);
	});

	test("the delete function refuses a student who is not deletable, whatever the caller", async () => {
		const id = await student({ closedDaysAgo: null });
		await giveWorkspace(id, "ws-safe");
		const { rows } = await sql<{
			ok: boolean;
		}>`select public.retention_delete_student(${id}) as ok`.execute(tdb.db);
		expect(rows[0]?.ok).toBe(false);
		expect(await exists(id)).toBe(true);
		expect(await countFor("workspaces", "owner_user_id", id)).toBe(1);
	});
});

describe.skipIf(skip)("changing the setting", () => {
	test("a shorter setting starts a fresh 30-day notice and deletes no one at once", async () => {
		const id = await student({ closedDaysAgo: 200 });
		expect((await runStudentRetention(deps())).warned).toBe(0);

		await setMonths(1);
		const result = await runStudentRetention(deps());
		expect(result).toMatchObject({ warned: 1, deleted: 0 });
		await ageWarning(id, 29);
		expect((await runStudentRetention(deps())).deleted).toBe(0);
		await ageWarning(id, 1);
		expect((await runStudentRetention(deps())).deleted).toBe(1);
	});

	test("a warning under 30 days old survives a shorter setting without a deletion", async () => {
		const id = await student({ closedDaysAgo: 720 - 20 });
		await runStudentRetention(deps());
		expect(await warnedAt(id)).toBeInstanceOf(Date);
		await ageWarning(id, 10);
		await setMonths(1);
		expect((await runStudentRetention(deps())).deleted).toBe(0);
		expect(await exists(id)).toBe(true);
	});

	test("a longer setting moves the date out, even for a student warned long ago", async () => {
		const id = await student({ closedDaysAgo: 750 });
		await runStudentRetention(deps());
		await ageWarning(id, 40);
		await setMonths(36);
		expect((await runStudentRetention(deps())).deleted).toBe(0);
		expect(await exists(id)).toBe(true);
	});
});

describe.skipIf(skip)("upgrade", () => {
	test("students whose courses closed years ago are only warned at first", async () => {
		const ids = [
			await student({ closedDaysAgo: 3000 }),
			await student({ closedDaysAgo: 1500 }),
		];
		const first = await runStudentRetention(deps());
		expect(first).toMatchObject({ warned: 2, deleted: 0 });
		const second = await runStudentRetention(deps());
		expect(second).toMatchObject({ warned: 0, deleted: 0 });
		for (const id of ids) expect(await exists(id)).toBe(true);
	});
});

describe.skipIf(skip)("when no email can be sent", () => {
	async function neverDeleted(extra: Partial<RetentionDeps>): Promise<void> {
		const id = await student();
		await giveWorkspace(id, "ws-unwarned");
		for (let day = 0; day < 3; day++) {
			const result = await runStudentRetention(deps(extra));
			expect(result).toMatchObject({ warned: 0, unwarned: 1, deleted: 0 });
		}
		expect(await warnedAt(id)).toBeNull();
		expect(await countFor("notifications", "user_id", id)).toBe(1);
		expect(controller.calls).toEqual([]);
	}

	test("with account email off nobody is warned or deleted", async () => {
		await tdb.db
			.updateTable("settings")
			.set({ account_email_enabled: false })
			.execute();
		await neverDeleted({});
		expect(mail).toEqual([]);
	});

	test("with no SMTP server", async () => {
		await writeFile(notifyFile, JSON.stringify(NOTIFY_FILE_OFF));
		await neverDeleted({});
	});

	test("with no site address for the link", async () => {
		await neverDeleted({ publicUrl: undefined });
		expect(mail).toEqual([]);
	});

	test("when the mail server refuses, and again the next day", async () => {
		mailFails = true;
		await neverDeleted({});
	});

	test("for a student with no email address", async () => {
		const id = await student({ email: null });
		expect((await runStudentRetention(deps())).unwarned).toBe(1);
		expect(await warnedAt(id)).toBeNull();
	});
});

test.skipIf(skip)(
	"the daily loop runs at once and logs what it could not warn",
	async () => {
		await tdb.db
			.updateTable("settings")
			.set({ account_email_enabled: false })
			.execute();
		await student();
		const { logger, lines } = collectingLogger("debug");
		const stop = startStudentRetention(deps({ logger }));
		try {
			await expect
				.poll(() =>
					lines.some((l) => l.msg === "due students could not be warned by email"),
				)
				.toBe(true);
		} finally {
			stop();
		}
	},
);
