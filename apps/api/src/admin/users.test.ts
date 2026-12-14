import { createSession, hashSessionToken, loadSession } from "@portikus/auth";
import {
	createTestDb,
	dbDescribe,
	insertTestLtiUser,
	insertTestUser,
	type TestDb,
} from "@portikus/db/testing";
import { silentLogger } from "@portikus/observability";
import { afterAll, beforeAll, beforeEach, expect, test } from "vitest";
import { createPreviewLookupCache, createPreviewSession } from "../preview/store.js";
import { afterFirstUnlockedSelect } from "../testing/after-first-select.js";
import { testConfig } from "../testing/test-support.js";
import { disableUser, listAdminUsers } from "./users.js";

/** Disabling a linked course account (SPEC.md sections 5.2, 5.3 and 20.1). */

dbDescribe("disableUser on a linked course account", () => {
	let t: TestDb;

	beforeAll(async () => {
		t = await createTestDb();
	});
	afterAll(async () => {
		await t?.close();
	});
	beforeEach(async () => {
		await t.truncate();
	});

	test("ends the sessions and previews launched through it; the SSO account's own sign-in stays", async () => {
		const db = t.db;
		const admin = await insertTestUser(db, { role: "administrator" });
		const sso = await insertTestUser(db);
		const course = await insertTestLtiUser(db, "https://lms.example.edu");
		await db
			.insertInto("account_links")
			.values({
				course_user_id: course,
				user_id: sso,
				platform_issuer: "https://lms.example.edu",
				archived_at: null,
			})
			.execute();
		const launch = await createSession(db, sso, 3600, {
			method: "lti",
			courseUserId: course,
		});
		const own = await createSession(db, sso, 3600, {
			method: "oidc",
			courseUserId: null,
		});
		const workspace = await db
			.insertInto("workspaces")
			.values({ owner_user_id: sso, label: "linked-ws", state: "running" })
			.returning("id")
			.executeTakeFirstOrThrow();
		await db
			.insertInto("preview_sessions")
			.values({
				token_hash: "preview-through-launch",
				user_id: sso,
				session_id: hashSessionToken(launch.token),
				workspace_id: workspace.id,
				port: 3000,
				preview_host: "p.example.edu",
			})
			.execute();

		const result = await disableUser(db, {
			actorId: admin,
			targetId: course,
			metadata: {},
		});
		expect(result).toEqual({ ok: true });

		const sessions = await db.selectFrom("sessions").select("id").execute();
		expect(sessions.map((row) => row.id)).toEqual([hashSessionToken(own.token)]);
		expect(await db.selectFrom("preview_sessions").select("id").execute()).toEqual([]);
		expect((await loadSession(db, own.token))?.id).toBe(sso);
		// A new SSO sign-in is untouched: the destination account stays enabled.
		const after = await db
			.selectFrom("users")
			.select("disabled_at")
			.where("id", "=", sso)
			.executeTakeFirstOrThrow();
		expect(after.disabled_at).toBeNull();
	});
});

dbDescribe(
	"disableUser decides from the locked row (SPEC.md sections 20.1, 24.13)",
	() => {
		let t: TestDb;

		beforeAll(async () => {
			t = await createTestDb();
		});
		afterAll(async () => {
			await t?.close();
		});
		beforeEach(async () => {
			await t.truncate();
		});

		test("an account enabled after the first read still ends up disabled by Remove", async () => {
			const db = t.db;
			const admin = await insertTestUser(db, { role: "administrator" });
			const target = await insertTestUser(db);
			await db
				.updateTable("users")
				.set({ disabled_at: new Date().toISOString() })
				.where("id", "=", target)
				.execute();
			const racing = afterFirstUnlockedSelect(db, async () => {
				await db
					.updateTable("users")
					.set({ disabled_at: null })
					.where("id", "=", target)
					.execute();
			});

			const result = await disableUser(racing, {
				actorId: admin,
				targetId: target,
				metadata: {},
				alsoInTransaction: async (trx) => {
					await trx
						.updateTable("users")
						.set({ upstream_issuer: "removed" })
						.where("id", "=", target)
						.execute();
				},
			});

			expect(result).toEqual({ ok: true });
			const row = await db
				.selectFrom("users")
				.select(["disabled_at", "upstream_issuer"])
				.where("id", "=", target)
				.executeTakeFirstOrThrow();
			expect(row.upstream_issuer).toBe("removed");
			expect(row.disabled_at).not.toBeNull();
		});

		test("disabling an account that is already disabled keeps its first time", async () => {
			const db = t.db;
			const admin = await insertTestUser(db, { role: "administrator" });
			const target = await insertTestUser(db);
			const first = "2026-01-02T03:04:05.000Z";
			await db
				.updateTable("users")
				.set({ disabled_at: first })
				.where("id", "=", target)
				.execute();
			expect(
				await disableUser(db, { actorId: admin, targetId: target, metadata: {} }),
			).toEqual({
				ok: true,
			});
			const row = await db
				.selectFrom("users")
				.select("disabled_at")
				.where("id", "=", target)
				.executeTakeFirstOrThrow();
			expect(new Date(row.disabled_at ?? 0).toISOString()).toBe(first);
		});
	},
);

dbDescribe(
	"disableUser forgets the gateway's cached preview lookups once it commits (SPEC.md section 5.3)",
	() => {
		let t: TestDb;

		beforeAll(async () => {
			t = await createTestDb();
		});
		afterAll(async () => {
			await t?.close();
		});
		beforeEach(async () => {
			await t.truncate();
		});

		/** A student with a live preview, and the gateway's cache holding it. */
		async function cachedPreview() {
			const db = t.db;
			const admin = await insertTestUser(db, { role: "administrator" });
			const student = await insertTestUser(db);
			const own = await createSession(db, student, 3600, {
				method: "oidc",
				courseUserId: null,
			});
			const workspace = await db
				.insertInto("workspaces")
				.values({ owner_user_id: student, label: "ws", state: "running" })
				.returning("id")
				.executeTakeFirstOrThrow();
			const token = await createPreviewSession(db, {
				userId: student,
				sessionId: hashSessionToken(own.token),
				workspaceId: workspace.id,
				port: 3000,
				previewHost: "p.example.edu",
			});
			const lookups = createPreviewLookupCache(db, { PRESENCE_TTL_SECONDS: 60 });
			expect((await lookups.get(token)).user?.id).toBe(student);
			expect(lookups.size).toBe(1);
			return { admin, student, token, lookups };
		}

		test("a disabled account's preview stops at once, not after the cache's two seconds", async () => {
			const { admin, student, token, lookups } = await cachedPreview();
			const result = await disableUser(t.db, {
				actorId: admin,
				targetId: student,
				metadata: {},
			});
			expect(result).toEqual({ ok: true });
			expect(lookups.size).toBe(0);
			expect((await lookups.get(token)).session).toBeNull();
		});

		test("a refused disable leaves the cache alone", async () => {
			const { admin, lookups } = await cachedPreview();
			const result = await disableUser(t.db, {
				actorId: admin,
				targetId: admin,
				metadata: {},
			});
			expect(result).toEqual({ ok: false, reason: "self" });
			expect(lookups.size).toBe(1);
		});

		test("a disable that rolls back leaves the cache alone, since nothing was revoked", async () => {
			const { admin, student, token, lookups } = await cachedPreview();
			await expect(
				disableUser(t.db, {
					actorId: admin,
					targetId: student,
					metadata: {},
					alsoInTransaction: async () => {
						throw new Error("rolled back");
					},
				}),
			).rejects.toThrow("rolled back");
			expect(lookups.size).toBe(1);
			expect((await lookups.get(token)).session).not.toBeNull();
		});
	},
);

dbDescribe("listAdminUsers fills each workspace's usage (SPEC.md section 20.1)", () => {
	let t: TestDb;

	beforeAll(async () => {
		t = await createTestDb();
	});
	afterAll(async () => {
		await t?.close();
	});
	beforeEach(async () => {
		await t.truncate();
	});

	async function addWorkspace(label: string, instance: string | null): Promise<string> {
		const owner = await insertTestUser(t.db, { display_name: label });
		const row = await t.db
			.insertInto("workspaces")
			.values({
				owner_user_id: owner,
				label,
				state: "running",
				incus_instance_name: instance,
			} as never)
			.returning("id")
			.executeTakeFirstOrThrow();
		return row.id;
	}

	async function addSample(
		workspaceId: string,
		minutesAgo: number,
		n: number,
		extra: { boot?: number; rx?: number | null } = {},
	): Promise<void> {
		await t.db
			.insertInto("workspace_usage_samples")
			.values({
				workspace_id: workspaceId,
				observed_at: new Date(Date.now() - minutesAgo * 60_000).toISOString(),
				cpu_usage_ns: n * 30e9,
				boot_marker: extra.boot ?? 7,
				cpu_limit: 2,
				memory_bytes: 1,
				memory_limit_bytes: 2,
				rx_bytes: extra.rx === undefined ? n * 60_000_000 : extra.rx,
				tx_bytes: 0,
			} as never)
			.execute();
	}

	async function addHost(volumes: unknown): Promise<void> {
		await t.db
			.insertInto("health_samples")
			.values({
				sample: JSON.stringify({
					controller: { reachable: true, errorCode: null },
					host: {
						observedAt: new Date().toISOString(),
						loadAverage: [0, 0, 0],
						cpuCount: 4,
						memory: { usedBytes: 1, totalBytes: 2 },
						pool: { name: "p", usedBytes: 1, totalBytes: 2 },
						profileLimits: { cpu: null, memory: null, processes: null },
						image: { fingerprint: null, serial: null },
						instances: [],
						volumes,
					},
				}),
			} as never)
			.execute();
	}

	function list() {
		return listAdminUsers({
			db: t.db,
			config: testConfig("https://issuer.invalid"),
			logger: silentLogger(),
		});
	}

	test("reads the windows from the last 17 minutes of samples and storage from the newest host", async () => {
		const running = await addWorkspace("Runner", "ws-run");
		const stopped = await addWorkspace("Stopper", "ws-stop");
		await addWorkspace("Fresh", null);
		// Runner: a sample a minute for 16 minutes, then a restart two minutes ago.
		for (let m = 16; m >= 3; m--) await addSample(running, m, 16 - m);
		for (let m = 2; m >= 0; m--) await addSample(running, m, 2 - m, { boot: 8 });
		// Stopper's last samples are from half an hour ago, outside the lookback.
		for (let m = 40; m >= 30; m--) await addSample(stopped, m, 40 - m);
		await addHost({
			"ws-run": { rootBytes: 1, homeBytes: 2, dockerBytes: 3, recoveryBytes: 4 },
		});

		const users = await list();
		const byLabel = new Map(users.map((u) => [u.workspace?.label, u.workspace?.usage]));

		const runner = byLabel.get("Runner");
		// The samples are stamped as they are inserted, so the spans are a few milliseconds off.
		expect(runner?.windows["15"]?.short).toBe(true);
		expect(runner?.windows["15"]?.seconds).toBeCloseTo(120, 0);
		expect(runner?.windows["1"]?.short).toBe(false);
		expect(runner?.windows["1"]?.seconds).toBeCloseTo(60, 0);
		expect(runner?.windows["5"]?.cpuPercent).toBeCloseTo(25, 3);
		expect(runner?.storage).toMatchObject({ totalBytes: 10, dockerBytes: 3 });

		const stopper = byLabel.get("Stopper");
		expect(stopper?.windows).toEqual({ "1": null, "5": null, "15": null });
		expect(stopper?.storage).toBeNull();

		const fresh = byLabel.get("Fresh");
		expect(fresh?.windows["5"]).toBeNull();
		expect(fresh?.storage).toBeNull();
	});

	test("a host snapshot without volumes leaves storage empty", async () => {
		const id = await addWorkspace("Runner", "ws-run");
		await addSample(id, 1, 0);
		await addSample(id, 0, 1, { rx: null });
		await addHost(null);
		const [user] = (await list()).filter((u) => u.workspace?.label === "Runner");
		expect(user?.workspace?.usage?.storage).toBeNull();
		expect(user?.workspace?.usage?.windows["5"]?.downMbit).toBeNull();
	});
});
