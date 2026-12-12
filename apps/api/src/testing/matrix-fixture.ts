import { snapshotRows, type TestDb } from "@portikus/db/testing";
import type { FastifyInstance } from "fastify";
import { vi } from "vitest";
import { rememberedSessionIdsForTests } from "../sessions/rotate.js";
import { everyTimeProofKeysForTests } from "../sessions/step-up.js";
import {
	currentOperation,
	forgetFinishedOperationForTests,
	heldLongOperationIdsForTests,
} from "../workspaces/long-operation.js";
import type { FakeAgent } from "./fake-agent/index.js";
import { buildTestServer, type MatrixWorld } from "./test-support.js";

export type WithWorld<T> = (
	run: (app: FastifyInstance, world: T, agent: FakeAgent) => Promise<void>,
	options?: { listen?: boolean },
) => Promise<void>;

/**
 * Drive the real sign-ins and workspace creation once. The cases only read
 * the returned ids and cookie jars, so every case reuses the same session
 * and workspace IDs.
 *
 * Fresh for every case: the database rows (restored from a snapshot), the
 * fake agent and the API instance, with its rate counters and caches.
 *
 * Not fresh: module-level maps in this process. A restore cannot clear
 * them, so after each case this checks that they hold nothing for a shared
 * session or workspace and fails the case if they do: step-up proofs,
 * replaced session IDs, a held long-operation slot and a running project
 * operation. The one exception is a finished operation's record, which the
 * API keeps for five minutes by design; the fixture forgets it so the next
 * case does not read it. A new map keyed by these IDs needs a reader here.
 *
 * Calls must stay serial because the file owns one database.
 */
export async function prepareMatrix<T extends MatrixWorld>(
	testDb: TestDb,
	issuer: string,
	seedAgent: FakeAgent,
	seed: (app: FastifyInstance) => Promise<T>,
	backupKeySocket?: string,
): Promise<WithWorld<T>> {
	// A new handle over the same pool also isolates per-handle activity caches.
	const build = (agent: FakeAgent) =>
		buildTestServer(testDb.db.withoutPlugins(), issuer, {
			AGENT_PORT: agent.port,
			...(backupKeySocket ? { BACKUP_KEY_SOCKET: backupKeySocket } : {}),
		});
	await testDb.truncate();
	const setup = build(seedAgent);
	let world: T;
	try {
		await setup.ready();
		world = await seed(setup);
	} finally {
		await setup.close();
	}
	const shared = await sharedIds(testDb);
	const restore = await snapshotRows(testDb.db);
	return async (run, options) => {
		await restore();
		const agent = await seedAgent.forkMatrixAgent();
		try {
			const app = build(agent);
			try {
				if (options?.listen) await app.listen({ port: 0, host: "127.0.0.1" });
				else await app.ready();
				await run(app, world, agent);
				// A 202 can leave a copy or restore writing in the background.
				// Let it finish against this agent and these rows before resetting.
				for (const { workspaceId } of [world.a, world.b]) {
					if (currentOperation(workspaceId)?.state === "running") {
						await vi.waitUntil(
							() => currentOperation(workspaceId)?.state !== "running",
						);
					}
				}
			} finally {
				await app.close();
			}
			for (const id of shared.workspaces) forgetFinishedOperationForTests(id);
			expectNoLeftovers(shared);
		} finally {
			await agent.close();
		}
	};
}

interface SharedIds {
	sessions: Set<string>;
	workspaces: Set<string>;
}

/** The IDs every case reuses, read from the seeded rows. */
async function sharedIds(testDb: TestDb): Promise<SharedIds> {
	const sessions = await testDb.db.selectFrom("sessions").select("id").execute();
	const workspaces = await testDb.db.selectFrom("workspaces").select("id").execute();
	return {
		sessions: new Set(sessions.map((row) => row.id)),
		workspaces: new Set(workspaces.map((row) => row.id)),
	};
}

/**
 * Fail when a case left in-process state for a shared session or workspace,
 * which the next case would inherit although its database rows are restored.
 */
function expectNoLeftovers(shared: SharedIds): void {
	const leftovers = [
		...everyTimeProofKeysForTests()
			.filter((key) => [...shared.sessions].some((id) => key.startsWith(`${id}:`)))
			.map((key) => `step-up proof ${key}`),
		...rememberedSessionIdsForTests()
			.filter((id) => shared.sessions.has(id))
			.map((id) => `replaced session ${id}`),
		...heldLongOperationIdsForTests()
			.filter((id) => shared.workspaces.has(id))
			.map((id) => `long-operation slot of workspace ${id}`),
		...[...shared.workspaces]
			.filter((id) => currentOperation(id) !== null)
			.map((id) => `running operation of workspace ${id}`),
	];
	if (leftovers.length > 0) {
		throw new Error(
			`A case left in-process state that the next case would inherit: ${leftovers.join(", ")}`,
		);
	}
}
