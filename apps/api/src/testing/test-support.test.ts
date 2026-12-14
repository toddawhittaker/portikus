import { dbDescribe, insertTestUser } from "@portikus/db/testing";
import type { FastifyInstance } from "fastify";
import { beforeAll, expect, test } from "vitest";
import { useApiWorld } from "./test-support.js";

/**
 * `useApiWorld` hands each test a world as new, and closes what a test swapped
 * in, unless the file opts out of the reset (STACK.md section 13).
 */

let swappedClosed = 0;
const swapped = {
	close: async () => {
		swappedClosed += 1;
	},
} as unknown as FastifyInstance;

dbDescribe("a server: false world", () => {
	const world = useApiWorld({ mock: false, server: false });

	test("a test may assign its own app", () => {
		world.app = swapped;
		expect(world.app).toBe(swapped);
	});

	test("the next test that forgets to assign one gets the loud error, not the last app", () => {
		expect(() => world.app).toThrow("the API world has no server");
	});
});

dbDescribe("a world with a server of its own", () => {
	const world = useApiWorld({ mock: false });

	test("a test swaps in another app", async () => {
		world.app = swapped;
		expect(world.app).toBe(swapped);
	});

	test("the swapped app was closed with the test, and the next test has a server of its own", async () => {
		expect(swappedClosed).toBe(1);
		expect(world.app).not.toBe(swapped);
		await expect(
			world.app.inject({ method: "GET", url: "/healthz" }),
		).resolves.toBeDefined();
	});
});

dbDescribe("a reset: false world", () => {
	const world = useApiWorld({ mock: false, reset: false });
	let seeded = "";

	beforeAll(async () => {
		seeded = await insertTestUser(world.db);
	});

	test("a test adds a row of its own", async () => {
		await insertTestUser(world.db);
		const rows = await world.db.selectFrom("users").select("id").execute();
		expect(rows).toHaveLength(2);
	});

	test("the next test still has the seeded row and the one before it, and no server", async () => {
		const rows = await world.db.selectFrom("users").select("id").execute();
		expect(rows.map((row) => row.id)).toContain(seeded);
		expect(rows).toHaveLength(2);
		expect(() => world.app).toThrow("the API world has no server");
	});
});
