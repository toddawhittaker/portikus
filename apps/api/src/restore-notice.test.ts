import { randomUUID } from "node:crypto";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RestoreNotice } from "@portikus/contracts";
import { dbDescribe, insertTestUser } from "@portikus/db/testing";
import { collectingLogger } from "@portikus/observability/testing";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import {
	copyRestoreMarker,
	dismissRestoreNotice,
	parseRestoreMarker,
	readRestoreNotice,
} from "./restore-notice.js";
import { useApiWorld } from "./testing/test-support.js";

/**
 * After a whole-server restore the API raises an administrator notice from
 * root's marker file, once per restore, with the staff and disabled accounts
 * read when it is shown (SPEC.md 24.9).
 */

function markerLine(
	overrides: Partial<Record<"restore_id" | "backup_date" | "restored_at", string>> = {},
) {
	return `${JSON.stringify({
		restore_id: randomUUID(),
		backup_date: "2026-11-30T02:30:00Z",
		restored_at: "2026-12-07T15:04:05Z",
		...overrides,
	})}\n`;
}

describe("parseRestoreMarker", () => {
	test("takes exactly the three fields the restore writes", () => {
		const id = randomUUID();
		expect(parseRestoreMarker(markerLine({ restore_id: id }))).toEqual({
			restore_id: id,
			backup_date: "2026-11-30T02:30:00Z",
			restored_at: "2026-12-07T15:04:05Z",
		});
	});

	test.each([
		["not JSON", "restored\n"],
		["an empty file", ""],
		["an array", "[]\n"],
		[
			"a missing field",
			JSON.stringify({ restore_id: randomUUID(), backup_date: "2026-11-30T02:30:00Z" }),
		],
		["an extra field", JSON.stringify({ ...JSON.parse(markerLine()), note: "x" })],
		["a restore id that is not a UUID", markerLine({ restore_id: "1234" })],
		[
			"a date with a zone offset",
			markerLine({ backup_date: "2026-11-30T02:30:00+01:00" }),
		],
		[
			"a date with milliseconds",
			markerLine({ backup_date: "2026-11-30T02:30:00.000Z" }),
		],
		["a date that does not exist", markerLine({ backup_date: "2026-02-30T02:30:00Z" })],
		[
			"a number for a date",
			JSON.stringify({ ...JSON.parse(markerLine()), restored_at: 1 }),
		],
		["two lines", `${markerLine()}${markerLine()}`],
		["an over-long file", `${markerLine()}${" ".repeat(2000)}`],
	])("refuses %s", (_name, text) => {
		expect(parseRestoreMarker(text)).toBeNull();
	});
});

dbDescribe("restore notice", () => {
	const world = useApiWorld({ mock: false, server: false });
	let dir = "";
	let marker = "";

	beforeEach(async () => {
		await world.db
			.insertInto("settings")
			.values({ id: 1, shutdown_grace_seconds: 60 })
			.execute();
		dir = await mkdtemp(join(tmpdir(), "restore-notice-"));
		marker = join(dir, "notice.json");
	});
	afterEach(async () => {
		await rm(dir, { recursive: true, force: true });
	});

	async function stored() {
		return world.db
			.selectFrom("settings")
			.select(["restore_id", "restore_dismissed_at", "restore_dismissed_by"])
			.executeTakeFirstOrThrow();
	}

	test("no marker is the usual start: no notice and nothing logged", async () => {
		const { logger, lines } = collectingLogger();
		await copyRestoreMarker(world.db, logger, marker);
		expect(await readRestoreNotice(world.db)).toBeNull();
		expect(lines).toEqual([]);
	});

	test("a marker is copied once; later starts leave a dismissal alone", async () => {
		const admin = await insertTestUser(world.db, { role: "administrator" });
		const id = randomUUID();
		await writeFile(marker, markerLine({ restore_id: id }));
		const { logger } = collectingLogger();

		await copyRestoreMarker(world.db, logger, marker);
		const notice = await readRestoreNotice(world.db);
		expect(notice).toMatchObject({
			restoreId: id,
			backupDate: "2026-11-30T02:30:00.000Z",
			restoredAt: "2026-12-07T15:04:05.000Z",
		});

		expect(await dismissRestoreNotice(world.db, admin)).toBe(true);
		await copyRestoreMarker(world.db, logger, marker);
		expect(await readRestoreNotice(world.db)).toBeNull();
		expect((await stored()).restore_dismissed_by).toBe(admin);
	});

	test("each restore alerts every administrator once, and a repeat start alerts nobody", async () => {
		const admin = await insertTestUser(world.db, { role: "administrator" });
		const student = await insertTestUser(world.db, { role: "student" });
		const { logger } = collectingLogger();
		const alerts = (userId: string) =>
			world.db
				.selectFrom("notifications")
				.select(["title", "body"])
				.where("user_id", "=", userId)
				.execute();

		await writeFile(marker, markerLine());
		await copyRestoreMarker(world.db, logger, marker);
		await copyRestoreMarker(world.db, logger, marker);
		expect(await alerts(admin)).toEqual([
			{
				title: "Server restored from a backup",
				body: "The server was restored from a backup taken 2026-11-30 02:30 UTC. Review the notice on the admin pages.",
			},
		]);
		expect(await alerts(student)).toEqual([]);

		await writeFile(
			marker,
			markerLine({ restore_id: randomUUID(), backup_date: "2026-12-06T02:30:00Z" }),
		);
		await copyRestoreMarker(world.db, logger, marker);
		expect(await alerts(admin)).toHaveLength(2);
	});

	test("a second restore raises the notice again after a dismissal", async () => {
		const admin = await insertTestUser(world.db, { role: "administrator" });
		const { logger } = collectingLogger();
		await writeFile(marker, markerLine());
		await copyRestoreMarker(world.db, logger, marker);
		await dismissRestoreNotice(world.db, admin);

		const second = randomUUID();
		await writeFile(
			marker,
			markerLine({ restore_id: second, backup_date: "2026-12-06T02:30:00Z" }),
		);
		await copyRestoreMarker(world.db, logger, marker);
		expect(await readRestoreNotice(world.db)).toMatchObject({
			restoreId: second,
			backupDate: "2026-12-06T02:30:00.000Z",
		});
		expect(await stored()).toMatchObject({
			restore_id: second,
			restore_dismissed_at: null,
			restore_dismissed_by: null,
		});
	});

	test("a malformed marker is logged and raises nothing, leaving the stored one", async () => {
		const id = randomUUID();
		const { logger, lines } = collectingLogger();
		await writeFile(marker, markerLine({ restore_id: id }));
		await copyRestoreMarker(world.db, logger, marker);

		await writeFile(marker, '{"restore_id":"x"}\n');
		await copyRestoreMarker(world.db, logger, marker);
		expect((await stored()).restore_id).toBe(id);
		expect(lines.map((line) => line.msg)).toContain(
			"restore notice marker malformed; no notice raised",
		);
	});

	test("an unreadable marker is logged and raises nothing", async () => {
		if (process.getuid?.() === 0) return;
		const { logger, lines } = collectingLogger();
		await writeFile(marker, markerLine());
		await chmod(marker, 0o000);
		await copyRestoreMarker(world.db, logger, marker);
		expect(await readRestoreNotice(world.db)).toBeNull();
		expect(lines.map((line) => line.msg)).toEqual(["restore notice marker unreadable"]);
	});

	test("the notice lists every staff account and every disabled account as they are now", async () => {
		const admin = await insertTestUser(world.db, {
			role: "administrator",
			display_name: "Ada Admin",
			email: "ada@example.edu",
		});
		const instructor = await insertTestUser(world.db, {
			role: "instructor",
			display_name: "Ian Instructor",
		});
		const gone = await insertTestUser(world.db, {
			role: "instructor",
			display_name: "Dora Disabled",
			disabled_at: "2026-12-01T00:00:00Z",
		});
		const student = await insertTestUser(world.db, {
			display_name: "Sam Student",
			disabled_at: "2026-12-02T00:00:00Z",
		});
		await insertTestUser(world.db, { display_name: "Active Student" });
		await writeFile(marker, markerLine());
		await copyRestoreMarker(world.db, collectingLogger().logger, marker);

		const notice = RestoreNotice.parse(await readRestoreNotice(world.db));
		expect(notice.staff.map((a) => [a.id, a.role, a.disabledAt])).toEqual([
			[admin, "administrator", null],
			[gone, "instructor", "2026-12-01T00:00:00.000Z"],
			[instructor, "instructor", null],
		]);
		expect(notice.staff[0]).toMatchObject({
			displayName: "Ada Admin",
			email: "ada@example.edu",
		});
		expect(notice.disabled.map((a) => a.id)).toEqual([gone, student]);

		// Read at display time, not stored: a change since shows at once.
		await world.db
			.updateTable("users")
			.set({ disabled_at: null })
			.where("id", "=", student)
			.execute();
		expect((await readRestoreNotice(world.db))?.disabled.map((a) => a.id)).toEqual([
			gone,
		]);
	});

	test("dismissal is audited once, and a second dismissal changes nothing", async () => {
		const admin = await insertTestUser(world.db, { role: "administrator" });
		const id = randomUUID();
		await writeFile(marker, markerLine({ restore_id: id }));
		await copyRestoreMarker(world.db, collectingLogger().logger, marker);

		expect(await dismissRestoreNotice(world.db, admin)).toBe(true);
		expect(await dismissRestoreNotice(world.db, admin)).toBe(false);
		const rows = await world.db
			.selectFrom("audit_events")
			.select(["actor", "target", "action", "result", "metadata"])
			.where("action", "=", "restore.notice_dismissed")
			.execute();
		expect(rows).toEqual([
			{
				actor: `user:${admin}`,
				target: "settings",
				action: "restore.notice_dismissed",
				result: "ok",
				metadata: { restoreId: id, backupDate: "2026-11-30T02:30:00.000Z" },
			},
		]);
	});

	test("with no restore there is nothing to dismiss and nothing audited", async () => {
		const admin = await insertTestUser(world.db, { role: "administrator" });
		expect(await dismissRestoreNotice(world.db, admin)).toBe(false);
		const rows = await world.db.selectFrom("audit_events").select("id").execute();
		expect(rows).toEqual([]);
	});
});
