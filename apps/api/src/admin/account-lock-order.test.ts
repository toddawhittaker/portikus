import { revokeAdministrator } from "@portikus/auth";
import type { Database } from "@portikus/db";
import { createTestDb, dbDescribe, type TestDb } from "@portikus/db/testing";
import type { FastifyReply } from "fastify";
import type { Kysely } from "kysely";
import { afterAll, beforeAll, beforeEach, expect, test } from "vitest";
import { inLockOrder } from "../testing/lock-order.js";
import { disableUser, sendDisableRefusal } from "./users.js";

/**
 * Removing an administrator's authority locks the account and every enabled
 * administrator in id order, and refuses to remove the last one (SPEC.md
 * section 24, concurrent administrator changes).
 */

const A = "00000000-0000-4000-8000-00000000000a";
const B = "00000000-0000-4000-8000-00000000000b";
const C = "00000000-0000-4000-8000-00000000000c";

dbDescribe("locking the account and every enabled administrator", () => {
	let t: TestDb;
	let db: Kysely<Database>;

	beforeAll(async () => {
		t = await createTestDb();
		db = t.db;
	});
	afterAll(async () => {
		await t?.close();
	});
	beforeEach(async () => {
		await t.truncate();
	});

	/** Rows are inserted out of id order, so a scan that ignores the sort would lock C first. */
	async function admins(
		granted: string | null,
		disabledAt: string | null = null,
	): Promise<void> {
		for (const id of [C, A, B]) {
			await db
				.insertInto("users")
				.values({
					id,
					oidc_issuer: "https://test.invalid",
					oidc_subject: `subject-${id}`,
					display_name: "Test Administrator",
					role: "administrator",
					granted_role: id === granted ? "administrator" : null,
					disabled_at: id === A ? disabledAt : null,
				})
				.execute();
		}
	}

	test("a demotion locks the administrators in id order", async () => {
		await admins(C);
		const result = await inLockOrder(db, [A, B, C], () =>
			db
				.transaction()
				.execute((trx) => revokeAdministrator(trx, { actorId: A, targetId: C })),
		);
		expect(result).toMatchObject({ ok: true });
	});

	test("a demotion refuses to remove the last enabled administrator", async () => {
		await admins(C);
		await db
			.updateTable("users")
			.set({ disabled_at: new Date().toISOString() })
			.where("id", "in", [A, B])
			.execute();
		const result = await db
			.transaction()
			.execute((trx) => revokeAdministrator(trx, { actorId: A, targetId: C }));
		expect(result).toEqual({ ok: false, reason: "last_administrator" });
	});

	test("disabling an account locks the administrators in id order", async () => {
		await admins(null);
		const result = await inLockOrder(db, [A, B, C], () =>
			disableUser(db, { actorId: A, targetId: C, metadata: {} }),
		);
		expect(result).toEqual({ ok: true });
	});

	test("disabling refuses to remove the last enabled administrator", async () => {
		await admins(null);
		await db
			.updateTable("users")
			.set({ disabled_at: new Date().toISOString() })
			.where("id", "in", [A, B])
			.execute();
		const result = await disableUser(db, {
			actorId: A,
			targetId: C,
			metadata: {},
		});
		expect(result).toEqual({ ok: false, reason: "last_administrator" });
		const row = await db
			.selectFrom("users")
			.select("disabled_at")
			.where("id", "=", C)
			.executeTakeFirstOrThrow();
		expect(row.disabled_at).toBeNull();
	});

	test("the disable route words the refusal for the last administrator", () => {
		const sent: unknown[] = [];
		const reply = {
			status(code: number) {
				sent.push(code);
				return reply;
			},
			send(body: unknown) {
				sent.push(body);
				return reply;
			},
		} as unknown as FastifyReply;
		sendDisableRefusal(reply, "last_administrator");
		expect(sent).toEqual([
			400,
			{
				code: "VALIDATION_FAILED",
				message: "At least one other enabled administrator must remain.",
			},
		]);
	});
});
