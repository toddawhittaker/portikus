import { dbTest, insertTestUser } from "@portikus/db/testing";
import { beforeEach, expect } from "vitest";
import { useApiWorld } from "../testing/test-support.js";
import { holdLongOperation, releaseLongOperation } from "./long-operation.js";
import { requestPendingOperation } from "./pending-operation.js";

const world = useApiWorld({ mock: false, server: false });
let userId: string;
let workspaceId: string;

beforeEach(async () => {
	userId = await insertTestUser(world.db);
	const row = await world.db
		.insertInto("workspaces")
		.values({
			label: "pending-op",
			owner_user_id: userId,
			state: "running",
			desired_state: "running",
		})
		.returning("id")
		.executeTakeFirstOrThrow();
	workspaceId = row.id;
});

function rebuild(args?: Record<string, unknown>) {
	return requestPendingOperation(world.db, {
		workspaceId,
		userId,
		operation: "rebuild",
		args,
		action: "workspace.rebuild_requested",
		metadata: { resetDocker: false },
	});
}

async function audits() {
	return world.db
		.selectFrom("audit_events")
		.select(["actor", "target", "action", "result", "metadata"])
		.where("target", "=", workspaceId)
		.execute();
}

dbTest("records the operation and its audit row (SPEC.md §17.2)", async () => {
	expect(await rebuild({ restoreRequestId: "r1" })).toBe("ok");
	const row = await world.db
		.selectFrom("workspaces")
		.select(["pending_operation", "pending_operation_args", "pending_operation_by"])
		.where("id", "=", workspaceId)
		.executeTakeFirstOrThrow();
	expect(row).toMatchObject({
		pending_operation: "rebuild",
		pending_operation_args: { restoreRequestId: "r1" },
		pending_operation_by: userId,
	});
	expect(await audits()).toEqual([
		{
			actor: `user:${userId}`,
			target: workspaceId,
			action: "workspace.rebuild_requested",
			result: "ok",
			metadata: { resetDocker: false },
		},
	]);
	// The slot is given back once the row is written.
	expect(holdLongOperation(workspaceId)).toBe(true);
	releaseLongOperation(workspaceId);
});

dbTest("a second request while one waits is pending and not audited", async () => {
	expect(await rebuild()).toBe("ok");
	expect(await rebuild()).toBe("pending");
	expect(await audits()).toHaveLength(1);
});

dbTest("a running restore or copy makes it busy and writes nothing", async () => {
	holdLongOperation(workspaceId);
	try {
		expect(await rebuild()).toBe("busy");
	} finally {
		releaseLongOperation(workspaceId);
	}
	const row = await world.db
		.selectFrom("workspaces")
		.select("pending_operation")
		.where("id", "=", workspaceId)
		.executeTakeFirstOrThrow();
	expect(row.pending_operation).toBeNull();
	expect(await audits()).toEqual([]);
});
