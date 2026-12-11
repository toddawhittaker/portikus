/**
 * The site job submit holds one write lock from the busy check to the
 * request file, so two administrators never queue two site jobs (ADR 0059,
 * SPEC.md section 24.11).
 */
import { mkdir, mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createTestDb, dbDescribe, hasTestDb, type TestDb } from "@portikus/db/testing";
import type { FastifyReply } from "fastify";
import { sql } from "kysely";
import { afterAll, afterEach, beforeAll, beforeEach, expect, test } from "vitest";
import { submitSiteJob } from "./submit.js";

const ID = "11111111-2222-4333-8444-555555555555";

/** Just enough of a reply to record what sendError sent. */
function fakeReply(): FastifyReply & {
	sent: { status: number; body: unknown } | null;
} {
	const reply = {
		sent: null as { status: number; body: unknown } | null,
		statusCode: 200,
		log: { error: () => {} },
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

dbDescribe("submitting a site job", () => {
	beforeEach(async () => {
		await testDb.truncate();
	});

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
