import { hasTestDb, insertTestUser } from "@portikus/db/testing";
import { collectingLogger } from "@portikus/observability/testing";
import { expect, test, vi } from "vitest";
import { FakeControllerClient } from "./fake-controller.js";
import { createGuard } from "./guard.js";
import { useTestDb } from "./test-db.js";

/**
 * SPEC.md section 23.6: a failure in the network judgement is logged and does
 * not stop the rest of the tick, so the CPU allowance still reaches the instance.
 */
vi.mock("./network-guard.js", async (importOriginal) => ({
	...(await importOriginal<typeof import("./network-guard.js")>()),
	judgeNetwork: vi.fn(async () => {
		throw new Error("network judgement broke");
	}),
}));

const skip = !hasTestDb();
const tdb = useTestDb();

test.skipIf(skip)(
	"a network step that throws is logged and the CPU allowance is still written",
	async () => {
		await tdb.db
			.insertInto("settings")
			.values({ id: 1, shutdown_grace_seconds: 600 })
			.execute();
		const ws = await tdb.db
			.insertInto("workspaces")
			.values({
				label: "isolation",
				owner_user_id: await insertTestUser(tdb.db),
				incus_instance_name: "ws-isolation",
				state: "running",
				desired_state: "running",
				cpu_throttle: JSON.stringify({
					at: new Date().toISOString(),
					thresholdPercent: 80,
					windowMinutes: 30,
					sharePercent: 25,
					averagePercent: 100,
					allowance: "100ms/100ms",
				}),
			})
			.returning("id")
			.executeTakeFirstOrThrow();
		const controller = new FakeControllerClient();
		controller.usageResult = [
			{
				name: "ws-isolation",
				cpuUsageNs: 1,
				bootMarker: 1,
				cpuLimit: 4,
				memoryBytes: 1,
				memoryLimitBytes: 4,
				cpuAllowance: null,
				rxBytes: 1,
				txBytes: 1,
			},
		];
		const { logger, lines } = collectingLogger();

		await createGuard({ db: tdb.db, controller, logger })();

		expect(
			lines.some(
				(l) =>
					l.workspaceId === ws.id &&
					l.msg === "guard network check failed" &&
					l.error === "network judgement broke",
			),
		).toBe(true);
		expect(
			controller.calls.filter((c) => c.method === "setCpuAllowance").map((c) => c.args),
		).toEqual([["ws-isolation", "100ms/100ms"]]);
	},
);
