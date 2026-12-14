/** Built-in AI token counts (SPEC.md section 20.4): per UTC day, and the monthly total the cap reads. */
import { dbDescribe } from "@portikus/db/testing";
import { expect, test } from "vitest";
import { useApiWorld } from "../testing/test-support.js";
import { recordUsage, usedThisMonth } from "./usage.js";

const world = useApiWorld({ mock: false, server: false });

const USAGE = { input: 100, output: 20, cacheRead: 5, cacheWrite: 7 };
const NOON = new Date("2026-11-15T12:00:00Z");

async function rows() {
	return world.db
		.selectFrom("ai_usage_days")
		.selectAll()
		.orderBy("day")
		.orderBy("model")
		.execute();
}

dbDescribe("recordUsage", () => {
	test("adds to the same day, person, purpose and model", async () => {
		const entry = {
			userId: null,
			purpose: "assistant" as const,
			model: "m1",
			usage: USAGE,
		};
		await recordUsage(world.db, entry, NOON);
		await recordUsage(world.db, entry, NOON);
		const [row, ...rest] = await rows();
		expect(rest).toEqual([]);
		expect(row).toMatchObject({
			user_id: null,
			purpose: "assistant",
			model: "m1",
			input_tokens: "200",
			output_tokens: "40",
			cache_read_tokens: "10",
			cache_write_tokens: "14",
		});
	});

	test("keeps another day, purpose or model apart", async () => {
		const base = {
			userId: null,
			purpose: "assistant" as const,
			model: "m1",
			usage: USAGE,
		};
		await recordUsage(world.db, base, NOON);
		await recordUsage(world.db, base, new Date("2026-11-16T00:00:00Z"));
		await recordUsage(world.db, { ...base, purpose: "pricing" }, NOON);
		await recordUsage(world.db, { ...base, model: "m2" }, NOON);
		expect(await rows()).toHaveLength(4);
	});

	test("counts the UTC day, not the server's", async () => {
		await recordUsage(
			world.db,
			{ userId: null, purpose: "assistant", model: "m", usage: USAGE },
			new Date("2026-11-15T23:59:59Z"),
		);
		const [row] = await rows();
		expect(new Date(row?.day ?? 0).toISOString().slice(0, 10)).toBe("2026-11-15");
	});

	test("a model name past the column's limit is cut, not refused", async () => {
		await recordUsage(
			world.db,
			{ userId: null, purpose: "assistant", model: "x".repeat(150), usage: USAGE },
			NOON,
		);
		expect((await rows())[0]?.model).toHaveLength(100);
	});
});

dbDescribe("usedThisMonth", () => {
	test("sums input and output tokens of this calendar month only, for everyone", async () => {
		const at = (day: string) => new Date(`${day}T10:00:00Z`);
		const entry = {
			userId: null,
			purpose: "assistant" as const,
			model: "m",
			usage: USAGE,
		};
		await recordUsage(world.db, entry, at("2026-10-31"));
		await recordUsage(world.db, entry, at("2026-11-01"));
		await recordUsage(world.db, { ...entry, purpose: "pricing" }, at("2026-11-15"));
		expect(await usedThisMonth(world.db, NOON)).toBe(240);
		expect(await usedThisMonth(world.db, at("2026-10-31"))).toBe(120);
	});

	test("is zero when nothing was used", async () => {
		expect(await usedThisMonth(world.db, NOON)).toBe(0);
	});
});
