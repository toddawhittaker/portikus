/** The CPU limit the agent's percentages are measured against (SPEC.md section 19.4). */
import { dbTest, insertTestUser } from "@portikus/db/testing";
import { expect } from "vitest";
import { useApiWorld } from "../testing/test-support.js";
import { agentUsagePath } from "./usage-path.js";

const world = useApiWorld();

dbTest("the path names what the instance has, else the site's CPU limit", async () => {
	const { id } = await world.db
		.insertInto("workspaces")
		.values({
			label: "cpu",
			owner_user_id: await insertTestUser(world.db),
			state: "running",
			desired_state: "running",
		})
		.returning("id")
		.executeTakeFirstOrThrow();
	await world.db
		.insertInto("settings")
		.values({ id: 1, shutdown_grace_seconds: 600, workspace_cpu: 3 })
		.execute();
	expect(await agentUsagePath(world.db, id)).toBe("/usage?cpuLimit=3");

	await world.db
		.updateTable("workspaces")
		.set({ limits_applied: JSON.stringify({ cpu: 6 }) })
		.where("id", "=", id)
		.execute();
	expect(await agentUsagePath(world.db, id)).toBe("/usage?cpuLimit=6");
});
