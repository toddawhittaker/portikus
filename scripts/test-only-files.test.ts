import { readFileSync } from "node:fs";
import { expect, test } from "vitest";
import { testOnlyFiles } from "../vitest.config.ts";

// biome.json cannot import the list, so it repeats it; this keeps the copies equal.
type Override = { includes?: string[] };
const biome: { overrides: Override[] } = JSON.parse(
	readFileSync(new URL("../biome.json", import.meta.url), "utf8"),
);

test("the test-file lint override lists exactly the test-only globs", () => {
	const override = biome.overrides.find((o) => o.includes?.includes("e2e/**"));
	expect(override?.includes?.filter((g) => g !== "e2e/**")).toEqual(testOnlyFiles);
});

test("every product-only override leaves out exactly the test-only globs", () => {
	const negating = biome.overrides.filter((o) =>
		o.includes?.some((g) => g.startsWith("!")),
	);
	expect(negating.length).toBeGreaterThan(0);
	for (const override of negating) {
		const left = override.includes
			?.filter((g) => g.startsWith("!"))
			.map((g) => g.slice(1));
		expect(left).toEqual(testOnlyFiles);
	}
});
