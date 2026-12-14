import type { WorkspaceState } from "@portikus/contracts";
import { dbTest, hasTestDb, insertTestUser, type TestDb } from "@portikus/db/testing";
import { collectingLogger } from "@portikus/observability/testing";
import { beforeEach, expect, vi } from "vitest";
import { ControllerClientError } from "./controller-client.js";
import { FakeControllerClient } from "./fake-controller.js";
import { createLimitsSync, LIMITS_RETRY_SECONDS, startLimitsSync } from "./limits.js";
import { useTestDb } from "./test-db.js";

const tdb = useTestDb();
let counter = 0;

type Limits = {
	cpu?: number;
	memoryMiB?: number;
	processes?: number;
	networkUpMbit?: number;
	networkDownMbit?: number;
};

/** The site's values as migration 0094 starts them. */
const SITE = {
	cpu: 2,
	memoryMiB: 4096,
	processes: 2000,
	networkUpMbit: 10,
	networkDownMbit: 200,
};

/** What an instance must have: the site's values with `over` on top. */
const site = (over: Limits = {}) => ({ ...SITE, ...over });

beforeEach(async () => {
	if (!hasTestDb()) return;
	await tdb.db
		.insertInto("settings")
		.values({ id: 1, shutdown_grace_seconds: 600 })
		.execute();
});

async function insertWorkspace(opts: {
	config: Limits | null;
	applied: Limits | null;
	state?: WorkspaceState;
	throttle?: object;
}): Promise<{ id: string; instance: string }> {
	counter++;
	const instance = `ws-limits-${counter}`;
	const row = await tdb.db
		.insertInto("workspaces")
		.values({
			label: `ws-limits-${counter}`,
			owner_user_id: await insertTestUser(tdb.db),
			incus_instance_name: instance,
			state: opts.state ?? "running",
			desired_state: "running",
			image_version: "abc123",
			limits_config: opts.config ? JSON.stringify(opts.config) : null,
			limits_applied: opts.applied ? JSON.stringify(opts.applied) : null,
			network_throttle: opts.throttle ? JSON.stringify(opts.throttle) : null,
		})
		.returning("id")
		.executeTakeFirstOrThrow();
	return { id: row.id, instance };
}

async function applied(id: string) {
	const row = await tdb.db
		.selectFrom("workspaces")
		.select("limits_applied")
		.where("id", "=", id)
		.executeTakeFirstOrThrow();
	return row.limits_applied;
}

async function audits(id: string) {
	return tdb.db
		.selectFrom("audit_events")
		.select(["actor", "action", "result", "metadata"])
		.where("target", "=", id)
		.orderBy("id")
		.execute();
}

function build(now: () => Date = () => new Date()) {
	const controller = new FakeControllerClient();
	const { logger, lines } = collectingLogger();
	const tick = createLimitsSync({ db: tdb.db, controller, logger, now });
	const sets = () => controller.calls.filter((c) => c.method === "setLimits");
	return { controller, lines, tick, sets };
}

// SPEC.md 19.4: with no override of its own, an instance carries the site's values.
dbTest(
	"every workspace gets the site's values once, recorded and audited",
	async () => {
		const ws = await insertWorkspace({ config: null, applied: null });
		const { tick, sets } = build();

		await tick();
		await tick();

		expect(sets().map((c) => c.args)).toEqual([[ws.instance, site()]]);
		expect(await applied(ws.id)).toEqual(site());
		expect(await audits(ws.id)).toEqual([
			{
				actor: "worker",
				action: "workspace.limits_applied",
				result: "ok",
				metadata: { from: {}, to: site() },
			},
		]);
	},
);

dbTest("each override wins over the site's value", async () => {
	const ws = await insertWorkspace({
		config: { cpu: 4, memoryMiB: 2048 },
		applied: null,
	});
	const { tick, sets } = build();
	await tick();
	expect(sets().map((c) => c.args)).toEqual([
		[ws.instance, site({ cpu: 4, memoryMiB: 2048 })],
	]);
});

dbTest(
	"a site value changed in Settings reaches every workspace without an override",
	async () => {
		const plain = await insertWorkspace({ config: null, applied: site() });
		const own = await insertWorkspace({
			config: { networkUpMbit: 5 },
			applied: site({ networkUpMbit: 5 }),
		});
		const { tick, sets } = build();
		await tick();
		expect(sets()).toEqual([]);

		await tdb.db
			.updateTable("settings")
			.set({ workspace_network_up_mbit: 20, workspace_processes: 3000 })
			.execute();
		await tick();
		expect(sets().map((c) => c.args)).toEqual(
			expect.arrayContaining([
				[plain.instance, site({ networkUpMbit: 20, processes: 3000 })],
				[own.instance, site({ networkUpMbit: 5, processes: 3000 })],
			]),
		);
		expect(sets()).toHaveLength(2);
	},
);

dbTest(
	"after a re-provision clears limits_applied, the recreated instance gets the limits again",
	async () => {
		const ws = await insertWorkspace({ config: { cpu: 4 }, applied: site({ cpu: 4 }) });
		const { tick, sets } = build();
		await tick();
		expect(sets()).toEqual([]);

		// What POST /admin/workspaces/:id/reprovision writes, then the create landing in stopped.
		await tdb.db
			.updateTable("workspaces")
			.set({ state: "provisioning", limits_applied: null })
			.where("id", "=", ws.id)
			.execute();
		await tick();
		expect(sets()).toEqual([]);
		await tdb.db
			.updateTable("workspaces")
			.set({ state: "stopped" })
			.where("id", "=", ws.id)
			.execute();
		await tick();
		expect(sets().map((c) => c.args)).toEqual([[ws.instance, site({ cpu: 4 })]]);
		expect(await applied(ws.id)).toEqual(site({ cpu: 4 }));
	},
);

// SPEC.md 19.4: upload and download caps go through the same sync, set and cleared like the others.
dbTest(
	"upload and download caps are set on the instance and cleared again",
	async () => {
		const ws = await insertWorkspace({
			config: { networkUpMbit: 5, networkDownMbit: 40 },
			applied: null,
		});
		const { tick, sets } = build();
		await tick();
		expect(sets().map((c) => c.args)).toEqual([
			[ws.instance, site({ networkUpMbit: 5, networkDownMbit: 40 })],
		]);

		await tdb.db
			.updateTable("workspaces")
			.set({ limits_config: null })
			.where("id", "=", ws.id)
			.execute();
		await tick();
		expect(sets().map((c) => c.args)[1]).toEqual([ws.instance, site()]);
		expect(await applied(ws.id)).toEqual(site());
		expect((await audits(ws.id)).map((a) => a.metadata)).toEqual([
			{ from: {}, to: site({ networkUpMbit: 5, networkDownMbit: 40 }) },
			{ from: site({ networkUpMbit: 5, networkDownMbit: 40 }), to: site() },
		]);
	},
);

// ADR 0089: the throttle and the administrator's cap are separate fields; the lower one applies.
dbTest(
	"a network throttle lowers only its direction, and a lift restores the cap",
	async () => {
		const throttle = {
			at: "2026-12-13T10:00:00.000Z",
			windowMinutes: 15,
			up: { averageMbit: 9, thresholdMbit: 5, rateMbit: 2 },
			down: { averageMbit: 150, thresholdMbit: 100, rateMbit: 10 },
		};
		const ws = await insertWorkspace({
			config: { networkDownMbit: 5 },
			applied: null,
			throttle,
		});
		const { tick, sets } = build();
		await tick();
		// Up is throttled from the site's 10 to 2; down stays at the administrator's lower 5.
		expect(sets().map((c) => c.args)).toEqual([
			[ws.instance, site({ networkUpMbit: 2, networkDownMbit: 5 })],
		]);

		await tdb.db
			.updateTable("workspaces")
			.set({ network_throttle: null })
			.where("id", "=", ws.id)
			.execute();
		await tick();
		expect(sets().map((c) => c.args)[1]).toEqual([
			ws.instance,
			site({ networkDownMbit: 5 }),
		]);
	},
);

// A throttle the worker cannot read must not hold back every other limit (SPEC.md 19.4).
dbTest(
	"an unreadable network throttle is logged once and the limits apply without it",
	async () => {
		const ws = await insertWorkspace({
			config: { cpu: 1 },
			applied: null,
			throttle: { at: "not a time", up: "fast" },
		});
		const { tick, sets, lines } = build();
		await tick();
		expect(sets().map((c) => c.args)).toEqual([[ws.instance, site({ cpu: 1 })]]);
		// Once per workspace, not on every tick.
		await tick();
		const logged = lines.filter((l) => l.errorCode === "NETWORK_THROTTLE_INVALID");
		expect(logged).toEqual([expect.objectContaining({ workspaceId: ws.id })]);
		expect(JSON.stringify(logged)).not.toContain("fast");
	},
);

dbTest("a stopped workspace gets its limits too", async () => {
	const ws = await insertWorkspace({
		config: { processes: 1000 },
		applied: null,
		state: "stopped",
	});
	const { tick, sets } = build();
	await tick();
	expect(sets()).toHaveLength(1);
	expect(await applied(ws.id)).toEqual(site({ processes: 1000 }));
});

// SPEC.md 24.4, 19.4: a start the isolation check refused leaves the row in
// error after its retries; its stale capped eth0 must still be rewritten, or
// it can never start again.
dbTest("an errored workspace gets its limits too", async () => {
	const ws = await insertWorkspace({
		config: { networkDownMbit: 20 },
		applied: null,
		state: "error",
	});
	const { tick, sets } = build();
	await tick();
	expect(sets().map((c) => c.args)).toEqual([
		[ws.instance, site({ networkDownMbit: 20 })],
	]);
});

dbTest("matching and provisioning rows are left alone", async () => {
	await insertWorkspace({ config: { cpu: 4 }, applied: site({ cpu: 4 }) });
	await insertWorkspace({ config: null, applied: site() });
	await insertWorkspace({ config: {}, applied: site() });
	await insertWorkspace({ config: { cpu: 2 }, applied: null, state: "provisioning" });
	const { tick, sets } = build();
	await tick();
	expect(sets()).toEqual([]);
});

dbTest("a row with no instance name is left alone", async () => {
	const ws = await insertWorkspace({ config: { cpu: 2 }, applied: null });
	await tdb.db
		.updateTable("workspaces")
		.set({ incus_instance_name: null })
		.where("id", "=", ws.id)
		.execute();
	const { tick, sets } = build();
	await tick();
	expect(sets()).toEqual([]);
});

dbTest("with no settings row yet nothing is set", async () => {
	await insertWorkspace({ config: null, applied: null });
	await tdb.db.deleteFrom("settings").execute();
	const { tick, sets } = build();
	await tick();
	expect(sets()).toEqual([]);
});

dbTest("a failed write is audited once and retried after a rest", async () => {
	const ws = await insertWorkspace({ config: { cpu: 99 as number }, applied: null });
	// Out of the stored bounds, so it is skipped rather than sent.
	const bad = build();
	await bad.tick();
	expect(bad.sets()).toEqual([]);

	await tdb.db
		.updateTable("workspaces")
		.set({ limits_config: JSON.stringify({ cpu: 8 }) })
		.where("id", "=", ws.id)
		.execute();
	let clock = new Date("2026-09-27T10:00:00Z");
	const { controller, tick, sets, lines } = build(() => clock);
	controller.setLimitsError = new ControllerClientError(
		"BAD_REQUEST",
		"More CPUs than the host has",
	);

	await tick();
	await tick();
	expect(sets()).toHaveLength(1);
	expect(await applied(ws.id)).toBeNull();
	expect(await audits(ws.id)).toEqual([
		{
			actor: "worker",
			action: "workspace.limits_apply_failed",
			result: "failed",
			metadata: { errorCode: "BAD_REQUEST", to: site({ cpu: 8 }) },
		},
	]);
	expect(lines.some((line) => line.msg === "limits apply failed")).toBe(true);

	clock = new Date(clock.getTime() + LIMITS_RETRY_SECONDS * 1000);
	await tick();
	expect(sets()).toHaveLength(2);
	// Still failing: no second audit row for the same wanted limits.
	expect(await audits(ws.id)).toHaveLength(1);

	controller.setLimitsError = null;
	clock = new Date(clock.getTime() + LIMITS_RETRY_SECONDS * 1000);
	await tick();
	expect(await applied(ws.id)).toEqual(site({ cpu: 8 }));
	expect((await audits(ws.id)).map((a) => a.action)).toEqual([
		"workspace.limits_apply_failed",
		"workspace.limits_applied",
	]);
});

dbTest("a new wanted value is tried at once after a failure", async () => {
	const ws = await insertWorkspace({ config: { cpu: 8 }, applied: null });
	const { controller, tick, sets } = build();
	controller.setLimitsError = new Error("boom");
	await tick();
	expect((await audits(ws.id))[0]?.metadata).toEqual({
		errorCode: "OPERATION_FAILED",
		to: site({ cpu: 8 }),
	});
	controller.setLimitsError = null;
	await tdb.db
		.updateTable("workspaces")
		.set({ limits_config: JSON.stringify({ cpu: 4 }) })
		.where("id", "=", ws.id)
		.execute();
	await tick();
	expect(sets()).toHaveLength(2);
	expect(await applied(ws.id)).toEqual(site({ cpu: 4 }));
});

dbTest(
	"a change made during the write is recorded as not yet applied and set on the next tick",
	async () => {
		const ws = await insertWorkspace({ config: { cpu: 4 }, applied: null });
		const { controller, tick, sets } = build();
		const original = controller.setLimits.bind(controller);
		let changed = false;
		controller.setLimits = async (name, req) => {
			await original(name, req);
			if (changed) return;
			changed = true;
			await tdb.db
				.updateTable("workspaces")
				.set({ limits_config: JSON.stringify({ cpu: 3 }) })
				.where("id", "=", ws.id)
				.execute();
		};
		await tick();
		// The row says what the instance has, so it still differs from what is wanted.
		expect(await applied(ws.id)).toEqual(site({ cpu: 4 }));
		await tick();
		expect(sets().map((c) => (c.args[1] as { cpu: number | null }).cpu)).toEqual([
			4, 3,
		]);
		expect(await applied(ws.id)).toEqual(site({ cpu: 3 }));
	},
);

dbTest("a database failure is logged and the next tick runs", async () => {
	const { logger, lines } = collectingLogger();
	const broken = {
		selectFrom: () => {
			throw new Error("db down");
		},
	} as unknown as TestDb["db"];
	const tick = createLimitsSync({
		db: broken,
		controller: new FakeControllerClient(),
		logger,
	});
	await tick();
	await tick();
	expect(lines.filter((line) => line.msg === "limits sync failed")).toHaveLength(2);
});

dbTest("the timer runs a tick at once and stops", async () => {
	vi.useFakeTimers();
	try {
		const { logger } = collectingLogger();
		const controller = new FakeControllerClient();
		const stop = startLimitsSync({ db: tdb.db, controller, logger });
		stop();
	} finally {
		vi.useRealTimers();
	}
});

dbTest(
	"a second failure of the same limits inside the rest makes no call and no audit row",
	async () => {
		const ws = await insertWorkspace({ config: { cpu: 8 }, applied: null });
		let clock = new Date("2026-09-27T10:00:00Z");
		const { controller, tick, sets } = build(() => clock);
		controller.setLimitsError = new ControllerClientError(
			"BAD_REQUEST",
			"too many CPUs",
		);

		await tick();
		expect(sets()).toHaveLength(1);
		expect(await audits(ws.id)).toHaveLength(1);

		clock = new Date(clock.getTime() + (LIMITS_RETRY_SECONDS * 1000 - 1));
		await tick();
		expect(sets()).toHaveLength(1);
		expect(await audits(ws.id)).toHaveLength(1);
	},
);

dbTest(
	"a revert that lands while the new limits are being set still converges on the reverted limits",
	async () => {
		const ws = await insertWorkspace({ config: { cpu: 4 }, applied: site({ cpu: 3 }) });
		const { controller, tick, sets } = build();
		const setLimits = controller.setLimits.bind(controller);
		let reverted = false;
		controller.setLimits = async (name, req) => {
			await setLimits(name, req);
			if (reverted) return;
			reverted = true;
			// The administrator puts the old count back while cpu 4 is being applied.
			await tdb.db
				.updateTable("workspaces")
				.set({ limits_config: JSON.stringify({ cpu: 3 }) })
				.where("id", "=", ws.id)
				.execute();
		};

		await tick();
		await tick();
		await tick();

		// The instance ends on what the administrator last asked for, and the row says so.
		expect(sets().map((c) => c.args[1])).toEqual([site({ cpu: 4 }), site({ cpu: 3 })]);
		expect(await applied(ws.id)).toEqual(site({ cpu: 3 }));
	},
);

/** A newest health sample whose profile eth0 has these caps. */
async function profileAt(upMbit: number, downMbit: number): Promise<void> {
	await tdb.db
		.insertInto("health_samples")
		.values({
			sample: JSON.stringify({
				controller: { reachable: true, errorCode: null },
				host: {
					observedAt: new Date().toISOString(),
					loadAverage: [0, 0, 0],
					cpuCount: 4,
					memory: { usedBytes: 1, totalBytes: 2 },
					pool: { name: "default", usedBytes: 1, totalBytes: 2, metadataPercent: null },
					profileLimits: {
						cpu: "2",
						memory: "4GiB",
						processes: "2000",
						networkUp: `${upMbit}Mbit`,
						networkDown: `${downMbit}Mbit`,
					},
					image: { fingerprint: "fingerprint0000", serial: "2026.09.9" },
					instances: [],
					rates: null,
					volumes: null,
					shaping: null,
				},
				runningWorkspaces: null,
			}),
		})
		.execute();
}

// The upgrade order: the worker syncs before Ansible moves the profile to the site's values.
dbTest(
	"a profile change sends unchanged limits again, unaudited, so the eth0 copy is dropped",
	async () => {
		await profileAt(200, 200);
		const ws = await insertWorkspace({ config: null, applied: null });
		const { tick, sets } = build();
		await tick();
		expect(sets()).toHaveLength(1);
		await tick();
		expect(sets()).toHaveLength(1);

		await profileAt(10, 200);
		await tick();
		expect(sets().map((c) => c.args)).toEqual([
			[ws.instance, site()],
			[ws.instance, site()],
		]);
		await tick();
		expect(sets()).toHaveLength(2);
		expect((await audits(ws.id)).map((a) => a.action)).toEqual([
			"workspace.limits_applied",
		]);
	},
);

/** The profile caps the worker last saw, as stored in `settings`. */
async function storedCaps() {
	const row = await tdb.db
		.selectFrom("settings")
		.select("profile_network_caps")
		.where("id", "=", 1)
		.executeTakeFirstOrThrow();
	return row.profile_network_caps;
}

async function storeCaps(caps: { up: string | null; down: string | null }) {
	await tdb.db
		.updateTable("settings")
		.set({ profile_network_caps: JSON.stringify(caps) })
		.where("id", "=", 1)
		.execute();
}

// SPEC.md 23.6, 24.4: a restart is not a profile change, or a drifted eth0 would be rewritten.
dbTest("a worker restart with the profile unchanged sends no limits", async () => {
	await profileAt(10, 200);
	await storeCaps({ up: "10Mbit", down: "200Mbit" });
	await insertWorkspace({ config: null, applied: site() });
	const { tick, sets } = build();
	await tick();
	expect(sets()).toEqual([]);
	expect(await storedCaps()).toEqual({ up: "10Mbit", down: "200Mbit" });
});

dbTest(
	"with no caps stored yet, the first tick sends once and stores them, and a restart then sends nothing",
	async () => {
		await profileAt(10, 200);
		expect(await storedCaps()).toBeNull();
		const ws = await insertWorkspace({ config: null, applied: site() });
		const first = build();
		await first.tick();
		expect(first.sets().map((c) => c.args)).toEqual([[ws.instance, site()]]);
		expect(await storedCaps()).toEqual({ up: "10Mbit", down: "200Mbit" });
		await first.tick();
		expect(first.sets()).toHaveLength(1);

		const restarted = build();
		await restarted.tick();
		expect(restarted.sets()).toEqual([]);
	},
);

dbTest("caps that differ from the stored ones are sent and stored", async () => {
	await storeCaps({ up: "200Mbit", down: "200Mbit" });
	await profileAt(10, 200);
	const ws = await insertWorkspace({ config: null, applied: site() });
	const { tick, sets } = build();
	await tick();
	expect(sets().map((c) => c.args)).toEqual([[ws.instance, site()]]);
	expect(await storedCaps()).toEqual({ up: "10Mbit", down: "200Mbit" });
	await tick();
	expect(sets()).toHaveLength(1);
});

dbTest("with no health sample, nothing is sent or stored", async () => {
	await insertWorkspace({ config: null, applied: site() });
	const { tick, sets } = build();
	await tick();
	expect(sets()).toEqual([]);
	expect(await storedCaps()).toBeNull();
});
