import { CookieJar, csrfHeaders, loginAs } from "@portikus/auth/testing";
import { dbTest } from "@portikus/db/testing";
import { sql } from "kysely";
import { expect } from "vitest";
import { PUBLIC_URL, useApiWorld } from "../testing/test-support.js";

const world = useApiWorld();

async function seedSettings(): Promise<void> {
	await world.db
		.insertInto("settings")
		.values({ id: 1, shutdown_grace_seconds: 600 })
		.execute();
}

async function jarFor(user: "carol" | "alice"): Promise<CookieJar> {
	const jar = new CookieJar();
	await loginAs(world.app, user, jar);
	return jar;
}

async function put(jar: CookieJar, payload: Record<string, unknown>) {
	return world.app.inject({
		method: "PUT",
		url: "/admin/settings",
		headers: csrfHeaders(jar, PUBLIC_URL),
		payload,
	});
}

async function settingsAudits() {
	return world.db
		.selectFrom("audit_events")
		.select(["action", "metadata"])
		.where("target", "=", "settings")
		.orderBy("id")
		.execute();
}

async function hostWithCpus(cpuCount: number, memoryGiB = 64): Promise<void> {
	await world.db
		.insertInto("health_samples")
		.values({
			sample: JSON.stringify({
				controller: { reachable: true, errorCode: null },
				host: {
					observedAt: new Date().toISOString(),
					loadAverage: [0, 0, 0],
					cpuCount,
					memory: { usedBytes: 1, totalBytes: memoryGiB * 2 ** 30 },
					pool: { name: "default", usedBytes: 1, totalBytes: 2, metadataPercent: null },
					profileLimits: { cpu: "2", memory: "4GiB", processes: "2000" },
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

const NETWORK_GUARD_DEFAULTS = {
	networkGuardEnabled: true,
	networkGuardWindowMinutes: 15,
	networkGuardUpThresholdMbit: 5,
	networkGuardDownThresholdMbit: 100,
	networkThrottleUpMbit: 2,
	networkThrottleDownMbit: 10,
	networkGuardLiftMinutes: 15,
};

const SITE_LIMIT_DEFAULTS = {
	workspaceCpu: 2,
	workspaceMemoryMiB: 4096,
	workspaceProcesses: 2000,
	workspaceNetworkUpMbit: 10,
	workspaceNetworkDownMbit: 200,
	workspaceHomeGiB: 25,
	workspaceDockerGiB: 20,
};

// ADR 0089, SPEC.md section 19.4: the network guard values are read, saved and audited together.
dbTest(
	"the network guard settings read back their defaults, save, and are audited",
	async () => {
		await seedSettings();
		const jar = await jarFor("carol");
		const before = await world.app.inject({
			method: "GET",
			url: "/admin/settings",
			headers: { cookie: jar.cookieHeader() },
		});
		expect(before.json()).toMatchObject({
			...NETWORK_GUARD_DEFAULTS,
			...SITE_LIMIT_DEFAULTS,
		});

		const res = await put(jar, {
			networkGuardEnabled: false,
			networkGuardWindowMinutes: 5,
			networkGuardUpThresholdMbit: 20,
			networkThrottleUpMbit: 19,
			networkGuardLiftMinutes: 120,
		});
		expect(res.statusCode).toBe(200);
		expect(res.json()).toMatchObject({
			networkGuardEnabled: false,
			networkGuardWindowMinutes: 5,
			networkGuardUpThresholdMbit: 20,
			networkThrottleUpMbit: 19,
			networkGuardLiftMinutes: 120,
			networkThrottleDownMbit: 10,
		});
		expect(await settingsAudits()).toEqual([
			{
				action: "settings.network_guard_updated",
				metadata: expect.objectContaining({
					from: {
						networkGuardEnabled: true,
						networkGuardWindowMinutes: 15,
						networkGuardUpThresholdMbit: 5,
						networkThrottleUpMbit: 2,
						networkGuardLiftMinutes: 15,
					},
					to: {
						networkGuardEnabled: false,
						networkGuardWindowMinutes: 5,
						networkGuardUpThresholdMbit: 20,
						networkThrottleUpMbit: 19,
						networkGuardLiftMinutes: 120,
					},
				}),
			},
		]);
	},
);

// The database's own bounds, and a throttle rate below its threshold.
dbTest("network guard values outside their bounds are refused", async () => {
	await seedSettings();
	const jar = await jarFor("carol");
	for (const payload of [
		{ networkGuardWindowMinutes: 4 },
		{ networkGuardWindowMinutes: 61 },
		{ networkGuardLiftMinutes: 4 },
		{ networkGuardLiftMinutes: 121 },
		{ networkGuardUpThresholdMbit: 0 },
		{ networkGuardDownThresholdMbit: 10001 },
		{ networkThrottleUpMbit: 1.5 },
		{ networkGuardEnabled: "yes" },
		// At or above the stored threshold of 5 up and 100 down.
		{ networkThrottleUpMbit: 5 },
		{ networkThrottleDownMbit: 150 },
		// A lower threshold under the stored rate of 2.
		{ networkGuardUpThresholdMbit: 2 },
	]) {
		const res = await put(jar, payload);
		expect(res.statusCode, JSON.stringify(payload)).toBe(400);
	}
	const refused = await put(jar, { networkThrottleDownMbit: 100 });
	expect(refused.json().message).toBe(
		"The download throttle rate must be below the download threshold.",
	);
	// Both moved together is fine.
	expect(
		(
			await put(jar, {
				networkGuardDownThresholdMbit: 300,
				networkThrottleDownMbit: 150,
			})
		).statusCode,
	).toBe(200);
	expect((await settingsAudits()).map((a) => a.action)).toEqual([
		"settings.network_guard_updated",
	]);
});

// SPEC.md section 19.4: the site's workspace limits, applied by the limits sync.
dbTest("the site's workspace limits save, audited together", async () => {
	await seedSettings();
	await hostWithCpus(8);
	const jar = await jarFor("carol");
	const res = await put(jar, {
		workspaceCpu: 4,
		workspaceMemoryMiB: 8192,
		workspaceProcesses: 4000,
		workspaceNetworkUpMbit: 20,
		workspaceNetworkDownMbit: 500,
		workspaceHomeGiB: 50,
		workspaceDockerGiB: 40,
	});
	expect(res.statusCode).toBe(200);
	expect(res.json()).toMatchObject({
		workspaceCpu: 4,
		workspaceMemoryMiB: 8192,
		workspaceProcesses: 4000,
		workspaceNetworkUpMbit: 20,
		workspaceNetworkDownMbit: 500,
		workspaceHomeGiB: 50,
		workspaceDockerGiB: 40,
	});
	const row = await world.db
		.selectFrom("settings")
		.select(["workspace_cpu", "workspace_home_gib"])
		.executeTakeFirstOrThrow();
	expect(row).toEqual({ workspace_cpu: 4, workspace_home_gib: 50 });
	expect(await settingsAudits()).toEqual([
		{
			action: "settings.workspace_limits_updated",
			metadata: expect.objectContaining({
				from: SITE_LIMIT_DEFAULTS,
				to: {
					workspaceCpu: 4,
					workspaceMemoryMiB: 8192,
					workspaceProcesses: 4000,
					workspaceNetworkUpMbit: 20,
					workspaceNetworkDownMbit: 500,
					workspaceHomeGiB: 50,
					workspaceDockerGiB: 40,
				},
			}),
		},
	]);
});

dbTest("site limits outside the database's bounds are refused", async () => {
	await seedSettings();
	const jar = await jarFor("carol");
	for (const payload of [
		{ workspaceCpu: 0 },
		{ workspaceCpu: 65 },
		{ workspaceMemoryMiB: 511 },
		{ workspaceMemoryMiB: 262145 },
		{ workspaceProcesses: 499 },
		{ workspaceProcesses: 32769 },
		{ workspaceNetworkUpMbit: 0 },
		{ workspaceNetworkDownMbit: 10001 },
		{ workspaceHomeGiB: 0 },
		{ workspaceDockerGiB: 1025 },
	]) {
		const res = await put(jar, payload);
		expect(res.statusCode, JSON.stringify(payload)).toBe(400);
	}
	expect(await settingsAudits()).toEqual([]);
});

// The limits sync could never apply more CPUs than the host has.
dbTest("a site CPU count above the host's is refused", async () => {
	await seedSettings();
	await hostWithCpus(4);
	const jar = await jarFor("carol");
	const res = await put(jar, { workspaceCpu: 5 });
	expect(res.statusCode).toBe(400);
	expect(res.json().message).toBe("This host has only 4 CPUs.");
	expect((await put(jar, { workspaceCpu: 4 })).statusCode).toBe(200);
});

dbTest("a student cannot change the network guard or site limits", async () => {
	await seedSettings();
	const jar = await jarFor("alice");
	expect((await put(jar, { workspaceCpu: 1 })).statusCode).toBe(403);
	expect((await put(jar, { networkGuardEnabled: false })).statusCode).toBe(403);
});

// SPEC.md section 19.4: a workspace with no stored sizes shows the site's in the Users list.
dbTest(
	"the Users list shows the site's sizes for a workspace with none stored",
	async () => {
		await seedSettings();
		const alice = await jarFor("alice");
		await world.app.inject({
			method: "POST",
			url: "/workspaces",
			headers: csrfHeaders(alice, PUBLIC_URL),
		});
		await world.db.updateTable("workspaces").set({ quota_config: null }).execute();
		await world.db
			.updateTable("settings")
			.set({ workspace_home_gib: 40, workspace_docker_gib: 30 })
			.execute();
		const carol = await jarFor("carol");
		const res = await world.app.inject({
			method: "GET",
			url: "/admin/users",
			headers: { cookie: carol.cookieHeader() },
		});
		const row = res
			.json()
			.users.find((u: { displayName: string }) => u.displayName === "Alice Student");
		expect(row?.workspace?.quotaConfig).toEqual({ homeGiB: 40, dockerGiB: 30 });
	},
);

// More memory than the host has would make every limits sync fail (SPEC.md section 19.4).
dbTest("a site memory above the host's is refused", async () => {
	await seedSettings();
	await hostWithCpus(8, 8);
	const jar = await jarFor("carol");
	const res = await put(jar, { workspaceMemoryMiB: 8193 });
	expect(res.statusCode).toBe(400);
	expect(res.json()).toEqual({
		code: "VALIDATION_FAILED",
		message: "This host has only 8192 MiB of memory.",
	});
	expect((await put(jar, { workspaceMemoryMiB: 8192 })).statusCode).toBe(200);
});

// Fail closed: with the host unknown, a CPU or memory change cannot be checked.
dbTest("a site CPU or memory change waits until the host has reported", async () => {
	await seedSettings();
	const jar = await jarFor("carol");
	for (const payload of [{ workspaceCpu: 1 }, { workspaceMemoryMiB: 2048 }]) {
		const res = await put(jar, payload);
		expect(res.statusCode, JSON.stringify(payload)).toBe(409);
		expect(res.json()).toEqual({
			code: "HOST_CAPACITY_UNKNOWN",
			message:
				"The host has not reported its CPUs and memory yet, so this limit cannot be checked. Try again in a minute.",
		});
	}
	// Saving the section unchanged, or other limits, still works.
	expect(
		(
			await put(jar, {
				workspaceCpu: 2,
				workspaceMemoryMiB: 4096,
				workspaceProcesses: 3000,
			})
		).statusCode,
	).toBe(200);
	expect(await settingsAudits()).toHaveLength(1);
});

// The rate check runs on the locked row: two saves at once give a 400, not a 500.
dbTest(
	"two saves that together break a throttle rate: one lands, one is refused",
	async () => {
		await seedSettings();
		const jar = await jarFor("carol");
		let pending: Promise<Awaited<ReturnType<typeof put>>[]> | undefined;
		let waited = 0;
		await world.db.transaction().execute(async (trx) => {
			await sql`select 1 from settings where id = 1 for update`.execute(trx);
			// Each is valid against the stored 2 below 5; together the rate is 4 over a threshold of 3.
			pending = Promise.all([
				put(jar, { networkGuardUpThresholdMbit: 3 }),
				put(jar, { networkThrottleUpMbit: 4 }),
			]);
			for (let i = 0; i < 200; i++) {
				const waiting = await sql<{ n: number }>`
				select count(*)::int as n from pg_stat_activity
				where wait_event_type = 'Lock' and datname = current_database()`.execute(
					world.db,
				);
				waited = waiting.rows[0]?.n ?? 0;
				if (waited === 2) break;
				await new Promise((resolve) => setTimeout(resolve, 10));
			}
		});
		expect(waited).toBe(2);
		const results = await (pending as NonNullable<typeof pending>);
		expect(results.map((r) => r.statusCode).sort()).toEqual([200, 400]);
	},
);
