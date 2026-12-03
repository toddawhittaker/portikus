import { createSession } from "@portikus/auth";
import { CourseMembersResponse, CoursesResponse } from "@portikus/contracts";
import {
	dbTest,
	insertTestLtiMembership,
	insertTestLtiUser,
	insertTestUser,
} from "@portikus/db/testing";
import { expect } from "vitest";
import { PUBLIC_URL, useApiWorld } from "../testing/test-support.js";

/** The Course page API. */

const world = useApiWorld({ mock: false });

async function cookieFor(userId: string): Promise<string> {
	const session = await createSession(world.db, userId, 3600, {
		method: "oidc",
		courseUserId: null,
	});
	return `portikus_session=${session.token}`;
}

function get(url: string, cookie?: string) {
	return world.app.inject({ url, headers: cookie ? { cookie } : {} });
}

function remove(courseId: string, userId: string, cookie: string, origin = PUBLIC_URL) {
	return world.app.inject({
		method: "POST",
		url: `/courses/${courseId}/members/${userId}/remove`,
		headers: { cookie, origin },
	});
}

async function memberIds(contextId: string): Promise<string[]> {
	const rows = await world.db
		.selectFrom("lti_memberships")
		.select("user_id")
		.where("context_id", "=", contextId)
		.execute();
	return rows.map((row) => row.user_id).sort();
}

/** Ivy teaches CS 101 (with Sam and Tom) and is a student in CS 240. */
async function seed() {
	const ivy = await insertTestLtiUser(world.db, undefined, {
		display_name: "Ivy Instructor",
		email: "ivy@example.edu",
		role: "instructor",
	});
	const sam = await insertTestLtiUser(world.db, undefined, {
		display_name: "Sam Student",
		email: "sam@example.edu",
	});
	const tom = await insertTestLtiUser(world.db, undefined, {
		display_name: "Tom Assistant",
		role: "instructor",
	});
	const lee = await insertTestLtiUser(world.db, undefined, {
		display_name: "Lee Learner",
	});
	const admin = await insertTestUser(world.db, { role: "administrator" });
	const cs101 = await insertTestLtiMembership(world.db, ivy, {
		contextId: "cs101",
		title: "CS 101",
		role: "instructor",
	});
	await insertTestLtiMembership(world.db, sam, {
		contextId: "cs101",
		title: "CS 101",
	});
	await insertTestLtiMembership(world.db, tom, {
		contextId: "cs101",
		title: "CS 101",
		role: "instructor",
	});
	const cs240 = await insertTestLtiMembership(world.db, lee, {
		contextId: "cs240",
		title: "CS 240",
		role: "instructor",
	});
	await insertTestLtiMembership(world.db, ivy, {
		contextId: "cs240",
		title: "CS 240",
	});
	await world.db
		.insertInto("workspaces")
		.values({
			owner_user_id: sam,
			incus_instance_name: "ws-sam",
			label: "sam-label",
			state: "running",
			desired_state: "running",
			quota_config: JSON.stringify({}),
		})
		.execute();
	return { ivy, sam, tom, lee, admin, cs101, cs240 };
}

dbTest("GET /courses lists only the courses the caller teaches", async () => {
	const { ivy, sam, admin, cs101 } = await seed();
	const mine = await get("/courses", await cookieFor(ivy));
	expect(mine.statusCode).toBe(200);
	expect(CoursesResponse.parse(mine.json())).toEqual([
		{ id: cs101, title: "CS 101", platformName: "Test LMS", profile: "agentic" },
	]);
	for (const other of [sam, admin]) {
		const res = await get("/courses", await cookieFor(other));
		expect(res.statusCode).toBe(200);
		expect(res.json()).toEqual([]);
	}
	expect((await get("/courses")).statusCode).toBe(401);
});

dbTest(
	"members are sorted by role then name, with user ids but no emails",
	async () => {
		const { ivy, sam, cs101 } = await seed();
		const res = await get(`/courses/${cs101}/members`, await cookieFor(ivy));
		expect(res.statusCode).toBe(200);
		const body = CourseMembersResponse.parse(res.json());
		expect(body.course).toEqual({
			id: cs101,
			title: "CS 101",
			platformName: "Test LMS",
		});
		expect(body.members.map((m) => [m.role, m.displayName, m.workspaceState])).toEqual([
			["instructor", "Ivy Instructor", null],
			["instructor", "Tom Assistant", null],
			["student", "Sam Student", "running"],
		]);
		expect(Object.keys(body.members[0] ?? {}).sort()).toEqual([
			"displayName",
			"lastLaunchAt",
			"role",
			"status",
			"userId",
			"workspaceState",
		]);
		expect(body.members.map((m) => m.userId)).toContain(sam);
		expect(body.members.map((m) => m.userId)).toContain(ivy);
		for (const secret of ["@example.edu", "sam-label", "subject-", "ws-sam"]) {
			expect(res.body).not.toContain(secret);
		}
	},
);

dbTest("members answer 404 to anyone but an instructor of that course", async () => {
	const { sam, admin, ivy, cs101, cs240 } = await seed();
	const cases: Array<[string, string]> = [
		// A student of the course.
		[`/courses/${cs101}/members`, await cookieFor(sam)],
		// An administrator.
		[`/courses/${cs101}/members`, await cookieFor(admin)],
		// Ivy is only a student in CS 240.
		[`/courses/${cs240}/members`, await cookieFor(ivy)],
		[`/courses/${crypto.randomUUID()}/members`, await cookieFor(ivy)],
		["/courses/not-a-uuid/members", await cookieFor(ivy)],
	];
	for (const [url, cookie] of cases) {
		const res = await get(url, cookie);
		expect(res.statusCode, url).toBe(404);
		expect(res.body).not.toContain("Sam Student");
	}
	expect((await get(`/courses/${cs101}/members`)).statusCode).toBe(401);
});

dbTest("an instructor removes one student's membership and nothing else", async () => {
	const { ivy, sam, tom, cs101 } = await seed();
	const res = await remove(cs101, sam, await cookieFor(ivy));
	expect(res.statusCode).toBe(200);
	expect(await memberIds(cs101)).toEqual([ivy, tom].sort());
	// The account and the workspace stay.
	const user = await world.db
		.selectFrom("users")
		.select("id")
		.where("id", "=", sam)
		.executeTakeFirst();
	expect(user).toBeDefined();
	const ws = await world.db
		.selectFrom("workspaces")
		.select("state")
		.where("owner_user_id", "=", sam)
		.executeTakeFirstOrThrow();
	expect(ws.state).toBe("running");

	const events = await world.db
		.selectFrom("audit_events")
		.selectAll()
		.where("action", "=", "course.member_removed")
		.execute();
	expect(events).toHaveLength(1);
	const event = events[0];
	expect(event?.actor).toBe(`user:${ivy}`);
	expect(event?.target).toBe(sam);
	expect(event?.result).toBe("ok");
	const text = JSON.stringify(event);
	expect(text).toContain(cs101);
	for (const pii of ["Sam", "Ivy", "@example.edu", "subject-"]) {
		expect(text).not.toContain(pii);
	}

	// Gone now, so a second remove is a 404.
	expect((await remove(cs101, sam, await cookieFor(ivy))).statusCode).toBe(404);
});

dbTest(
	"removing is refused for students, other courses, yourself, instructors, non-members and without CSRF",
	async () => {
		const { ivy, sam, tom, lee, admin, cs101, cs240 } = await seed();
		const before101 = await memberIds(cs101);
		const before240 = await memberIds(cs240);
		const cases: Array<[string, Awaited<ReturnType<typeof remove>>, number]> = [
			["a student of the course", await remove(cs101, tom, await cookieFor(sam)), 404],
			["an administrator", await remove(cs101, sam, await cookieFor(admin)), 404],
			// Lee teaches CS 240, not CS 101.
			[
				"another course's instructor",
				await remove(cs101, sam, await cookieFor(lee)),
				404,
			],
			// Ivy is only a student in CS 240.
			["a student elsewhere", await remove(cs240, lee, await cookieFor(ivy)), 404],
			["yourself", await remove(cs101, ivy, await cookieFor(ivy)), 400],
			// Tom co-teaches CS 101: instructors are the LMS's to manage.
			["another instructor", await remove(cs101, tom, await cookieFor(ivy)), 400],
			["a non-member", await remove(cs101, lee, await cookieFor(ivy)), 404],
			[
				"an unknown user",
				await remove(cs101, crypto.randomUUID(), await cookieFor(ivy)),
				404,
			],
			["a bad id", await remove(cs101, "not-a-uuid", await cookieFor(ivy)), 404],
			[
				"a foreign Origin",
				await remove(cs101, sam, await cookieFor(ivy), "https://evil.example"),
				403,
			],
		];
		for (const [name, res, status] of cases) {
			expect(res.statusCode, name).toBe(status);
		}
		const instructor = cases.find(([name]) => name === "another instructor")?.[1];
		expect(instructor?.json().message).toBe(
			"Only students can be removed from a course. Instructors are managed in the LMS.",
		);
		const anonymous = await world.app.inject({
			method: "POST",
			url: `/courses/${cs101}/members/${sam}/remove`,
			headers: { origin: PUBLIC_URL },
		});
		expect(anonymous.statusCode).toBe(401);
		expect(await memberIds(cs101)).toEqual(before101);
		expect(await memberIds(cs240)).toEqual(before240);
		const events = await world.db
			.selectFrom("audit_events")
			.select("id")
			.where("action", "=", "course.member_removed")
			.execute();
		expect(events).toEqual([]);
	},
);

function setProfile(
	courseId: string,
	cookie: string,
	payload: unknown = { profile: "traditional" },
	origin = PUBLIC_URL,
) {
	return world.app.inject({
		method: "PUT",
		url: `/courses/${courseId}/profile`,
		headers: { cookie, origin },
		payload: payload as object,
	});
}

async function profileOf(courseId: string): Promise<string> {
	const row = await world.db
		.selectFrom("lti_contexts")
		.select("profile")
		.where("id", "=", courseId)
		.executeTakeFirstOrThrow();
	return row.profile;
}

// SPEC.md 8.7: the course's instructor sets the profile, and the change is audited.
dbTest(
	"an instructor sets the profile of a course they teach, with an audit row",
	async () => {
		const { ivy, tom, cs101 } = await seed();
		const res = await setProfile(cs101, await cookieFor(ivy));
		expect(res.statusCode).toBe(200);
		expect(res.json()).toEqual({ id: cs101, profile: "traditional" });
		expect(await profileOf(cs101)).toBe("traditional");

		const listed = await get("/courses", await cookieFor(tom));
		expect(CoursesResponse.parse(listed.json())[0]?.profile).toBe("traditional");

		const events = await world.db
			.selectFrom("audit_events")
			.selectAll()
			.where("action", "=", "course.profile_changed")
			.execute();
		expect(events).toHaveLength(1);
		expect(events[0]).toMatchObject({
			actor: `user:${ivy}`,
			target: cs101,
			result: "ok",
			metadata: { from: "agentic", to: "traditional" },
		});

		// A co-instructor may set it back.
		const back = await setProfile(cs101, await cookieFor(tom), { profile: "agentic" });
		expect(back.statusCode).toBe(200);
		expect(await profileOf(cs101)).toBe("agentic");
	},
);

dbTest(
	"the profile is refused for a student, another course's instructor, an administrator, a stranger, bad input and no CSRF",
	async () => {
		const { ivy, sam, lee, admin, cs101, cs240 } = await seed();
		const cases: Array<[string, Awaited<ReturnType<typeof setProfile>>, number]> = [
			["a student of the course", await setProfile(cs101, await cookieFor(sam)), 404],
			// Lee teaches CS 240, not CS 101.
			[
				"another course's instructor",
				await setProfile(cs101, await cookieFor(lee)),
				404,
			],
			// Ivy is only a student in CS 240.
			["a student elsewhere", await setProfile(cs240, await cookieFor(ivy)), 404],
			// Administrators use the admin route.
			["an administrator", await setProfile(cs101, await cookieFor(admin)), 404],
			[
				"an unknown course",
				await setProfile(crypto.randomUUID(), await cookieFor(ivy)),
				404,
			],
			["a bad id", await setProfile("not-a-uuid", await cookieFor(ivy)), 404],
			[
				"an unknown profile",
				await setProfile(cs101, await cookieFor(ivy), { profile: "hybrid" }),
				400,
			],
			[
				"an extra field",
				await setProfile(cs101, await cookieFor(ivy), {
					profile: "traditional",
					title: "x",
				}),
				400,
			],
			[
				"a foreign Origin",
				await setProfile(
					cs101,
					await cookieFor(ivy),
					{ profile: "traditional" },
					"https://evil.example",
				),
				403,
			],
		];
		for (const [name, res, status] of cases) {
			expect(res.statusCode, name).toBe(status);
		}
		const anonymous = await world.app.inject({
			method: "PUT",
			url: `/courses/${cs101}/profile`,
			headers: { origin: PUBLIC_URL },
			payload: { profile: "traditional" },
		});
		expect(anonymous.statusCode).toBe(401);
		expect(await profileOf(cs101)).toBe("agentic");
		expect(await profileOf(cs240)).toBe("agentic");
		const events = await world.db
			.selectFrom("audit_events")
			.select("id")
			.where("action", "=", "course.profile_changed")
			.execute();
		expect(events).toEqual([]);
	},
);
