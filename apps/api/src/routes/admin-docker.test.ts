/**
 * The Docker admin routes: administrator only, every change
 * audited without the token, helper requests written atomically with mode
 * 0600, and a usage report that carries counts only.
 */
import {
	chmod,
	mkdir,
	mkdtemp,
	readdir,
	readFile,
	rm,
	stat,
	writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CookieJar, csrfHeaders, loginAs } from "@portikus/auth/testing";
import {
	DockerAdminResponse,
	DockerUsageResponse,
	OTHER_IMAGES_LABEL,
	RegistryJobRequestFile,
	type RegistryStatusFile,
	SeedJob,
	SeedJobsResponse,
	USAGE_ROWS_MAX,
	USAGE_WINDOW_DAYS,
} from "@portikus/contracts";
import { recordAudit } from "@portikus/db";
import { dbDescribe } from "@portikus/db/testing";
import type { FastifyInstance } from "fastify";
import { sql } from "kysely";
import { beforeEach, expect, test } from "vitest";
import { applyDefaultSeed } from "../docker/default-seed.js";
import { failAuditFor } from "../testing/fail-audit.js";
import { buildTestServer, PUBLIC_URL, useApiWorld } from "../testing/test-support.js";
import { usageReport, usageWindowStart } from "./admin-docker.js";

const TOKEN = "dckr_pat_SECRET-token-123";

let app: FastifyInstance;
let jobsDir: string;
let alice: CookieJar;
let carol: CookieJar;

function send(
	jar: CookieJar,
	method: "GET" | "PUT" | "POST" | "DELETE",
	url: string,
	payload?: unknown,
) {
	return app.inject({
		method,
		url,
		headers: csrfHeaders(jar, PUBLIC_URL),
		...(payload === undefined ? {} : { payload: payload as Record<string, unknown> }),
	});
}

async function requests(): Promise<RegistryJobRequestFile[]> {
	const names = (await readdir(jobsDir)).filter((n) => n.startsWith("request-"));
	return Promise.all(
		names.map(async (n) =>
			RegistryJobRequestFile.parse(
				JSON.parse(await readFile(join(jobsDir, n), "utf8")),
			),
		),
	);
}

async function dockerAudits() {
	return world.db
		.selectFrom("audit_events")
		.selectAll()
		.where("action", "like", "docker.%")
		.orderBy("id")
		.execute();
}

function status(over: Partial<RegistryStatusFile> = {}): RegistryStatusFile {
	return {
		sizeBytes: 20 * 1024 ** 3,
		usedBytes: 1024 ** 3,
		hubUp: true,
		ghcrEnabled: false,
		ghcrUp: false,
		hubCredentialSet: true,
		lastClearedAt: null,
		lastClearReason: null,
		updatedAt: "2026-09-30T10:00:00.000Z",
		...over,
	};
}

const world = useApiWorld({ server: false });

beforeEach(async () => {
	await world.db
		.insertInto("settings")
		.values({ id: 1, shutdown_grace_seconds: 600 })
		.execute();
	jobsDir = await mkdtemp(join(tmpdir(), "portikus-registry-"));
	app = buildTestServer(world.db, world.mock.issuer, { REGISTRY_JOBS_DIR: jobsDir });
	await app.listen({ port: 0, host: "127.0.0.1" });
	alice = new CookieJar();
	carol = new CookieJar();
	await loginAs(app, "alice", alice);
	await loginAs(app, "carol", carol);
	return async () => {
		await app.close();
		await rm(jobsDir, { recursive: true, force: true });
	};
});

const DOCKER_ROUTES = [
	["GET", "/admin/docker"],
	["PUT", "/admin/docker/settings"],
	["PUT", "/admin/docker/hub-credential"],
	["DELETE", "/admin/docker/hub-credential"],
	["POST", "/admin/docker/cache/clear"],
	["PUT", "/admin/docker/seed/images"],
	["POST", "/admin/docker/seed/jobs"],
	["POST", "/admin/docker/seed/match"],
	["GET", "/admin/docker/seed/jobs"],
	["GET", "/admin/docker/usage"],
] as const;

dbDescribe("access", () => {
	test("a student is refused every Docker route", async () => {
		for (const [method, url] of DOCKER_ROUTES) {
			const res = await send(alice, method, url, method === "GET" ? undefined : {});
			expect(res.statusCode, `${method} ${url}`).toBe(403);
		}
		expect(await requests()).toEqual([]);
	});

	// With no root helper installed the tab does not exist (SPEC.md 24.11).
	test("with REGISTRY_JOBS_DIR unset every route is 404 and writes nothing", async () => {
		const offApp = buildTestServer(world.db, world.mock.issuer);
		await offApp.ready();
		const jar = new CookieJar();
		await loginAs(offApp, "carol", jar);
		try {
			for (const [method, url] of DOCKER_ROUTES) {
				const res = await offApp.inject({
					method,
					url,
					headers: csrfHeaders(jar, PUBLIC_URL),
					...(method === "GET" ? {} : { payload: { images: ["redis:7"] } }),
				});
				expect(res.statusCode, `${method} ${url}`).toBe(404);
			}
		} finally {
			await offApp.close();
		}
		const rows = await world.db.selectFrom("docker_seed_jobs").select("id").execute();
		expect(rows).toEqual([]);
		expect((await dockerAudits()).map((row) => row.action)).toEqual([]);
	});
});

dbDescribe("GET /admin/docker", () => {
	test("with no status file: no cache, credential not set, defaults", async () => {
		const res = await send(carol, "GET", "/admin/docker");
		expect(res.statusCode).toBe(200);
		const body = DockerAdminResponse.parse(res.json());
		expect(body).toEqual({
			cache: null,
			ghcrEnabled: true,
			seedMaxGiB: 8,
			hubCredential: { isSet: false },
			seedImages: [],
			seed: null,
			imageSizes: {},
			match: null,
		});
	});

	test("reads the helper's status and the seed row; a bad status file is null", async () => {
		await writeFile(join(jobsDir, "status.json"), JSON.stringify(status()));
		await world.db
			.insertInto("docker_seed")
			.values({
				images: JSON.stringify(["redis:7"]),
				size_bytes: 3 * 1024 ** 3,
				image_version: "2026.09.15",
				built_at: "2026-09-29T08:00:00.000Z",
				image_bytes: JSON.stringify({ "docker.io/library/redis:7": 120_000_000 }),
			})
			.execute();
		const body = DockerAdminResponse.parse(
			(await send(carol, "GET", "/admin/docker")).json(),
		);
		expect(body.cache).toEqual(status());
		expect(body.hubCredential).toEqual({ isSet: true });
		expect(body.seed).toEqual({
			images: ["redis:7"],
			sizeBytes: 3 * 1024 ** 3,
			imageVersion: "2026.09.15",
			builtAt: "2026-09-29T08:00:00.000Z",
			imageBytes: { "docker.io/library/redis:7": 120_000_000 },
		});

		// The helper's clear error reaches the page (review SEC3).
		const failed = status({ lastClearError: "registry did not stop" });
		await writeFile(join(jobsDir, "status.json"), JSON.stringify(failed));
		const withError = (await send(carol, "GET", "/admin/docker")).json();
		expect(withError.cache.lastClearError).toBe("registry did not stop");

		// The helper writes null when the last clear worked; the status still reads.
		await writeFile(
			join(jobsDir, "status.json"),
			JSON.stringify(status({ lastClearError: null })),
		);
		const cleared = (await send(carol, "GET", "/admin/docker")).json();
		expect(cleared.cache).not.toBeNull();
		expect(cleared.cache.lastClearError).toBeNull();

		await writeFile(join(jobsDir, "status.json"), "{not json");
		const again = (await send(carol, "GET", "/admin/docker")).json();
		expect(again.cache).toBeNull();
		expect(again.hubCredential).toEqual({ isSet: false });
	});
});

dbDescribe("sizes and the cache-off line (issue #931)", () => {
	const SIZES = {
		"docker.io/library/python:3.12": {
			bytes: 50_000_000,
			seenAt: "2026-09-30T10:00:00.000Z",
		},
		"docker.io/library/redis:7": {
			bytes: 40_000_000,
			seenAt: "2026-09-30T10:00:00.000Z",
		},
		"ghcr.io/owner/tool:1": { bytes: 7, seenAt: "2026-09-30T10:00:00.000Z" },
	};

	test("the page gets the sizes of its seed and list images only, and never the whole list", async () => {
		await writeFile(
			join(jobsDir, "status.json"),
			JSON.stringify(status({ imageSizes: SIZES, cacheOff: null })),
		);
		await world.db
			.updateTable("settings")
			.set({ docker_seed_images: JSON.stringify(["python:3.12", "node:22"]) })
			.where("id", "=", 1)
			.execute();
		const res = await send(carol, "GET", "/admin/docker");
		const body = DockerAdminResponse.parse(res.json());
		expect(body.imageSizes).toEqual({ "docker.io/library/python:3.12": 50_000_000 });
		expect(body.cache).toEqual(status({ cacheOff: null }));
		expect(res.body).not.toContain("redis");
	});

	test("a digest-pinned name gets the size the cache recorded for its manifest digest", async () => {
		const digest = `sha256:${"a".repeat(64)}`;
		await writeFile(
			join(jobsDir, "status.json"),
			JSON.stringify(
				status({
					imageSizes: {
						[`docker.io/library/python@${digest}`]: {
							bytes: 55_000_000,
							seenAt: "2026-09-30T10:00:00.000Z",
						},
					},
				}),
			),
		);
		await world.db
			.updateTable("settings")
			.set({ docker_seed_images: JSON.stringify([`python:3.12@${digest}`]) })
			.where("id", "=", 1)
			.execute();
		const body = DockerAdminResponse.parse(
			(await send(carol, "GET", "/admin/docker")).json(),
		);
		expect(body.imageSizes).toEqual({
			[`docker.io/library/python:3.12@${digest}`]: 55_000_000,
		});
	});

	test("the cache-off reason reaches the page, and Clear cache is refused", async () => {
		const reason = "When setup last ran, the main disk had 9.5 GiB free.";
		await writeFile(
			join(jobsDir, "status.json"),
			JSON.stringify(
				status({ cacheOff: reason, hubUp: false, sizeBytes: 0, usedBytes: 0 }),
			),
		);
		const body = DockerAdminResponse.parse(
			(await send(carol, "GET", "/admin/docker")).json(),
		);
		expect(body.cache?.cacheOff).toBe(reason);
		const res = await send(carol, "POST", "/admin/docker/cache/clear");
		expect(res.statusCode).toBe(409);
		expect(res.json().code).toBe("CACHE_OFF");
		expect(await requests()).toEqual([]);
		expect(await dockerAudits()).toEqual([]);
	});

	test("usage rows carry their download size, or null", async () => {
		const user = await world.db
			.selectFrom("users")
			.select("id")
			.executeTakeFirstOrThrow();
		const ws = await world.db
			.insertInto("workspaces")
			.values({ owner_user_id: user.id, label: "ws-s", state: "running" })
			.returning("id")
			.executeTakeFirstOrThrow();
		await world.db
			.insertInto("docker_image_presence")
			.values([
				{
					workspace_id: ws.id,
					image: "docker.io/library/redis:7",
					in_seed: false,
					used: true,
				},
				{ workspace_id: ws.id, image: "quay.io/x/y:1", in_seed: false, used: true },
			])
			.execute();
		await writeFile(
			join(jobsDir, "status.json"),
			JSON.stringify(status({ imageSizes: SIZES })),
		);
		const body = DockerUsageResponse.parse(
			(await send(carol, "GET", "/admin/docker/usage")).json(),
		);
		expect(body.notInSeed.map((u) => [u.image, u.downloadBytes])).toEqual([
			["docker.io/library/redis:7", 40_000_000],
			["quay.io/x/y:1", null],
		]);
	});

	test("a tagged, digest-pinned usage row finds the size recorded by manifest digest", async () => {
		const user = await world.db
			.selectFrom("users")
			.select("id")
			.executeTakeFirstOrThrow();
		const ws = await world.db
			.insertInto("workspaces")
			.values({ owner_user_id: user.id, label: "ws-d", state: "running" })
			.returning("id")
			.executeTakeFirstOrThrow();
		const digest = `sha256:${"c".repeat(64)}`;
		await world.db
			.insertInto("docker_image_presence")
			.values({
				workspace_id: ws.id,
				image: `docker.io/library/redis:7@${digest}`,
				in_seed: false,
				used: true,
			})
			.execute();
		const sizes = {
			[`docker.io/library/redis@${digest}`]: {
				bytes: 55_000_000,
				seenAt: "2026-09-30T10:00:00.000Z",
			},
		};
		const body = await usageReport(world.db, new Date(), sizes);
		expect(body.notInSeed.map((u) => u.downloadBytes)).toEqual([55_000_000]);
	});
});

dbDescribe("PUT /admin/docker/settings", () => {
	test("refuses extra keys and out-of-range sizes", async () => {
		for (const body of [
			{ ghcrEnabled: true, seedMaxGiB: 0 },
			{ ghcrEnabled: true, seedMaxGiB: 65 },
			{ ghcrEnabled: true, seedMaxGiB: 8, extra: 1 },
			{ ghcrEnabled: "yes", seedMaxGiB: 8 },
			{},
		]) {
			expect(
				(await send(carol, "PUT", "/admin/docker/settings", body)).statusCode,
			).toBe(400);
		}
		expect(await requests()).toEqual([]);
	});

	test("saves, audits, and writes set-ghcr only when the switch changes", async () => {
		const res = await send(carol, "PUT", "/admin/docker/settings", {
			ghcrEnabled: true,
			seedMaxGiB: 12,
		});
		expect(res.statusCode).toBe(204);
		expect(await requests()).toEqual([]);

		await send(carol, "PUT", "/admin/docker/settings", {
			ghcrEnabled: false,
			seedMaxGiB: 12,
		});
		const files = await requests();
		expect(files.map((f) => f.request)).toEqual([{ kind: "set-ghcr", enabled: false }]);

		const body = (await send(carol, "GET", "/admin/docker")).json();
		expect(body.ghcrEnabled).toBe(false);
		expect(body.seedMaxGiB).toBe(12);
		const audits = await dockerAudits();
		expect(audits.map((a) => a.action)).toEqual([
			"docker.settings_changed",
			"docker.settings_changed",
		]);
		expect(audits[1]?.metadata).toMatchObject({
			to: { ghcrEnabled: false, seedMaxGiB: 12 },
		});
	});

	test("the switch goes back when the set-ghcr request cannot be written", async () => {
		const { docker_seed_max_gib: seedBefore } = await world.db
			.selectFrom("settings")
			.select("docker_seed_max_gib")
			.where("id", "=", 1)
			.executeTakeFirstOrThrow();
		expect(seedBefore).not.toBe(12);
		await rm(jobsDir, { recursive: true, force: true });
		const res = await send(carol, "PUT", "/admin/docker/settings", {
			ghcrEnabled: false,
			seedMaxGiB: 12,
		});
		expect(res.statusCode).toBe(500);
		const row = await world.db
			.selectFrom("settings")
			.select(["docker_ghcr_enabled", "docker_seed_max_gib"])
			.where("id", "=", 1)
			.executeTakeFirstOrThrow();
		expect(row.docker_ghcr_enabled).toBe(true);
		// The whole save goes back, not only the switch.
		expect(row.docker_seed_max_gib).toBe(seedBefore);
		// The row came first, so a failed row under the same action says it did not run.
		const audits = await dockerAudits();
		expect(audits.map((a) => a.result)).toEqual(["ok", "failed"]);
		// Both rows carry the request's ID, so an auditor can pair them (SPEC.md 24.11).
		const requestId = (audits[0]?.metadata as { requestId?: string } | undefined)
			?.requestId;
		expect(requestId).toEqual(expect.any(String));
		expect(audits[1]?.metadata).toEqual({ requestId });
		expect(audits[0]?.metadata).toMatchObject({ to: { ghcrEnabled: false } });
	});

	test("a field left out keeps its saved value", async () => {
		await send(carol, "PUT", "/admin/docker/settings", { seedMaxGiB: 20 });
		expect(await requests()).toEqual([]);
		const res = await send(carol, "PUT", "/admin/docker/settings", {
			ghcrEnabled: false,
		});
		expect(res.statusCode).toBe(204);
		expect((await requests()).map((f) => f.request)).toEqual([
			{ kind: "set-ghcr", enabled: false },
		]);
		const body = (await send(carol, "GET", "/admin/docker")).json();
		expect(body).toMatchObject({ ghcrEnabled: false, seedMaxGiB: 20 });
	});
});

dbDescribe("the Hub credential (ruling S5)", () => {
	test("PUT writes a 0600 request file atomically, audits only 'set', answers 204", async () => {
		const res = await send(carol, "PUT", "/admin/docker/hub-credential", {
			username: "portikuslab",
			token: TOKEN,
		});
		expect(res.statusCode).toBe(204);
		expect(res.body).toBe("");
		const names = await readdir(jobsDir);
		// No temporary file is left behind.
		expect(names.filter((n) => n.startsWith("."))).toEqual([]);
		const [name] = names;
		expect(name).toMatch(/^request-[0-9a-f-]{36}\.json$/);
		expect((await stat(join(jobsDir, name ?? ""))).mode & 0o777).toBe(0o600);
		const [file] = await requests();
		expect(file?.request).toEqual({
			kind: "set-hub-credential",
			username: "portikuslab",
			token: TOKEN,
		});
		const audits = await dockerAudits();
		expect(audits).toHaveLength(1);
		expect(audits[0]?.metadata).toEqual({
			change: "set",
			requestId: expect.any(String),
		});
		expect(JSON.stringify(audits)).not.toContain(TOKEN);
		expect(JSON.stringify(audits)).not.toContain("portikuslab");
	});

	test("a malformed credential is refused without echoing it", async () => {
		const res = await send(carol, "PUT", "/admin/docker/hub-credential", {
			username: "Bad User",
			token: `${TOKEN} with space`,
		});
		expect(res.statusCode).toBe(400);
		expect(res.body).not.toContain(TOKEN);
		expect(await requests()).toEqual([]);
		expect(await dockerAudits()).toEqual([]);
	});

	test("the API never answers with the credential, only isSet", async () => {
		await send(carol, "PUT", "/admin/docker/hub-credential", {
			username: "portikuslab",
			token: TOKEN,
		});
		const res = await send(carol, "GET", "/admin/docker");
		expect(res.body).not.toContain(TOKEN);
		expect(res.body).not.toContain("portikuslab");
		expect(res.json().hubCredential).toEqual({ isSet: false });
	});

	test("the helper's refusal reaches the page with its reason; a malformed one hides the status", async () => {
		const refusal = {
			reason:
				"The account can read a private repository in school. Use an account that can read no private repositories.",
			at: "2026-12-05T10:00:00.000Z",
		};
		await writeFile(
			join(jobsDir, "status.json"),
			JSON.stringify(
				status({ hubCredentialSet: false, hubCredentialRefusal: refusal }),
			),
		);
		const body = DockerAdminResponse.parse(
			(await send(carol, "GET", "/admin/docker")).json(),
		);
		expect(body.cache?.hubCredentialRefusal).toEqual(refusal);
		expect(body.hubCredential).toEqual({ isSet: false });

		await writeFile(
			join(jobsDir, "status.json"),
			JSON.stringify(
				status({ hubCredentialRefusal: { ...refusal, token: TOKEN } as never }),
			),
		);
		const res = await send(carol, "GET", "/admin/docker");
		expect(res.json().cache).toBeNull();
		expect(res.body).not.toContain(TOKEN);
	});

	test("DELETE writes remove-hub-credential and audits 'cleared'", async () => {
		const res = await send(carol, "DELETE", "/admin/docker/hub-credential");
		expect(res.statusCode).toBe(204);
		expect((await requests()).map((f) => f.request)).toEqual([
			{ kind: "remove-hub-credential" },
		]);
		expect((await dockerAudits())[0]?.metadata).toEqual({
			change: "cleared",
			requestId: expect.any(String),
		});
	});
});

dbDescribe("POST /admin/docker/cache/clear", () => {
	test("writes a clear request and answers 202", async () => {
		const res = await send(carol, "POST", "/admin/docker/cache/clear");
		expect(res.statusCode).toBe(202);
		const [file] = await requests();
		expect(file?.request).toEqual({ kind: "clear" });
		const [row] = await dockerAudits();
		expect(row?.action).toBe("docker.cache_clear_requested");
		expect(row?.metadata).toEqual({ requestId: file?.id });
	});
});

dbDescribe("the seed list and jobs (ruling S8)", () => {
	test("refuses bad names, duplicates, more than 30, and ghcr.io while ghcr is off", async () => {
		await send(carol, "PUT", "/admin/docker/settings", { ghcrEnabled: false });
		for (const images of [
			["Redis:7"],
			["quay.io/x/y"],
			["localhost:5000/x"],
			["redis:7", "docker.io/library/redis:7"],
			Array.from({ length: 31 }, (_, i) => `img${i}`),
			["ghcr.io/owner/tool:1"],
		]) {
			const res = await send(carol, "PUT", "/admin/docker/seed/images", { images });
			expect(res.statusCode, JSON.stringify(images)).toBe(400);
		}
		expect((await send(carol, "GET", "/admin/docker")).json().seedImages).toEqual([]);
	});

	test("accepts ghcr.io names once ghcr is on, and audits the change", async () => {
		await send(carol, "PUT", "/admin/docker/settings", {
			ghcrEnabled: true,
			seedMaxGiB: 8,
		});
		const images = ["python:3.12", "ghcr.io/owner/tool:1"];
		const res = await send(carol, "PUT", "/admin/docker/seed/images", { images });
		expect(res.statusCode).toBe(204);
		expect((await send(carol, "GET", "/admin/docker")).json().seedImages).toEqual(
			images,
		);
		const last = (await dockerAudits()).at(-1);
		expect(last?.action).toBe("docker.seed_images_changed");
		expect(last?.metadata).toEqual({ from: [], to: images });
	});

	test("a job needs a list, and only one waits or runs at a time", async () => {
		const empty = await send(carol, "POST", "/admin/docker/seed/jobs");
		expect(empty.statusCode).toBe(409);
		expect(empty.json().code).toBe("SEED_LIST_EMPTY");

		await send(carol, "PUT", "/admin/docker/seed/images", { images: ["redis:7"] });
		const first = await send(carol, "POST", "/admin/docker/seed/jobs");
		expect(first.statusCode).toBe(202);
		const job = SeedJob.parse(first.json());
		expect(job).toMatchObject({
			state: "queued",
			images: ["redis:7"],
			finishedAt: null,
		});

		const second = await send(carol, "POST", "/admin/docker/seed/jobs");
		expect(second.statusCode).toBe(409);
		expect(second.json().code).toBe("SEED_JOB_RUNNING");

		await world.db
			.updateTable("docker_seed_jobs")
			.set({ state: "succeeded", finished_at: new Date().toISOString() })
			.execute();
		expect((await send(carol, "POST", "/admin/docker/seed/jobs")).statusCode).toBe(202);

		const list = SeedJobsResponse.parse(
			(await send(carol, "GET", "/admin/docker/seed/jobs")).json(),
		);
		expect(list.jobs.map((j) => j.state)).toEqual(["queued", "succeeded"]);
		expect(list.jobs[1]?.id).toBe(job.id);
	});

	test("the job list shows the newest ten", async () => {
		const base = Date.parse("2026-09-01T00:00:00Z");
		for (let i = 0; i < 12; i++) {
			await world.db
				.insertInto("docker_seed_jobs")
				.values({
					state: "failed",
					images: JSON.stringify(["redis:7"]),
					requested_at: new Date(base + i * 60_000).toISOString(),
				})
				.execute();
		}
		const list = SeedJobsResponse.parse(
			(await send(carol, "GET", "/admin/docker/seed/jobs")).json(),
		);
		expect(list.jobs).toHaveLength(10);
		expect(list.jobs[0]?.requestedAt).toBe(new Date(base + 11 * 60_000).toISOString());
	});
});

dbDescribe("GET /admin/docker/usage (ruling S7)", () => {
	// One workspace per user: alice's and carol's.
	async function workspace(label: string, offset: number): Promise<string> {
		const user = await world.db
			.selectFrom("users")
			.select("id")
			.orderBy("id")
			.offset(offset)
			.limit(1)
			.executeTakeFirstOrThrow();
		const row = await world.db
			.insertInto("workspaces")
			.values({ owner_user_id: user.id, label, state: "running" })
			.returning("id")
			.executeTakeFirstOrThrow();
		return row.id;
	}

	test("lists images not in the seed and unused seed images, with counts only", async () => {
		const a = await workspace("ws-a", 0);
		const b = await workspace("ws-b", 1);
		const now = new Date();
		const recent = new Date(now.getTime() - 86_400_000).toISOString();
		const old = new Date(now.getTime() - 130 * 86_400_000).toISOString();
		const recentDay = recent.slice(0, 10);
		const oldDay = old.slice(0, 10);
		await world.db
			.insertInto("docker_seed")
			.values({
				images: JSON.stringify(["python:3.12", "node:22", "postgres:16"]),
				size_bytes: 1,
				image_version: "2026.09.15",
				built_at: recent,
			})
			.execute();
		await world.db
			.insertInto("docker_image_pulls")
			.values([
				{
					image: "docker.io/library/redis:7",
					workspace_id: a,
					day: recentDay,
					pulls: 3,
					last_seen: recent,
				},
				// The same image and workspace on a day outside the window.
				{
					image: "docker.io/library/redis:7",
					workspace_id: a,
					day: oldDay,
					pulls: 50,
					last_seen: old,
				},
				{
					image: "docker.io/library/redis:7",
					workspace_id: b,
					day: recentDay,
					pulls: 1,
					last_seen: recent,
				},
				{
					image: OTHER_IMAGES_LABEL,
					workspace_id: a,
					day: recentDay,
					pulls: 5,
					last_seen: recent,
				},
				// Outside the window.
				{
					image: "docker.io/library/mysql:8",
					workspace_id: a,
					day: oldDay,
					pulls: 1,
					last_seen: old,
				},
			])
			.execute();
		await world.db
			.insertInto("docker_image_presence")
			.values([
				{
					workspace_id: a,
					image: "docker.io/library/python:3.12",
					in_seed: true,
					used: true,
					sampled_at: recent,
				},
				{
					workspace_id: b,
					image: "docker.io/library/node:22",
					in_seed: true,
					used: false,
					sampled_at: recent,
				},
				{
					workspace_id: b,
					image: "quay.io/x/y:1",
					in_seed: false,
					used: true,
					sampled_at: recent,
				},
			])
			.execute();

		const res = await send(carol, "GET", "/admin/docker/usage");
		expect(res.statusCode).toBe(200);
		const body = DockerUsageResponse.parse(res.json());
		expect(body.windowDays).toBe(120);
		expect(body.notInSeed.map((u) => [u.image, u.pulls, u.workspaces])).toEqual([
			["docker.io/library/redis:7", 4, 2],
			[OTHER_IMAGES_LABEL, 5, 1],
			["quay.io/x/y:1", 0, 1],
		]);
		expect(body.notInSeedTotal).toBe(3);
		expect(body.unusedSeed.map((u) => [u.image, u.workspaces])).toEqual([
			["docker.io/library/node:22", 1],
			["docker.io/library/postgres:16", 0],
		]);
		expect(body.unusedSeedTotal).toBe(2);
		expect(res.body).not.toContain(a);
		expect(res.body).not.toContain(b);
	});

	test("the window is 120 calendar days, today included", async () => {
		const ws = await workspace("ws-edge", 0);
		const now = new Date("2026-09-30T15:30:00.000Z");
		const start = usageWindowStart(now);
		expect(start.toISOString()).toBe("2026-06-03T00:00:00.000Z");
		// 2026-06-03 to 2026-09-30 inclusive: 28 + 31 + 31 + 30 days.
		expect(28 + 31 + 31 + 30).toBe(USAGE_WINDOW_DAYS);
		const dayBefore = new Date(start.getTime() - 1);
		await world.db
			.insertInto("docker_image_pulls")
			.values([
				{
					image: "docker.io/library/first:1",
					workspace_id: ws,
					day: "2026-06-03",
					pulls: 1,
					last_seen: start.toISOString(),
				},
				{
					image: "docker.io/library/before:1",
					workspace_id: ws,
					day: "2026-06-02",
					pulls: 1,
					last_seen: dayBefore.toISOString(),
				},
			])
			.execute();
		await world.db
			.insertInto("docker_image_presence")
			.values([
				{
					workspace_id: ws,
					image: "docker.io/library/seenfirst:1",
					in_seed: false,
					used: true,
					sampled_at: start.toISOString(),
				},
				{
					workspace_id: ws,
					image: "docker.io/library/seenbefore:1",
					in_seed: false,
					used: true,
					sampled_at: dayBefore.toISOString(),
				},
			])
			.execute();
		const body = await usageReport(world.db, now);
		expect(body.notInSeed.map((u) => u.image).sort()).toEqual([
			"docker.io/library/first:1",
			"docker.io/library/seenfirst:1",
		]);
	});

	test("with no seed nothing is unused, and the report is empty", async () => {
		expect(await usageReport(world.db, new Date())).toEqual({
			windowDays: 120,
			notInSeed: [],
			notInSeedTotal: 0,
			unusedSeed: [],
			unusedSeedTotal: 0,
		});
	});

	test("returns at most USAGE_ROWS_MAX rows with the full count", async () => {
		const a = await workspace("ws-a", 0);
		const n = USAGE_ROWS_MAX + 5;
		await world.db
			.insertInto("docker_image_presence")
			.values(
				Array.from({ length: n }, (_, i) => ({
					workspace_id: a,
					image: `docker.io/library/img${i}:1`,
					in_seed: false,
					used: false,
				})),
			)
			.execute();
		const body = await usageReport(world.db, new Date());
		expect(body.notInSeed).toHaveLength(USAGE_ROWS_MAX);
		expect(body.notInSeedTotal).toBe(n);
	});
});

dbDescribe("seed images matching the workspace image (issue #932)", () => {
	let imageRoot: string;

	/** Makes `version` the default image, with the given tool versions. */
	async function activeImage(
		version: string,
		node: string,
		python3: string,
		python = "debian",
	) {
		const images = join(imageRoot, "images");
		await mkdir(join(images, version), { recursive: true });
		await writeFile(
			join(images, "aliases.json"),
			JSON.stringify({ default: version, previous: null }),
		);
		await writeFile(
			join(images, version, "manifest.json"),
			JSON.stringify({
				schema: 1,
				version,
				recipeVersion: "2026.09",
				source: "local",
				builtAt: "2026-09-30T10:00:00.000Z",
				fingerprint: null,
				parameters: { node: node.slice(1, 3), python },
				tools: {
					node,
					npm: null,
					python3,
					git: null,
					docker: null,
					claude: null,
					codex: null,
				},
				packages: {},
			}),
		);
	}

	async function seedList(): Promise<string[]> {
		return DockerAdminResponse.parse((await send(carol, "GET", "/admin/docker")).json())
			.seedImages;
	}

	async function jobCount(): Promise<number> {
		return (await world.db.selectFrom("docker_seed_jobs").select("id").execute())
			.length;
	}

	let samples = 0;

	beforeEach(async () => {
		imageRoot = await mkdtemp(join(tmpdir(), "portikus-images-"));
		await mkdir(join(imageRoot, "image-jobs"));
		await app.close();
		app = buildTestServer(world.db, world.mock.issuer, {
			REGISTRY_JOBS_DIR: jobsDir,
			IMAGE_JOBS_DIR: join(imageRoot, "image-jobs"),
		});
		await app.listen({ port: 0, host: "127.0.0.1" });
		return async () => {
			await rm(imageRoot, { recursive: true, force: true });
		};
	});

	/** What the API does at start and on its retry timer. */
	function startup(): Promise<boolean> {
		return applyDefaultSeed(world.db, join(imageRoot, "images"));
	}

	/** A host sample with the pool `usedGiB` full out of `totalGiB`. */
	async function poolSample(usedGiB: number, totalGiB: number) {
		samples += 1;
		await world.db
			.insertInto("health_samples")
			.values({
				observed_at: new Date(Date.UTC(2026, 8, 30, 10, samples)).toISOString(),
				sample: JSON.stringify({
					controller: { reachable: true, errorCode: null },
					host: {
						observedAt: "2026-09-30T10:00:00.000Z",
						loadAverage: [0, 0, 0],
						cpuCount: 4,
						memory: { usedBytes: 1, totalBytes: 2 },
						pool: {
							name: "workspaces",
							usedBytes: usedGiB * 1024 ** 3,
							totalBytes: totalGiB * 1024 ** 3,
							metadataPercent: null,
						},
						profileLimits: { cpu: null, memory: null, processes: null },
						image: { fingerprint: null, serial: null },
						instances: [],
					},
				}),
			})
			.execute();
	}

	async function jobs() {
		return world.db.selectFrom("docker_seed_jobs").selectAll().execute();
	}

	test("reading the Docker tab writes nothing", async () => {
		await activeImage("2026.09.15", "v24.11.1", "Python 3.13.5");
		expect(await seedList()).toEqual([]);
		expect(await dockerAudits()).toEqual([]);
	});

	test("at start, a list no one has set gets the matching slim images, audited once", async () => {
		await activeImage("2026.09.15", "v24.11.1", "Python 3.13.5");
		await startup();
		await startup();
		const body = DockerAdminResponse.parse(
			(await send(carol, "GET", "/admin/docker")).json(),
		);
		expect(body.seedImages).toEqual(["node:24-slim", "python:3.13-slim"]);
		expect(body.match).toEqual({
			node: { version: "24", image: "node:24-slim" },
			python: { version: "3.13", image: "python:3.13-slim" },
		});
		const audits = (await dockerAudits()).filter(
			(a) => a.action === "docker.seed_images_defaulted",
		);
		expect(audits).toHaveLength(1);
		expect(audits[0]).toMatchObject({
			actor: "platform",
			metadata: { to: ["node:24-slim", "python:3.13-slim"] },
		});
	});

	test("a default seed that fails the seed-list check is never written", async () => {
		// A Node major too long for an image tag (128 characters at most).
		await activeImage("2026.09.15", `v24${"9".repeat(130)}.0.0`, "Python 3.13.5");
		expect(await startup()).toBe(false);
		const row = await world.db
			.selectFrom("settings")
			.select(["docker_seed_images", "docker_seed_images_set"])
			.where("id", "=", 1)
			.executeTakeFirstOrThrow();
		expect(row.docker_seed_images_set).toBe(false);
		expect(
			(await dockerAudits()).some((a) => a.action === "docker.seed_images_defaulted"),
		).toBe(false);
	});

	test("a list an administrator emptied stays empty, even after an image change", async () => {
		await send(carol, "PUT", "/admin/docker/seed/images", { images: [] });
		await activeImage("2026.09.15", "v24.11.1", "Python 3.13.5");
		await startup();
		expect(await seedList()).toEqual([]);
		await activeImage(
			"2026.09.16-local.202609301000",
			"v26.0.0",
			"Python 3.13.5",
			"uv-3.14",
		);
		await startup();
		expect(await seedList()).toEqual([]);
		expect(
			(await dockerAudits()).some((a) => a.action === "docker.seed_images_defaulted"),
		).toBe(false);
	});

	test("a new default image never edits the list on its own", async () => {
		await activeImage("2026.09.15", "v24.11.1", "Python 3.13.5");
		await startup();
		expect(await seedList()).toEqual(["node:24-slim", "python:3.13-slim"]);
		await activeImage(
			"2026.09.16-local.202609301000",
			"v26.0.0",
			"Python 3.13.5",
			"uv-3.14",
		);
		await startup();
		expect(await seedList()).toEqual(["node:24-slim", "python:3.13-slim"]);
		expect(await jobCount()).toBe(0);
	});

	test("the match button swaps the old tags for the new and starts a rebuild", async () => {
		await send(carol, "PUT", "/admin/docker/seed/images", {
			images: ["node:24-slim", "redis:7", "python:3.13-slim"],
		});
		await activeImage(
			"2026.09.16-local.202609301000",
			"v26.0.0",
			"Python 3.13.5",
			"uv-3.14",
		);
		const res = await send(carol, "POST", "/admin/docker/seed/match");
		expect(res.statusCode).toBe(202);
		const next = ["redis:7", "node:26-slim", "python:3.14-slim"];
		expect(SeedJob.parse(res.json())).toMatchObject({ state: "queued", images: next });
		expect(await seedList()).toEqual(next);
		const audits = await dockerAudits();
		expect(audits.at(-2)).toMatchObject({
			action: "docker.seed_images_changed",
			metadata: {
				from: ["node:24-slim", "redis:7", "python:3.13-slim"],
				to: next,
				reason: "match-image",
			},
		});
		expect(audits.at(-1)?.action).toBe("docker.seed_job_requested");

		const again = await send(carol, "POST", "/admin/docker/seed/match");
		expect(again.statusCode).toBe(409);
		expect(again.json().code).toBe("SEED_ALREADY_MATCHES");
	});

	test("the button adds nothing that would pass the size limit", async () => {
		await send(carol, "PUT", "/admin/docker/settings", { seedMaxGiB: 1 });
		await send(carol, "PUT", "/admin/docker/seed/images", { images: ["redis:7"] });
		await writeFile(
			join(jobsDir, "status.json"),
			JSON.stringify(
				status({
					imageSizes: {
						"docker.io/library/redis:7": {
							bytes: 1024 ** 3,
							seenAt: "2026-09-30T10:00:00.000Z",
						},
					},
				}),
			),
		);
		await activeImage("2026.09.15", "v24.11.1", "Python 3.13.5");
		const res = await send(carol, "POST", "/admin/docker/seed/match");
		expect(res.statusCode).toBe(409);
		expect(res.json().code).toBe("SEED_OVER_LIMIT");
		expect(await seedList()).toEqual(["redis:7"]);
		expect(await jobCount()).toBe(0);
	});

	test("the button counts the seed's measured on-disk size against the limit", async () => {
		await send(carol, "PUT", "/admin/docker/settings", { seedMaxGiB: 1 });
		await send(carol, "PUT", "/admin/docker/seed/images", { images: ["redis:7"] });
		await writeFile(
			join(jobsDir, "status.json"),
			JSON.stringify(
				status({
					imageSizes: {
						"docker.io/library/redis:7": {
							bytes: 100_000_000,
							seenAt: "2026-09-30T10:00:00.000Z",
						},
					},
				}),
			),
		);
		// Unpacked, redis is past the 1 GiB limit though its download is not.
		await world.db
			.insertInto("docker_seed")
			.values({
				images: JSON.stringify(["redis:7"]),
				size_bytes: 2 * 1024 ** 3,
				image_version: "2026.09.15",
				built_at: "2026-09-29T08:00:00.000Z",
				image_bytes: JSON.stringify({ "docker.io/library/redis:7": 2 * 1024 ** 3 }),
			})
			.execute();
		await activeImage("2026.09.15", "v24.11.1", "Python 3.13.5");
		const res = await send(carol, "POST", "/admin/docker/seed/match");
		expect(res.statusCode).toBe(409);
		expect(res.json().code).toBe("SEED_OVER_LIMIT");
		expect(await jobCount()).toBe(0);
	});

	test("while a rebuild runs the button changes nothing", async () => {
		await send(carol, "PUT", "/admin/docker/seed/images", { images: ["node:24-slim"] });
		await world.db
			.insertInto("docker_seed_jobs")
			.values({ images: JSON.stringify(["node:24-slim"]) })
			.execute();
		await activeImage("2026.09.16-local.202609301000", "v26.0.0", "Python 3.13.5");
		const res = await send(carol, "POST", "/admin/docker/seed/match");
		expect(res.statusCode).toBe(409);
		expect(res.json().code).toBe("SEED_JOB_RUNNING");
		expect(await seedList()).toEqual(["node:24-slim"]);
	});

	test("with no readable image manifest there is no match and the button is 404", async () => {
		const body = DockerAdminResponse.parse(
			(await send(carol, "GET", "/admin/docker")).json(),
		);
		expect(body.match).toBe(null);
		expect(body.seedImages).toEqual([]);
		const res = await send(carol, "POST", "/admin/docker/seed/match");
		expect(res.statusCode).toBe(404);
		expect(res.json().code).toBe("SEED_MATCH_UNKNOWN");
	});

	test("at start, the first seed build is queued when the pool has room", async () => {
		await activeImage("2026.09.15", "v24.11.1", "Python 3.13.5");
		await poolSample(10, 100);
		expect(await startup()).toBe(true);
		const queued = await jobs();
		expect(queued).toHaveLength(1);
		expect(queued[0]).toMatchObject({
			state: "queued",
			images: ["node:24-slim", "python:3.13-slim"],
			requested_by: null,
		});
		expect((await dockerAudits()).at(-1)).toMatchObject({
			actor: "platform",
			action: "docker.seed_job_requested",
			metadata: { jobId: queued[0]?.id, images: 2 },
		});
		await startup();
		expect(await jobs()).toHaveLength(1);
	});

	test("with no room in the pool the list is written but no build is queued until there is", async () => {
		await activeImage("2026.09.15", "v24.11.1", "Python 3.13.5");
		// 85 GiB used plus the 8 GiB seed limit passes the 90 percent refusal mark.
		await poolSample(85, 100);
		expect(await startup()).toBe(false);
		expect(await seedList()).toEqual(["node:24-slim", "python:3.13-slim"]);
		expect(await jobs()).toEqual([]);
		await poolSample(10, 100);
		expect(await startup()).toBe(true);
		expect(await jobs()).toHaveLength(1);
	});

	test("with no host sample yet no build is queued", async () => {
		await activeImage("2026.09.15", "v24.11.1", "Python 3.13.5");
		expect(await startup()).toBe(false);
		expect(await jobs()).toEqual([]);
	});

	test("a first build the platform requested before is never requested again, even after its job row is pruned", async () => {
		await activeImage("2026.09.15", "v24.11.1", "Python 3.13.5");
		await poolSample(10, 100);
		expect(await startup()).toBe(true);
		expect(await jobs()).toHaveLength(1);
		// The worker prunes finished jobs after 120 days; the audit row stays.
		await world.db.deleteFrom("docker_seed_jobs").execute();
		expect(await startup()).toBe(true);
		expect(await jobs()).toEqual([]);
		const requests = (await dockerAudits()).filter(
			(a) => a.action === "docker.seed_job_requested",
		);
		expect(requests).toHaveLength(1);
	});

	test("a build an administrator requested before stops the platform from queueing its own", async () => {
		await activeImage("2026.09.15", "v24.11.1", "Python 3.13.5");
		expect(await startup()).toBe(false);
		await recordAudit(world.db, {
			actor: "carol@example.org",
			target: "docker",
			action: "docker.seed_job_requested",
			result: "ok",
			metadata: {},
		});
		await poolSample(10, 100);
		expect(await startup()).toBe(true);
		expect(await jobs()).toEqual([]);
	});

	test("a rejected job insert leaves no request audit behind", async () => {
		await activeImage("2026.09.15", "v24.11.1", "Python 3.13.5");
		await poolSample(10, 100);
		// A job already queued holds the one-active-job slot.
		await world.db
			.insertInto("docker_seed_jobs")
			.values({ images: JSON.stringify(["redis:7"]) })
			.execute();
		expect(await startup()).toBe(true);
		expect(await jobs()).toHaveLength(1);
		expect(
			(await dockerAudits()).some((a) => a.action === "docker.seed_job_requested"),
		).toBe(false);
	});

	test("a list an administrator changed is never built at start", async () => {
		await activeImage("2026.09.15", "v24.11.1", "Python 3.13.5");
		expect(await startup()).toBe(false);
		await send(carol, "PUT", "/admin/docker/seed/images", { images: ["redis:7"] });
		await poolSample(10, 100);
		expect(await startup()).toBe(true);
		expect(await jobs()).toEqual([]);
	});

	test("before the worker writes the settings row nothing happens", async () => {
		await world.db.deleteFrom("settings").execute();
		await activeImage("2026.09.15", "v24.11.1", "Python 3.13.5");
		expect(await startup()).toBe(false);
		expect(await dockerAudits()).toEqual([]);
	});
});

// The root helper may pick a request file up the moment it is renamed into
// place, so the audit row comes first and every route shares one write lock
// (SPEC.md section 24.11).
const REQUEST_ROUTES = [
	{
		name: "PUT hub-credential",
		method: "PUT",
		url: "/admin/docker/hub-credential",
		payload: { username: "portikuslab", token: TOKEN },
		action: "docker.hub_credential",
	},
	{
		name: "DELETE hub-credential",
		method: "DELETE",
		url: "/admin/docker/hub-credential",
		payload: undefined,
		action: "docker.hub_credential",
	},
	{
		name: "POST cache/clear",
		method: "POST",
		url: "/admin/docker/cache/clear",
		payload: undefined,
		action: "docker.cache_clear_requested",
	},
	{
		name: "PUT settings (GHCR switch)",
		method: "PUT",
		url: "/admin/docker/settings",
		payload: { ghcrEnabled: false },
		action: "docker.settings_changed",
	},
] as const;

dbDescribe("the audit row comes before the helper's request file", () => {
	test.each(REQUEST_ROUTES)(
		"$name: a lost audit row leaves no request file behind",
		async ({ method, url, payload, action }) => {
			const undo = await failAuditFor(world.db, action);
			try {
				const res = await send(carol, method, url, payload);
				expect(res.statusCode).toBeGreaterThanOrEqual(500);
				expect(await readdir(jobsDir)).toEqual([]);
				expect(await dockerAudits()).toEqual([]);
			} finally {
				await undo();
			}
		},
	);

	test("a lost audit row on the GHCR switch puts the switch back", async () => {
		const undo = await failAuditFor(world.db, "docker.settings_changed");
		try {
			const res = await send(carol, "PUT", "/admin/docker/settings", {
				ghcrEnabled: false,
			});
			expect(res.statusCode).toBeGreaterThanOrEqual(500);
		} finally {
			await undo();
		}
		const row = await world.db
			.selectFrom("settings")
			.select("docker_ghcr_enabled")
			.where("id", "=", 1)
			.executeTakeFirstOrThrow();
		expect(row.docker_ghcr_enabled).toBe(true);
	});

	test("a lost audit row leaves no request file for the helper to run", async () => {
		const undo = await failAuditFor(world.db, "docker.hub_credential");
		try {
			const res = await send(carol, "PUT", "/admin/docker/hub-credential", {
				username: "portikuslab",
				token: TOKEN,
			});
			expect(res.statusCode).toBeGreaterThanOrEqual(500);
		} finally {
			await undo();
		}
		expect(await readdir(jobsDir)).toEqual([]);
		expect(await dockerAudits()).toEqual([]);
	});

	test("a request that cannot be written leaves the row, then a failed row under the same target", async () => {
		await chmod(jobsDir, 0o500);
		try {
			const res = await send(carol, "PUT", "/admin/docker/hub-credential", {
				username: "portikuslab",
				token: TOKEN,
			});
			expect(res.statusCode).toBeGreaterThanOrEqual(500);
		} finally {
			await chmod(jobsDir, 0o700);
		}
		const rows = await dockerAudits();
		expect(rows.map((r) => [r.action, r.result])).toEqual([
			["docker.hub_credential", "ok"],
			["docker.hub_credential", "failed"],
		]);
		const requestId = (rows[0]?.metadata as { requestId?: string } | undefined)
			?.requestId;
		expect(requestId).toEqual(expect.any(String));
		expect(rows[0]?.metadata).toEqual({ change: "set", requestId });
		expect(rows[1]?.metadata).toEqual({ requestId });
		expect(JSON.stringify(rows)).not.toContain(TOKEN);
	});

	test.each(REQUEST_ROUTES)(
		"$name: sweeps a temp request file a crash left behind, since it may hold the token",
		async ({ method, url, payload }) => {
			await writeFile(join(jobsDir, ".request-stale.tmp"), TOKEN);
			const res = await send(carol, method, url, payload);
			expect(res.statusCode).toBeLessThan(300);
			expect((await readdir(jobsDir)).filter((n) => n.endsWith(".tmp"))).toEqual([]);
		},
	);

	test("a second request while one is being written is refused with 409, and the lock is then free", async () => {
		// Hold the first request inside its audit insert for a moment.
		await sql`create or replace function slow_audit() returns trigger language plpgsql as $$
			begin perform pg_sleep(0.6); return new; end $$`.execute(world.db);
		await sql`create trigger slow_audit before insert on audit_events
			for each row when (new.action = 'docker.hub_credential')
			execute function slow_audit()`.execute(world.db);
		try {
			const results = await Promise.all([
				send(carol, "DELETE", "/admin/docker/hub-credential"),
				(async () => {
					await new Promise((r) => setTimeout(r, 200));
					return send(carol, "POST", "/admin/docker/cache/clear");
				})(),
			]);
			expect(results.map((r) => r.statusCode)).toEqual([204, 409]);
			expect(results[1]?.json().code).toBe("BUSY");
			expect(await requests()).toHaveLength(1);
		} finally {
			await sql`drop trigger if exists slow_audit on audit_events`.execute(world.db);
			await sql`drop function if exists slow_audit()`.execute(world.db);
		}
		const after = await send(carol, "POST", "/admin/docker/cache/clear");
		expect(after.statusCode).toBe(202);
	});
});
