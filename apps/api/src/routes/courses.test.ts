import { createSession, linkAccounts, unlinkAccount } from "@portikus/auth";
import {
	CourseCloseResponse,
	CourseMembersResponse,
	CourseRemovalsResponse,
	CoursesResponse,
} from "@portikus/contracts";
import {
	dbTest,
	insertTestLtiMembership,
	insertTestLtiUser,
	insertTestUser,
} from "@portikus/db/testing";
import { sql } from "kysely";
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
		{
			id: cs101,
			title: "CS 101",
			platformName: "Test LMS",
			profile: "agentic",
			closedAt: null,
		},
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
			closedAt: null,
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

/** Resolves once some session of this database waits on a row lock. */
async function someoneWaitsOnALock(): Promise<void> {
	for (let i = 0; i < 250; i += 1) {
		const { rows } = await sql<{ waiting: number }>`
			select count(*)::int as waiting from pg_stat_activity
			 where datname = current_database() and wait_event_type = 'Lock'`.execute(
			world.db,
		);
		if ((rows[0]?.waiting ?? 0) > 0) return;
		await new Promise((resolve) => setTimeout(resolve, 20));
	}
	throw new Error("no session waited on a lock");
}

// SPEC.md 5.2, "Removals": a launch in flight when an instructor removes the
// student cannot put the membership back beside the removal.
dbTest("a launch racing a removal ends with the removal in force", async () => {
	const { ivy, sam, cs101 } = await seed();
	const cookie = await cookieFor(ivy);
	let removing: ReturnType<typeof remove> | undefined;
	// What a launch writes in its one transaction (routes/lti.ts,
	// recordMembership): touch the course, find no removal, refresh the
	// membership. The removal arrives between the check and the write.
	await world.db.transaction().execute(async (trx) => {
		const now = new Date().toISOString();
		await trx
			.updateTable("lti_contexts")
			.set({ updated_at: now })
			.where("id", "=", cs101)
			.execute();
		const removal = await trx
			.selectFrom("lti_membership_removals")
			.select("user_id")
			.where("context_id", "=", cs101)
			.where("user_id", "=", sam)
			.executeTakeFirst();
		expect(removal).toBeUndefined();
		removing = remove(cs101, sam, cookie);
		// The removal runs as far as it can: to its end, or to a wait on this launch.
		await Promise.race([removing, someoneWaitsOnALock()]);
		await trx
			.insertInto("lti_memberships")
			.values({ context_id: cs101, user_id: sam, role: "student", last_launch_at: now })
			.onConflict((oc) =>
				oc
					.columns(["context_id", "user_id"])
					.doUpdateSet({ role: "student", last_launch_at: now }),
			)
			.execute();
	});
	expect((await removing)?.statusCode).toBe(200);
	expect(await memberIds(cs101)).not.toContain(sam);
	const removals = await world.db
		.selectFrom("lti_membership_removals")
		.select("user_id")
		.where("context_id", "=", cs101)
		.execute();
	expect(removals).toEqual([{ user_id: sam }]);
});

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

function postAs(url: string, cookie: string, origin = PUBLIC_URL) {
	return world.app.inject({ method: "POST", url, headers: { cookie, origin } });
}

async function closedAtOf(courseId: string) {
	return world.db
		.selectFrom("lti_contexts")
		.select(["closed_at", "closed_by"])
		.where("id", "=", courseId)
		.executeTakeFirstOrThrow();
}

async function auditRows(action: string) {
	return world.db
		.selectFrom("audit_events")
		.selectAll()
		.where("action", "=", action)
		.orderBy("id")
		.execute();
}

// SPEC.md 5.2: an instructor of the course closes and reopens it, both audited.
dbTest(
	"an instructor closes and reopens a course they teach, each once in the audit",
	async () => {
		const { ivy, tom, cs101 } = await seed();
		const closed = await postAs(`/courses/${cs101}/close`, await cookieFor(ivy));
		expect(closed.statusCode, closed.body).toBe(200);
		const body = CourseCloseResponse.parse(closed.json());
		expect(body.id).toBe(cs101);
		expect(body.closedAt).not.toBeNull();
		expect(await closedAtOf(cs101)).toMatchObject({ closed_by: ivy });

		// Closing a closed course answers the same and writes no second row.
		const again = await postAs(`/courses/${cs101}/close`, await cookieFor(tom));
		expect(again.statusCode).toBe(200);
		expect(again.json()).toEqual(body);
		const closes = await auditRows("course.closed");
		expect(closes).toHaveLength(1);
		expect(closes[0]).toMatchObject({
			actor: `user:${ivy}`,
			target: cs101,
			result: "ok",
		});

		// The course list and the Course page say it is closed.
		const listed = CoursesResponse.parse(
			(await get("/courses", await cookieFor(ivy))).json(),
		);
		expect(listed[0]?.closedAt).toBe(body.closedAt);
		const page = CourseMembersResponse.parse(
			(await get(`/courses/${cs101}/members`, await cookieFor(ivy))).json(),
		);
		expect(page.course.closedAt).toBe(body.closedAt);

		// A co-instructor reopens it.
		const reopened = await postAs(`/courses/${cs101}/reopen`, await cookieFor(tom));
		expect(reopened.statusCode).toBe(200);
		expect(reopened.json()).toEqual({ id: cs101, closedAt: null });
		expect(await closedAtOf(cs101)).toEqual({ closed_at: null, closed_by: null });
		expect(
			(await postAs(`/courses/${cs101}/reopen`, await cookieFor(tom))).statusCode,
		).toBe(200);
		const reopens = await auditRows("course.reopened");
		expect(reopens).toHaveLength(1);
		expect(reopens[0]).toMatchObject({ actor: `user:${tom}`, target: cs101 });
	},
);

dbTest(
	"closing and reopening are refused for a student, another course's instructor, an administrator and without CSRF",
	async () => {
		const { ivy, sam, lee, admin, cs101, cs240 } = await seed();
		for (const action of ["close", "reopen"]) {
			const cases: Array<[string, string, string, number]> = [
				["a student of the course", cs101, await cookieFor(sam), 404],
				["another course's instructor", cs101, await cookieFor(lee), 404],
				["a student elsewhere", cs240, await cookieFor(ivy), 404],
				["an administrator", cs101, await cookieFor(admin), 404],
				["an unknown course", crypto.randomUUID(), await cookieFor(ivy), 404],
				["a bad id", "not-a-uuid", await cookieFor(ivy), 404],
			];
			for (const [name, courseId, cookie, status] of cases) {
				const res = await postAs(`/courses/${courseId}/${action}`, cookie);
				expect(res.statusCode, `${action}: ${name}`).toBe(status);
			}
			const foreign = await postAs(
				`/courses/${cs101}/${action}`,
				await cookieFor(ivy),
				"https://evil.example",
			);
			expect(foreign.statusCode).toBe(403);
		}
		expect((await closedAtOf(cs101)).closed_at).toBeNull();
		expect(await auditRows("course.closed")).toEqual([]);
	},
);

function lift(courseId: string, userId: string, cookie: string, origin = PUBLIC_URL) {
	return postAs(`/courses/${courseId}/members/${userId}/lift`, cookie, origin);
}

async function removalsOf(courseId: string) {
	return world.db
		.selectFrom("lti_membership_removals")
		.selectAll()
		.where("context_id", "=", courseId)
		.execute();
}

// SPEC.md 5.2: a removal stays until an instructor or administrator lifts it.
dbTest(
	"removing marks the removal, the list shows it, and lifting deletes it",
	async () => {
		const { ivy, sam, tom, cs101 } = await seed();
		// Sam is on the LMS roster too, under the subject their account came from.
		const subject = await world.db
			.selectFrom("users")
			.select("oidc_subject")
			.where("id", "=", sam)
			.executeTakeFirstOrThrow();
		await world.db
			.insertInto("lti_roster_members")
			.values({
				context_id: cs101,
				subject: subject.oidc_subject,
				display_name: "Sam Student",
				role: "student",
			})
			.execute();

		expect((await remove(cs101, sam, await cookieFor(ivy))).statusCode).toBe(200);
		const marks = await removalsOf(cs101);
		expect(marks).toHaveLength(1);
		expect(marks[0]).toMatchObject({ user_id: sam, removed_by: ivy });

		const res = await get(`/courses/${cs101}/members`, await cookieFor(ivy));
		const members = CourseMembersResponse.parse(res.json()).members;
		// Removed, and not also a not-started roster row.
		expect(members.filter((m) => m.displayName === "Sam Student")).toEqual([
			{
				status: "removed",
				userId: sam,
				displayName: "Sam Student",
				role: "student",
				lastLaunchAt: null,
				workspaceState: null,
				removedAt: new Date(marks[0]?.removed_at ?? 0).toISOString(),
			},
		]);

		// A co-instructor lifts it, once in the audit; lifting again changes nothing.
		expect((await lift(cs101, sam, await cookieFor(tom))).statusCode).toBe(200);
		expect(await removalsOf(cs101)).toEqual([]);
		expect((await lift(cs101, sam, await cookieFor(tom))).statusCode).toBe(200);
		const lifted = await auditRows("course.removal_lifted");
		expect(lifted).toHaveLength(1);
		expect(lifted[0]).toMatchObject({
			actor: `user:${tom}`,
			target: sam,
			metadata: { contextId: cs101 },
		});
		const after = CourseMembersResponse.parse(
			(await get(`/courses/${cs101}/members`, await cookieFor(ivy))).json(),
		).members;
		expect(after.filter((m) => m.displayName === "Sam Student")).toMatchObject([
			{ status: "not_started", userId: null },
		]);
	},
);

dbTest(
	"lifting is refused for a student, another course's instructor, an administrator and without CSRF",
	async () => {
		const { ivy, sam, lee, admin, cs101 } = await seed();
		await remove(cs101, sam, await cookieFor(ivy));
		const cases: Array<[string, string, string, number]> = [
			["the removed student", cs101, await cookieFor(sam), 404],
			["another course's instructor", cs101, await cookieFor(lee), 404],
			["an administrator on the instructor route", cs101, await cookieFor(admin), 404],
			["an unknown course", crypto.randomUUID(), await cookieFor(ivy), 404],
		];
		for (const [name, courseId, cookie, status] of cases) {
			expect((await lift(courseId, sam, cookie)).statusCode, name).toBe(status);
		}
		expect((await lift(cs101, "not-a-uuid", await cookieFor(ivy))).statusCode).toBe(
			404,
		);
		expect(
			(await lift(cs101, sam, await cookieFor(ivy), "https://evil.example")).statusCode,
		).toBe(403);
		expect(await removalsOf(cs101)).toHaveLength(1);
		expect(await auditRows("course.removal_lifted")).toEqual([]);
	},
);

/**
 * Sam's SSO account, linked to Sam's course account, is removed from CS 101;
 * then the link is undone, which copies the removal to the course account.
 * Ada is removed separately.
 */
async function removeLinkedThenUnlink() {
	const world0 = await seed();
	const { ivy, sam, cs101 } = world0;
	const samSso = await insertTestUser(world.db, { display_name: "Samuel Student" });
	await world.db
		.transaction()
		.execute((trx) => linkAccounts(trx, { courseUserId: sam, userId: samSso }));
	const ada = await insertTestLtiUser(world.db, undefined, {
		display_name: "Ada Learner",
	});
	await insertTestLtiMembership(world.db, ada, { contextId: "cs101", title: "CS 101" });
	expect((await remove(cs101, samSso, await cookieFor(ivy))).statusCode).toBe(200);
	expect((await remove(cs101, ada, await cookieFor(ivy))).statusCode).toBe(200);
	const unlinked = await world.db
		.transaction()
		.execute((trx) => unlinkAccount(trx, { userId: samSso, courseUserId: sam }));
	expect(unlinked).not.toBeNull();
	expect((await removalsOf(cs101)).map((row) => row.user_id).sort()).toEqual(
		[sam, samSso, ada].sort(),
	);
	return { ...world0, samSso, ada };
}

// SPEC.md 5.2: a person removed under both accounts of an unlinked pair is listed and lifted once.
dbTest(
	"after an unlink the removed person is one entry, and one lift clears both accounts",
	async () => {
		const { ivy, tom, sam, samSso, ada, cs101 } = await removeLinkedThenUnlink();
		const res = await get(`/courses/${cs101}/members`, await cookieFor(ivy));
		const removed = CourseMembersResponse.parse(res.json()).members.filter(
			(m) => m.status === "removed",
		);
		expect(removed.map((m) => [m.userId, m.displayName]).sort()).toEqual(
			[
				[sam, "Sam Student"],
				[ada, "Ada Learner"],
			].sort(),
		);

		expect((await lift(cs101, sam, await cookieFor(tom))).statusCode).toBe(200);
		expect((await removalsOf(cs101)).map((row) => row.user_id)).toEqual([ada]);
		const lifted = await auditRows("course.removal_lifted");
		expect(lifted).toHaveLength(1);
		expect(lifted[0]).toMatchObject({
			actor: `user:${tom}`,
			target: sam,
			metadata: { contextId: cs101, alsoLifted: [samSso] },
		});
		const after = CourseMembersResponse.parse(
			(await get(`/courses/${cs101}/members`, await cookieFor(ivy))).json(),
		).members.filter((m) => m.status === "removed");
		expect(after.map((m) => m.userId)).toEqual([ada]);
	},
);

dbTest(
	"a grouped removal is hidden while either of its accounts is an active member",
	async () => {
		const { ivy, sam, ada, cs101 } = await removeLinkedThenUnlink();
		// Sam's course account launches again, so Sam is a member, not a removal.
		await insertTestLtiMembership(world.db, sam, {
			contextId: "cs101",
			title: "CS 101",
		});
		const members = CourseMembersResponse.parse(
			(await get(`/courses/${cs101}/members`, await cookieFor(ivy))).json(),
		).members;
		expect(members.filter((m) => m.status === "removed").map((m) => m.userId)).toEqual([
			ada,
		]);
		expect(members.filter((m) => m.userId === sam).map((m) => m.status)).toEqual([
			"active",
		]);
	},
);

dbTest(
	"an administrator sees the pair once and lifting either account's id clears both",
	async () => {
		const { admin, sam, samSso, ada, cs101 } = await removeLinkedThenUnlink();
		const cookie = await cookieFor(admin);
		const list = await get(`/admin/courses/${cs101}/removals`, cookie);
		expect(
			CourseRemovalsResponse.parse(list.json())
				.map((r) => r.userId)
				.sort(),
		).toEqual([sam, ada].sort());

		const res = await postAs(`/admin/courses/${cs101}/members/${samSso}/lift`, cookie);
		expect(res.statusCode).toBe(200);
		expect((await removalsOf(cs101)).map((row) => row.user_id)).toEqual([ada]);
		const lifted = await auditRows("course.removal_lifted");
		expect(lifted).toHaveLength(1);
		expect(lifted[0]).toMatchObject({
			target: samSso,
			metadata: { contextId: cs101, alsoLifted: [sam] },
		});
	},
);

dbTest(
	"an unrelated removal is lifted alone, with no other account named",
	async () => {
		const { ivy, sam, samSso, ada, cs101 } = await removeLinkedThenUnlink();
		expect((await lift(cs101, ada, await cookieFor(ivy))).statusCode).toBe(200);
		expect((await removalsOf(cs101)).map((row) => row.user_id).sort()).toEqual(
			[sam, samSso].sort(),
		);
		const lifted = await auditRows("course.removal_lifted");
		expect(lifted).toHaveLength(1);
		expect(lifted[0]?.metadata).toEqual({ contextId: cs101 });
	},
);
