import type { AddressInfo } from "node:net";
import { type CookieJar, csrfHeaders } from "@portikus/auth/testing";
import {
	CloseCode,
	CourseSharesResponse,
	LiveHelpStatus,
	ProjectShareStatus,
} from "@portikus/contracts";
import { createDb, type Database } from "@portikus/db";
import { dbDescribe, insertTestLtiMembership } from "@portikus/db/testing";
import { type Kysely, sql } from "kysely";
import { beforeEach, expect, test } from "vitest";
import WebSocket from "ws";
import {
	buildMatrixWorld,
	MATRIX_MOCK_USERS,
	type MatrixWorld,
	PUBLIC_URL,
	useApiWorld,
} from "../testing/test-support.js";

/**
 * Closing a course (SPEC.md section 5.2): live help in it ends, and neither a
 * share nor live help can start in it, even one already in flight when the
 * close commits. In the matrix world the instructor teaches the course A
 * belongs to.
 */

const AGENT_TOKEN = "course-close-agent-token";
const ORIGIN = new URL(PUBLIC_URL).origin;

let world: MatrixWorld;
let helperId: string;
/** A second, open course of A's, so closing the first leaves A out of the post-course view. */
let openCourseId: string;

const apiWorld = useApiWorld({ agent: AGENT_TOKEN, users: MATRIX_MOCK_USERS });

beforeEach(async () => {
	await apiWorld.app.listen({ port: 0, host: "127.0.0.1" });
	world = await buildMatrixWorld(apiWorld.app, apiWorld.db, AGENT_TOKEN);
	helperId = (
		await apiWorld.db
			.selectFrom("users")
			.select("id")
			.where("oidc_subject", "=", "ivy")
			.executeTakeFirstOrThrow()
	).id;
	openCourseId = await insertTestLtiMembership(apiWorld.db, world.a.userId, {
		contextId: "still-open",
	});
});

function post(jar: CookieJar, url: string, payload?: object) {
	return apiWorld.app.inject({
		method: "POST",
		url,
		headers: csrfHeaders(jar, PUBLIC_URL),
		...(payload === undefined ? {} : { payload }),
	});
}

const projectUrl = () =>
	`/workspaces/${world.a.workspaceId}/projects/${world.a.projectId}`;
const startHelp = () =>
	post(world.a.jar, `${projectUrl()}/live-help`, {
		helperUserId: helperId,
		courseId: world.courseId,
	});
const startShare = () =>
	post(world.a.jar, `${projectUrl()}/share`, { courseId: world.courseId });
const closeCourse = () => post(world.instructor, `/courses/${world.courseId}/close`);

async function helpStatus(): Promise<LiveHelpStatus> {
	const res = await apiWorld.app.inject({
		url: `/workspaces/${world.a.workspaceId}/live-help?audience=1`,
		headers: { cookie: world.a.jar.cookieHeader() },
	});
	return LiveHelpStatus.parse(res.json());
}

async function sessionRows() {
	return apiWorld.db
		.selectFrom("live_help_sessions")
		.select(["id", "ended_at", "end_reason"])
		.execute();
}

/** A helper socket on A's terminal; resolves once the server has piped it. */
async function attach(sid: string) {
	await apiWorld.db
		.insertInto("workspace_connections")
		.values({ workspace_id: world.a.workspaceId })
		.execute();
	const { port } = apiWorld.app.server.address() as AddressInfo;
	const socket = new WebSocket(
		`ws://127.0.0.1:${port}/courses/${world.courseId}/live-help/${sid}/terminals/${world.a.terminalId}/ws?cols=100&rows=30`,
		{ headers: { cookie: world.instructor.cookieHeader(), origin: ORIGIN } },
	);
	const frames: string[] = [];
	socket.on("message", (data) => frames.push(data.toString()));
	const closed = new Promise<number>((resolve) => socket.once("close", resolve));
	await new Promise<void>((resolve, reject) => {
		socket.once("open", () => resolve());
		socket.once("unexpected-response", (_r, response) =>
			reject(new Error(`upgrade answered ${response.statusCode}`)),
		);
	});
	await expect.poll(() => frames.some((one) => one.includes('"size"'))).toBe(true);
	return { closed };
}

/**
 * Run `hold` in a transaction on a connection of its own and keep it open
 * until `commit` is called, so a request can be sent while it holds its locks.
 */
async function holdOpen(
	hold: (trx: Kysely<Database>) => Promise<void>,
): Promise<{ commit: () => Promise<void> }> {
	const own = createDb(process.env.TEST_DATABASE_URL ?? "", 1);
	let release = (): void => {};
	const released = new Promise<void>((resolve) => {
		release = resolve;
	});
	let ready = (): void => {};
	const held = new Promise<void>((resolve) => {
		ready = resolve;
	});
	const done = own.transaction().execute(async (trx) => {
		await hold(trx);
		ready();
		await released;
	});
	await held;
	return {
		commit: async () => {
			release();
			await done;
			await own.destroy();
		},
	};
}

/** True once some statement in this database waits on a row or table lock. */
async function someoneWaits(): Promise<boolean> {
	const { rows } = await sql<{ waiting: number }>`
		select count(*)::int as waiting from pg_stat_activity
		where datname = current_database() and wait_event_type = 'Lock'
	`.execute(apiWorld.db);
	return (rows[0]?.waiting ?? 0) > 0;
}

dbDescribe("closing a course", () => {
	test("ends its open live help, closes the helper's socket, and says why", async () => {
		const started = await startHelp();
		expect(started.statusCode, started.body).toBe(200);
		const sid = LiveHelpStatus.parse(started.json()).session?.id ?? "";
		const helper = await attach(sid);

		const res = await closeCourse();
		expect(res.statusCode, res.body).toBe(200);
		expect(await helper.closed).toBe(CloseCode.LIVE_HELP_ENDED);
		const ended = await apiWorld.db
			.selectFrom("audit_events")
			.selectAll()
			.where("action", "=", "project.live_help_ended")
			.execute();
		expect(ended).toHaveLength(1);
		expect(ended[0]).toMatchObject({ actor: `user:${helperId}` });
		expect(ended[0]?.metadata).toMatchObject({
			sessionId: sid,
			reason: "course_closed",
		});
		const status = await helpStatus();
		expect(status.session).toBeNull();
		expect(status.lastEnded?.reason).toBe("course_closed");
	});

	test("refuses a later live help start and leaves the course out of the audience", async () => {
		expect((await helpStatus()).audience.map((one) => one.courseId).sort()).toEqual(
			[world.courseId, openCourseId].sort(),
		);
		expect((await closeCourse()).statusCode).toBe(200);
		const res = await startHelp();
		expect(res.statusCode).toBe(409);
		expect(res.json().message).toBe("That course is closed.");
		expect(await sessionRows()).toEqual([]);
		expect((await helpStatus()).audience.map((one) => one.courseId)).toEqual([
			openCourseId,
		]);
		// Reopening lets it start again.
		expect(
			(await post(world.instructor, `/courses/${world.courseId}/reopen`)).statusCode,
		).toBe(200);
		expect((await startHelp()).statusCode).toBe(200);
	});

	test("keeps an existing share readable by the instructor, and refuses a new one", async () => {
		expect((await startShare()).statusCode).toBe(200);
		expect((await closeCourse()).statusCode).toBe(200);
		const listed = await apiWorld.app.inject({
			url: `/courses/${world.courseId}/shares`,
			headers: { cookie: world.instructor.cookieHeader() },
		});
		expect(listed.statusCode).toBe(200);
		expect(
			CourseSharesResponse.parse(listed.json()).shares.map((one) => one.projectId),
		).toEqual([world.a.projectId]);
		// The share is open for the same course, but the course takes no start.
		await post(world.a.jar, `${projectUrl()}/share/stop`);
		expect((await startShare()).statusCode).toBe(409);
		const status = await apiWorld.app.inject({
			url: `${projectUrl()}/share`,
			headers: { cookie: world.a.jar.cookieHeader() },
		});
		expect(
			ProjectShareStatus.parse(status.json()).audience.map((one) => one.courseId),
		).toEqual([openCourseId]);
	});
});

dbDescribe("a close that commits while a start is in flight", () => {
	/** Close the course in a transaction that waits for `commit`. */
	function closeHeldOpen() {
		return holdOpen(async (trx) => {
			await trx
				.updateTable("lti_contexts")
				.set({ closed_at: sql<string>`now()` })
				.where("id", "=", world.courseId)
				.execute();
		});
	}

	test("a live help start waits for it and is refused", async () => {
		const close = await closeHeldOpen();
		const pending = startHelp();
		await expect.poll(someoneWaits).toBe(true);
		await close.commit();
		const res = await pending;
		expect(res.statusCode, res.body).toBe(409);
		expect(await sessionRows()).toEqual([]);
	});

	test("a share start waits for it and is refused", async () => {
		const close = await closeHeldOpen();
		const pending = startShare();
		await expect.poll(someoneWaits).toBe(true);
		await close.commit();
		const res = await pending;
		expect(res.statusCode, res.body).toBe(409);
		const shares = await apiWorld.db
			.selectFrom("project_shares")
			.select("id")
			.where("ended_at", "is", null)
			.execute();
		expect(shares).toEqual([]);
	});

	test("a start that holds the course first is ended by the close that waited for it", async () => {
		// What a live help start holds just before it commits.
		const start = await holdOpen(async (trx) => {
			await trx
				.selectFrom("lti_contexts")
				.select("id")
				.where("id", "=", world.courseId)
				.forShare()
				.execute();
			await trx
				.insertInto("live_help_sessions")
				.values({
					workspace_id: world.a.workspaceId,
					project_id: world.a.projectId,
					helper_user_id: helperId,
					course_id: world.courseId,
					ends_at: sql<string>`now() + interval '1 hour'`,
				})
				.execute();
		});
		const pending = closeCourse();
		await expect.poll(someoneWaits).toBe(true);
		await start.commit();
		expect((await pending).statusCode).toBe(200);
		const rows = await sessionRows();
		expect(rows).toHaveLength(1);
		expect(rows[0]?.end_reason).toBe("course_closed");
		expect(rows[0]?.ended_at).not.toBeNull();
	});
});
