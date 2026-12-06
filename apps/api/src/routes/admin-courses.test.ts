import { createSession } from "@portikus/auth";
import {
	AdminCoursesResponse,
	CourseCloseResponse,
	CourseRemovalsResponse,
} from "@portikus/contracts";
import {
	dbTest,
	insertTestLtiMembership,
	insertTestLtiUser,
	insertTestUser,
} from "@portikus/db/testing";
import { expect } from "vitest";
import { PUBLIC_URL, useApiWorld } from "../testing/test-support.js";

/** The administrator's course list and profile switch (SPEC.md §8.7, §20.1). */

const world = useApiWorld({ mock: false });

async function cookieFor(userId: string): Promise<string> {
	const session = await createSession(world.db, userId, 3600, {
		method: "oidc",
		courseUserId: null,
	});
	return `portikus_session=${session.token}`;
}

function put(courseId: string, cookie: string, payload: unknown, origin = PUBLIC_URL) {
	return world.app.inject({
		method: "PUT",
		url: `/admin/courses/${courseId}/profile`,
		headers: { cookie, origin },
		payload: payload as object,
	});
}

async function seed() {
	const admin = await insertTestUser(world.db, { role: "administrator" });
	const student = await insertTestUser(world.db);
	const ivy = await insertTestLtiUser(world.db, undefined, { role: "instructor" });
	const zoology = await insertTestLtiMembership(world.db, ivy, {
		contextId: "zoo",
		title: "Zoology",
		role: "instructor",
	});
	const algebra = await insertTestLtiMembership(world.db, ivy, {
		contextId: "alg",
		title: "Algebra",
		role: "instructor",
	});
	return { admin, student, ivy, zoology, algebra };
}

dbTest("an administrator lists every course by title with its profile", async () => {
	const { admin, zoology, algebra } = await seed();
	await world.db
		.updateTable("lti_contexts")
		.set({ profile: "traditional" })
		.where("id", "=", zoology)
		.execute();
	const res = await world.app.inject({
		url: "/admin/courses",
		headers: { cookie: await cookieFor(admin) },
	});
	expect(res.statusCode).toBe(200);
	expect(AdminCoursesResponse.parse(res.json())).toEqual([
		{
			id: algebra,
			title: "Algebra",
			platformName: "Test LMS",
			profile: "agentic",
			closedAt: null,
		},
		{
			id: zoology,
			title: "Zoology",
			platformName: "Test LMS",
			profile: "traditional",
			closedAt: null,
		},
	]);
});

dbTest("an administrator sets a profile with an audit row", async () => {
	const { admin, algebra } = await seed();
	const res = await put(algebra, await cookieFor(admin), { profile: "traditional" });
	expect(res.statusCode).toBe(200);
	expect(res.json()).toEqual({ id: algebra, profile: "traditional" });

	const rows = await world.db
		.selectFrom("audit_events")
		.selectAll()
		.where("action", "=", "course.profile_changed")
		.execute();
	expect(rows).toHaveLength(1);
	expect(rows[0]).toMatchObject({
		actor: `user:${admin}`,
		target: algebra,
		result: "ok",
		metadata: { from: "agentic", to: "traditional" },
	});
});

dbTest(
	"the admin course routes refuse students, instructors, anonymous callers, bad input and no CSRF",
	async () => {
		const { admin, student, ivy, algebra } = await seed();
		const body = { profile: "traditional" };
		for (const [name, userId] of [
			["a student", student],
			["an instructor", ivy],
		] as const) {
			const cookie = await cookieFor(userId);
			expect((await put(algebra, cookie, body)).statusCode, name).toBe(403);
			const list = await world.app.inject({
				url: "/admin/courses",
				headers: { cookie },
			});
			expect(list.statusCode, name).toBe(403);
		}
		expect((await world.app.inject({ url: "/admin/courses" })).statusCode).toBe(401);
		const anonymous = await world.app.inject({
			method: "PUT",
			url: `/admin/courses/${algebra}/profile`,
			headers: { origin: PUBLIC_URL },
			payload: body,
		});
		expect(anonymous.statusCode).toBe(401);

		const cookie = await cookieFor(admin);
		expect((await put(algebra, cookie, { profile: "hybrid" })).statusCode).toBe(400);
		expect((await put(algebra, cookie, body, "https://evil.example")).statusCode).toBe(
			403,
		);
		expect((await put(crypto.randomUUID(), cookie, body)).statusCode).toBe(404);
		expect((await put("not-a-uuid", cookie, body)).statusCode).toBe(404);

		const stored = await world.db
			.selectFrom("lti_contexts")
			.select("profile")
			.where("id", "=", algebra)
			.executeTakeFirstOrThrow();
		expect(stored.profile).toBe("agentic");
		const audits = await world.db
			.selectFrom("audit_events")
			.select("id")
			.where("action", "=", "course.profile_changed")
			.execute();
		expect(audits).toEqual([]);
	},
);

function postAs(url: string, cookie: string, origin = PUBLIC_URL) {
	return world.app.inject({ method: "POST", url, headers: { cookie, origin } });
}

async function auditCount(action: string): Promise<number> {
	const rows = await world.db
		.selectFrom("audit_events")
		.select("id")
		.where("action", "=", action)
		.execute();
	return rows.length;
}

// SPEC.md 5.2: an administrator may close and reopen any course.
dbTest(
	"an administrator closes and reopens any course, each once in the audit",
	async () => {
		const { admin, algebra } = await seed();
		const cookie = await cookieFor(admin);
		const closed = await postAs(`/admin/courses/${algebra}/close`, cookie);
		expect(closed.statusCode, closed.body).toBe(200);
		const body = CourseCloseResponse.parse(closed.json());
		expect(body.closedAt).not.toBeNull();
		expect((await postAs(`/admin/courses/${algebra}/close`, cookie)).json()).toEqual(
			body,
		);
		expect(await auditCount("course.closed")).toBe(1);
		const row = await world.db
			.selectFrom("lti_contexts")
			.select("closed_by")
			.where("id", "=", algebra)
			.executeTakeFirstOrThrow();
		expect(row.closed_by).toBe(admin);
		const listed = AdminCoursesResponse.parse(
			(await world.app.inject({ url: "/admin/courses", headers: { cookie } })).json(),
		);
		expect(listed.find((one) => one.id === algebra)?.closedAt).toBe(body.closedAt);

		const reopened = await postAs(`/admin/courses/${algebra}/reopen`, cookie);
		expect(reopened.json()).toEqual({ id: algebra, closedAt: null });
		await postAs(`/admin/courses/${algebra}/reopen`, cookie);
		expect(await auditCount("course.reopened")).toBe(1);
		expect(
			(await postAs(`/admin/courses/${crypto.randomUUID()}/close`, cookie)).statusCode,
		).toBe(404);
	},
);

dbTest(
	"an administrator lists a course's removals and lifts one, audited",
	async () => {
		const { admin, ivy, algebra } = await seed();
		const sam = await insertTestLtiUser(world.db, undefined, {
			display_name: "Sam Student",
		});
		await insertTestLtiMembership(world.db, sam, {
			contextId: "alg",
			title: "Algebra",
		});
		const removed = await postAs(
			`/courses/${algebra}/members/${sam}/remove`,
			await cookieFor(ivy),
		);
		expect(removed.statusCode).toBe(200);

		const cookie = await cookieFor(admin);
		const list = await world.app.inject({
			url: `/admin/courses/${algebra}/removals`,
			headers: { cookie },
		});
		expect(list.statusCode).toBe(200);
		const removals = CourseRemovalsResponse.parse(list.json());
		expect(removals.map((one) => [one.userId, one.displayName])).toEqual([
			[sam, "Sam Student"],
		]);
		expect(list.body).not.toContain("@");

		const lifted = await postAs(
			`/admin/courses/${algebra}/members/${sam}/lift`,
			cookie,
		);
		expect(lifted.statusCode).toBe(200);
		expect(
			(
				await world.app.inject({
					url: `/admin/courses/${algebra}/removals`,
					headers: { cookie },
				})
			).json(),
		).toEqual([]);
		expect(await auditCount("course.removal_lifted")).toBe(1);
		const missing = await world.app.inject({
			url: `/admin/courses/${crypto.randomUUID()}/removals`,
			headers: { cookie },
		});
		expect(missing.statusCode).toBe(404);

		// Lifting again is idempotent; lifting in a course that does not exist is 404.
		const again = await postAs(`/admin/courses/${algebra}/members/${sam}/lift`, cookie);
		expect(again.statusCode).toBe(200);
		expect(await auditCount("course.removal_lifted")).toBe(1);
		const noCourse = await postAs(
			`/admin/courses/${crypto.randomUUID()}/members/${sam}/lift`,
			cookie,
		);
		expect(noCourse.statusCode).toBe(404);
	},
);

dbTest(
	"the admin close, reopen, removals and lift routes refuse students, instructors and no CSRF",
	async () => {
		const { admin, student, ivy, algebra } = await seed();
		const urls = [
			`/admin/courses/${algebra}/close`,
			`/admin/courses/${algebra}/reopen`,
			`/admin/courses/${algebra}/members/${student}/lift`,
		];
		for (const userId of [student, ivy]) {
			const cookie = await cookieFor(userId);
			for (const url of urls)
				expect((await postAs(url, cookie)).statusCode, url).toBe(403);
			const list = await world.app.inject({
				url: `/admin/courses/${algebra}/removals`,
				headers: { cookie },
			});
			expect(list.statusCode).toBe(403);
		}
		const cookie = await cookieFor(admin);
		for (const url of urls) {
			expect((await postAs(url, cookie, "https://evil.example")).statusCode, url).toBe(
				403,
			);
		}
		expect(await auditCount("course.closed")).toBe(0);
	},
);
