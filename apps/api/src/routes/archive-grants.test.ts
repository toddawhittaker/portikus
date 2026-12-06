import { csrfHeaders } from "@portikus/auth/testing";
import { createDb } from "@portikus/db";
import { dbTest } from "@portikus/db/testing";
import type { LightMyRequestResponse } from "fastify";
import { sql } from "kysely";
import { beforeEach, expect } from "vitest";
import {
	buildMatrixWorld,
	MATRIX_MOCK_USERS,
	type MatrixWorld,
	PUBLIC_URL,
	useApiWorld,
} from "../testing/test-support.js";

/**
 * Archive and a grant start (share or live help) serialise on the project
 * row, whichever reaches it first, so no open grant survives an archive to
 * come back on unarchive (SPEC.md §5.2, §7.4, §24.11).
 */

const AGENT_TOKEN = "archive-grants-agent-token";

let world: MatrixWorld;
let helperId: string;

const apiWorld = useApiWorld({ agent: AGENT_TOKEN, users: MATRIX_MOCK_USERS });

beforeEach(async () => {
	world = await buildMatrixWorld(apiWorld.app, apiWorld.db, AGENT_TOKEN);
	helperId = (
		await apiWorld.db
			.selectFrom("users")
			.select("id")
			.where("oidc_subject", "=", "ivy")
			.executeTakeFirstOrThrow()
	).id;
});

function post(url: string, payload?: object) {
	return apiWorld.app.inject({
		method: "POST",
		url,
		headers: csrfHeaders(world.a.jar, PUBLIC_URL),
		...(payload === undefined ? {} : { payload }),
	});
}

const projectUrl = () =>
	`/workspaces/${world.a.workspaceId}/projects/${world.a.projectId}`;

function setState(state: "active" | "archived") {
	return apiWorld.app.inject({
		method: "PATCH",
		url: projectUrl(),
		headers: csrfHeaders(world.a.jar, PUBLIC_URL),
		payload: { state },
	});
}

const GRANTS = {
	share: () => post(`${projectUrl()}/share`),
	"live help": () =>
		post(`${projectUrl()}/live-help`, {
			helperUserId: helperId,
			courseId: world.courseId,
		}),
};

/** Open grants of either kind on A's project. */
async function openGrants(): Promise<number> {
	const shares = await apiWorld.db
		.selectFrom("project_shares")
		.select("id")
		.where("project_id", "=", world.a.projectId)
		.where("ended_at", "is", null)
		.execute();
	const help = await apiWorld.db
		.selectFrom("live_help_sessions")
		.select("id")
		.where("project_id", "=", world.a.projectId)
		.where("ended_at", "is", null)
		.execute();
	return shares.length + help.length;
}

/** Requests of this database waiting on a lock. */
async function waiting(): Promise<number> {
	const { rows } = await sql<{ n: number }>`
		select count(*)::int as n from pg_stat_activity
		where datname = current_database() and wait_event_type = 'Lock'`.execute(
		apiWorld.db,
	);
	return rows[0]?.n ?? 0;
}

/**
 * Hold A's project row locked on a connection of its own, start `first`, let
 * it queue on the row, then `second`, and release: the two reach the row in
 * that order.
 */
async function inOrder(
	first: () => Promise<LightMyRequestResponse>,
	second: () => Promise<LightMyRequestResponse>,
): Promise<[LightMyRequestResponse, LightMyRequestResponse]> {
	let release = (): void => {};
	const held = new Promise<void>((resolve) => {
		release = resolve;
	});
	let locked = (): void => {};
	const lockTaken = new Promise<void>((resolve) => {
		locked = resolve;
	});
	const own = createDb(process.env.TEST_DATABASE_URL ?? "", 1);
	const holder = own.transaction().execute(async (trx) => {
		await sql`select id from projects where id = ${world.a.projectId} for no key update`.execute(
			trx,
		);
		locked();
		await held;
	});
	try {
		await lockTaken;
		const one = first();
		await expect.poll(waiting).toBe(1);
		const two = second();
		await expect.poll(waiting).toBe(2);
		release();
		await holder;
		return [await one, await two];
	} finally {
		release();
		await own.destroy();
	}
}

for (const [kind, start] of Object.entries(GRANTS)) {
	dbTest(`archive first, then a ${kind} start: the start is refused`, async () => {
		const [archived, started] = await inOrder(() => setState("archived"), start);
		expect(archived.statusCode).toBe(200);
		expect(started.statusCode, started.body).toBe(400);
		expect(await openGrants()).toBe(0);
		expect((await setState("active")).statusCode).toBe(200);
		expect(await openGrants()).toBe(0);
	});

	dbTest(`a ${kind} start first, then archive: the archive ends it`, async () => {
		const [started, archived] = await inOrder(start, () => setState("archived"));
		expect(started.statusCode, started.body).toBe(200);
		expect(archived.statusCode).toBe(200);
		expect(await openGrants()).toBe(0);
		expect((await setState("active")).statusCode).toBe(200);
		expect(await openGrants()).toBe(0);
	});
}
