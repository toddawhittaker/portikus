import { dbTest } from "@portikus/db/testing";
import { expect } from "vitest";
import { seedSettings } from "./index.js";
import { useTestDb } from "./test-db.js";

const tdb = useTestDb();

async function grace(): Promise<number> {
	const row = await tdb.db
		.selectFrom("settings")
		.select("shutdown_grace_seconds")
		.where("id", "=", 1)
		.executeTakeFirstOrThrow();
	return row.shutdown_grace_seconds;
}

dbTest("the first seed inserts the row", async () => {
	expect(await seedSettings(tdb.db, 600)).toBe(true);
	expect(await grace()).toBe(600);
});

dbTest("a later seed leaves an existing row alone", async () => {
	await seedSettings(tdb.db, 600);
	await tdb.db
		.updateTable("settings")
		.set({ shutdown_grace_seconds: 0 })
		.where("id", "=", 1)
		.execute();

	expect(await seedSettings(tdb.db, 600)).toBe(false);
	expect(await grace()).toBe(0);
});
