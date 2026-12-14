import { dbTest } from "@portikus/db/testing";
import { expect } from "vitest";
import { volumeSizesOf } from "./quota-defaults.js";
import { useTestDb } from "./test-db.js";

const tdb = useTestDb();

// SPEC.md 19.4: a size the row does not hold is the site's setting.
dbTest("a size the row lacks comes from the settings row", async () => {
	await tdb.db
		.insertInto("settings")
		.values({
			id: 1,
			shutdown_grace_seconds: 600,
			workspace_home_gib: 40,
			workspace_docker_gib: 30,
		})
		.execute();
	expect(await volumeSizesOf(tdb.db, null)).toEqual({ homeGiB: 40, dockerGiB: 30 });
	expect(await volumeSizesOf(tdb.db, { homeGiB: 10 })).toEqual({
		homeGiB: 10,
		dockerGiB: 30,
	});
	expect(await volumeSizesOf(tdb.db, { dockerGiB: 5 })).toEqual({
		homeGiB: 40,
		dockerGiB: 5,
	});
});

dbTest("a row with both sizes needs no settings row", async () => {
	expect(await volumeSizesOf(tdb.db, { homeGiB: 10, dockerGiB: 5 })).toEqual({
		homeGiB: 10,
		dockerGiB: 5,
	});
});

// The worker seeds the settings row before any job runs; with none, guessing
// a size would give a volume the wrong size, so the job fails instead.
dbTest(
	"without a settings row and a stored size, it throws rather than guessing",
	async () => {
		await expect(volumeSizesOf(tdb.db, null)).rejects.toThrow(
			/settings row is missing/,
		);
		await expect(volumeSizesOf(tdb.db, { homeGiB: 10 })).rejects.toThrow(
			/settings row is missing/,
		);
	},
);
