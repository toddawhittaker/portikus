import { snapshotRows, type TestDb } from "@portikus/db/testing";
import type { FastifyInstance } from "fastify";
import { vi } from "vitest";
import { currentOperation } from "../workspaces/long-operation.js";
import type { FakeAgent } from "./fake-agent/index.js";
import { buildTestServer, type MatrixWorld } from "./test-support.js";

export type WithWorld<T> = (
	run: (app: FastifyInstance, world: T, agent: FakeAgent) => Promise<void>,
	options?: { listen?: boolean },
) => Promise<void>;

/**
 * Drive the real sign-ins and workspace creation once. The cases only read
 * the returned ids and cookie jars. Each caller gets the original database
 * rows, a separate agent and a fresh API (including its rate counters).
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
		} finally {
			await agent.close();
		}
	};
}
