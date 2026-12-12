import { MAX_NOTIFICATIONS_PER_USER } from "@portikus/contracts";
import {
	createTestDb,
	hasTestDb,
	insertTestUser,
	type TestDb,
} from "@portikus/db/testing";
import { afterAll, beforeAll, beforeEach, expect, test } from "vitest";
import { NOTIFICATION_MAX_AGE_DAYS, pruneNotifications } from "./notifications.js";

// SPEC.md section 8.5: keep each user's newest 200, none older than 90 days.
const skip = !hasTestDb();
let tdb: TestDb;
const now = new Date("2026-09-25T12:00:00Z");
const DAY = 86_400_000;

beforeAll(async () => {
	if (skip) return;
	tdb = await createTestDb();
});

afterAll(async () => {
	if (skip) return;
	await tdb.close();
});

beforeEach(async () => {
	if (skip) return;
	await tdb.truncate();
});

async function insert(userId: string, title: string, at: Date): Promise<void> {
	await tdb.db
		.insertInto("notifications")
		.values({
			user_id: userId,
			tone: "neutral",
			title,
			body: "",
			created_at: at.toISOString(),
		})
		.execute();
}

async function titles(userId: string): Promise<string[]> {
	const rows = await tdb.db
		.selectFrom("notifications")
		.select("title")
		.where("user_id", "=", userId)
		.orderBy("created_at", "desc")
		.execute();
	return rows.map((r) => r.title);
}

test.skipIf(skip)("deletes rows older than 90 days and keeps newer ones", async () => {
	const user = await insertTestUser(tdb.db);
	await insert(
		user,
		"too old",
		new Date(now.getTime() - (NOTIFICATION_MAX_AGE_DAYS + 1) * DAY),
	);
	await insert(
		user,
		"recent",
		new Date(now.getTime() - (NOTIFICATION_MAX_AGE_DAYS - 1) * DAY),
	);
	expect(await pruneNotifications(tdb.db, now)).toBe(1);
	expect(await titles(user)).toEqual(["recent"]);
});

// SPEC.md section 24.13: a kept notice stays until its holder sees it, however old.
test.skipIf(skip)("the age prune never removes a kept notice", async () => {
	const user = await insertTestUser(tdb.db);
	await tdb.db
		.insertInto("notifications")
		.values({
			user_id: user,
			tone: "warning",
			title: "kept and old",
			body: "",
			kept: true,
			created_at: new Date(
				now.getTime() - (NOTIFICATION_MAX_AGE_DAYS + 30) * DAY,
			).toISOString(),
		})
		.execute();
	expect(await pruneNotifications(tdb.db, now)).toBe(0);
	expect(await titles(user)).toEqual(["kept and old"]);
});

// SPEC.md section 24.13: newer rows never push out a kept reset notice.
test.skipIf(skip)("the per-user cap never removes a kept notice", async () => {
	const alice = await insertTestUser(tdb.db);
	const count = MAX_NOTIFICATIONS_PER_USER + 1;
	await tdb.db
		.insertInto("notifications")
		.values(
			Array.from({ length: count }, (_, i) => ({
				user_id: alice,
				tone: "neutral",
				title: `a${i}`,
				body: "",
				kept: i === 0,
				created_at: new Date(now.getTime() - (count - i) * 1000).toISOString(),
			})),
		)
		.execute();
	expect(await pruneNotifications(tdb.db, now)).toBe(0);
	expect(await titles(alice)).toContain("a0");
});

// SPEC.md section 8.5: the hourly prune keeps what the API's trim keeps.
test.skipIf(skip)(
	"a kept notice among the newest 200 counts toward the cap, as the API's trim does",
	async () => {
		const alice = await insertTestUser(tdb.db);
		const count = MAX_NOTIFICATIONS_PER_USER + 1;
		await tdb.db
			.insertInto("notifications")
			.values(
				Array.from({ length: count }, (_, i) => ({
					user_id: alice,
					tone: "neutral",
					title: `a${i}`,
					body: "",
					kept: i === count - 1,
					created_at: new Date(now.getTime() - (count - i) * 1000).toISOString(),
				})),
			)
			.execute();
		expect(await pruneNotifications(tdb.db, now)).toBe(1);
		const left = await titles(alice);
		expect(left).toHaveLength(MAX_NOTIFICATIONS_PER_USER);
		expect(left).toContain(`a${count - 1}`);
		expect(left).not.toContain("a0");
	},
);

test.skipIf(skip)("keeps only each user's newest 200", async () => {
	const alice = await insertTestUser(tdb.db);
	const bob = await insertTestUser(tdb.db);
	const count = MAX_NOTIFICATIONS_PER_USER + 5;
	await tdb.db
		.insertInto("notifications")
		.values(
			Array.from({ length: count }, (_, i) => ({
				user_id: alice,
				tone: "neutral",
				title: `a${i}`,
				body: "",
				created_at: new Date(now.getTime() - (count - i) * 1000).toISOString(),
			})),
		)
		.execute();
	await insert(bob, "bob's only", new Date(now.getTime() - DAY));

	expect(await pruneNotifications(tdb.db, now)).toBe(5);
	const left = await titles(alice);
	expect(left).toHaveLength(MAX_NOTIFICATIONS_PER_USER);
	expect(left[0]).toBe(`a${count - 1}`);
	expect(left).not.toContain("a4");
	expect(left).toContain("a5");
	expect(await titles(bob)).toEqual(["bob's only"]);
});
