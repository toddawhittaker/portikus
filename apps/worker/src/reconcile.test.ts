import { type PendingOperation, STOP_FAILED_ERROR_CODE } from "@portikus/contracts";
import type { Database } from "@portikus/db";
import { hasTestDb, insertTestUser } from "@portikus/db/testing";
import { collectingLogger } from "@portikus/observability/testing";
import type {
	Insertable,
	KyselyPlugin,
	PluginTransformQueryArgs,
	RootOperationNode,
} from "kysely";
import { afterEach, beforeEach, expect, test } from "vitest";
import { ControllerClientError } from "./controller-client.js";
import { FakeControllerClient } from "./fake-controller.js";
import { doStop, settleInFlight } from "./lifecycle.js";
import { type ReconcileConfig, reconcile, settleKeepRunning } from "./reconcile.js";
import { useTestDb } from "./test-db.js";
import { failAudits } from "./test-fail-audits.js";

/** One sweep, then wait for the stops it began in the background. */
async function sweep(
	...args: Parameters<typeof reconcile>
): ReturnType<typeof reconcile> {
	const result = await reconcile(...args);
	await settleInFlight();
	return result;
}

/** Workspace labels are unique, so each test row needs its own. */
let labelCounter = 0;
function testLabel(): string {
	return `ws-test-${++labelCounter}`;
}

const skip = !hasTestDb();

const tdb = useTestDb();
const fake = new FakeControllerClient();

const cfg: ReconcileConfig = {
	PRESENCE_TTL_SECONDS: 60,
	SHUTDOWN_GRACE_SECONDS: 600,
	START_TIMEOUT_SECONDS: 60,
	STOP_TIMEOUT_SECONDS: 30,
	STATUS_REFRESH_SECONDS: 15,
	WORKSPACE_RECOVERY_SIZE_GIB: 3,
	PREVIEW_SUFFIX: "preview.portikus.example.edu",
};

beforeEach(async () => {
	if (skip) return;
	fake.calls = [];
	fake.createResult = {
		created: true,
		imageFingerprint: "abc123",
		quota: { homeGiB: 25, dockerGiB: 20 },
	};
	fake.startResult = { ipv4: "10.0.0.2" };
	fake.stopResult = { forced: false };
	fake.stopHold = null;
	fake.listResult = [];
	await setGlobalGrace(cfg.SHUTDOWN_GRACE_SECONDS);
});

/** Held stops still waiting; afterEach releases them so a failure cannot cascade. */
let heldStops: Array<() => void> = [];

/** Make every stop wait until the returned function is called. */
function holdStops(): () => void {
	let release = (): void => {};
	fake.stopHold = new Promise<void>((r) => {
		release = r;
	});
	heldStops.push(release);
	return release;
}

afterEach(async () => {
	for (const release of heldStops) release();
	heldStops = [];
	await settleInFlight();
});

/** Set (or insert) the platform-wide grace period. */
async function setGlobalGrace(seconds: number): Promise<void> {
	await tdb.db
		.insertInto("settings")
		.values({ id: 1, shutdown_grace_seconds: seconds })
		.onConflict((oc) =>
			oc.column("id").doUpdateSet({ shutdown_grace_seconds: seconds }),
		)
		.execute();
}

/** Insert a workspace row and return its id. */
async function insertWorkspace(
	overrides: Partial<Insertable<Database["workspaces"]>> = {},
): Promise<string> {
	const defaults: Insertable<Database["workspaces"]> = {
		label: testLabel(),
		owner_user_id: await insertTestUser(tdb.db),
		incus_instance_name: `ws-${Math.random().toString(36).slice(2, 14)}`,
		state: "stopped",
		desired_state: "stopped",
	};
	const row = { ...defaults, ...overrides };
	const result = await tdb.db
		.insertInto("workspaces")
		.values(row)
		.returning("id")
		.executeTakeFirstOrThrow();
	return result.id;
}

/** Insert a connection for a workspace. */
async function insertConnection(
	workspaceId: string,
	lastSeenAt?: Date,
): Promise<string> {
	const result = await tdb.db
		.insertInto("workspace_connections")
		.values({
			workspace_id: workspaceId,
			last_seen_at: (lastSeenAt ?? new Date()).toISOString(),
		})
		.returning("id")
		.executeTakeFirstOrThrow();
	return result.id;
}

/** Get workspace by id. */
async function getWorkspace(id: string) {
	return tdb.db
		.selectFrom("workspaces")
		.selectAll()
		.where("id", "=", id)
		.executeTakeFirstOrThrow();
}

/** Get audit events for a workspace. */
async function getAudits(target: string) {
	return tdb.db
		.selectFrom("audit_events")
		.selectAll()
		.where("target", "=", target)
		.orderBy("id")
		.execute();
}

// --- Acceptance criteria ---

test.skipIf(skip)("connect -> sweep -> start called -> running", async () => {
	const id = await insertWorkspace({
		state: "stopped",
		desired_state: "running",
	});
	await insertConnection(id);
	const now = new Date();

	await sweep(tdb.db, fake, cfg, now, { lastRefreshAt: now });

	const ws = await getWorkspace(id);
	expect(ws.state).toBe("running");
	expect(fake.calls.some((c) => c.method === "start")).toBe(true);
	// The start request carries the preview host suffix.
	const startCall = fake.calls.find((c) => c.method === "start");
	expect(startCall?.args[1]).toMatchObject({
		previewHostSuffix: "preview.portikus.example.edu",
		timezone: "America/New_York",
	});
	const audits = await getAudits(id);
	expect(audits.some((a) => a.action === "workspace.start")).toBe(true);
});

/** The container starts in the zone its owner chose. */
test.skipIf(skip)("the start request carries the owner's timezone", async () => {
	const ownerId = await insertTestUser(tdb.db);
	await tdb.db
		.updateTable("users")
		.set({ editor_settings: JSON.stringify({ timezone: "Europe/Berlin" }) })
		.where("id", "=", ownerId)
		.execute();
	const id = await insertWorkspace({
		owner_user_id: ownerId,
		state: "stopped",
		desired_state: "running",
	});
	await insertConnection(id);
	const now = new Date();

	await sweep(tdb.db, fake, cfg, now, { lastRefreshAt: now });

	const startCall = fake.calls.find((c) => c.method === "start");
	expect(startCall?.args[1]).toMatchObject({ timezone: "Europe/Berlin" });
});

/** The start request says whether to use the caches, from the saved policy. */
test.skipIf(skip)("the start request carries the Docker cache config", async () => {
	await tdb.db
		.insertInto("settings")
		.values({ id: 1, shutdown_grace_seconds: 600, docker_ghcr_enabled: true })
		.onConflict((oc) => oc.column("id").doUpdateSet({ docker_ghcr_enabled: true }))
		.execute();
	const id = await insertWorkspace({ state: "stopped", desired_state: "running" });
	await insertConnection(id);
	const now = new Date();

	await sweep(tdb.db, fake, cfg, now, { lastRefreshAt: now });

	const startCall = fake.calls.find((c) => c.method === "start");
	expect(startCall?.args[1]).toMatchObject({ docker: { hubMirror: true, ghcr: true } });
});

test.skipIf(skip)("disconnect -> sweep -> deadline set, still running", async () => {
	const id = await insertWorkspace({
		state: "running",
		desired_state: "running",
	});
	// No connections.
	const now = new Date();

	await sweep(tdb.db, fake, cfg, now, { lastRefreshAt: now });

	const ws = await getWorkspace(id);
	expect(ws.state).toBe("running");
	expect(ws.shutdown_deadline).not.toBeNull();
	const deadline = new Date(ws.shutdown_deadline as unknown as string).getTime();
	const expected = now.getTime() + cfg.SHUTDOWN_GRACE_SECONDS * 1000;
	expect(Math.abs(deadline - expected)).toBeLessThan(2000);
});

test.skipIf(skip)("reconnect -> sweep -> deadline cleared", async () => {
	const now = new Date();
	const deadline = new Date(now.getTime() + cfg.SHUTDOWN_GRACE_SECONDS * 1000);
	const id = await insertWorkspace({
		state: "running",
		desired_state: "running",
		shutdown_deadline: deadline.toISOString(),
	});
	await insertConnection(id);

	await sweep(tdb.db, fake, cfg, now, { lastRefreshAt: now });

	const ws = await getWorkspace(id);
	expect(ws.state).toBe("running");
	expect(ws.shutdown_deadline).toBeNull();
});

test.skipIf(skip)(
	"deadline passed -> sweep -> stop called -> stopped with audit",
	async () => {
		const now = new Date();
		const pastDeadline = new Date(now.getTime() - 1000);
		const id = await insertWorkspace({
			state: "running",
			desired_state: "running",
			shutdown_deadline: pastDeadline.toISOString(),
			disconnected_at: new Date(
				now.getTime() - (cfg.SHUTDOWN_GRACE_SECONDS + 1) * 1000,
			).toISOString(),
		});
		// No connections.

		await sweep(tdb.db, fake, cfg, now, { lastRefreshAt: now });

		const ws = await getWorkspace(id);
		expect(ws.state).toBe("stopped");
		expect(ws.desired_state).toBe("stopped");
		expect(fake.calls.some((c) => c.method === "stop")).toBe(true);
		const audits = await getAudits(id);
		expect(audits.some((a) => a.action === "workspace.stop")).toBe(true);
	},
);

test.skipIf(skip)("forced stop writes workspace.force_stop audit", async () => {
	fake.stopResult = { forced: true };
	const now = new Date();
	const id = await insertWorkspace({
		state: "running",
		desired_state: "stopped",
	});

	await sweep(tdb.db, fake, cfg, now, { lastRefreshAt: now });

	const ws = await getWorkspace(id);
	expect(ws.state).toBe("stopped");
	const audits = await getAudits(id);
	expect(audits.some((a) => a.action === "workspace.stop")).toBe(true);
	expect(audits.some((a) => a.action === "workspace.force_stop")).toBe(true);
});

test.skipIf(skip)("provisioning -> create -> stopped", async () => {
	const id = await insertWorkspace({ state: "provisioning" });
	const now = new Date();

	await sweep(tdb.db, fake, cfg, now, { lastRefreshAt: now });

	const ws = await getWorkspace(id);
	expect(ws.state).toBe("stopped");
	expect(ws.image_version).toBe("abc123");
	expect(ws.quota_config).toEqual({ homeGiB: 25, dockerGiB: 20, recoveryGiB: 3 });
	expect(ws.quota_applied).toEqual({ homeGiB: 25, dockerGiB: 20 });
	expect(fake.calls.some((c) => c.method === "create")).toBe(true);
});

test.skipIf(skip)(
	"re-creating a workspace asks for the sizes it already has",
	async () => {
		const id = await insertWorkspace({
			state: "provisioning",
			quota_config: JSON.stringify({ homeGiB: 40, dockerGiB: 60, recoveryGiB: 5 }),
		});
		fake.createResult = {
			created: false,
			imageFingerprint: "abc123",
			quota: { homeGiB: 40, dockerGiB: 60 },
		};
		const now = new Date();

		await sweep(tdb.db, fake, cfg, now, { lastRefreshAt: now });

		const create = fake.calls.find((c) => c.method === "create");
		expect(create?.args[0]).toMatchObject({
			homeGiB: 40,
			dockerGiB: 60,
			recoveryGiB: 5,
		});
		const ws = await getWorkspace(id);
		expect(ws.state).toBe("stopped");
		expect(ws.quota_config).toEqual({ homeGiB: 40, dockerGiB: 60, recoveryGiB: 5 });
		expect(ws.quota_applied).toEqual({ homeGiB: 40, dockerGiB: 60 });
	},
);

/** Polls until the in-flight lifecycle call lands; the test timeout bounds it. */
async function untilState(id: string, state: string): Promise<void> {
	while ((await getWorkspace(id)).state !== state) {
		await new Promise((r) => setTimeout(r, 10));
	}
}

test.skipIf(skip)("the list check leaves a start in flight alone", async () => {
	let releaseStart = (): void => {};
	const held = new Promise<void>((r) => {
		releaseStart = r;
	});
	const start = fake.start.bind(fake);
	fake.start = async (name, req) => {
		await held;
		return start(name, req);
	};
	const name = "ws-start-in-flight";
	const id = await insertWorkspace({
		state: "stopped",
		desired_state: "running",
		incus_instance_name: name,
	});
	await insertConnection(id);
	const now = new Date();
	try {
		await reconcile(tdb.db, fake, cfg, now, { lastRefreshAt: now });
		expect((await getWorkspace(id)).state).toBe("starting");

		// The instance still reads Stopped while its start is under way.
		fake.listResult = [{ name, status: "Stopped", ipv4: null }];
		await reconcile(tdb.db, fake, cfg, new Date(now.getTime() + 60_000));
		expect((await getWorkspace(id)).state).toBe("starting");
	} finally {
		releaseStart();
		await settleInFlight();
		fake.start = start;
	}
	expect((await getWorkspace(id)).state).toBe("running");
});

test.skipIf(skip)("a start sends the recovery size the row already has", async () => {
	await insertWorkspace({
		state: "stopped",
		desired_state: "running",
		quota_config: JSON.stringify({ homeGiB: 25, dockerGiB: 20, recoveryGiB: 7 }),
	});
	const now = new Date();

	await sweep(tdb.db, fake, cfg, now, { lastRefreshAt: now });

	const start = fake.calls.find((c) => c.method === "start");
	expect(start?.args[1]).toMatchObject({ recoveryGiB: 7 });
});

test.skipIf(skip)(
	"a stop goes out in the same sweep while six slow operations hold every slot",
	async () => {
		let releaseRebuilds = (): void => {};
		const held = new Promise<void>((r) => {
			releaseRebuilds = r;
		});
		const rebuild = fake.rebuild.bind(fake);
		let rebuildCalls = 0;
		fake.rebuild = async (name, req) => {
			rebuildCalls++;
			await held;
			return rebuild(name, req);
		};
		const by = await insertTestUser(tdb.db);
		for (let i = 0; i < 7; i++) {
			await insertWorkspace({
				pending_operation: "rebuild",
				pending_operation_at: new Date(Date.now() - 1000).toISOString(),
				pending_operation_by: by,
			});
		}
		const now = new Date();
		try {
			await reconcile(tdb.db, fake, cfg, now, { lastRefreshAt: now });
			await new Promise((r) => setTimeout(r, 50));
			expect(rebuildCalls).toBe(6);

			const stopping = await insertWorkspace({
				state: "running",
				desired_state: "stopped",
			});
			await reconcile(tdb.db, fake, cfg, new Date(now.getTime() + 1000), {
				lastRefreshAt: now,
			});
			await untilState(stopping, "stopped");
			expect(rebuildCalls).toBe(6);
		} finally {
			releaseRebuilds();
			await settleInFlight();
			fake.rebuild = rebuild;
		}
		expect(rebuildCalls).toBe(7);
	},
);

test.skipIf(skip)(
	"a start that waited for a slot and failed is stamped when it ended",
	async () => {
		let releaseRebuilds = (): void => {};
		const held = new Promise<void>((r) => {
			releaseRebuilds = r;
		});
		const rebuild = fake.rebuild.bind(fake);
		fake.rebuild = async (name, req) => {
			await held;
			return rebuild(name, req);
		};
		const by = await insertTestUser(tdb.db);
		for (let i = 0; i < 6; i++) {
			await insertWorkspace({
				pending_operation: "rebuild",
				pending_operation_at: new Date(Date.now() - 1000).toISOString(),
				pending_operation_by: by,
			});
		}
		fake.startResult = new ControllerClientError("STORAGE_FULL", "pool is full");
		const now = new Date(Date.now() - 60_000);
		let id = "";
		let releasedAt = 0;
		try {
			await reconcile(tdb.db, fake, cfg, now, { lastRefreshAt: now });
			id = await insertWorkspace({ state: "stopped", desired_state: "running" });
			await insertConnection(id);
			await reconcile(tdb.db, fake, cfg, now, { lastRefreshAt: now });
			await new Promise((r) => setTimeout(r, 50));
			expect((await getWorkspace(id)).state).toBe("starting");
			releasedAt = Date.now();
		} finally {
			releaseRebuilds();
			await settleInFlight();
			fake.rebuild = rebuild;
		}
		const ws = await getWorkspace(id);
		expect(ws.state).toBe("error");
		expect(new Date(ws.updated_at).getTime()).toBeGreaterThanOrEqual(releasedAt);
	},
);

test.skipIf(skip)(
	"a slow maintenance operation does not delay another workspace's start",
	async () => {
		let releaseRebuild = (): void => {};
		const held = new Promise<void>((r) => {
			releaseRebuild = r;
		});
		const rebuild = fake.rebuild.bind(fake);
		let rebuildCalls = 0;
		fake.rebuild = async (name, req) => {
			rebuildCalls++;
			await held;
			return rebuild(name, req);
		};
		const by = await insertTestUser(tdb.db);
		const slow = await insertWorkspace({
			pending_operation: "rebuild",
			pending_operation_at: new Date(Date.now() - 1000).toISOString(),
			pending_operation_by: by,
		});
		const now = new Date();
		try {
			const first = reconcile(tdb.db, fake, cfg, now, { lastRefreshAt: now });
			const outcome = await Promise.race([
				first.then(() => "done"),
				new Promise((r) => setTimeout(() => r("hung"), 2000)),
			]);
			expect(outcome).toBe("done");

			const other = await insertWorkspace({
				state: "stopped",
				desired_state: "running",
			});
			await reconcile(tdb.db, fake, cfg, new Date(now.getTime() + 1000), {
				lastRefreshAt: now,
			});
			await untilState(other, "running");

			// The row with a call in flight gets no second call.
			expect(rebuildCalls).toBe(1);
			expect((await getWorkspace(slow)).pending_operation).toBe("rebuild");
		} finally {
			releaseRebuild();
			await settleInFlight();
			fake.rebuild = rebuild;
		}
		const ws = await getWorkspace(slow);
		expect(ws.state).toBe("stopped");
		expect(ws.pending_operation).toBeNull();
	},
);

test.skipIf(skip)(
	"an archived running workspace is stopped even when it wants to run",
	async () => {
		const id = await insertWorkspace({
			state: "running",
			desired_state: "running",
			archived_at: new Date().toISOString(),
		});
		await insertConnection(id);
		const now = new Date();

		await sweep(tdb.db, fake, cfg, now, { lastRefreshAt: now });

		const ws = await getWorkspace(id);
		expect(ws.state).toBe("stopped");
		expect(fake.calls.some((c) => c.method === "stop")).toBe(true);
	},
);

/** Archive a row the way linking a course account does (SPEC.md §20.1). */
async function archiveLikeALink(id: string): Promise<void> {
	const at = new Date().toISOString();
	await tdb.db
		.updateTable("workspaces")
		.set({ archived_at: at, desired_state: "stopped", updated_at: at })
		.where("id", "=", id)
		.execute();
}

test.skipIf(skip)(
	"a workspace archived while its create is in flight ends stopped and is never started",
	async () => {
		let releaseCreate = (): void => {};
		const held = new Promise<void>((r) => {
			releaseCreate = r;
		});
		const create = fake.create.bind(fake);
		fake.create = async (req) => {
			await held;
			return create(req);
		};
		const id = await insertWorkspace({
			state: "provisioning",
			desired_state: "running",
		});
		await insertConnection(id);
		try {
			const now = new Date();
			await reconcile(tdb.db, fake, cfg, now, { lastRefreshAt: now });
			await archiveLikeALink(id);
			releaseCreate();
			await untilState(id, "stopped");
			for (let i = 0; i < 3; i++) {
				const later = new Date();
				await sweep(tdb.db, fake, cfg, later, { lastRefreshAt: later });
			}
			const ws = await getWorkspace(id);
			expect(ws.state).toBe("stopped");
			expect(ws.archived_at).not.toBeNull();
			expect(fake.calls.some((c) => c.method === "start")).toBe(false);
		} finally {
			releaseCreate();
			fake.create = create;
		}
	},
);

test.skipIf(skip)(
	"a workspace archived while its start is in flight is stopped by the next sweep",
	async () => {
		let releaseStart = (): void => {};
		const held = new Promise<void>((r) => {
			releaseStart = r;
		});
		const start = fake.start.bind(fake);
		fake.start = async (name, req) => {
			await held;
			return start(name, req);
		};
		const id = await insertWorkspace({ state: "stopped", desired_state: "running" });
		await insertConnection(id);
		try {
			const now = new Date();
			await reconcile(tdb.db, fake, cfg, now, { lastRefreshAt: now });
			expect((await getWorkspace(id)).state).toBe("starting");
			await archiveLikeALink(id);
			releaseStart();
			await untilState(id, "running");
			await settleInFlight();
			const later = new Date();
			await sweep(tdb.db, fake, cfg, later, { lastRefreshAt: later });
			const ws = await getWorkspace(id);
			expect(ws.state).toBe("stopped");
			expect(fake.calls.some((c) => c.method === "stop")).toBe(true);
		} finally {
			releaseStart();
			fake.start = start;
		}
	},
	// A dozen real database round trips, slow on a busy host.
	20_000,
);

test.skipIf(skip)("create failure -> error with user-terms message", async () => {
	fake.createResult = new ControllerClientError("STORAGE_FULL", "no space");
	const id = await insertWorkspace({ state: "provisioning" });
	const now = new Date();

	await sweep(tdb.db, fake, cfg, now, { lastRefreshAt: now });

	const ws = await getWorkspace(id);
	expect(ws.state).toBe("error");
	expect(ws.error_code).toBe("STORAGE_FULL");
	expect(ws.error_message).toContain("storage is full");
});

test.skipIf(skip)(
	"a full storage pool keeps the workspace provisioning and retries each sweep",
	async () => {
		const saved = fake.createResult;
		fake.createResult = new ControllerClientError("POOL_FULL", "pool is 91% full");
		const id = await insertWorkspace({ state: "provisioning" });
		const now = new Date();

		await sweep(tdb.db, fake, cfg, now, { lastRefreshAt: now });
		await sweep(tdb.db, fake, cfg, now, { lastRefreshAt: now });

		let ws = await getWorkspace(id);
		expect(ws.state).toBe("provisioning");
		expect(ws.error_code).toBe("POOL_FULL");
		expect(ws.error_message).toBe(
			"There is no room for a new workspace right now. Your administrator has been told.",
		);
		expect(fake.calls.filter((c) => c.method === "create")).toHaveLength(2);
		const refusals = (await getAudits(id)).filter(
			(a) => a.action === "workspace.provision_refused",
		);
		expect(refusals).toHaveLength(1);

		// Space freed: the next sweep creates it and clears the message.
		fake.createResult = saved;
		await sweep(tdb.db, fake, cfg, now, { lastRefreshAt: now });
		ws = await getWorkspace(id);
		expect(ws.state).toBe("stopped");
		expect(ws.error_code).toBeNull();
		expect(ws.error_message).toBeNull();
	},
);

test.skipIf(skip)(
	"restart flow: running -> stopping -> stopped -> desired running -> starting -> running",
	async () => {
		const id = await insertWorkspace({
			state: "running",
			desired_state: "restarting",
		});
		const now = new Date();

		// First sweep: running -> stopping -> stopped (desired set to running).
		await sweep(tdb.db, fake, cfg, now, { lastRefreshAt: now });
		let ws = await getWorkspace(id);
		expect(ws.state).toBe("stopped");
		expect(ws.desired_state).toBe("running");

		// Second sweep: stopped with desired running -> starting -> running.
		await sweep(tdb.db, fake, cfg, now, { lastRefreshAt: now });
		ws = await getWorkspace(id);
		expect(ws.state).toBe("running");
	},
);

test.skipIf(skip)(
	"drift: instance Stopped while row running -> stopped with observed audit",
	async () => {
		const id = await insertWorkspace({
			state: "running",
			desired_state: "running",
			incus_instance_name: "ws-drift-test",
		});
		// Add a connection so the deadline logic does not interfere.
		await insertConnection(id);
		fake.listResult = [{ name: "ws-drift-test", status: "Stopped", ipv4: null }];
		const now = new Date();

		// Force refresh by passing null lastRefreshAt.
		await sweep(tdb.db, fake, cfg, now);

		const ws = await getWorkspace(id);
		expect(ws.state).toBe("stopped");
		const audits = await getAudits(id);
		expect(audits.some((a) => a.action === "workspace.observed_stopped")).toBe(true);
	},
);

test.skipIf(skip)(
	"Stop on an errored workspace whose instance still runs stops the instance",
	async () => {
		const id = await insertWorkspace({
			state: "error",
			desired_state: "stopped",
			incus_instance_name: "ws-error-running",
			error_code: "OPERATION_FAILED",
			error_message: "The workspace could not start.",
		});
		fake.listResult = [{ name: "ws-error-running", status: "Running", ipv4: null }];
		await sweep(tdb.db, fake, cfg, new Date());

		expect(fake.calls.filter((c) => c.method === "stop")).toHaveLength(1);
		const ws = await getWorkspace(id);
		expect(ws.state).toBe("stopped");
		expect(ws.error_code).toBeNull();
		expect(ws.error_message).toBeNull();
	},
);

test.skipIf(skip)(
	"a failed stop of an errored running workspace is tried once per Stop",
	async () => {
		const id = await insertWorkspace({
			state: "error",
			desired_state: "stopped",
			incus_instance_name: "ws-error-running",
			error_code: "OPERATION_FAILED",
			error_message: "The workspace could not start.",
		});
		fake.listResult = [{ name: "ws-error-running", status: "Running", ipv4: null }];
		fake.stopResult = new ControllerClientError("TIMEOUT", "stop timed out");
		const t0 = Date.now();
		await sweep(tdb.db, fake, cfg, new Date(t0));
		const ws = await getWorkspace(id);
		expect(ws.state).toBe("error");
		expect(ws.error_code).toBe(STOP_FAILED_ERROR_CODE);

		await sweep(tdb.db, fake, cfg, new Date(t0 + 20_000));
		expect(fake.calls.filter((c) => c.method === "stop")).toHaveLength(1);
	},
);

test.skipIf(skip)(
	"a Start pressed during the sweep keeps an errored running workspace from being stopped",
	async () => {
		const id = await insertWorkspace({
			state: "error",
			desired_state: "stopped",
			incus_instance_name: "ws-error-running",
			error_code: "OPERATION_FAILED",
			error_message: "The workspace could not start.",
		});
		fake.listResult = [{ name: "ws-error-running", status: "Running", ipv4: null }];
		// The student presses Start right after the sweep read the row.
		let pressed = false;
		const pressStart: KyselyPlugin = {
			transformQuery: (args) => args.node,
			transformResult: async (args) => {
				const read = args.result.rows.some(
					(r) => r.id === id && r.desired_state === "stopped",
				);
				if (read && !pressed) {
					pressed = true;
					await tdb.db
						.updateTable("workspaces")
						.set({ desired_state: "running" })
						.where("id", "=", id)
						.execute();
				}
				return args.result;
			},
		};
		await sweep(tdb.db.withPlugin(pressStart), fake, cfg, new Date());
		expect(pressed).toBe(true);
		expect(fake.calls.filter((c) => c.method === "stop")).toHaveLength(0);
	},
);

test.skipIf(skip)(
	"Stop on an errored workspace whose instance is stopped or gone does nothing",
	async () => {
		const stopped = await insertWorkspace({
			state: "error",
			desired_state: "stopped",
			incus_instance_name: "ws-error-stopped",
			error_message: "The workspace could not start.",
		});
		const gone = await insertWorkspace({
			state: "error",
			desired_state: "stopped",
			incus_instance_name: "ws-error-gone",
			error_message: "The workspace could not start.",
		});
		fake.listResult = [{ name: "ws-error-stopped", status: "Stopped", ipv4: null }];
		await sweep(tdb.db, fake, cfg, new Date());

		expect(fake.calls.filter((c) => c.method === "stop")).toHaveLength(0);
		for (const id of [stopped, gone]) {
			expect((await getWorkspace(id)).state).toBe("error");
		}
	},
);

test.skipIf(skip)(
	"a successful list records when the controller was checked",
	async () => {
		const now = new Date();
		await sweep(tdb.db, fake, cfg, now);
		const row = await tdb.db
			.selectFrom("settings")
			.select("controller_checked_at")
			.where("id", "=", 1)
			.executeTakeFirstOrThrow();
		expect(row.controller_checked_at?.getTime()).toBe(now.getTime());
	},
);

test.skipIf(skip)(
	"a last refresh in the future, after the clock stepped back, refreshes now",
	async () => {
		const now = new Date();
		await sweep(tdb.db, fake, cfg, now, {
			lastRefreshAt: new Date(now.getTime() + 60_000),
		});
		expect(fake.calls.filter((c) => c.method === "list")).toHaveLength(1);
		const row = await tdb.db
			.selectFrom("settings")
			.select("controller_checked_at")
			.where("id", "=", 1)
			.executeTakeFirstOrThrow();
		expect(row.controller_checked_at?.getTime()).toBe(now.getTime());
	},
);

test.skipIf(skip)("a failed list does not record a controller check", async () => {
	fake.listResult = new ControllerClientError("INCUS_UNAVAILABLE", "socket down");
	await sweep(tdb.db, fake, cfg, new Date());
	const row = await tdb.db
		.selectFrom("settings")
		.select("controller_checked_at")
		.where("id", "=", 1)
		.executeTakeFirstOrThrow();
	expect(row.controller_checked_at).toBeNull();
});

/** The controller's seed builder is not a workspace; the sweep leaves it alone. */
test.skipIf(skip)("the Docker seed builder in the list is ignored", async () => {
	const id = await insertWorkspace({
		state: "running",
		desired_state: "running",
		incus_instance_name: "ws-with-builder",
		agent_address: "10.200.0.10",
	});
	await insertConnection(id);
	fake.listResult = [
		{ name: "ws-with-builder", status: "Running", ipv4: "10.200.0.10" },
		{ name: "portikus-seed-builder", status: "Running", ipv4: "10.200.0.99" },
	];
	const now = new Date();

	await sweep(tdb.db, fake, cfg, now);

	expect((await getWorkspace(id)).state).toBe("running");
	expect(fake.calls.filter((c) => c.method !== "list")).toEqual([]);
	const count = await tdb.db
		.selectFrom("workspaces")
		.select((eb) => eb.fn.countAll<string>().as("n"))
		.executeTakeFirstOrThrow();
	expect(Number(count.n)).toBe(1);
	const builderAudits = await tdb.db
		.selectFrom("audit_events")
		.select("action")
		.where("target", "=", "portikus-seed-builder")
		.execute();
	expect(builderAudits).toEqual([]);
});

test.skipIf(skip)("stale starting row resolved from list", async () => {
	const id = await insertWorkspace({
		state: "starting",
		desired_state: "running",
		incus_instance_name: "ws-stale-start",
	});
	fake.listResult = [{ name: "ws-stale-start", status: "Running", ipv4: "10.0.0.5" }];
	const now = new Date();

	await sweep(tdb.db, fake, cfg, now);

	const ws = await getWorkspace(id);
	expect(ws.state).toBe("running");
});

test.skipIf(skip)("compare-and-set skips a row changed underneath", async () => {
	const id = await insertWorkspace({
		state: "stopped",
		desired_state: "running",
	});
	// Change state and desired_state underneath before the sweep.
	// Set desired stopped so the error retry path does not fire either.
	await tdb.db
		.updateTable("workspaces")
		.set({ state: "error", desired_state: "stopped" })
		.where("id", "=", id)
		.execute();

	const now = new Date();
	await sweep(tdb.db, fake, cfg, now, { lastRefreshAt: now });

	// Should not have called start because CAS failed.
	const ws = await getWorkspace(id);
	expect(ws.state).toBe("error");
	expect(fake.calls.some((c) => c.method === "start")).toBe(false);
});

// --- Security and code review regressions ---

test.skipIf(skip)(
	"forced stop is audited even when the row already moved to stopped",
	async () => {
		fake.stopResult = { forced: true };
		const id = await insertWorkspace({
			state: "stopped",
			desired_state: "stopped",
			incus_instance_name: "ws-already-stopped",
		});

		await doStop(tdb.db, fake, cfg, { id, incus_instance_name: "ws-already-stopped" });

		const audits = await getAudits(id);
		expect(audits.some((a) => a.action === "workspace.stop")).toBe(true);
		expect(audits.some((a) => a.action === "workspace.force_stop")).toBe(true);
	},
);

test.skipIf(skip)("an unreachable controller is reported once per streak", async () => {
	fake.listResult = new ControllerClientError("INCUS_UNAVAILABLE", "socket down");
	const id = await insertWorkspace({
		state: "running",
		desired_state: "running",
		incus_instance_name: "ws-unreachable",
	});
	await insertConnection(id);
	const now = new Date();

	const first = await sweep(tdb.db, fake, cfg, now);
	expect(first.controllerUnreachable).toBe(true);
	expect(first.refreshError?.code).toBe("INCUS_UNAVAILABLE");

	// The row keeps its state: an unreachable controller is not an error
	// about the workspace itself.
	expect((await getWorkspace(id)).state).toBe("running");

	const unreachableAudits = await tdb.db
		.selectFrom("audit_events")
		.selectAll()
		.where("action", "=", "controller.unreachable")
		.execute();
	expect(unreachableAudits).toHaveLength(1);

	// Second failure in the same streak does not write another row.
	const later = new Date(now.getTime() + cfg.STATUS_REFRESH_SECONDS * 1000);
	await sweep(tdb.db, fake, cfg, later, {
		lastRefreshAt: first.lastRefreshAt,
		controllerUnreachable: true,
	});
	const stillOne = await tdb.db
		.selectFrom("audit_events")
		.selectAll()
		.where("action", "=", "controller.unreachable")
		.execute();
	expect(stillOne).toHaveLength(1);
});

test.skipIf(skip)("a connect during a stop is not overwritten", async () => {
	const id = await insertWorkspace({
		state: "stopping",
		desired_state: "stopped",
		incus_instance_name: "ws-connect-during-stop",
	});
	const now = new Date();

	// The connect lands while the stop is in flight.
	await insertConnection(id);
	await tdb.db
		.updateTable("workspaces")
		.set({ desired_state: "running" })
		.where("id", "=", id)
		.execute();

	await doStop(tdb.db, fake, cfg, {
		id,
		incus_instance_name: "ws-connect-during-stop",
	});

	let ws = await getWorkspace(id);
	expect(ws.state).toBe("stopped");
	expect(ws.desired_state).toBe("running");

	// The next sweep starts it again.
	fake.listResult = [{ name: "ws-connect-during-stop", status: "Stopped", ipv4: null }];
	await sweep(tdb.db, fake, cfg, new Date(now.getTime() + 1000), {
		lastRefreshAt: now,
	});
	ws = await getWorkspace(id);
	expect(ws.state).toBe("running");
});

test.skipIf(skip)(
	"a connect after the deadline check keeps the workspace wanted",
	async () => {
		const now = new Date();
		const id = await insertWorkspace({
			state: "running",
			desired_state: "running",
			incus_instance_name: "ws-deadline-race",
			shutdown_deadline: new Date(now.getTime() - 1000).toISOString(),
			disconnected_at: new Date(
				now.getTime() - (cfg.SHUTDOWN_GRACE_SECONDS + 1) * 1000,
			).toISOString(),
		});

		// Deadline pass moves it to stopping and stops it.
		await sweep(tdb.db, fake, cfg, now, { lastRefreshAt: now });
		expect((await getWorkspace(id)).state).toBe("stopped");

		// A connect arriving now must bring it back up on the next sweep.
		await insertConnection(id);
		await tdb.db
			.updateTable("workspaces")
			.set({ desired_state: "running" })
			.where("id", "=", id)
			.execute();
		await sweep(tdb.db, fake, cfg, new Date(now.getTime() + 1000), {
			lastRefreshAt: now,
		});
		expect((await getWorkspace(id)).state).toBe("running");
	},
);

test.skipIf(skip)(
	"a tracked instance missing from the list becomes an error",
	async () => {
		const id = await insertWorkspace({
			state: "running",
			desired_state: "running",
			incus_instance_name: "ws-vanished",
		});
		await insertConnection(id);
		fake.listResult = [];
		const now = new Date();

		await sweep(tdb.db, fake, cfg, now);

		const ws = await getWorkspace(id);
		expect(ws.state).toBe("error");
		expect(ws.error_code).toBe("INSTANCE_MISSING");
		const audits = await getAudits(id);
		expect(audits.some((a) => a.action === "workspace.instance_missing")).toBe(true);
	},
);

test.skipIf(skip)("restart on a stopped workspace starts it", async () => {
	const id = await insertWorkspace({
		state: "stopped",
		desired_state: "restarting",
	});
	const now = new Date();

	await sweep(tdb.db, fake, cfg, now, { lastRefreshAt: now });

	const ws = await getWorkspace(id);
	expect(ws.state).toBe("running");
	expect(ws.desired_state).toBe("running");
});

test.skipIf(skip)("a failed start is audited with the controller message", async () => {
	fake.startResult = new ControllerClientError("STORAGE_FULL", "pool is full");
	const id = await insertWorkspace({
		state: "stopped",
		desired_state: "running",
	});
	const now = new Date();

	await sweep(tdb.db, fake, cfg, now, { lastRefreshAt: now });

	const audits = await getAudits(id);
	const failed = audits.find((a) => a.action === "workspace.start_failed");
	expect(failed).toBeDefined();
	expect(JSON.stringify(failed?.metadata)).toContain("pool is full");
	// The user-facing message stays in user terms.
	expect((await getWorkspace(id)).error_message).toContain("storage is full");
});

test.skipIf(skip)("an errored workspace is not retried every second", async () => {
	const now = new Date();
	const id = await insertWorkspace({
		state: "error",
		desired_state: "running",
		error_code: "STORAGE_FULL",
		errored_at: now.toISOString(),
	});

	await sweep(tdb.db, fake, cfg, now, { lastRefreshAt: now });
	expect(fake.calls.some((c) => c.method === "start")).toBe(false);

	const later = new Date(now.getTime() + 11000);
	await sweep(tdb.db, fake, cfg, later, { lastRefreshAt: later });
	expect(fake.calls.some((c) => c.method === "start")).toBe(true);
	expect((await getWorkspace(id)).state).toBe("running");
});

// --- Agent token, agent address, and terminal lifecycle (SPEC 9.7, 23.5) ---

/** Insert a terminal row and return its id. */
async function insertTerminal(
	workspaceId: string,
	endedAt: Date | null = null,
): Promise<string> {
	const row = await tdb.db
		.insertInto("terminals")
		.values({
			workspace_id: workspaceId,
			name: "terminal",
			cwd: "/home/student",
			ended_at: endedAt ? endedAt.toISOString() : null,
		})
		.returning("id")
		.executeTakeFirstOrThrow();
	return row.id;
}

async function getTerminal(id: string) {
	return tdb.db
		.selectFrom("terminals")
		.selectAll()
		.where("id", "=", id)
		.executeTakeFirstOrThrow();
}

test.skipIf(skip)(
	"the agent token is rotated on each start, and the request carries the current value",
	async () => {
		const id = await insertWorkspace({ state: "stopped", desired_state: "running" });
		const now = new Date();

		await sweep(tdb.db, fake, cfg, now, { lastRefreshAt: now });
		const first = (await getWorkspace(id)).agent_token;
		expect(first).toMatch(/^[0-9a-f]{64}$/);

		// Stop it and start it again: the token must be a fresh one.
		await tdb.db
			.updateTable("workspaces")
			.set({ state: "stopped", desired_state: "running" })
			.where("id", "=", id)
			.execute();
		const later = new Date(now.getTime() + 1000);
		await sweep(tdb.db, fake, cfg, later, { lastRefreshAt: later });

		const second = (await getWorkspace(id)).agent_token;
		expect(second).toMatch(/^[0-9a-f]{64}$/);
		expect(second).not.toBe(first);

		const starts = fake.calls.filter((c) => c.method === "start");
		expect(starts).toHaveLength(2);
		expect(starts[0]?.args[1]).toMatchObject({
			timeoutSeconds: cfg.START_TIMEOUT_SECONDS,
			agentToken: first,
		});
		expect(starts[1]?.args[1]).toMatchObject({
			timeoutSeconds: cfg.START_TIMEOUT_SECONDS,
			agentToken: second,
		});
	},
);

test.skipIf(skip)("a successful start records the agent address", async () => {
	fake.startResult = { ipv4: "10.200.0.44" };
	const id = await insertWorkspace({ state: "stopped", desired_state: "running" });
	const now = new Date();

	await sweep(tdb.db, fake, cfg, now, { lastRefreshAt: now });

	expect((await getWorkspace(id)).agent_address).toBe("10.200.0.44");
});

async function errorRowWith(
	instance: { status: "Running" | "Stopped"; ipv4: string | null } | null,
) {
	// Wants to run but has no retry left, so the sweep neither starts nor stops it.
	const id = await insertWorkspace({
		state: "error",
		desired_state: "running",
		start_retries: 5,
		error_code: "START_FAILED",
		agent_address: "10.200.0.44",
	});
	const ws = await getWorkspace(id);
	fake.listResult = instance
		? [{ name: ws.incus_instance_name as string, ...instance }]
		: [];
	const now = new Date();
	await sweep(tdb.db, fake, cfg, now);
	return getWorkspace(id);
}

test.skipIf(skip)(
	"an error row whose instance is stopped loses its agent address",
	async () => {
		const ws = await errorRowWith({ status: "Stopped", ipv4: null });
		expect(ws.agent_address).toBeNull();
		expect(ws.state).toBe("error");
	},
);

test.skipIf(skip)(
	"an error row whose instance runs gets the current address",
	async () => {
		const ws = await errorRowWith({ status: "Running", ipv4: "10.200.0.99" });
		expect(ws.agent_address).toBe("10.200.0.99");
		expect(ws.state).toBe("error");
	},
);

test.skipIf(skip)(
	"an error row whose instance is missing loses its address but keeps its error",
	async () => {
		const ws = await errorRowWith(null);
		expect(ws.agent_address).toBeNull();
		expect(ws.error_code).toBe("START_FAILED");
	},
);

test.skipIf(skip)(
	"a stopped row whose instance is stopped loses its agent address",
	async () => {
		const id = await insertWorkspace({
			state: "stopped",
			agent_address: "10.200.0.44",
		});
		const ws = await getWorkspace(id);
		fake.listResult = [
			{ name: ws.incus_instance_name as string, status: "Stopped", ipv4: null },
		];
		const now = new Date();
		await sweep(tdb.db, fake, cfg, now);
		expect((await getWorkspace(id)).agent_address).toBeNull();
	},
);

test.skipIf(skip)(
	"a running row whose instance has no host-side address loses its old one",
	async () => {
		const id = await insertWorkspace({
			state: "running",
			desired_state: "running",
			agent_address: "10.200.0.44",
		});
		const ws = await getWorkspace(id);
		fake.listResult = [
			{ name: ws.incus_instance_name as string, status: "Running", ipv4: null },
		];
		const now = new Date();
		await sweep(tdb.db, fake, cfg, now);
		const after = await getWorkspace(id);
		// Fail closed: the old address may already be leased to another workspace.
		expect(after.agent_address).toBeNull();
		expect(after.state).toBe("running");
	},
);

test.skipIf(skip)("the drift refresh updates a changed agent address", async () => {
	// Desired running, so no stop call is in flight for the refresh to skip.
	const id = await insertWorkspace({
		state: "running",
		desired_state: "running",
		agent_address: "10.200.0.44",
	});
	const ws = await getWorkspace(id);
	fake.listResult = [
		{
			name: ws.incus_instance_name as string,
			status: "Running",
			ipv4: "10.200.0.99",
		},
	];
	const now = new Date();

	await sweep(tdb.db, fake, cfg, now);

	expect((await getWorkspace(id)).agent_address).toBe("10.200.0.99");
});

test.skipIf(skip)(
	"the grace deadline ends open terminals but leaves ended ones",
	async () => {
		const now = new Date();
		const past = new Date(now.getTime() - 1000);
		const id = await insertWorkspace({
			state: "running",
			desired_state: "running",
			shutdown_deadline: past.toISOString(),
			disconnected_at: new Date(
				now.getTime() - (cfg.SHUTDOWN_GRACE_SECONDS + 1) * 1000,
			).toISOString(),
		});
		const open = await insertTerminal(id);
		const alreadyEnded = await insertTerminal(id, past);

		await sweep(tdb.db, fake, cfg, now, { lastRefreshAt: now });

		expect((await getTerminal(open)).ended_at).not.toBeNull();
		const ended = await getTerminal(alreadyEnded);
		expect(new Date(ended.ended_at as unknown as string).getTime()).toBe(
			past.getTime(),
		);
	},
);

test.skipIf(skip)("an explicit stop ends open terminals", async () => {
	const id = await insertWorkspace({ state: "running", desired_state: "stopped" });
	const open = await insertTerminal(id);
	const now = new Date();

	await sweep(tdb.db, fake, cfg, now, { lastRefreshAt: now });

	expect((await getTerminal(open)).ended_at).not.toBeNull();
});

// --- Live grace period settings (SPEC.md §6.4) ---

/** Insert a running workspace owned by a fresh user; returns both ids. */
async function runningWorkspace(
	userOverrides: { shutdown_grace_seconds?: number | null } = {},
): Promise<{ id: string; ownerId: string }> {
	const ownerId = await insertTestUser(tdb.db, userOverrides);
	const id = await insertWorkspace({
		state: "running",
		desired_state: "running",
		label: testLabel(),
		owner_user_id: ownerId,
	});
	return { id, ownerId };
}

function deadlineMs(value: unknown): number {
	return new Date(value as string).getTime();
}

test.skipIf(skip)("a global grace of 0 never arms a deadline", async () => {
	await setGlobalGrace(0);
	const { id } = await runningWorkspace();
	const now = new Date();

	await sweep(tdb.db, fake, cfg, now, { lastRefreshAt: now });

	const ws = await getWorkspace(id);
	expect(ws.state).toBe("running");
	expect(ws.disconnected_at).not.toBeNull();
	expect(ws.shutdown_deadline).toBeNull();
});

test.skipIf(skip)("setting the grace to 0 clears an armed deadline", async () => {
	const { id } = await runningWorkspace();
	const now = new Date();
	await sweep(tdb.db, fake, cfg, now, { lastRefreshAt: now });
	expect((await getWorkspace(id)).shutdown_deadline).not.toBeNull();

	await setGlobalGrace(0);
	await sweep(tdb.db, fake, cfg, new Date(now.getTime() + 1000), {
		lastRefreshAt: now,
	});

	const ws = await getWorkspace(id);
	expect(ws.state).toBe("running");
	expect(ws.shutdown_deadline).toBeNull();
});

test.skipIf(skip)("raising the grace moves the deadline forward", async () => {
	const { id } = await runningWorkspace();
	const now = new Date();
	await sweep(tdb.db, fake, cfg, now, { lastRefreshAt: now });
	const first = deadlineMs((await getWorkspace(id)).shutdown_deadline);

	await setGlobalGrace(1200);
	await sweep(tdb.db, fake, cfg, new Date(now.getTime() + 1000), {
		lastRefreshAt: now,
	});

	const second = deadlineMs((await getWorkspace(id)).shutdown_deadline);
	expect(second - first).toBe(600_000);
});

test.skipIf(skip)(
	"lowering the grace into the past stops the workspace on that tick",
	async () => {
		const { id } = await runningWorkspace();
		const now = new Date();
		await sweep(tdb.db, fake, cfg, now, { lastRefreshAt: now });

		await setGlobalGrace(60);
		const later = new Date(now.getTime() + 120_000);
		await sweep(tdb.db, fake, cfg, later, { lastRefreshAt: later });

		const ws = await getWorkspace(id);
		expect(ws.state).toBe("stopped");
		expect(fake.calls.some((c) => c.method === "stop")).toBe(true);
	},
);

test.skipIf(skip)(
	"an owner override of 0 keeps that workspace up while another stops",
	async () => {
		const forever = await runningWorkspace({ shutdown_grace_seconds: 0 });
		const mortal = await runningWorkspace();
		const now = new Date();

		await sweep(tdb.db, fake, cfg, now, { lastRefreshAt: now });
		expect((await getWorkspace(forever.id)).shutdown_deadline).toBeNull();

		const later = new Date(now.getTime() + (cfg.SHUTDOWN_GRACE_SECONDS + 1) * 1000);
		await sweep(tdb.db, fake, cfg, later, { lastRefreshAt: later });

		expect((await getWorkspace(forever.id)).state).toBe("running");
		expect((await getWorkspace(mortal.id)).state).toBe("stopped");
	},
);

test.skipIf(skip)("an override of 30 applies even when the global is 0", async () => {
	await setGlobalGrace(0);
	const { id } = await runningWorkspace({ shutdown_grace_seconds: 30 });
	const now = new Date();

	await sweep(tdb.db, fake, cfg, now, { lastRefreshAt: now });
	expect((await getWorkspace(id)).shutdown_deadline).not.toBeNull();

	const later = new Date(now.getTime() + 31_000);
	await sweep(tdb.db, fake, cfg, later, { lastRefreshAt: later });

	expect((await getWorkspace(id)).state).toBe("stopped");
});

test.skipIf(skip)("clearing an override falls back to the global", async () => {
	const { id, ownerId } = await runningWorkspace({ shutdown_grace_seconds: 30 });
	const now = new Date();
	await sweep(tdb.db, fake, cfg, now, { lastRefreshAt: now });
	const withOverride = deadlineMs((await getWorkspace(id)).shutdown_deadline);

	await tdb.db
		.updateTable("users")
		.set({ shutdown_grace_seconds: null })
		.where("id", "=", ownerId)
		.execute();
	await sweep(tdb.db, fake, cfg, new Date(now.getTime() + 1000), {
		lastRefreshAt: now,
	});

	const after = deadlineMs((await getWorkspace(id)).shutdown_deadline);
	expect(after - withOverride).toBe((cfg.SHUTDOWN_GRACE_SECONDS - 30) * 1000);
});

test.skipIf(skip)("without a settings row the config value is used", async () => {
	await tdb.db.deleteFrom("settings").execute();
	const { id } = await runningWorkspace();
	const now = new Date();

	await sweep(tdb.db, fake, cfg, now, { lastRefreshAt: now });

	const ws = await getWorkspace(id);
	const expected = now.getTime() + cfg.SHUTDOWN_GRACE_SECONDS * 1000;
	expect(Math.abs(deadlineMs(ws.shutdown_deadline) - expected)).toBeLessThan(2000);
});

test.skipIf(skip)(
	"restarting a failed workspace clears the stale disconnect timers",
	async () => {
		const now = new Date();
		const id = await insertWorkspace({
			state: "error",
			desired_state: "running",
			disconnected_at: new Date(now.getTime() - 3600_000).toISOString(),
			shutdown_deadline: new Date(now.getTime() - 3000_000).toISOString(),
			// Past the rest period the sweep waits before retrying a start.
			updated_at: new Date(now.getTime() - 60_000).toISOString(),
		});

		await sweep(tdb.db, fake, cfg, now, { lastRefreshAt: now });
		let ws = await getWorkspace(id);
		expect(ws.state).toBe("running");
		expect(ws.disconnected_at).toBeNull();
		expect(ws.shutdown_deadline).toBeNull();

		// A sweep with no connections arms a fresh deadline instead of stopping.
		const later = new Date(now.getTime() + 1000);
		await sweep(tdb.db, fake, cfg, later, { lastRefreshAt: later });

		ws = await getWorkspace(id);
		expect(ws.state).toBe("running");
		expect(deadlineMs(ws.shutdown_deadline)).toBeGreaterThan(later.getTime());
	},
);

test.skipIf(skip)(
	"a start that keeps failing is retried five times, then left in error",
	async () => {
		const { logger: log, lines } = collectingLogger("info");
		fake.startResult = new ControllerClientError("OPERATION_FAILED", "ln exited 1");
		const id = await insertWorkspace({
			state: "error",
			desired_state: "running",
			updated_at: new Date(Date.now() - 60_000).toISOString(),
		});
		const starts = () => fake.calls.filter((c) => c.method === "start").length;
		// A failed start stamps the row with the real clock, so each wait
		// below counts from about the start of the test.
		const sweepAt = async (offsetMs: number) => {
			const now = new Date(Date.now() + offsetMs);
			await sweep(tdb.db, fake, cfg, now, { lastRefreshAt: now, log });
		};

		await sweepAt(0);
		expect(starts()).toBe(1);
		expect((await getWorkspace(id)).start_retries).toBe(1);
		await sweepAt(25_000);
		expect(starts()).toBe(1);
		await sweepAt(31_000);
		expect(starts()).toBe(2);
		await sweepAt(55_000);
		expect(starts()).toBe(2);
		await sweepAt(61_000);
		expect(starts()).toBe(3);
		await sweepAt(115_000);
		expect(starts()).toBe(3);
		await sweepAt(121_000);
		expect(starts()).toBe(4);
		await sweepAt(295_000);
		expect(starts()).toBe(4);
		await sweepAt(301_000);
		expect(starts()).toBe(5);
		// Hours later the sweep still leaves it alone.
		await sweepAt(4 * 3600_000);
		expect(starts()).toBe(5);

		const ws = await getWorkspace(id);
		expect(ws.state).toBe("error");
		expect(ws.start_retries).toBe(5);
		expect(ws.error_message).toBeTruthy();
		const retries = lines.filter((l) => l.msg === "retrying a failed start");
		expect(retries.map((l) => l.attempt)).toEqual([1, 2, 3, 4, 5]);
		const gaveUp = lines.filter((l) => l.msg === "no more automatic start retries");
		expect(gaveUp).toHaveLength(1);
		expect(gaveUp[0]).toMatchObject({ workspaceId: id, retries: 5 });
	},
);

test.skipIf(skip)(
	"the retry count survives a worker restart because it is stored on the row",
	async () => {
		const id = await insertWorkspace({
			state: "error",
			desired_state: "running",
			start_retries: 5,
			error_code: "OPERATION_FAILED",
			error_message: "The workspace could not start.",
			updated_at: new Date(Date.now() - 3 * 3600_000).toISOString(),
		});
		const now = new Date();
		await sweep(tdb.db, fake, cfg, now, { lastRefreshAt: now });
		expect(fake.calls.filter((c) => c.method === "start")).toHaveLength(0);
		const ws = await getWorkspace(id);
		expect(ws.state).toBe("error");
		expect(ws.error_message).toBe("The workspace could not start.");
	},
);

test.skipIf(skip)(
	"a start from stopped is a first attempt, so it does not count as a retry",
	async () => {
		fake.startResult = new ControllerClientError("OPERATION_FAILED", "boom");
		const id = await insertWorkspace({
			state: "stopped",
			desired_state: "running",
			start_retries: 3,
		});
		const now = new Date();
		await sweep(tdb.db, fake, cfg, now, { lastRefreshAt: now });
		const ws = await getWorkspace(id);
		expect(ws.state).toBe("error");
		expect(ws.start_retries).toBe(0);
	},
);

test.skipIf(skip)("a successful start sets the retry count back to zero", async () => {
	const id = await insertWorkspace({
		state: "error",
		desired_state: "running",
		start_retries: 3,
		updated_at: new Date(Date.now() - 3600_000).toISOString(),
	});
	const now = new Date();
	await sweep(tdb.db, fake, cfg, now, { lastRefreshAt: now });
	const ws = await getWorkspace(id);
	expect(ws.state).toBe("running");
	expect(ws.start_retries).toBe(0);
});

test.skipIf(skip)("the agent token never appears in audit metadata", async () => {
	const id = await insertWorkspace({ state: "stopped", desired_state: "running" });
	const now = new Date();

	await sweep(tdb.db, fake, cfg, now, { lastRefreshAt: now });
	const token = (await getWorkspace(id)).agent_token as string;

	const audits = await tdb.db.selectFrom("audit_events").selectAll().execute();
	expect(audits.length).toBeGreaterThan(0);
	for (const row of audits) {
		expect(JSON.stringify(row)).not.toContain(token);
	}
});

test.skipIf(skip)(
	"each live workspace gets one debug line naming its action",
	async () => {
		const { logger: log, lines } = collectingLogger("debug");

		const starting = await insertWorkspace({
			incus_instance_name: "ws-log-a",
			state: "stopped",
			desired_state: "running",
		});
		const idle = await insertWorkspace({
			incus_instance_name: "ws-log-b",
			state: "stopped",
			desired_state: "stopped",
		});
		// Both instances exist, so drift handling leaves them alone.
		fake.listResult = [
			{ name: "ws-log-a", status: "Running", ipv4: "10.0.0.2" },
			{ name: "ws-log-b", status: "Stopped", ipv4: "10.0.0.3" },
		];

		await sweep(tdb.db, fake, cfg, new Date(), { log });

		const decisions = lines.filter((line) => line.msg === "workspace decision");
		expect(decisions.length).toBe(2);
		const byId = new Map(decisions.map((line) => [line.workspaceId, line]));
		expect(byId.get(starting)?.action).toBe("start");
		expect(byId.get(starting)?.state).toBe("stopped");
		expect(byId.get(starting)?.desiredState).toBe("running");
		expect(byId.get(idle)?.action).toBe("none");
		expect(byId.get(idle)).toHaveProperty("shutdownDeadline");
		expect(byId.get(idle)).toHaveProperty("disconnectedAt");
	},
);

/**
 * Counts the debug snapshot query: the only select over every workspace row
 * with no where clause.
 */
class SnapshotCounter implements KyselyPlugin {
	count = 0;
	transformQuery(args: PluginTransformQueryArgs): RootOperationNode {
		const node = args.node as RootOperationNode & {
			where?: unknown;
			selections?: unknown;
		};
		if (
			node.kind === "SelectQueryNode" &&
			!node.where &&
			JSON.stringify(node.selections ?? "").includes("disconnected_at")
		) {
			this.count++;
		}
		return args.node;
	}
	async transformResult(args: { result: unknown }): Promise<never> {
		return args.result as never;
	}
}

test.skipIf(skip)("the debug snapshot query is not issued at info", async () => {
	await insertWorkspace({
		incus_instance_name: "ws-log-c",
		state: "stopped",
		desired_state: "stopped",
	});
	fake.listResult = [{ name: "ws-log-c", status: "Stopped", ipv4: "10.0.0.4" }];

	const counter = new SnapshotCounter();
	const db = tdb.db.withPlugin(counter);

	const { logger: quiet } = collectingLogger("info");
	await reconcile(db, fake, cfg, new Date(), { log: quiet });
	expect(counter.count).toBe(0);

	const { logger: loud } = collectingLogger("debug");
	await reconcile(db, fake, cfg, new Date(), { log: loud });
	expect(counter.count).toBe(1);
});

// --- Maintenance operations (SPEC.md §16.4, §17.2, §22.3; ADR 0021) ---

beforeEach(() => {
	fake.resetDockerResult = null;
	fake.rebuildResult = { imageFingerprint: "rebuilt456" };
});

/** A workspace row with a pending operation asked for by a real user. */
async function insertPending(
	operation: PendingOperation,
	overrides: Partial<Insertable<Database["workspaces"]>> = {},
): Promise<string> {
	const by = await insertTestUser(tdb.db);
	return insertWorkspace({
		pending_operation: operation,
		pending_operation_at: new Date(Date.now() - 1000).toISOString(),
		pending_operation_by: by,
		...overrides,
	});
}

function methods(): string[] {
	return fake.calls.map((c) => c.method);
}

test.skipIf(skip)(
	"reset docker on a running workspace: stop, reset, then restart",
	async () => {
		const id = await insertPending("reset-docker", {
			state: "running",
			desired_state: "running",
		});
		await insertConnection(id);
		const now = new Date();

		// The stop runs in the background, so the reset waits for the next sweep.
		const release = holdStops();
		await reconcile(tdb.db, fake, cfg, now, { lastRefreshAt: now });
		expect(methods()).toEqual(["stop"]);
		release();
		await settleInFlight();
		await sweep(tdb.db, fake, cfg, new Date(), { lastRefreshAt: now });

		expect(methods()).toEqual(["stop", "resetDocker"]);
		expect(fake.calls[1]?.args[1]).toEqual({
			dockerGiB: 20,
		});
		let ws = await getWorkspace(id);
		expect(ws.state).toBe("stopped");
		expect(ws.desired_state).toBe("running");
		expect(ws.pending_operation).toBeNull();
		expect(ws.pending_operation_at).toBeNull();
		const audit = (await getAudits(id)).find(
			(a) => a.action === "workspace.docker_reset",
		);
		expect(audit?.result).toBe("ok");

		await sweep(tdb.db, fake, cfg, new Date(), { lastRefreshAt: now });
		ws = await getWorkspace(id);
		expect(ws.state).toBe("running");
		expect(methods()).toEqual(["stop", "resetDocker", "start"]);
	},
);

test.skipIf(skip)("no start while an operation is pending", async () => {
	const id = await insertPending("reset-docker", { desired_state: "running" });
	const now = new Date();

	await sweep(tdb.db, fake, cfg, now, { lastRefreshAt: now });

	// The start step runs before the operation step, so a start here would
	// have come first.
	expect(methods()).toEqual(["resetDocker"]);
	expect((await getWorkspace(id)).state).toBe("stopped");
});

test.skipIf(skip)("a workspace that should stay stopped stays stopped", async () => {
	const id = await insertPending("reset-docker");
	const now = new Date();

	await sweep(tdb.db, fake, cfg, now, { lastRefreshAt: now });
	await sweep(tdb.db, fake, cfg, new Date(), { lastRefreshAt: now });

	expect(methods()).toEqual(["resetDocker"]);
	expect((await getWorkspace(id)).state).toBe("stopped");
});

test.skipIf(skip)(
	"an errored workspace runs its pending rebuild, not a start retry",
	async () => {
		const id = await insertPending("rebuild", {
			state: "error",
			desired_state: "running",
			error_code: "OPERATION_FAILED",
			error_message: "broken",
			updated_at: new Date(Date.now() - 60_000).toISOString(),
		});
		const now = new Date();

		await sweep(tdb.db, fake, cfg, now, { lastRefreshAt: now });

		expect(methods()).toEqual(["rebuild"]);
		expect(fake.calls[0]?.args[1]).toEqual({
			resetDocker: false,
			dockerGiB: 20,
		});
		const ws = await getWorkspace(id);
		expect(ws.state).toBe("stopped");
		expect(ws.error_code).toBeNull();
		expect(ws.error_message).toBeNull();
		expect(ws.image_version).toBe("rebuilt456");
		expect(ws.pending_operation).toBeNull();
		const audit = (await getAudits(id)).find((a) => a.action === "workspace.rebuilt");
		expect(audit?.result).toBe("ok");
		expect(audit?.metadata).toMatchObject({
			operation: "rebuild",
			imageFingerprint: "rebuilt456",
		});

		await sweep(tdb.db, fake, cfg, new Date(), { lastRefreshAt: now });
		expect((await getWorkspace(id)).state).toBe("running");
	},
);

test.skipIf(skip)(
	"rebuild with reset docker asks the controller for both",
	async () => {
		await insertPending("rebuild-reset-docker");
		const now = new Date();

		await sweep(tdb.db, fake, cfg, now, { lastRefreshAt: now });

		expect(fake.calls[0]).toEqual({
			method: "rebuild",
			args: [expect.any(String), { resetDocker: true, dockerGiB: 20 }],
		});
	},
);

test.skipIf(skip)(
	"a failed rebuild leaves error, a message, and an audit row",
	async () => {
		fake.rebuildResult = FakeControllerClient.error(
			"OPERATION_FAILED",
			"incus said no",
		);
		const id = await insertPending("rebuild", { desired_state: "running" });
		const now = new Date();

		await sweep(tdb.db, fake, cfg, now, { lastRefreshAt: now });

		const ws = await getWorkspace(id);
		expect(ws.state).toBe("error");
		expect(ws.error_code).toBe("OPERATION_FAILED");
		expect(ws.error_message).toMatch(/could not be rebuilt/);
		expect(ws.pending_operation).toBeNull();
		const audit = (await getAudits(id)).find(
			(a) => a.action === "workspace.rebuild_failed",
		);
		expect(audit?.result).toBe("failed");
		expect(audit?.metadata).toMatchObject({ errorCode: "OPERATION_FAILED" });
	},
);

test.skipIf(skip)("a failed docker reset is audited as such", async () => {
	fake.resetDockerResult = FakeControllerClient.error("TIMEOUT");
	const id = await insertPending("reset-docker");
	const now = new Date();

	await sweep(tdb.db, fake, cfg, now, { lastRefreshAt: now });

	const ws = await getWorkspace(id);
	expect(ws.state).toBe("error");
	expect(ws.error_message).toMatch(/Docker could not be reset/);
	const actions = (await getAudits(id)).map((a) => a.action);
	expect(actions).toContain("workspace.docker_reset_failed");
});

test.skipIf(skip)(
	"a running rebuild waits until each active project was tried for a point",
	async () => {
		const id = await insertPending("rebuild", {
			state: "running",
			desired_state: "running",
		});
		await insertConnection(id);
		const project = await tdb.db
			.insertInto("projects")
			.values({
				workspace_id: id,
				slug: "demo",
				name: "demo",
				path: "/home/student/projects/demo",
				source: "new",
			})
			.returning("id")
			.executeTakeFirstOrThrow();
		const now = new Date();

		await sweep(tdb.db, fake, cfg, now, { lastRefreshAt: now });
		expect(methods()).toEqual([]);
		expect((await getWorkspace(id)).state).toBe("running");

		// The recovery loop stamps the project once it has tried.
		await tdb.db
			.updateTable("projects")
			.set({ recovery_checked_at: new Date().toISOString() })
			.where("id", "=", project.id)
			.execute();

		// The stop runs in the background, so the rebuild waits for the next sweep.
		const release = holdStops();
		await reconcile(tdb.db, fake, cfg, new Date(), { lastRefreshAt: now });
		expect(methods()).toEqual(["stop"]);
		release();
		await settleInFlight();
		await sweep(tdb.db, fake, cfg, new Date(), { lastRefreshAt: now });
		expect(methods()).toEqual(["stop", "rebuild"]);
		const ws = await getWorkspace(id);
		expect(ws.state).toBe("stopped");
		expect(ws.desired_state).toBe("running");
	},
);

test.skipIf(skip)(
	"a workspace with no stored sizes is created at the site's sizes",
	async () => {
		await tdb.db
			.insertInto("settings")
			.values({
				id: 1,
				shutdown_grace_seconds: cfg.SHUTDOWN_GRACE_SECONDS,
				workspace_home_gib: 30,
				workspace_docker_gib: 15,
			})
			.onConflict((oc) =>
				oc
					.column("id")
					.doUpdateSet({ workspace_home_gib: 30, workspace_docker_gib: 15 }),
			)
			.execute();
		await insertWorkspace({ state: "provisioning" });
		const now = new Date();

		await sweep(tdb.db, fake, cfg, now, { lastRefreshAt: now });

		const create = fake.calls.find((c) => c.method === "create");
		expect(create?.args[0]).toMatchObject({ homeGiB: 30, dockerGiB: 15 });
	},
);

test.skipIf(skip)("create and start send the recovery volume size", async () => {
	const id = await insertWorkspace({ state: "provisioning", desired_state: "running" });
	const now = new Date();

	await sweep(tdb.db, fake, cfg, now, { lastRefreshAt: now });
	await sweep(tdb.db, fake, cfg, new Date(), { lastRefreshAt: now });

	const create = fake.calls.find((c) => c.method === "create");
	expect(create?.args[0]).toMatchObject({ recoveryGiB: 3 });
	const start = fake.calls.find((c) => c.method === "start");
	expect(start?.args[1]).toMatchObject({ dockerGiB: 20, recoveryGiB: 3 });
	const ws = await getWorkspace(id);
	expect(ws.quota_config).toEqual({ homeGiB: 25, dockerGiB: 20, recoveryGiB: 3 });
});
test.skipIf(skip)(
	"an archived workspace is never started, even when student presence set desired running",
	async () => {
		const now = new Date();
		const archivedAt = new Date(now.getTime() - 60_000).toISOString();
		// What a student's socket leaves behind: a connection and desired running.
		const stopped = await insertWorkspace({
			state: "stopped",
			desired_state: "running",
			archived_at: archivedAt,
		});
		await insertConnection(stopped);
		const errored = await insertWorkspace({
			state: "error",
			desired_state: "restarting",
			archived_at: archivedAt,
			updated_at: new Date(now.getTime() - 3_600_000).toISOString(),
		});

		await sweep(tdb.db, fake, cfg, now, { lastRefreshAt: now });

		expect(fake.calls.filter((c) => c.method === "start")).toEqual([]);
		expect((await getWorkspace(stopped)).state).toBe("stopped");
		expect((await getWorkspace(errored)).state).toBe("error");
	},
);

test.skipIf(skip)(
	"reset docker and start use the Docker size an administrator grew to",
	async () => {
		const id = await insertPending("reset-docker", {
			desired_state: "running",
			quota_config: JSON.stringify({ homeGiB: 25, dockerGiB: 40, recoveryGiB: 3 }),
		});
		const now = new Date();

		await sweep(tdb.db, fake, cfg, now, { lastRefreshAt: now });
		await sweep(tdb.db, fake, cfg, new Date(), { lastRefreshAt: now });

		expect(methods()).toEqual(["resetDocker", "start"]);
		expect(fake.calls[0]?.args[1]).toEqual({ dockerGiB: 40 });
		expect(fake.calls[1]?.args[1]).toMatchObject({ dockerGiB: 40 });
		expect((await getWorkspace(id)).state).toBe("running");
	},
);

test.skipIf(skip)("rebuild uses the row's Docker size too", async () => {
	await insertPending("rebuild-reset-docker", {
		quota_config: JSON.stringify({ homeGiB: 25, dockerGiB: 40 }),
	});
	const now = new Date();

	await sweep(tdb.db, fake, cfg, now, { lastRefreshAt: now });

	expect(fake.calls[0]?.args[1]).toEqual({ resetDocker: true, dockerGiB: 40 });
});

test.skipIf(skip)(
	"an archived workspace with a pending rebuild is rebuilt but never started",
	async () => {
		const now = new Date();
		const archivedAt = new Date(now.getTime() - 60_000).toISOString();
		const stopped = await insertPending("rebuild", {
			desired_state: "running",
			archived_at: archivedAt,
		});
		await insertConnection(stopped);
		const running = await insertPending("rebuild", {
			state: "running",
			desired_state: "running",
			archived_at: archivedAt,
		});

		await sweep(tdb.db, fake, cfg, now, { lastRefreshAt: now });
		await sweep(tdb.db, fake, cfg, new Date(), { lastRefreshAt: now });

		expect(fake.calls.filter((c) => c.method === "start")).toEqual([]);
		expect(fake.calls.filter((c) => c.method === "stop")).toHaveLength(1);
		expect(fake.calls.filter((c) => c.method === "rebuild")).toHaveLength(2);
		for (const id of [stopped, running]) {
			const ws = await getWorkspace(id);
			expect(ws.state).toBe("stopped");
			expect(ws.pending_operation).toBeNull();
		}
	},
);

/** A fake whose starts take `startMs` and which tracks how many overlap. */
class SlowStartController extends FakeControllerClient {
	inFlight = 0;
	maxInFlight = 0;
	failNames = new Set<string>();
	constructor(private readonly startMs: number) {
		super();
	}
	override async start(
		name: string,
		req: Parameters<FakeControllerClient["start"]>[1],
	): Promise<{ ipv4: string }> {
		this.calls.push({ method: "start", args: [name, req] });
		this.inFlight++;
		this.maxInFlight = Math.max(this.maxInFlight, this.inFlight);
		try {
			await new Promise((resolve) => setTimeout(resolve, this.startMs));
			if (this.failNames.has(name)) {
				throw new ControllerClientError("OPERATION_FAILED", "boom");
			}
			return { ipv4: "10.0.0.2" };
		} finally {
			this.inFlight--;
		}
	}
}

/** Starts that finish only when the test lets them, so no clock decides the result. */
class GatedStartController extends FakeControllerClient {
	inFlight = 0;
	maxInFlight = 0;
	private waiting: (() => void)[] = [];
	private onStart: (() => void) | null = null;
	override async start(
		name: string,
		req: Parameters<FakeControllerClient["start"]>[1],
	): Promise<{ ipv4: string }> {
		this.calls.push({ method: "start", args: [name, req] });
		this.inFlight++;
		this.maxInFlight = Math.max(this.maxInFlight, this.inFlight);
		this.onStart?.();
		await new Promise<void>((resolve) => this.waiting.push(resolve));
		this.inFlight--;
		return { ipv4: "10.0.0.2" };
	}
	/** Resolves once `count` starts have begun. */
	async untilStarted(count: number): Promise<void> {
		while (this.starts() < count) {
			await new Promise<void>((resolve) => {
				this.onStart = resolve;
			});
		}
		this.onStart = null;
	}
	/** Lets every start now in flight finish. */
	finishAll(): void {
		for (const resolve of this.waiting.splice(0)) resolve();
	}
	starts(): number {
		return this.calls.filter((c) => c.method === "start").length;
	}
}

test.skipIf(skip)(
	"12 queued starts run six at a time and finish in about two start times",
	async () => {
		const gated = new GatedStartController();
		const ids: string[] = [];
		for (let i = 0; i < 12; i++) {
			ids.push(await insertWorkspace({ state: "stopped", desired_state: "running" }));
		}
		const now = new Date();

		const sweeping = sweep(tdb.db, gated, cfg, now, { lastRefreshAt: now });

		// The first wave: six start together and no seventh begins while they run.
		await gated.untilStarted(6);
		expect(gated.inFlight).toBe(6);
		// When the first wave finishes, the other six start together: two start times in all.
		gated.finishAll();
		await gated.untilStarted(12);
		expect(gated.inFlight).toBe(6);
		gated.finishAll();
		const result = await sweeping;

		// The sweep counts each move into starting; the move to running happens in the background.
		expect(result.transitions).toBe(12);
		expect(gated.maxInFlight).toBe(6);
		for (const id of ids) {
			expect((await getWorkspace(id)).state).toBe("running");
		}
		// No workspace was started twice.
		const names = gated.calls.filter((c) => c.method === "start").map((c) => c.args[0]);
		expect(new Set(names).size).toBe(12);
		expect(names).toHaveLength(12);
	},
);

test.skipIf(skip)("a failing start leaves the parallel others unaffected", async () => {
	const slow = new SlowStartController(50);
	const bad = await insertWorkspace({
		state: "stopped",
		desired_state: "running",
		incus_instance_name: "ws-failing",
	});
	slow.failNames.add("ws-failing");
	const good: string[] = [];
	for (let i = 0; i < 5; i++) {
		good.push(await insertWorkspace({ state: "stopped", desired_state: "running" }));
	}
	const now = new Date();

	await sweep(tdb.db, slow, cfg, now, { lastRefreshAt: now });

	expect((await getWorkspace(bad)).state).toBe("error");
	for (const id of good) {
		expect((await getWorkspace(id)).state).toBe("running");
	}
});

test.skipIf(skip)(
	"a create that meets an unreachable controller once is retried and the workspace runs",
	async () => {
		const flaky = new FakeControllerClient();
		let failures = 1;
		const realCreate = flaky.create.bind(flaky);
		flaky.create = async (req) => {
			if (failures-- > 0) {
				flaky.calls.push({ method: "create", args: [req] });
				throw new ControllerClientError(
					"INCUS_UNAVAILABLE",
					"Controller is unreachable",
				);
			}
			return realCreate(req);
		};
		const id = await insertWorkspace({
			state: "provisioning",
			desired_state: "running",
		});
		const now = new Date();

		// The create runs in the background, so the start follows on the next sweep.
		const options = { lastRefreshAt: now, createRetryDelaysMs: [10, 10] };
		await sweep(tdb.db, flaky, cfg, now, options);
		await sweep(tdb.db, flaky, cfg, new Date(), options);
		expect((await getWorkspace(id)).state).toBe("running");
		expect(flaky.calls.filter((c) => c.method === "create")).toHaveLength(2);
	},
);

test.skipIf(skip)(
	"a create that stays unreachable ends in error after the retries",
	async () => {
		fake.createResult = new ControllerClientError("INCUS_UNAVAILABLE", "unreachable");
		const id = await insertWorkspace({ state: "provisioning" });
		const now = new Date();

		await sweep(tdb.db, fake, cfg, now, {
			lastRefreshAt: now,
			createRetryDelaysMs: [5, 5],
		});

		const ws = await getWorkspace(id);
		expect(ws.state).toBe("error");
		expect(ws.error_code).toBe("INCUS_UNAVAILABLE");
		expect(fake.calls.filter((c) => c.method === "create")).toHaveLength(3);
	},
);

test.skipIf(skip)(
	"a create does not retry a failure that is not transient",
	async () => {
		fake.createResult = new ControllerClientError("STORAGE_FULL", "no space");
		await insertWorkspace({ state: "provisioning" });
		const now = new Date();

		await sweep(tdb.db, fake, cfg, now, {
			lastRefreshAt: now,
			createRetryDelaysMs: [5, 5],
		});

		expect(fake.calls.filter((c) => c.method === "create")).toHaveLength(1);
	},
);

test.skipIf(skip)("an instance that already exists is adopted", async () => {
	fake.createResult = {
		created: false,
		imageFingerprint: "existing789",
		quota: { homeGiB: 25, dockerGiB: 20 },
	};
	const id = await insertWorkspace({ state: "provisioning" });
	const now = new Date();

	await sweep(tdb.db, fake, cfg, now, { lastRefreshAt: now });

	const ws = await getWorkspace(id);
	expect(ws.state).toBe("stopped");
	expect(ws.image_version).toBe("existing789");
	const audits = await getAudits(id);
	expect(audits.some((a) => a.action === "workspace.provisioned")).toBe(true);
});

// --- Idle stop and the resource guard at start and stop (ADR 0032) ---

const MIN = 60_000;

async function setIdleMinutes(minutes: number): Promise<void> {
	await tdb.db.updateTable("settings").set({ idle_stop_minutes: minutes }).execute();
}

/** A running workspace with a browser connected and its last activity `idleFor` ms ago. */
async function activeWorkspace(
	now: Date,
	idleFor: number,
	overrides: Record<string, unknown> = {},
): Promise<string> {
	const id = await insertWorkspace({
		state: "running",
		desired_state: "running",
		last_activity_at: new Date(now.getTime() - idleFor).toISOString(),
		...overrides,
	});
	await insertConnection(id, now);
	return id;
}

async function sweepAt(at: Date): Promise<void> {
	// Keep the browser's connection fresh, as its heartbeats would.
	await tdb.db
		.updateTable("workspace_connections")
		.set({ last_seen_at: at.toISOString() })
		.execute();
	await sweep(tdb.db, fake, cfg, at, { lastRefreshAt: at });
}

test.skipIf(skip)(
	"idle for the idle time warns, and stops five minutes later with a browser connected",
	async () => {
		const now = new Date();
		const id = await activeWorkspace(now, 59 * MIN);
		await sweepAt(now);
		expect((await getWorkspace(id)).idle_stop_at).toBeNull();

		const warnAt = new Date(now.getTime() + MIN);
		await sweepAt(warnAt);
		const warned = await getWorkspace(id);
		expect(warned.state).toBe("running");
		expect(warned.idle_stop_at?.getTime()).toBe(warnAt.getTime() + 5 * MIN);

		await sweepAt(new Date(warnAt.getTime() + 5 * MIN - 1000));
		expect((await getWorkspace(id)).state).toBe("running");

		await sweepAt(new Date(warnAt.getTime() + 5 * MIN));
		const stopped = await getWorkspace(id);
		expect(stopped.state).toBe("stopped");
		expect(stopped.desired_state).toBe("stopped");
		expect(stopped.idle_stop_at).toBeNull();
		expect(fake.calls.some((c) => c.method === "stop")).toBe(true);
		const idleAudits = (await getAudits(id)).filter(
			(a) => a.action === "workspace.idle_stopped",
		);
		expect(idleAudits.map((a) => [a.actor, a.metadata])).toEqual([
			["worker", { idleMinutes: 60 }],
		]);
	},
);

test.skipIf(skip)("activity after the warning cancels the stop", async () => {
	const now = new Date();
	const id = await activeWorkspace(now, 60 * MIN);
	await sweepAt(now);
	expect((await getWorkspace(id)).idle_stop_at).not.toBeNull();

	// What the API does on activity.
	const answered = new Date(now.getTime() + 2 * MIN);
	await tdb.db
		.updateTable("workspaces")
		.set({ last_activity_at: answered.toISOString(), idle_stop_at: null })
		.where("id", "=", id)
		.execute();
	await sweepAt(new Date(now.getTime() + 6 * MIN));
	const ws = await getWorkspace(id);
	expect(ws.state).toBe("running");
	expect(ws.idle_stop_at).toBeNull();
});

test.skipIf(skip)("activity every few minutes never stops by idle", async () => {
	await setIdleMinutes(10);
	const start = new Date();
	const id = await activeWorkspace(start, 0);
	for (let minute = 1; minute <= 60; minute++) {
		const at = new Date(start.getTime() + minute * MIN);
		if (minute % 7 === 0) {
			await tdb.db
				.updateTable("workspaces")
				.set({ last_activity_at: at.toISOString(), idle_stop_at: null })
				.where("id", "=", id)
				.execute();
		}
		await sweepAt(at);
	}
	const ws = await getWorkspace(id);
	expect(ws.state).toBe("running");
	expect(ws.idle_stop_at).toBeNull();
});

test.skipIf(skip)("a platform idle time of 0 never stops by idle", async () => {
	await setIdleMinutes(0);
	const now = new Date();
	const id = await activeWorkspace(now, 24 * 60 * MIN);
	await sweepAt(now);
	await sweepAt(new Date(now.getTime() + 10 * MIN));
	const ws = await getWorkspace(id);
	expect(ws.state).toBe("running");
	expect(ws.idle_stop_at).toBeNull();
});

test.skipIf(skip)("a workspace override of 0 never stops by idle", async () => {
	const now = new Date();
	const id = await activeWorkspace(now, 24 * 60 * MIN, {
		guard_config: JSON.stringify({ idleStopMinutes: 0 }),
	});
	await sweepAt(now);
	await sweepAt(new Date(now.getTime() + 10 * MIN));
	const ws = await getWorkspace(id);
	expect(ws.idle_stop_at).toBeNull();
	expect(ws.state).toBe("running");
});

test.skipIf(skip)("setting idle to 0 after the warning withdraws it", async () => {
	const now = new Date();
	const id = await activeWorkspace(now, 60 * MIN);
	await sweepAt(now);
	expect((await getWorkspace(id)).idle_stop_at).not.toBeNull();
	await setIdleMinutes(0);
	await sweepAt(new Date(now.getTime() + 10 * MIN));
	const ws = await getWorkspace(id);
	expect(ws.idle_stop_at).toBeNull();
	expect(ws.state).toBe("running");
});

test.skipIf(skip)(
	"raising the idle time after the warning withdraws it on the next sweep",
	async () => {
		const now = new Date();
		const id = await activeWorkspace(now, 60 * MIN);
		await sweepAt(now);
		expect((await getWorkspace(id)).idle_stop_at).not.toBeNull();

		await setIdleMinutes(120);
		await sweepAt(new Date(now.getTime() + MIN));
		expect((await getWorkspace(id)).idle_stop_at).toBeNull();

		await sweepAt(new Date(now.getTime() + 6 * MIN));
		const ws = await getWorkspace(id);
		expect(ws.state).toBe("running");
		expect(ws.idle_stop_at).toBeNull();
	},
);

test.skipIf(skip)(
	"a longer override added after the warning withdraws it on the next sweep",
	async () => {
		const now = new Date();
		const id = await activeWorkspace(now, 60 * MIN);
		await sweepAt(now);
		expect((await getWorkspace(id)).idle_stop_at).not.toBeNull();

		await tdb.db
			.updateTable("workspaces")
			.set({ guard_config: JSON.stringify({ idleStopMinutes: 240 }) })
			.where("id", "=", id)
			.execute();
		await sweepAt(new Date(now.getTime() + 6 * MIN));
		const ws = await getWorkspace(id);
		expect(ws.state).toBe("running");
		expect(ws.idle_stop_at).toBeNull();
	},
);

test.skipIf(skip)("a workspace override wins over the platform value", async () => {
	const now = new Date();
	const shorter = await activeWorkspace(now, 20 * MIN, {
		guard_config: JSON.stringify({ idleStopMinutes: 15 }),
	});
	const longer = await activeWorkspace(now, 90 * MIN, {
		guard_config: JSON.stringify({ idleStopMinutes: 120 }),
	});
	const platform = await activeWorkspace(now, 20 * MIN);
	await sweepAt(now);
	expect((await getWorkspace(shorter)).idle_stop_at).not.toBeNull();
	expect((await getWorkspace(longer)).idle_stop_at).toBeNull();
	expect((await getWorkspace(platform)).idle_stop_at).toBeNull();
});

test.skipIf(skip)("a shortened setting warns rather than stops", async () => {
	const now = new Date();
	const id = await activeWorkspace(now, 50 * MIN);
	await sweepAt(now);
	await setIdleMinutes(10);
	const later = new Date(now.getTime() + 1000);
	await sweepAt(later);
	const ws = await getWorkspace(id);
	expect(ws.state).toBe("running");
	expect(ws.idle_stop_at?.getTime()).toBe(later.getTime() + 5 * MIN);
});

test.skipIf(skip)(
	"with no browser the grace period stops the workspace first",
	async () => {
		const now = new Date();
		const id = await insertWorkspace({
			state: "running",
			desired_state: "running",
			last_activity_at: now.toISOString(),
		});
		await sweep(tdb.db, fake, cfg, now, { lastRefreshAt: now });
		const later = new Date(now.getTime() + cfg.SHUTDOWN_GRACE_SECONDS * 1000);
		await sweep(tdb.db, fake, cfg, later, { lastRefreshAt: later });
		const ws = await getWorkspace(id);
		expect(ws.state).toBe("stopped");
		const actions = (await getAudits(id)).map((a) => a.action);
		expect(actions).not.toContain("workspace.idle_stopped");
	},
);

test.skipIf(skip)(
	"a start sets last activity to the start time and clears the warning",
	async () => {
		const now = new Date();
		const id = await insertWorkspace({
			state: "stopped",
			desired_state: "running",
			last_activity_at: new Date(now.getTime() - 5 * 60 * MIN).toISOString(),
			idle_stop_at: new Date(now.getTime() - MIN).toISOString(),
		});
		await insertConnection(id, now);
		await sweep(tdb.db, fake, cfg, now, { lastRefreshAt: now });
		const ws = await getWorkspace(id);
		expect(ws.state).toBe("running");
		expect(ws.last_activity_at?.getTime()).toBeGreaterThanOrEqual(now.getTime());
		expect(ws.idle_stop_at).toBeNull();
	},
);

const THROTTLE = {
	at: "2026-09-25T12:00:00.000Z",
	averagePercent: 99.5,
	thresholdPercent: 80,
	windowMinutes: 30,
	sharePercent: 25,
	allowance: "100ms/100ms",
};
const FLAG = {
	at: "2026-09-25T12:00:00.000Z",
	averagePercent: 93,
	thresholdPercent: 90,
	windowMinutes: 30,
};

async function addSample(
	workspaceId: string,
	observedAt = "2026-09-25T11:59:00.000Z",
): Promise<void> {
	await tdb.db
		.insertInto("workspace_usage_samples")
		.values({
			workspace_id: workspaceId,
			observed_at: observedAt,
			cpu_usage_ns: 1,
			cpu_limit: 4,
			memory_bytes: 1,
			memory_limit_bytes: 2,
		})
		.execute();
}

async function sampleRows(workspaceId: string): Promise<number> {
	const rows = await tdb.db
		.selectFrom("workspace_usage_samples")
		.select("id")
		.where("workspace_id", "=", workspaceId)
		.execute();
	return rows.length;
}

test.skipIf(skip)(
	"a stop clears the throttle, the flag and the samples from before the throttle, and audits each",
	async () => {
		const id = await insertWorkspace({
			state: "running",
			desired_state: "stopped",
			cpu_throttle: JSON.stringify(THROTTLE),
			memory_flag: JSON.stringify(FLAG),
		});
		await addSample(id);
		await addSample(id, "2026-09-25T12:01:00.000Z");
		const now = new Date();
		await sweep(tdb.db, fake, cfg, now, { lastRefreshAt: now });

		const ws = await getWorkspace(id);
		expect(ws.state).toBe("stopped");
		expect(ws.cpu_throttle).toBeNull();
		expect(ws.memory_flag).toBeNull();
		// Only the sample taken after the throttle survives: a restart starts fresh.
		expect(await sampleRows(id)).toBe(1);
		const guardAudits = (await getAudits(id))
			.filter((a) => a.action !== "workspace.stop")
			.map((a) => [a.action, a.actor, a.metadata]);
		expect(guardAudits).toEqual([
			["workspace.cpu_throttle_lifted", "worker", { reason: "stopped" }],
			["workspace.memory_flag_cleared", "worker", { reason: "stopped" }],
		]);
	},
);

test.skipIf(skip)(
	"a held throttle survives a stop and start, and the start carries its allowance (SPEC.md §19.4)",
	async () => {
		const held = { ...THROTTLE, held: { count: 3, hours: 24 } };
		const id = await insertWorkspace({
			state: "running",
			desired_state: "stopped",
			cpu_throttle: JSON.stringify(held),
			memory_flag: JSON.stringify(FLAG),
		});
		await addSample(id);
		await addSample(id, "2026-09-25T12:01:00.000Z");
		const now = new Date();
		await sweep(tdb.db, fake, cfg, now, { lastRefreshAt: now });

		let ws = await getWorkspace(id);
		expect(ws.state).toBe("stopped");
		expect(ws.cpu_throttle).toEqual(held);
		expect(ws.memory_flag).toBeNull();
		// The samples stay so the idle lift can still judge the throttle.
		expect(await sampleRows(id)).toBe(2);
		expect((await getAudits(id)).map((a) => a.action)).not.toContain(
			"workspace.cpu_throttle_lifted",
		);

		await tdb.db
			.updateTable("workspaces")
			.set({ desired_state: "running" })
			.where("id", "=", id)
			.execute();
		await insertConnection(id);
		const later = new Date(now.getTime() + 1000);
		await sweep(tdb.db, fake, cfg, later, { lastRefreshAt: later });
		ws = await getWorkspace(id);
		expect(ws.state).toBe("running");
		expect(ws.cpu_throttle).toEqual(held);
		const startCall = fake.calls.find((c) => c.method === "start");
		expect(startCall?.args[1]).toMatchObject({ cpuAllowance: "100ms/100ms" });
	},
);

test.skipIf(skip)("a start without a held throttle sends no allowance", async () => {
	const id = await insertWorkspace({ state: "stopped", desired_state: "running" });
	await insertConnection(id);
	const now = new Date();
	await sweep(tdb.db, fake, cfg, now, { lastRefreshAt: now });
	const startCall = fake.calls.find((c) => c.method === "start");
	expect(
		((startCall?.args[1] ?? {}) as { cpuAllowance?: string }).cpuAllowance,
	).toBeUndefined();
});

test.skipIf(skip)(
	"a stop with nothing to clear writes no guard audit and keeps the samples",
	async () => {
		const id = await insertWorkspace({ state: "running", desired_state: "stopped" });
		await addSample(id);
		const now = new Date();
		await sweep(tdb.db, fake, cfg, now, { lastRefreshAt: now });
		expect((await getAudits(id)).map((a) => a.action)).toEqual(["workspace.stop"]);
		// Usage is remembered across restarts.
		expect(await sampleRows(id)).toBe(1);
	},
);

test.skipIf(skip)(
	"a stop seen in the instance list clears the throttle too",
	async () => {
		const instance = "ws-observed-stop";
		const id = await insertWorkspace({
			state: "running",
			desired_state: "running",
			incus_instance_name: instance,
			cpu_throttle: JSON.stringify(THROTTLE),
		});
		await insertConnection(id);
		await addSample(id);
		fake.listResult = [{ name: instance, status: "Stopped", ipv4: null }];
		await sweep(tdb.db, fake, cfg, new Date());

		const ws = await getWorkspace(id);
		expect(ws.state).toBe("stopped");
		expect(ws.cpu_throttle).toBeNull();
		expect(await sampleRows(id)).toBe(0);
		expect((await getAudits(id)).map((a) => a.action)).toContain(
			"workspace.cpu_throttle_lifted",
		);
	},
);

test.skipIf(skip)(
	"a hung stop does not delay the next sweep's start",
	async () => {
		const release = holdStops();
		const now = new Date();
		const stuck = await insertWorkspace({ state: "running", desired_state: "stopped" });
		await reconcile(tdb.db, fake, cfg, now, { lastRefreshAt: now });
		expect((await getWorkspace(stuck)).state).toBe("stopping");

		const other = await insertWorkspace({ state: "stopped", desired_state: "running" });
		await insertConnection(other);
		const second = reconcile(tdb.db, fake, cfg, new Date(now.getTime() + 1000), {
			lastRefreshAt: now,
		});
		const outcome = await Promise.race([
			second.then(() => "done"),
			new Promise((r) => setTimeout(() => r("hung"), 8000)),
		]);
		expect(outcome).toBe("done");
		// The start itself runs in the background, beside the stuck stop.
		await untilState(other, "running");

		release();
		await settleInFlight();
		expect((await getWorkspace(stuck)).state).toBe("stopped");
	},
	15_000,
);

test.skipIf(skip)("the list check leaves a stop in flight alone", async () => {
	const release = holdStops();
	const now = new Date();
	const name = "ws-stop-in-flight";
	const id = await insertWorkspace({
		state: "running",
		desired_state: "stopped",
		incus_instance_name: name,
	});
	await reconcile(tdb.db, fake, cfg, now, { lastRefreshAt: now });

	// The instance still reads Running while its stop is under way.
	fake.listResult = [{ name, status: "Running", ipv4: "10.0.0.9" }];
	await reconcile(tdb.db, fake, cfg, new Date(now.getTime() + 60_000));
	expect((await getWorkspace(id)).state).toBe("stopping");

	release();
	await settleInFlight();
	expect((await getWorkspace(id)).state).toBe("stopped");
});

test.skipIf(skip)(
	"a stop that ends while the list is read is not undone by the stale list",
	async () => {
		const release = holdStops();
		const now = new Date();
		const name = "ws-stop-during-list";
		const id = await insertWorkspace({
			state: "running",
			desired_state: "stopped",
			incus_instance_name: name,
		});
		await reconcile(tdb.db, fake, cfg, now, { lastRefreshAt: now });
		expect((await getWorkspace(id)).state).toBe("stopping");

		// The list was taken before the stop finished, so it still says Running.
		const list = fake.list;
		fake.list = async () => {
			release();
			await settleInFlight();
			return [{ name, status: "Running", ipv4: "10.0.0.9" }];
		};
		try {
			await reconcile(tdb.db, fake, cfg, new Date(now.getTime() + 60_000));
		} finally {
			fake.list = list;
		}

		expect((await getWorkspace(id)).state).toBe("stopped");
		expect((await getAudits(id)).map((a) => a.action)).not.toContain(
			"workspace.observed_running",
		);
	},
);

test.skipIf(skip)("a stop records the time it finished, not the sweep's", async () => {
	const release = holdStops();
	const sweepAt = new Date(Date.now() - 60 * 60 * 1000);
	const id = await insertWorkspace({
		state: "running",
		desired_state: "stopped",
		incus_instance_name: "ws-stop-time",
	});
	await reconcile(tdb.db, fake, cfg, sweepAt, { lastRefreshAt: sweepAt });
	const beforeRelease = Date.now();
	release();
	await settleInFlight();
	const ws = await getWorkspace(id);
	expect(ws.state).toBe("stopped");
	expect(new Date(ws.updated_at).getTime()).toBeGreaterThanOrEqual(beforeRelease);
});

// --- Keep running until ---

const HOUR = 60 * MIN;

/** One sweep at `at` with no browser connected; the drift refresh counts as fresh. */
async function sweepHeld(at: Date): Promise<void> {
	await sweep(tdb.db, fake, cfg, at, { lastRefreshAt: at });
}

/** A running workspace with no browser, idle `idleFor` ms, holding until `until`. */
async function heldWorkspace(
	now: Date,
	idleFor: number,
	until: Date,
	overrides: Record<string, unknown> = {},
): Promise<string> {
	return insertWorkspace({
		state: "running",
		desired_state: "running",
		last_activity_at: new Date(now.getTime() - idleFor).toISOString(),
		keep_running_until: until.toISOString(),
		...overrides,
	});
}

async function keepRunningAudits(id: string) {
	return (await getAudits(id))
		.filter((a) => a.action.startsWith("workspace.keep_running"))
		.map((a) => [a.action, a.metadata]);
}

test.skipIf(skip)(
	"a hold keeps a disconnected, idle workspace up with neither timer armed",
	async () => {
		await setIdleMinutes(10);
		const now = new Date();
		const until = new Date(now.getTime() + 8 * HOUR);
		const id = await heldWorkspace(now, 2 * HOUR, until, {
			idle_stop_at: new Date(now.getTime() + MIN).toISOString(),
		});

		for (const offset of [0, 30 * MIN, 4 * HOUR, 8 * HOUR - 1000]) {
			await sweepHeld(new Date(now.getTime() + offset));
			const ws = await getWorkspace(id);
			expect(ws.state).toBe("running");
			expect(ws.shutdown_deadline).toBeNull();
			expect(ws.idle_stop_at).toBeNull();
		}
		expect(fake.calls.some((c) => c.method === "stop")).toBe(false);
	},
);

test.skipIf(skip)(
	"when a hold ends both timers start from its end, and Still working? comes first",
	async () => {
		await setIdleMinutes(10);
		const now = new Date();
		const until = new Date(now.getTime() + HOUR);
		const id = await heldWorkspace(now, 3 * HOUR, until);
		await sweepHeld(now);
		expect((await getWorkspace(id)).disconnected_at).not.toBeNull();

		await sweepHeld(new Date(until.getTime() + 1000));
		const ended = await getWorkspace(id);
		expect(ended.state).toBe("running");
		expect(ended.keep_running_until).toBeNull();
		expect(ended.last_activity_at?.getTime()).toBe(until.getTime());
		expect(ended.disconnected_at?.getTime()).toBe(until.getTime());
		expect(ended.shutdown_deadline?.getTime()).toBe(until.getTime() + 600_000);
		expect(ended.idle_stop_at).toBeNull();
		expect(await keepRunningAudits(id)).toEqual([
			["workspace.keep_running_ended", { reason: "expired" }],
		]);

		// The idle time after the hold's end warns rather than stops.
		await setGlobalGrace(0);
		const warnAt = new Date(until.getTime() + 10 * MIN);
		await sweepHeld(warnAt);
		const warned = await getWorkspace(id);
		expect(warned.state).toBe("running");
		expect(warned.idle_stop_at?.getTime()).toBe(warnAt.getTime() + 5 * MIN);
	},
);

test.skipIf(skip)("a lowered cap cuts a hold to the cap from now", async () => {
	const now = new Date();
	const id = await heldWorkspace(now, 0, new Date(now.getTime() + 10 * HOUR));
	await tdb.db.updateTable("settings").set({ keep_running_max_hours: 2 }).execute();

	await sweepHeld(now);

	const ws = await getWorkspace(id);
	expect(ws.keep_running_until?.getTime()).toBe(now.getTime() + 2 * HOUR);
	expect(await keepRunningAudits(id)).toEqual([
		[
			"workspace.keep_running_set",
			{
				until: new Date(now.getTime() + 2 * HOUR).toISOString(),
				reason: "cut_by_cap",
				maxHours: 2,
			},
		],
	]);
});

test.skipIf(skip)("a hold the student ended stays ended through the cut", async () => {
	const now = new Date();
	const id = await heldWorkspace(now, 0, new Date(now.getTime() + 10 * HOUR));
	await tdb.db.updateTable("settings").set({ keep_running_max_hours: 2 }).execute();
	await tdb.db
		.updateTable("workspaces")
		.set({ keep_running_until: null })
		.where("id", "=", id)
		.execute();

	await settleKeepRunning(tdb.db, now);

	expect((await getWorkspace(id)).keep_running_until).toBeNull();
	expect(await keepRunningAudits(id)).toEqual([]);
});

test.skipIf(skip)(
	"a student's end committed while the cut waits on the row is not undone",
	async () => {
		const now = new Date();
		const id = await heldWorkspace(now, 0, new Date(now.getTime() + 10 * HOUR));
		await tdb.db.updateTable("settings").set({ keep_running_max_hours: 2 }).execute();

		let settle: Promise<void> | undefined;
		await tdb.db.transaction().execute(async (trx) => {
			await trx
				.updateTable("workspaces")
				.set({ keep_running_until: null })
				.where("id", "=", id)
				.execute();
			// The cut blocks on the row lock until this transaction commits.
			settle = settleKeepRunning(tdb.db, now);
			await new Promise((resolve) => setTimeout(resolve, 200));
		});
		await settle;

		expect((await getWorkspace(id)).keep_running_until).toBeNull();
	},
);

test.skipIf(skip)("a workspace's cap override wins over the site cap", async () => {
	const now = new Date();
	const id = await heldWorkspace(now, 0, new Date(now.getTime() + 5 * HOUR), {
		guard_config: JSON.stringify({ keepRunningMaxHours: 1 }),
	});

	await sweepHeld(now);

	expect((await getWorkspace(id)).keep_running_until?.getTime()).toBe(
		now.getTime() + HOUR,
	);
});

test.skipIf(skip)(
	"a cap of 0 ends a hold, and the timers start from then",
	async () => {
		const now = new Date();
		const id = await heldWorkspace(now, 2 * HOUR, new Date(now.getTime() + HOUR));
		await tdb.db.updateTable("settings").set({ keep_running_max_hours: 0 }).execute();

		await sweepHeld(now);

		const ws = await getWorkspace(id);
		expect(ws.keep_running_until).toBeNull();
		expect(ws.last_activity_at?.getTime()).toBe(now.getTime());
		expect(ws.shutdown_deadline?.getTime()).toBe(now.getTime() + 600_000);
		expect(await keepRunningAudits(id)).toEqual([
			["workspace.keep_running_ended", { reason: "cut_by_cap" }],
		]);
	},
);

test.skipIf(skip)("a hold does not lift a CPU throttle", async () => {
	const now = new Date();
	const throttle = {
		at: now.toISOString(),
		averagePercent: 95,
		thresholdPercent: 80,
		windowMinutes: 30,
		sharePercent: 25,
		allowance: "50ms/100ms",
	};
	const id = await heldWorkspace(now, 0, new Date(now.getTime() + HOUR), {
		cpu_throttle: JSON.stringify(throttle),
	});

	await sweepHeld(now);

	expect((await getWorkspace(id)).cpu_throttle).toEqual(throttle);
});

/** Pins of the list refresh's remaining branches (SPEC.md section 6.5). */
test.skipIf(skip)("drift: instance Running while row stopped -> running", async () => {
	const id = await insertWorkspace({
		state: "stopped",
		desired_state: "stopped",
		incus_instance_name: "ws-drift-up",
	});
	fake.listResult = [{ name: "ws-drift-up", status: "Running", ipv4: "10.0.0.7" }];

	await sweep(tdb.db, fake, cfg, new Date());

	const ws = await getWorkspace(id);
	expect(ws.state).toBe("running");
	expect(ws.agent_address).toBe("10.0.0.7");
	expect((await getAudits(id)).map((a) => a.action)).toContain(
		"workspace.observed_running",
	);
});

test.skipIf(skip)(
	"a starting row whose instance is Stopped becomes an error",
	async () => {
		const id = await insertWorkspace({
			state: "starting",
			desired_state: "running",
			incus_instance_name: "ws-start-failed",
		});
		fake.listResult = [{ name: "ws-start-failed", status: "Stopped", ipv4: null }];

		await sweep(tdb.db, fake, cfg, new Date());

		const ws = await getWorkspace(id);
		expect(ws.state).toBe("error");
		expect(ws.error_code).toBe("OPERATION_FAILED");
		const audit = (await getAudits(id)).find(
			(a) => a.action === "workspace.start_failed",
		);
		expect(audit?.metadata).toEqual({ resolvedFromList: true });
	},
);

test.skipIf(skip)(
	"a stopping row whose instance is Stopped becomes stopped",
	async () => {
		const id = await insertWorkspace({
			state: "stopping",
			desired_state: "stopped",
			incus_instance_name: "ws-stop-done",
		});
		fake.listResult = [{ name: "ws-stop-done", status: "Stopped", ipv4: null }];

		await sweep(tdb.db, fake, cfg, new Date());

		expect((await getWorkspace(id)).state).toBe("stopped");
		const audit = (await getAudits(id)).find((a) => a.action === "workspace.stop");
		expect(audit?.metadata).toEqual({ resolvedFromList: true });
	},
);

test.skipIf(skip)(
	"a stopping row whose instance is Running becomes running",
	async () => {
		const id = await insertWorkspace({
			state: "stopping",
			desired_state: "running",
			incus_instance_name: "ws-stop-undone",
		});
		await insertConnection(id);
		fake.listResult = [{ name: "ws-stop-undone", status: "Running", ipv4: "10.0.0.8" }];

		await sweep(tdb.db, fake, cfg, new Date());

		expect((await getWorkspace(id)).state).toBe("running");
		const audit = (await getAudits(id)).find(
			(a) => a.action === "workspace.observed_running",
		);
		expect(audit?.metadata).toEqual({ resolvedFromList: true });
	},
);

// SPEC.md section 6.4: a hold keeps the workspace running, even one set while
// the sweep is past its deadline maths and about to stop the workspace.
test.skipIf(skip)(
	"a hold committed while the grace stop waits on the row is not overridden",
	async () => {
		const now = new Date();
		const id = await insertWorkspace({
			state: "running",
			desired_state: "running",
			last_activity_at: now.toISOString(),
			disconnected_at: new Date(now.getTime() - 700_000).toISOString(),
			shutdown_deadline: new Date(now.getTime() - 100_000).toISOString(),
		});

		let swept: Promise<unknown> | undefined;
		await tdb.db.transaction().execute(async (trx) => {
			// As the API sets a hold: the deadline is left for the next sweep.
			await trx
				.updateTable("workspaces")
				.set({ keep_running_until: new Date(now.getTime() + HOUR).toISOString() })
				.where("id", "=", id)
				.execute();
			// The grace stop blocks on the row lock until this transaction commits.
			swept = sweepHeld(now);
			await new Promise((resolve) => setTimeout(resolve, 300));
		});
		await swept;

		expect((await getWorkspace(id)).state).toBe("running");
		await sweepHeld(now);
		const ws = await getWorkspace(id);
		expect(ws.state).toBe("running");
		expect(ws.shutdown_deadline).toBeNull();
	},
);

// SPEC.md section 6.3: retries wait from the failure, so a browser that
// reconnects while the workspace is in error does not push them back.
test.skipIf(skip)("a reconnect does not push back a start retry", async () => {
	const now = new Date();
	const failedAt = new Date(now.getTime() - 90_000).toISOString();
	const id = await insertWorkspace({
		state: "error",
		desired_state: "running",
		start_retries: 2,
		errored_at: failedAt,
		updated_at: failedAt,
	});
	// As the API's presence does on every connect.
	await tdb.db
		.updateTable("workspaces")
		.set({ desired_state: "running", updated_at: now.toISOString() })
		.where("id", "=", id)
		.execute();

	await sweep(tdb.db, fake, cfg, now, { lastRefreshAt: now });

	expect(fake.calls.filter((c) => c.method === "start")).toHaveLength(1);
	expect((await getWorkspace(id)).state).toBe("running");
});

test.skipIf(skip)(
	"a failed start stamps when the workspace went into error",
	async () => {
		fake.startResult = new ControllerClientError("OPERATION_FAILED", "ln exited 1");
		const id = await insertWorkspace({ state: "stopped", desired_state: "running" });
		const before = Date.now();

		await sweepHeld(new Date());

		const ws = await getWorkspace(id);
		expect(ws.state).toBe("error");
		expect(ws.errored_at?.getTime()).toBeGreaterThanOrEqual(before - 1000);
	},
);

// SPEC.md section 6.4: a hold set while the idle stop waits on the row wins.
test.skipIf(skip)(
	"a hold committed while the idle stop waits on the row is not overridden",
	async () => {
		const now = new Date();
		const id = await insertWorkspace({
			state: "running",
			desired_state: "running",
			last_activity_at: new Date(now.getTime() - 2 * HOUR).toISOString(),
			idle_stop_at: new Date(now.getTime() - 1000).toISOString(),
		});
		await insertConnection(id);

		let swept: Promise<unknown> | undefined;
		await tdb.db.transaction().execute(async (trx) => {
			// As the API sets a hold, which also answers the warning.
			await trx
				.updateTable("workspaces")
				.set({ keep_running_until: new Date(now.getTime() + HOUR).toISOString() })
				.where("id", "=", id)
				.execute();
			// The idle stop blocks on the row lock until this transaction commits.
			swept = sweepHeld(now);
			await new Promise((resolve) => setTimeout(resolve, 300));
		});
		await swept;

		expect((await getWorkspace(id)).state).toBe("running");
	},
);

// SPEC.md section 24.11: a state change and its audit row commit together, so a
// failed audit insert leaves the row as it was and the next sweep records it once.
const resolvedFromList = { resolvedFromList: true };
const AUDIT_TOGETHER: Array<{
	name: string;
	row: Partial<Insertable<Database["workspaces"]>>;
	listed: { status: "Running" | "Stopped"; ipv4: string | null } | null;
	state: string;
	action: string;
	metadata?: Record<string, unknown>;
}> = [
	{
		name: "a running row whose instance is Stopped",
		row: { state: "running", desired_state: "running" },
		listed: { status: "Stopped", ipv4: null },
		state: "stopped",
		action: "workspace.observed_stopped",
	},
	{
		name: "a stopped row whose instance is Running",
		row: { state: "stopped", desired_state: "stopped" },
		listed: { status: "Running", ipv4: "10.0.0.9" },
		state: "running",
		action: "workspace.observed_running",
	},
	{
		name: "a starting row whose instance is Running",
		row: { state: "starting", desired_state: "running" },
		listed: { status: "Running", ipv4: "10.0.0.9" },
		state: "running",
		action: "workspace.start",
		metadata: resolvedFromList,
	},
	{
		name: "a starting row whose instance is Stopped",
		row: { state: "starting", desired_state: "running" },
		listed: { status: "Stopped", ipv4: null },
		state: "error",
		action: "workspace.start_failed",
		metadata: resolvedFromList,
	},
	{
		name: "a stopping row whose instance is Stopped",
		row: { state: "stopping", desired_state: "stopped" },
		listed: { status: "Stopped", ipv4: null },
		state: "stopped",
		action: "workspace.stop",
		metadata: resolvedFromList,
	},
	{
		name: "a stopping row whose instance is Running",
		row: { state: "stopping", desired_state: "running" },
		listed: { status: "Running", ipv4: "10.0.0.9" },
		state: "running",
		action: "workspace.observed_running",
		metadata: resolvedFromList,
	},
	{
		name: "a running row whose instance is missing",
		row: { state: "running", desired_state: "running" },
		listed: null,
		state: "error",
		action: "workspace.instance_missing",
	},
];

for (const c of AUDIT_TOGETHER) {
	test.skipIf(skip)(
		`${c.name}: a failed audit insert leaves the row alone, and the next sweep audits it once`,
		async () => {
			const id = await insertWorkspace({
				...c.row,
				incus_instance_name: "ws-audit-together",
			});
			await insertConnection(id);
			const terminal = await insertTerminal(id);
			fake.listResult = c.listed ? [{ name: "ws-audit-together", ...c.listed }] : [];
			const before = (await getWorkspace(id)).state;

			await expect(
				sweep(tdb.db.withPlugin(failAudits), fake, cfg, new Date()),
			).rejects.toThrow("audit insert failed");
			expect((await getWorkspace(id)).state).toBe(before);
			expect(await getAudits(id)).toEqual([]);
			expect((await getTerminal(terminal)).ended_at).toBeNull();

			await sweep(tdb.db, fake, cfg, new Date());
			expect((await getWorkspace(id)).state).toBe(c.state);
			const audits = (await getAudits(id)).filter((a) => a.action === c.action);
			expect(audits).toHaveLength(1);
			if (c.metadata) expect(audits[0]?.metadata).toEqual(c.metadata);
		},
	);
}

// SPEC.md section 24.11 again, for the hold and idle-stop steps of a sweep.
const KEEP_RUNNING_AUDIT_CASES: Array<{
	name: string;
	setup: (now: Date) => Promise<string>;
	action: string;
	column: "keep_running_until";
}> = [
	{
		name: "a hold cut by a cap of zero",
		setup: async (now) => {
			await tdb.db.updateTable("settings").set({ keep_running_max_hours: 0 }).execute();
			return heldWorkspace(now, 0, new Date(now.getTime() + 10 * HOUR));
		},
		action: "workspace.keep_running_ended",
		column: "keep_running_until",
	},
	{
		name: "a hold cut to a lowered cap",
		setup: async (now) => {
			await tdb.db.updateTable("settings").set({ keep_running_max_hours: 2 }).execute();
			return heldWorkspace(now, 0, new Date(now.getTime() + 10 * HOUR));
		},
		action: "workspace.keep_running_set",
		column: "keep_running_until",
	},
	{
		name: "an expired hold",
		setup: async (now) => heldWorkspace(now, 0, new Date(now.getTime() - MIN)),
		action: "workspace.keep_running_ended",
		column: "keep_running_until",
	},
];

for (const c of KEEP_RUNNING_AUDIT_CASES) {
	test.skipIf(skip)(
		`${c.name}: a failed audit insert leaves the hold as it was, and the next settle audits it once`,
		async () => {
			const now = new Date();
			const id = await c.setup(now);
			const before = (await getWorkspace(id)).keep_running_until?.getTime();

			await expect(
				settleKeepRunning(tdb.db.withPlugin(failAudits), now),
			).rejects.toThrow("audit insert failed");
			expect((await getWorkspace(id)).keep_running_until?.getTime()).toBe(before);
			expect(await getAudits(id)).toEqual([]);

			await settleKeepRunning(tdb.db, now);
			expect((await getAudits(id)).filter((a) => a.action === c.action)).toHaveLength(
				1,
			);
		},
	);
}

test.skipIf(skip)(
	"an idle stop whose audit insert fails leaves the workspace running with its terminal open, and the next sweep stops it once",
	async () => {
		await setIdleMinutes(60);
		const now = new Date();
		const id = await activeWorkspace(now, 70 * MIN, {
			idle_stop_at: new Date(now.getTime() - MIN).toISOString(),
		});
		const terminal = await insertTerminal(id);

		await expect(
			sweep(tdb.db.withPlugin(failAudits), fake, cfg, now, { lastRefreshAt: now }),
		).rejects.toThrow("audit insert failed");
		expect((await getWorkspace(id)).state).toBe("running");
		expect((await getTerminal(terminal)).ended_at).toBeNull();
		expect(fake.calls.some((c) => c.method === "stop")).toBe(false);

		await sweepAt(now);
		expect((await getWorkspace(id)).state).toBe("stopped");
		expect((await getTerminal(terminal)).ended_at).not.toBeNull();
		expect(
			(await getAudits(id)).filter((a) => a.action === "workspace.idle_stopped"),
		).toHaveLength(1);
	},
);
