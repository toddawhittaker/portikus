/**
 * The site job submit holds one write lock from the busy check to the
 * request file, so two administrators never queue two site jobs (ADR 0059,
 * SPEC.md section 24.11).
 */
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	type SiteJobBody,
	SiteJobRequest,
	type SiteJobView,
} from "@portikus/contracts";
import { createTestDb, dbDescribe, hasTestDb, type TestDb } from "@portikus/db/testing";
import type { FastifyReply } from "fastify";
import { sql } from "kysely";
import { afterAll, afterEach, beforeAll, beforeEach, expect, test, vi } from "vitest";
import { failAuditFor } from "../testing/fail-audit.js";
import { allSiteJobs } from "./jobs.js";
import { submitSiteJob } from "./submit.js";

const ID = "11111111-2222-4333-8444-555555555555";

const SECRET = "s".repeat(24);
const silent = { error: () => {} };

/** Just enough of a reply to record what sendError sent. */
function fakeReply(
	log: { error: (...args: unknown[]) => void } = silent,
): FastifyReply & {
	sent: { status: number; body: unknown } | null;
} {
	const reply = {
		sent: null as { status: number; body: unknown } | null,
		statusCode: 200,
		log,
		status(code: number) {
			reply.statusCode = code;
			return reply;
		},
		send(body: unknown) {
			reply.sent = { status: reply.statusCode, body };
			return reply;
		},
	};
	return reply as unknown as FastifyReply & {
		sent: { status: number; body: unknown } | null;
	};
}

const skip = !hasTestDb();
let testDb: TestDb;
let dir: string;

beforeAll(async () => {
	if (skip) return;
	testDb = await createTestDb();
});

afterAll(async () => {
	if (skip) return;
	await testDb.close();
});

beforeEach(async () => {
	dir = await mkdtemp(join(tmpdir(), "site-submit-"));
	await mkdir(join(dir, "status"));
});

afterEach(async () => {
	await rm(dir, { recursive: true, force: true });
});

function request(
	log: { error: (...args: unknown[]) => void },
	body: SiteJobBody,
): Promise<SiteJobView | null> {
	return submitSiteJob(fakeReply(log), testDb.db, dir, "user:admin", body);
}

dbDescribe("submitting a site job", () => {
	beforeEach(async () => {
		await testDb.truncate();
	});

	test("writes one 0600 request the job's schema accepts, and a secret-free audit row", async () => {
		const queued = await request(silent, {
			kind: "signin",
			provider: "oidc",
			oidcIssuer: "https://login.example.edu/realms/main",
			clientId: "portikus",
			clientSecret: SECRET,
		});
		if (!queued) throw new Error("refused");
		expect(queued).toMatchObject({ state: "queued", kind: null });
		const names = (await readdir(dir)).filter((n) => n !== "status");
		expect(names).toEqual([`request-${queued.id}.json`]);
		const path = join(dir, `request-${queued.id}.json`);
		expect((await stat(path)).mode & 0o777).toBe(0o600);
		const parsed = SiteJobRequest.parse(JSON.parse(await readFile(path, "utf8")));
		expect(parsed).toMatchObject({ version: 1, id: queued.id, kind: "signin" });

		const rows = await testDb.db
			.selectFrom("audit_events")
			.selectAll()
			.where("action", "=", "site.job_requested")
			.execute();
		expect(rows).toHaveLength(1);
		expect(rows[0]).toMatchObject({ actor: "user:admin", target: queued.id });
		expect(JSON.stringify(rows[0])).not.toContain(SECRET);
		expect((await allSiteJobs(dir)).map((j) => j.id)).toEqual([queued.id]);
	});

	test("a sign-in, trust or address request whose audit row fails publishes no file", async () => {
		const restore = await failAuditFor(testDb.db, "site.job_requested");
		try {
			await expect(
				request(silent, {
					kind: "signin",
					provider: "dex",
					clientSecret: null,
				}),
			).rejects.toThrow(/audit refused/);
		} finally {
			await restore();
		}
		expect((await readdir(dir)).filter((n) => n !== "status")).toEqual([]);
	});

	// Root writes through the mode, so the failure cannot be staged as root.
	test.skipIf(process.getuid?.() === 0)(
		"a request file that cannot be written is audited as failed under the same job",
		async () => {
			await chmod(dir, 0o500);
			try {
				await expect(
					request(silent, {
						kind: "rollback",
						trialId: ID,
					}),
				).rejects.toThrow();
			} finally {
				await chmod(dir, 0o700);
			}
			const rows = await testDb.db
				.selectFrom("audit_events")
				.select(["target", "result"])
				.where("action", "=", "site.job_requested")
				.orderBy("id")
				.execute();
			expect(rows.map((r) => r.result)).toEqual(["ok", "failed"]);
			expect(rows[1]?.target).toBe(rows[0]?.target);
		},
	);

	// The job never ran, but its failed row is lost too: say so in the log.
	test.skipIf(process.getuid?.() === 0)(
		"a failed row that cannot be written either is logged, never thrown",
		async () => {
			await sql`create function refuse_failed() returns trigger language plpgsql as $$
				begin raise exception 'audit refused'; end $$`.execute(testDb.db);
			await sql`create trigger refuse_failed before insert on audit_events
				for each row when (new.result = 'failed')
				execute function refuse_failed()`.execute(testDb.db);
			await chmod(dir, 0o500);
			const log = { error: vi.fn() };
			try {
				await expect(
					request(log, {
						kind: "rollback",
						trialId: ID,
					}),
				).rejects.toThrow(/EACCES/);
			} finally {
				await chmod(dir, 0o700);
				await sql`drop trigger refuse_failed on audit_events`.execute(testDb.db);
				await sql`drop function refuse_failed()`.execute(testDb.db);
			}
			expect(log.error).toHaveBeenCalledOnce();
			expect(log.error.mock.calls[0]?.[1]).toBe(
				"could not audit a failed site job request",
			);
		},
	);

	test("a second request while one is being written is refused, and nothing more is queued", async () => {
		// Hold the first request inside its audit insert for a moment.
		await sql`create or replace function slow_audit() returns trigger language plpgsql as $$
			begin perform pg_sleep(0.6); return new; end $$`.execute(testDb.db);
		await sql`create trigger slow_audit before insert on audit_events
			for each row when (new.action = 'site.job_requested')
			execute function slow_audit()`.execute(testDb.db);
		const first = fakeReply();
		const second = fakeReply();
		try {
			const results = await Promise.all([
				submitSiteJob(first, testDb.db, dir, "user:admin", {
					kind: "rollback",
					trialId: ID,
				}),
				(async () => {
					await new Promise((r) => setTimeout(r, 200));
					return submitSiteJob(second, testDb.db, dir, "user:admin", {
						kind: "keep",
						trialId: ID,
					});
				})(),
			]);
			expect(results[0]?.state).toBe("queued");
			expect(results[1]).toBeNull();
		} finally {
			await sql`drop trigger if exists slow_audit on audit_events`.execute(testDb.db);
			await sql`drop function if exists slow_audit()`.execute(testDb.db);
		}
		expect(first.sent).toBeNull();
		expect(second.sent).toEqual({
			status: 409,
			body: {
				code: "SITE_JOB_BUSY",
				message: "A site change is already waiting or running.",
			},
		});
		expect((await readdir(dir)).filter((n) => n.startsWith("request-"))).toHaveLength(
			1,
		);
	});

	test("a check that fails before the write leaves no row and no file, and frees the lock", async () => {
		await expect(
			submitSiteJob(
				fakeReply(),
				testDb.db,
				dir,
				"user:admin",
				{ kind: "rollback", trialId: ID },
				async () => {
					throw new Error("alert refused");
				},
			),
		).rejects.toThrow(/alert refused/);
		expect(await readdir(dir)).toEqual(["status"]);
		expect(await testDb.db.selectFrom("audit_events").selectAll().execute()).toEqual(
			[],
		);
		const again = await submitSiteJob(fakeReply(), testDb.db, dir, "user:admin", {
			kind: "rollback",
			trialId: ID,
		});
		expect(again?.state).toBe("queued");
	});
});
