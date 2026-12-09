import type { WorkspaceState } from "@portikus/contracts";
import type { Database } from "@portikus/db";
import {
	createTestDb,
	hasTestDb,
	insertTestUser,
	type TestDb,
} from "@portikus/db/testing";
import { collectingLogger } from "@portikus/observability/testing";
import type { Insertable, KyselyPlugin } from "kysely";
import { afterAll, beforeAll, beforeEach, expect, test } from "vitest";
import { ControllerClientError } from "./controller-client.js";
import { FakeControllerClient } from "./fake-controller.js";
import { createWorkspace, doStop, runOperation, startInstance } from "./lifecycle.js";
import type { ReconcileConfig } from "./reconcile.js";

// Each lifecycle transition writes its state change and its outcome audit row
// in one transaction, and an audit write that fails after a good controller
// call is not handled as a controller failure (SPEC.md §24.11).

const skip = !hasTestDb();
let tdb: TestDb;
const fake = new FakeControllerClient();
const { logger: log } = collectingLogger("info");

const cfg: ReconcileConfig = {
	PRESENCE_TTL_SECONDS: 60,
	SHUTDOWN_GRACE_SECONDS: 600,
	START_TIMEOUT_SECONDS: 60,
	STOP_TIMEOUT_SECONDS: 30,
	STATUS_REFRESH_SECONDS: 15,
	WORKSPACE_HOME_SIZE_GIB: 25,
	WORKSPACE_DOCKER_SIZE_GIB: 20,
	WORKSPACE_RECOVERY_SIZE_GIB: 3,
	PREVIEW_SUFFIX: "preview.portikus.example.edu",
};

beforeAll(async () => {
	if (skip) return;
	tdb = await createTestDb();
});

afterAll(async () => {
	if (skip) return;
	await tdb.close();
});

beforeEach(async () => {
	if (skip) return;
	await tdb.truncate();
	fake.calls = [];
	fake.createResult = {
		created: true,
		imageFingerprint: "abc123",
		quota: { homeGiB: 25, dockerGiB: 20 },
	};
	fake.startResult = { ipv4: "10.0.0.2" };
	fake.stopResult = { forced: false };
	fake.rebuildResult = { imageFingerprint: "rebuilt456" };
	fake.resetDockerResult = null;
});

/** Fails every audit insert, as a dropped connection would between the two writes. */
const failAudits: KyselyPlugin = {
	transformQuery: (args) => {
		const node = args.node as {
			kind: string;
			into?: { table?: { identifier?: { name?: string } } };
		};
		if (
			node.kind === "InsertQueryNode" &&
			node.into?.table?.identifier?.name === "audit_events"
		) {
			throw new Error("audit insert failed");
		}
		return args.node;
	},
	transformResult: async (args) => args.result,
};

let counter = 0;
async function insertWorkspace(
	overrides: Partial<Insertable<Database["workspaces"]>>,
): Promise<string> {
	const row = await tdb.db
		.insertInto("workspaces")
		.values({
			label: `ws-life-${++counter}`,
			owner_user_id: await insertTestUser(tdb.db),
			incus_instance_name: `ws-life-${counter}`,
			state: "stopped",
			desired_state: "stopped",
			...overrides,
		})
		.returning("id")
		.executeTakeFirstOrThrow();
	return row.id;
}

async function stateOf(id: string) {
	return tdb.db
		.selectFrom("workspaces")
		.select(["state", "error_code", "pending_operation"])
		.where("id", "=", id)
		.executeTakeFirstOrThrow();
}

async function auditActions(id: string): Promise<string[]> {
	const rows = await tdb.db
		.selectFrom("audit_events")
		.select("action")
		.where("target", "=", id)
		.orderBy("id")
		.execute();
	return rows.map((r) => r.action);
}

test.skipIf(skip)(
	"a provision whose audit row cannot be written leaves the row provisioning, not failed",
	async () => {
		const id = await insertWorkspace({
			state: "provisioning",
			desired_state: "running",
		});
		const ws = {
			id,
			incus_instance_name: `ws-life-${counter}`,
			error_code: null,
			quota_config: null,
		};

		await expect(
			createWorkspace(tdb.db.withPlugin(failAudits), fake, cfg, ws, []),
		).rejects.toThrow("audit insert failed");
		expect((await stateOf(id)).state).toBe("provisioning");
		expect(await auditActions(id)).toEqual([]);

		// The next sweep adopts the instance and records it once.
		fake.createResult = {
			...fake.createResult,
			created: false,
		} as typeof fake.createResult;
		await createWorkspace(tdb.db, fake, cfg, ws, []);
		expect((await stateOf(id)).state).toBe("stopped");
		expect(await auditActions(id)).toEqual(["workspace.provisioned"]);
	},
);

test.skipIf(skip)(
	"a failed provision whose audit row cannot be written stays provisioning",
	async () => {
		fake.createResult = new ControllerClientError("IMAGE_NOT_FOUND", "no image");
		const id = await insertWorkspace({
			state: "provisioning",
			desired_state: "running",
		});
		const ws = {
			id,
			incus_instance_name: `ws-life-${counter}`,
			error_code: null,
			quota_config: null,
		};

		await expect(
			createWorkspace(tdb.db.withPlugin(failAudits), fake, cfg, ws, []),
		).rejects.toThrow("audit insert failed");
		expect((await stateOf(id)).state).toBe("provisioning");
	},
);

const startTarget = (id: string) => ({
	id,
	incus_instance_name: `ws-life-${counter}`,
	label: `ws-life-${counter}`,
	quota_config: null,
});

test.skipIf(skip)(
	"an audit error after a good start is not recorded as a start failure",
	async () => {
		const id = await insertWorkspace({ state: "starting", desired_state: "running" });

		await expect(
			startInstance(
				tdb.db.withPlugin(failAudits),
				fake,
				cfg,
				startTarget(id),
				log,
				false,
			),
		).rejects.toThrow("audit insert failed");
		// The running state rolled back with its audit row; nothing says the
		// start failed, and the sweep resolves the starting row from Incus.
		const after = await stateOf(id);
		expect(after.state).toBe("starting");
		expect(after.error_code).toBeNull();
		expect(await auditActions(id)).toEqual([]);
	},
);

test.skipIf(skip)(
	"a good start writes running and its audit row together",
	async () => {
		const id = await insertWorkspace({ state: "starting", desired_state: "running" });
		await startInstance(tdb.db, fake, cfg, startTarget(id), log, false);
		expect((await stateOf(id)).state).toBe("running");
		expect(await auditActions(id)).toEqual(["workspace.start"]);
	},
);

test.skipIf(skip)(
	"a failed start whose audit row cannot be written leaves the row starting",
	async () => {
		fake.startResult = new ControllerClientError("TIMEOUT", "slow");
		const id = await insertWorkspace({ state: "starting", desired_state: "running" });

		await expect(
			startInstance(
				tdb.db.withPlugin(failAudits),
				fake,
				cfg,
				startTarget(id),
				log,
				false,
			),
		).rejects.toThrow("audit insert failed");
		expect((await stateOf(id)).state).toBe("starting");
	},
);

test.skipIf(skip)(
	"a stop whose audit row cannot be written stays stopping and is not called failed",
	async () => {
		fake.stopResult = { forced: true };
		const id = await insertWorkspace({ state: "stopping", desired_state: "stopped" });

		await expect(
			doStop(tdb.db.withPlugin(failAudits), fake, cfg, {
				id,
				incus_instance_name: `ws-life-${counter}`,
			}),
		).rejects.toThrow("audit insert failed");
		const after = await stateOf(id);
		expect(after.state).toBe("stopping");
		expect(after.error_code).toBeNull();
		expect(await auditActions(id)).toEqual([]);
	},
);

test.skipIf(skip)(
	"a failed stop whose audit row cannot be written stays stopping",
	async () => {
		fake.stopResult = new ControllerClientError("TIMEOUT", "slow");
		const id = await insertWorkspace({ state: "stopping", desired_state: "stopped" });

		await expect(
			doStop(tdb.db.withPlugin(failAudits), fake, cfg, {
				id,
				incus_instance_name: `ws-life-${counter}`,
			}),
		).rejects.toThrow("audit insert failed");
		expect((await stateOf(id)).state).toBe("stopping");
	},
);

async function insertPending(
	state: WorkspaceState,
	op: "rebuild-reset-docker" | "reset-docker",
) {
	const by = await insertTestUser(tdb.db);
	const id = await insertWorkspace({
		state,
		pending_operation: op,
		pending_operation_at: new Date().toISOString(),
		pending_operation_by: by,
	});
	return {
		id,
		incus_instance_name: `ws-life-${counter}`,
		state,
		pending_operation: op,
		pending_operation_by: by,
		dockerGiB: 20,
	};
}

test.skipIf(skip)(
	"a rebuild and Docker reset whose audit row cannot be written keeps its pending operation",
	async () => {
		const ws = await insertPending("stopped", "rebuild-reset-docker");

		await expect(runOperation(tdb.db.withPlugin(failAudits), fake, ws)).rejects.toThrow(
			"audit insert failed",
		);
		// Neither cleared nor marked failed: the next sweep runs it again and
		// records one outcome.
		const after = await stateOf(ws.id);
		expect(after.state).toBe("stopped");
		expect(after.pending_operation).toBe("rebuild-reset-docker");
		expect(await auditActions(ws.id)).toEqual([]);

		await runOperation(tdb.db, fake, ws);
		const done = await stateOf(ws.id);
		expect(done.pending_operation).toBeNull();
		expect(await auditActions(ws.id)).toEqual(["workspace.rebuilt"]);
	},
);

test.skipIf(skip)(
	"a failed Docker reset whose audit row cannot be written keeps its pending operation",
	async () => {
		fake.resetDockerResult = new ControllerClientError("OPERATION_FAILED", "broken");
		const ws = await insertPending("error", "reset-docker");

		await expect(runOperation(tdb.db.withPlugin(failAudits), fake, ws)).rejects.toThrow(
			"audit insert failed",
		);
		expect((await stateOf(ws.id)).pending_operation).toBe("reset-docker");
	},
);
