import { randomUUID } from "node:crypto";
import { CookieJar, csrfHeaders, loginAs } from "@portikus/auth/testing";
import { RestoreNoticeResponse } from "@portikus/contracts";
import { dbDescribe } from "@portikus/db/testing";
import { expect, test } from "vitest";
import { PUBLIC_URL, useApiWorld } from "../testing/test-support.js";

/**
 * The restore notice's read and dismissal are for administrators only; the
 * dismissal is audited and hides the notice (SPEC.md 24.9, 24.11).
 */

const world = useApiWorld();

async function as(who: string) {
	const jar = new CookieJar();
	await loginAs(world.app, who, jar);
	return (method: "GET" | "POST", url: string) =>
		world.app.inject({ method, url, headers: csrfHeaders(jar, PUBLIC_URL) });
}

async function raise(restoreId = randomUUID()) {
	await world.db
		.insertInto("settings")
		.values({
			id: 1,
			shutdown_grace_seconds: 60,
			restore_id: restoreId,
			restore_backup_date: "2026-11-30T02:30:00Z",
			restored_at: "2026-12-07T15:04:05Z",
		})
		.execute();
	return restoreId;
}

dbDescribe("restore notice routes", () => {
	test("only an administrator may read or dismiss it", async () => {
		await raise();
		const origin = { origin: new URL(PUBLIC_URL).origin };
		const student = await as("alice");
		for (const [method, url] of [
			["GET", "/admin/restore-notice"],
			["POST", "/admin/restore-notice/dismiss"],
		] as const) {
			expect(
				(await world.app.inject({ method, url, headers: origin })).statusCode,
			).toBe(401);
			expect((await student(method, url)).statusCode).toBe(403);
		}
		// An instructor is staff, and still not an administrator.
		await world.db
			.updateTable("users")
			.set({ role: "instructor", provider_role: "instructor" })
			.where("oidc_subject", "=", "alice")
			.execute();
		expect((await student("GET", "/admin/restore-notice")).statusCode).toBe(403);
		expect((await student("POST", "/admin/restore-notice/dismiss")).statusCode).toBe(
			403,
		);
		const audited = await world.db
			.selectFrom("audit_events")
			.select("action")
			.execute();
		expect(audited.map((row) => row.action)).not.toContain("restore.notice_dismissed");
	});

	test("an administrator reads the date and both lists, then a dismissal hides it", async () => {
		const id = await raise();
		const admin = await as("carol");
		const disabled = await world.db
			.insertInto("users")
			.values({
				oidc_issuer: "https://test.invalid",
				oidc_subject: "gone",
				display_name: "Gone Student",
				role: "student",
				disabled_at: "2026-12-01T00:00:00Z",
			})
			.returning("id")
			.executeTakeFirstOrThrow();

		const read = await admin("GET", "/admin/restore-notice");
		expect(read.statusCode).toBe(200);
		expect(read.headers["cache-control"]).toBe("no-store");
		const { notice } = RestoreNoticeResponse.parse(read.json());
		expect(notice).toMatchObject({
			restoreId: id,
			backupDate: "2026-11-30T02:30:00.000Z",
			restoredAt: "2026-12-07T15:04:05.000Z",
		});
		expect(notice?.staff.map((a) => [a.displayName, a.role])).toEqual([
			["Carol Admin", "administrator"],
		]);
		expect(notice?.disabled.map((a) => a.id)).toEqual([disabled.id]);

		expect((await admin("POST", "/admin/restore-notice/dismiss")).statusCode).toBe(204);
		expect((await admin("GET", "/admin/restore-notice")).json()).toEqual({
			notice: null,
		});
		const carol = await world.db
			.selectFrom("users")
			.select("id")
			.where("oidc_subject", "=", "carol")
			.executeTakeFirstOrThrow();
		const rows = await world.db
			.selectFrom("audit_events")
			.select(["actor", "action", "metadata"])
			.where("action", "=", "restore.notice_dismissed")
			.execute();
		expect(rows).toEqual([
			{
				actor: `user:${carol.id}`,
				action: "restore.notice_dismissed",
				metadata: { restoreId: id, backupDate: "2026-11-30T02:30:00.000Z" },
			},
		]);
		// Dismissing again is harmless and writes no second row.
		expect((await admin("POST", "/admin/restore-notice/dismiss")).statusCode).toBe(204);
		const again = await world.db
			.selectFrom("audit_events")
			.select("id")
			.where("action", "=", "restore.notice_dismissed")
			.execute();
		expect(again).toHaveLength(1);
	});

	test("with no restore the read answers no notice", async () => {
		const admin = await as("carol");
		expect((await admin("GET", "/admin/restore-notice")).json()).toEqual({
			notice: null,
		});
	});
});
