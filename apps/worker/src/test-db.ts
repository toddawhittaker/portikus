import { createTestDb, hasTestDb, type TestDb } from "@portikus/db/testing";
import { afterAll, beforeAll, beforeEach } from "vitest";

/**
 * The database hooks every worker test file repeats: a database of the file's
 * own made once, emptied before each test and dropped at the end. Call it once
 * at the top of the file or of a group, before the file's own hooks, so the
 * database is ready when they run. Nothing happens when no test database is
 * configured; the tests that need one skip with `dbTest` or `dbDescribe`.
 */
export function useTestDb(): TestDb {
	let current: TestDb | undefined;
	const open = (): TestDb => {
		if (!current) throw new Error("the test database is not open here");
		return current;
	};

	beforeAll(async () => {
		if (!hasTestDb()) return;
		current = await createTestDb();
	});

	afterAll(async () => {
		await current?.close();
		current = undefined;
	});

	beforeEach(async () => {
		await current?.truncate();
	});

	return {
		get db() {
			return open().db;
		},
		truncate: () => open().truncate(),
		close: () => open().close(),
	};
}
