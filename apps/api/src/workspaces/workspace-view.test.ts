import type { ApiConfig } from "@portikus/config";
import {
	createTestDb,
	dbTest,
	insertTestUser,
	type TestDb,
} from "@portikus/db/testing";
import { afterAll, beforeAll, beforeEach, expect, vi } from "vitest";
import {
	countActive,
	countActiveByWorkspace,
	loadWorkspaceSettings,
	toWorkspace,
	workspaceView,
	workspaceViews,
} from "./workspace-view.js";

let tdb: TestDb;

// The views read only the quota sizes and the presence TTL from the config.
const config = {
	WORKSPACE_HOME_SIZE_GIB: 25,
	WORKSPACE_DOCKER_SIZE_GIB: 20,
	WORKSPACE_RECOVERY_SIZE_GIB: 10,
	PRESENCE_TTL_SECONDS: 60,
} as ApiConfig;

const at = "2026-09-26T10:00:00.000Z";
const throttle = {
	at,
	averagePercent: 97.5,
	thresholdPercent: 80,
	windowMinutes: 30,
	sharePercent: 25,
	allowance: "100ms/100ms",
};
const flag = { at, averagePercent: 93.2, thresholdPercent: 90, windowMinutes: 30 };

beforeAll(async () => {
	tdb = await createTestDb();
});

afterAll(async () => {
	await tdb.close();
});

beforeEach(async () => {
	await tdb.truncate();
	await tdb.db
		.insertInto("settings")
		.values({ id: 1, shutdown_grace_seconds: 600 })
		.execute();
});

async function workspaceRow(values: Record<string, unknown>) {
	const row = await tdb.db
		.insertInto("workspaces")
		.values({
			label: `ws-view-${Math.random().toString(16).slice(2, 10)}`,
			owner_user_id: await insertTestUser(tdb.db),
			state: "running",
			desired_state: "running",
			...values,
		})
		.returningAll()
		.executeTakeFirstOrThrow();
	return row;
}

dbTest(
	"a throttle shows when it lifts, never the average or the allowance",
	async () => {
		const row = await workspaceRow({ cpu_throttle: JSON.stringify(throttle) });
		const view = await toWorkspace(row, 0, config, await loadWorkspaceSettings(tdb.db));
		expect(view.cpuThrottle).toEqual({
			at,
			thresholdPercent: 80,
			windowMinutes: 30,
			sharePercent: 25,
			idleLiftMinutes: 5,
			idleLiftPercent: 10,
		});
	},
);

dbTest("the lift facts follow the settings, and are null when off", async () => {
	const row = await workspaceRow({ cpu_throttle: JSON.stringify(throttle) });
	await tdb.db
		.updateTable("settings")
		.set({ cpu_idle_lift_minutes: 12, cpu_idle_lift_percent: 3 })
		.execute();
	expect(
		(await toWorkspace(row, 0, config, await loadWorkspaceSettings(tdb.db)))
			.cpuThrottle,
	).toMatchObject({
		idleLiftMinutes: 12,
		idleLiftPercent: 3,
	});
	await tdb.db.updateTable("settings").set({ cpu_idle_lift_percent: 0 }).execute();
	expect(
		(await toWorkspace(row, 0, config, await loadWorkspaceSettings(tdb.db)))
			.cpuThrottle,
	).toMatchObject({
		idleLiftMinutes: null,
		idleLiftPercent: null,
	});
});

dbTest("a small share lowers the quiet percent to half of it", async () => {
	const row = await workspaceRow({
		cpu_throttle: JSON.stringify({ ...throttle, sharePercent: 5 }),
	});
	expect(
		(await toWorkspace(row, 0, config, await loadWorkspaceSettings(tdb.db)))
			.cpuThrottle,
	).toMatchObject({
		idleLiftPercent: 2,
	});
});

dbTest(
	"a held throttle tells the owner why a restart keeps it (SPEC.md §19.4)",
	async () => {
		const row = await workspaceRow({
			cpu_throttle: JSON.stringify({ ...throttle, held: { count: 3, hours: 24 } }),
		});
		const view = await toWorkspace(row, 0, config, await loadWorkspaceSettings(tdb.db));
		expect(view.cpuThrottle?.held).toEqual({ count: 3, hours: 24 });
		expect(view.cpuThrottle).not.toHaveProperty("allowance");
	},
);

dbTest("the memory flag reaches the owner's view", async () => {
	const row = await workspaceRow({ memory_flag: JSON.stringify(flag) });
	const view = await toWorkspace(row, 0, config, await loadWorkspaceSettings(tdb.db));
	expect(view.memoryFlag).toEqual(flag);
	expect(view.cpuThrottle).toBeNull();
});

dbTest("with neither set, both are null", async () => {
	const row = await workspaceRow({});
	const view = await toWorkspace(row, 0, config, await loadWorkspaceSettings(tdb.db));
	expect(view.cpuThrottle).toBeNull();
	expect(view.memoryFlag).toBeNull();
});

dbTest(
	"the list view counts each workspace's live connections, as the single view does (SPEC.md §6.4)",
	async () => {
		const busy = await workspaceRow({});
		const idle = await workspaceRow({});
		const stale = new Date(Date.now() - 10 * 60 * 1000).toISOString();
		await tdb.db
			.insertInto("workspace_connections")
			.values([
				{ workspace_id: busy.id },
				{ workspace_id: busy.id },
				{ workspace_id: busy.id, last_seen_at: stale },
				{ workspace_id: idle.id, last_seen_at: stale },
			])
			.execute();
		const views = await workspaceViews(tdb.db, config, [busy, idle]);
		expect(views.map((view) => view.activeConnections)).toEqual([2, 0]);
		expect(views).toEqual([
			await workspaceView(tdb.db, config, busy),
			await workspaceView(tdb.db, config, idle),
		]);
	},
);

dbTest(
	"state is verified only while the controller answered within two minutes (SPEC.md §18.3)",
	async () => {
		const row = await workspaceRow({});
		const now = new Date("2026-10-02T12:00:00.000Z");
		const verifiedAt = async (checked: Date | null) => {
			await tdb.db
				.updateTable("settings")
				.set({ controller_checked_at: checked?.toISOString() ?? null })
				.where("id", "=", 1)
				.execute();
			return toWorkspace(row, 0, config, await loadWorkspaceSettings(tdb.db), now)
				.stateVerified;
		};
		expect(await verifiedAt(new Date(now.getTime() - 119_000))).toBe(true);
		expect(await verifiedAt(new Date(now.getTime() - 121_000))).toBe(false);
		expect(await verifiedAt(null)).toBe(false);
		// A check in the future means the clock was stepped back.
		expect(await verifiedAt(new Date(now.getTime() + 1_000))).toBe(false);
		expect(await verifiedAt(now)).toBe(true);
		expect(toWorkspace(row, 0, config, undefined, now).stateVerified).toBe(false);
	},
);

// SPEC.md 19.4: the student's Monitor and the admin list show the caps in effect each way.
dbTest(
	"the network caps are the override, else the site's, lowered by a throttle",
	async () => {
		const plain = await workspaceRow({});
		const capped = await workspaceRow({
			limits_config: JSON.stringify({ networkDownMbit: 20 }),
		});
		const networkThrottle = {
			at,
			windowMinutes: 15,
			up: { averageMbit: 8, thresholdMbit: 5, rateMbit: 2 },
			down: null,
		};
		const throttled = await workspaceRow({
			network_throttle: JSON.stringify(networkThrottle),
		});
		const views = await workspaceViews(tdb.db, config, [plain, capped, throttled]);
		expect(
			views.map((v) => [v.networkUpMbit, v.networkDownMbit, v.networkThrottle]),
		).toEqual([
			[10, 200, null],
			[10, 20, null],
			[2, 200, networkThrottle],
		]);

		await tdb.db
			.updateTable("settings")
			.set({ workspace_network_up_mbit: 25 })
			.execute();
		expect((await workspaceView(tdb.db, config, plain)).networkUpMbit).toBe(25);

		// Before the settings row exists nothing is known.
		const view = toWorkspace(capped, 0, config, undefined);
		expect([view.networkUpMbit, view.networkDownMbit]).toEqual([null, null]);
	},
);

// SPEC.md section 19.4: a workspace with no stored sizes shows the site's settings.
dbTest(
	"a workspace with no stored sizes shows the site's home and Docker sizes",
	async () => {
		const row = await workspaceRow({ quota_config: null });
		await tdb.db
			.updateTable("settings")
			.set({ workspace_home_gib: 40, workspace_docker_gib: 30 })
			.execute();
		expect((await workspaceView(tdb.db, config, row)).quotaConfig).toEqual({
			homeGiB: 40,
			dockerGiB: 30,
			recoveryGiB: 10,
		});
		// Before the settings row exists, the environment's sizes.
		expect(toWorkspace(row, 0, config, undefined).quotaConfig).toEqual({
			homeGiB: 25,
			dockerGiB: 20,
			recoveryGiB: 10,
		});
	},
);

async function connectionSeen(workspaceId: string, secondsAgo: number) {
	await tdb.db
		.insertInto("workspace_connections")
		.values({
			workspace_id: workspaceId,
			last_seen_at: new Date(Date.now() - secondsAgo * 1000).toISOString(),
		})
		.execute();
}

dbTest("a workspace with no connection has no one present", async () => {
	const row = await workspaceRow({});
	expect(await countActive(tdb.db, row.id, config)).toBe(0);
});

dbTest("a connection seen within the presence TTL counts as present", async () => {
	const row = await workspaceRow({});
	await connectionSeen(row.id, 5);
	await connectionSeen(row.id, 30);
	expect(await countActive(tdb.db, row.id, config)).toBe(2);
});

dbTest("a connection past the presence TTL is not present", async () => {
	const row = await workspaceRow({});
	await connectionSeen(row.id, 120);
	await connectionSeen(row.id, 5);
	expect(await countActive(tdb.db, row.id, config)).toBe(1);
});

dbTest("another workspace's connection is not this one's presence", async () => {
	const row = await workspaceRow({});
	const other = await workspaceRow({});
	await connectionSeen(other.id, 5);
	expect(await countActive(tdb.db, row.id, config)).toBe(0);
	expect(await countActive(tdb.db, other.id, config)).toBe(1);
});

dbTest("both presence counts share one window edge", async () => {
	const NOW = new Date("2026-12-13T12:00:00.000Z");
	vi.useFakeTimers({ toFake: ["Date"] });
	try {
		vi.setSystemTime(NOW);
		const edge = await workspaceRow({});
		const inside = await workspaceRow({});
		// Exactly one TTL old is out of the window; a second newer is in.
		await connectionSeen(edge.id, config.PRESENCE_TTL_SECONDS);
		await connectionSeen(inside.id, config.PRESENCE_TTL_SECONDS - 1);

		expect(await countActive(tdb.db, edge.id, config)).toBe(0);
		expect(await countActive(tdb.db, inside.id, config)).toBe(1);
		const byWorkspace = await countActiveByWorkspace(tdb.db, config);
		expect(byWorkspace.get(edge.id)).toBeUndefined();
		expect(byWorkspace.get(inside.id)).toBe(1);
	} finally {
		vi.useRealTimers();
	}
});
