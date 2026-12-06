import { CookieJar, csrfHeaders, loginAs } from "@portikus/auth/testing";
import {
	CourseSharesResponse,
	ProjectList,
	ProjectShareStatus,
	SHARE_DURATION_HOURS,
} from "@portikus/contracts";
import {
	dbTest,
	insertTestLtiMembership,
	insertTestLtiUser,
} from "@portikus/db/testing";
import { sql } from "kysely";
import { beforeEach, expect } from "vitest";
import { holdOpen, someoneWaits } from "../testing/held-transaction.js";
import {
	buildMatrixWorld,
	MATRIX_MOCK_USERS,
	type MatrixWorld,
	PUBLIC_URL,
	useApiWorld,
} from "../testing/test-support.js";

/**
 * The student's side of a project share (SPEC.md §5.2, §24.11, ADR 0057):
 * one open share per project, to one of the owner's open courses, 24 hours
 * long, started and stopped only by the owner, each audited.
 */

const AGENT_TOKEN = "project-shares-agent-token";
const HOUR_MS = 3_600_000;

let world: MatrixWorld;

/** The instructor of a second course, which only some tests put A in. */
const SECOND_INSTRUCTOR = {
	sub: "ned",
	email: "ned@example.edu",
	name: "Ned Instructor",
	groups: ["portikus-instructors"],
};

const apiWorld = useApiWorld({
	agent: AGENT_TOKEN,
	users: { ...MATRIX_MOCK_USERS, [SECOND_INSTRUCTOR.sub]: SECOND_INSTRUCTOR },
});

beforeEach(async () => {
	world = await buildMatrixWorld(apiWorld.app, apiWorld.db, AGENT_TOKEN);
});

function shareUrl(suffix = "") {
	return `/workspaces/${world.a.workspaceId}/projects/${world.a.projectId}/share${suffix}`;
}

function asA(method: "GET" | "POST", url: string, payload?: object) {
	return apiWorld.app.inject({
		method,
		url,
		headers:
			method === "GET"
				? { cookie: world.a.jar.cookieHeader() }
				: csrfHeaders(world.a.jar, PUBLIC_URL),
		...(payload === undefined ? {} : { payload }),
	});
}

/** A second course, taught by Ned, with A as a student; returns it and Ned's cookies. */
async function secondCourse(): Promise<{ courseId: string; ned: CookieJar }> {
	// Only an invitation creates an account (SPEC.md section 24.13).
	await apiWorld.db
		.insertInto("account_invitations")
		.values({
			email: SECOND_INSTRUCTOR.email,
			display_name: SECOND_INSTRUCTOR.name,
			role: "student",
		})
		.execute();
	const ned = new CookieJar();
	await loginAs(apiWorld.app, SECOND_INSTRUCTOR.sub, ned);
	const nedId = (
		await apiWorld.db
			.selectFrom("users")
			.select("id")
			.where("oidc_subject", "=", SECOND_INSTRUCTOR.sub)
			.executeTakeFirstOrThrow()
	).id;
	const courseId = await insertTestLtiMembership(apiWorld.db, nedId, {
		contextId: "course-2",
		title: "Another Course",
		role: "instructor",
	});
	await insertTestLtiMembership(apiWorld.db, world.a.userId, { contextId: "course-2" });
	return { courseId, ned };
}

function readTree(jar: CookieJar, courseId: string) {
	return apiWorld.app.inject({
		url: `/courses/${courseId}/shares/${world.a.projectId}/tree`,
		headers: { cookie: jar.cookieHeader() },
	});
}

async function listedProjects(jar: CookieJar, courseId: string): Promise<string[]> {
	const res = await apiWorld.app.inject({
		url: `/courses/${courseId}/shares`,
		headers: { cookie: jar.cookieHeader() },
	});
	expect(res.statusCode).toBe(200);
	return CourseSharesResponse.parse(res.json()).shares.map((one) => one.projectId);
}

async function openShares() {
	return apiWorld.db
		.selectFrom("project_shares")
		.select(["id", "course_id"])
		.where("ended_at", "is", null)
		.execute();
}

async function auditActions(): Promise<string[]> {
	const rows = await apiWorld.db
		.selectFrom("audit_events")
		.select("action")
		.where("action", "like", "project.share_%")
		.orderBy("id")
		.execute();
	return rows.map((row) => row.action);
}

dbTest("nothing is shared until the owner starts a share", async () => {
	const res = await asA("GET", shareUrl());
	expect(res.statusCode).toBe(200);
	expect(ProjectShareStatus.parse(res.json())).toEqual({
		share: null,
		viewers: [],
		audience: [
			{
				courseId: world.courseId,
				courseTitle: "Test Course",
				instructors: ["Ivy Instructor"],
			},
		],
	});
});

dbTest("a share lasts 24 hours, and starting again keeps it", async () => {
	const started = await asA("POST", shareUrl());
	expect(started.statusCode).toBe(200);
	const status = ProjectShareStatus.parse(started.json());
	if (!status.share) throw new Error("no share");
	// One course: the share goes to it without being asked.
	expect(status.share.courseId).toBe(world.courseId);
	expect(status.share.courseTitle).toBe("Test Course");
	const length = Date.parse(status.share.endsAt) - Date.parse(status.share.startedAt);
	expect(length).toBe(SHARE_DURATION_HOURS * HOUR_MS);
	expect(status.viewers).toEqual([]);

	const again = ProjectShareStatus.parse((await asA("POST", shareUrl())).json());
	expect(again.share?.id).toBe(status.share.id);
	expect(ProjectShareStatus.parse((await asA("GET", shareUrl())).json())).toEqual(
		status,
	);
	expect(await auditActions()).toEqual(["project.share_started"]);
	const audit = await apiWorld.db
		.selectFrom("audit_events")
		.selectAll()
		.where("action", "=", "project.share_started")
		.executeTakeFirstOrThrow();
	expect(audit.actor).toBe(`user:${world.a.userId}`);
	expect(audit.target).toBe(world.a.projectId);
});

dbTest("starting closes an expired share that still holds the slot", async () => {
	const expired = await apiWorld.db
		.insertInto("project_shares")
		.values({
			project_id: world.a.projectId,
			course_id: world.courseId,
			started_at: new Date(Date.now() - 30 * HOUR_MS).toISOString(),
			ends_at: new Date(Date.now() - 6 * HOUR_MS).toISOString(),
		})
		.returning("id")
		.executeTakeFirstOrThrow();
	expect(ProjectShareStatus.parse((await asA("GET", shareUrl())).json()).share).toBe(
		null,
	);

	const started = ProjectShareStatus.parse((await asA("POST", shareUrl())).json());
	expect(started.share).not.toBe(null);
	expect(started.share?.id).not.toBe(expired.id);
	const old = await apiWorld.db
		.selectFrom("project_shares")
		.select("ended_at")
		.where("id", "=", expired.id)
		.executeTakeFirstOrThrow();
	expect(old.ended_at).not.toBe(null);
});

dbTest("stopping ends the share and is audited once", async () => {
	await asA("POST", shareUrl());
	const stopped = await asA("POST", shareUrl("/stop"));
	expect(stopped.statusCode).toBe(200);
	expect(ProjectShareStatus.parse(stopped.json())).toMatchObject({
		share: null,
		viewers: [],
	});
	const open = await apiWorld.db
		.selectFrom("project_shares")
		.select("id")
		.where("ended_at", "is", null)
		.execute();
	expect(open).toEqual([]);

	// Nothing open: still 200, and nothing more is audited.
	expect((await asA("POST", shareUrl("/stop"))).statusCode).toBe(200);
	expect(await auditActions()).toEqual([
		"project.share_started",
		"project.share_stopped",
	]);
});

dbTest("the owner sees which instructors looked, by name", async () => {
	await asA("POST", shareUrl());
	const view = await apiWorld.app.inject({
		url: `/courses/${world.courseId}/shares/${world.a.projectId}/tree`,
		headers: { cookie: world.instructor.cookieHeader() },
	});
	expect(view.statusCode).toBe(200);
	const status = ProjectShareStatus.parse((await asA("GET", shareUrl())).json());
	expect(status.viewers.map((viewer) => viewer.displayName)).toEqual([
		"Ivy Instructor",
	]);
	// A new share starts with no viewers.
	await asA("POST", shareUrl("/stop"));
	const fresh = ProjectShareStatus.parse((await asA("POST", shareUrl())).json());
	expect(fresh.viewers).toEqual([]);
});

dbTest("an archived project cannot be shared", async () => {
	await apiWorld.db
		.updateTable("projects")
		.set({ state: "archived", archived_at: new Date().toISOString() })
		.where("id", "=", world.a.projectId)
		.execute();
	const res = await asA("POST", shareUrl());
	expect(res.statusCode).toBe(400);
	const rows = await apiWorld.db.selectFrom("project_shares").select("id").execute();
	expect(rows).toEqual([]);
});

dbTest("nobody but the owner reaches the share routes", async () => {
	await asA("POST", shareUrl());
	for (const jar of [world.b.jar, world.instructor, world.admin]) {
		const read = await apiWorld.app.inject({
			url: shareUrl(),
			headers: { cookie: jar.cookieHeader() },
		});
		expect(read.statusCode).toBe(404);
		const stop = await apiWorld.app.inject({
			method: "POST",
			url: shareUrl("/stop"),
			headers: csrfHeaders(jar, PUBLIC_URL),
		});
		expect(stop.statusCode).toBe(404);
	}
	expect(
		ProjectShareStatus.parse((await asA("GET", shareUrl())).json()).share,
	).not.toBe(null);
});

function setProjectState(state: "active" | "archived") {
	return apiWorld.app.inject({
		method: "PATCH",
		url: `/workspaces/${world.a.workspaceId}/projects/${world.a.projectId}`,
		headers: csrfHeaders(world.a.jar, PUBLIC_URL),
		payload: { state },
	});
}

dbTest("archiving ends the share, and unarchiving never brings it back", async () => {
	await asA("POST", shareUrl());
	expect((await setProjectState("archived")).statusCode).toBe(200);
	expect((await setProjectState("active")).statusCode).toBe(200);

	expect(ProjectShareStatus.parse((await asA("GET", shareUrl())).json()).share).toBe(
		null,
	);
	const open = await apiWorld.db
		.selectFrom("project_shares")
		.select("id")
		.where("ended_at", "is", null)
		.execute();
	expect(open).toEqual([]);
	const stopped = await apiWorld.db
		.selectFrom("audit_events")
		.select(["metadata"])
		.where("action", "=", "project.share_stopped")
		.execute();
	expect(stopped).toHaveLength(1);
	expect(stopped[0]?.metadata).toMatchObject({ reason: "archived" });
	const view = await apiWorld.app.inject({
		url: `/courses/${world.courseId}/shares/${world.a.projectId}/tree`,
		headers: { cookie: world.instructor.cookieHeader() },
	});
	expect(view.statusCode).toBe(404);
});

dbTest("the project list says until when each project is shared", async () => {
	const sharedUntilOfA = async () => {
		const res = await apiWorld.app.inject({
			url: `/workspaces/${world.a.workspaceId}/projects`,
			headers: { cookie: world.a.jar.cookieHeader() },
		});
		const body = ProjectList.parse(res.json());
		return body.projects.find((one) => one.id === world.a.projectId)?.sharedUntil;
	};
	expect(await sharedUntilOfA()).toBe(null);

	const status = ProjectShareStatus.parse((await asA("POST", shareUrl())).json());
	expect(await sharedUntilOfA()).toBe(status.share?.endsAt);

	// An expired share is not shown, even before anything closes it.
	await apiWorld.db.deleteFrom("project_shares").execute();
	await apiWorld.db
		.insertInto("project_shares")
		.values({
			project_id: world.a.projectId,
			course_id: world.courseId,
			started_at: new Date(Date.now() - 25 * HOUR_MS).toISOString(),
			ends_at: new Date(Date.now() - HOUR_MS).toISOString(),
		})
		.execute();
	expect(await sharedUntilOfA()).toBe(null);
});

dbTest(
	"a student in two courses must choose one, and only that course's instructor sees the share",
	async () => {
		const { courseId: other, ned } = await secondCourse();
		const unnamed = await asA("POST", shareUrl());
		expect(unnamed.statusCode).toBe(400);
		expect(await openShares()).toEqual([]);

		const status = ProjectShareStatus.parse(
			(await asA("POST", shareUrl(), { courseId: other })).json(),
		);
		expect(status.share).toMatchObject({
			courseId: other,
			courseTitle: "Another Course",
		});
		expect(status.audience.map((course) => course.courseTitle)).toEqual([
			"Another Course",
			"Test Course",
		]);

		expect((await readTree(ned, other)).statusCode).toBe(200);
		expect(await listedProjects(ned, other)).toEqual([world.a.projectId]);
		// Ivy teaches A's other course: neither that course nor this one lets her in.
		expect((await readTree(world.instructor, world.courseId)).statusCode).toBe(404);
		expect((await readTree(world.instructor, other)).statusCode).toBe(404);
		expect(await listedProjects(world.instructor, world.courseId)).toEqual([]);
	},
);

dbTest(
	"one open share per project: another course is refused while one is open, the same course keeps it",
	async () => {
		const { courseId: other } = await secondCourse();
		const first = ProjectShareStatus.parse(
			(await asA("POST", shareUrl(), { courseId: world.courseId })).json(),
		);
		const again = ProjectShareStatus.parse(
			(await asA("POST", shareUrl(), { courseId: world.courseId })).json(),
		);
		expect(again.share?.id).toBe(first.share?.id);

		const elsewhere = await asA("POST", shareUrl(), { courseId: other });
		expect(elsewhere.statusCode).toBe(409);
		expect(await openShares()).toEqual([
			{ id: first.share?.id, course_id: world.courseId },
		]);

		// Once stopped, the other course may have it.
		await asA("POST", shareUrl("/stop"));
		const moved = await asA("POST", shareUrl(), { courseId: other });
		expect(moved.statusCode).toBe(200);
		expect(ProjectShareStatus.parse(moved.json()).share?.courseId).toBe(other);
	},
);

dbTest("a course the owner is not in is refused, even one that exists", async () => {
	const strangerId = await insertTestLtiUser(apiWorld.db);
	const notMine = await insertTestLtiMembership(apiWorld.db, strangerId, {
		contextId: "course-9",
		role: "instructor",
	});
	for (const courseId of [notMine, crypto.randomUUID()]) {
		const res = await asA("POST", shareUrl(), { courseId });
		expect(res.statusCode).toBe(400);
	}
	expect((await asA("POST", shareUrl(), { courseId: "course-1" })).statusCode).toBe(
		400,
	);
	expect(await openShares()).toEqual([]);
});

dbTest("a student in no course has nobody to share with", async () => {
	await apiWorld.db
		.deleteFrom("lti_memberships")
		.where("user_id", "=", world.a.userId)
		.execute();
	const status = ProjectShareStatus.parse((await asA("GET", shareUrl())).json());
	expect(status.audience).toEqual([]);
	expect((await asA("POST", shareUrl())).statusCode).toBe(400);
	expect(await openShares()).toEqual([]);
});

dbTest("a closed course cannot be shared to, and is not offered", async () => {
	const { courseId: other } = await secondCourse();
	await apiWorld.db
		.updateTable("lti_contexts")
		.set({ closed_at: new Date().toISOString() })
		.where("id", "=", other)
		.execute();
	const closed = await asA("POST", shareUrl(), { courseId: other });
	expect(closed.statusCode).toBe(409);
	// A code of its own, so the page can tell it from bad input (SPEC.md 5.2).
	expect(closed.json().code).toBe("COURSE_CLOSED");
	expect(await openShares()).toEqual([]);

	// Only the open course is left, so it is offered alone and filled in.
	const status = ProjectShareStatus.parse((await asA("GET", shareUrl())).json());
	expect(status.audience.map((course) => course.courseId)).toEqual([world.courseId]);
	const started = ProjectShareStatus.parse((await asA("POST", shareUrl())).json());
	expect(started.share?.courseId).toBe(world.courseId);
});

dbTest(
	"a course held by the owner's linked course account counts as the owner's",
	async () => {
		await apiWorld.db
			.deleteFrom("lti_memberships")
			.where("user_id", "=", world.a.userId)
			.execute();
		const courseAccount = await insertTestLtiUser(apiWorld.db);
		await insertTestLtiMembership(apiWorld.db, courseAccount);
		await apiWorld.db
			.insertInto("account_links")
			.values({
				course_user_id: courseAccount,
				user_id: world.a.userId,
				platform_issuer: "https://lms.test.invalid",
				archived_at: null,
			})
			.execute();
		const status = ProjectShareStatus.parse((await asA("POST", shareUrl())).json());
		expect(status.share?.courseId).toBe(world.courseId);
		expect(status.audience.map((course) => course.instructors)).toEqual([
			["Ivy Instructor"],
		]);
		expect((await readTree(world.instructor, world.courseId)).statusCode).toBe(200);
		expect(await listedProjects(world.instructor, world.courseId)).toEqual([
			world.a.projectId,
		]);
	},
);

/**
 * A share for `courseId` written by another transaction that has not
 * committed, so the route's insert waits on the one-open index and then
 * loses to it.
 */
async function rivalShare(courseId: string) {
	const rival = await holdOpen(async (trx) => {
		await trx
			.insertInto("project_shares")
			.values({
				project_id: world.a.projectId,
				course_id: courseId,
				ends_at: sql<string>`now() + interval '1 hour'`,
			})
			.execute();
	});
	return rival;
}

dbTest(
	"a start that loses the race to a share for another course is refused as one",
	async () => {
		const { courseId: other } = await secondCourse();
		const rival = await rivalShare(other);
		const pending = asA("POST", shareUrl(), { courseId: world.courseId });
		await expect.poll(() => someoneWaits(apiWorld.db)).toBe(true);
		await rival.commit();
		const res = await pending;
		expect(res.statusCode, res.body).toBe(409);
		expect(res.json().message).toBe(
			"This project is already shared with another course. Stop that share first.",
		);
		const open = await apiWorld.db
			.selectFrom("project_shares")
			.select("course_id")
			.where("ended_at", "is", null)
			.execute();
		expect(open).toEqual([{ course_id: other }]);
	},
);

dbTest(
	"a start that loses the race to a share for the same course keeps it",
	async () => {
		const rival = await rivalShare(world.courseId);
		const pending = asA("POST", shareUrl(), { courseId: world.courseId });
		await expect.poll(() => someoneWaits(apiWorld.db)).toBe(true);
		await rival.commit();
		const res = await pending;
		expect(res.statusCode, res.body).toBe(200);
		expect(ProjectShareStatus.parse(res.json()).share?.courseId).toBe(world.courseId);
	},
);
