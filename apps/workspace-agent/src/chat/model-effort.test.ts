import type { ChatModelInfo } from "@portikus/contracts";
import { describe, expect, test } from "vitest";
import { effortForModel } from "./model-effort.js";

const info = (extra: Partial<ChatModelInfo>): ChatModelInfo => ({
	value: "m",
	displayName: "M",
	description: "",
	supportsAutoMode: false,
	...extra,
});

describe("effortForModel", () => {
	test("keeps an effort the model offers", () => {
		expect(
			effortForModel("max", info({ efforts: ["low", "max"], defaultEffort: "low" })),
		).toBe("max");
	});

	test("takes the model's default when it does not offer the effort", () => {
		expect(
			effortForModel(
				"max",
				info({ efforts: ["low", "medium"], defaultEffort: "medium" }),
			),
		).toBe("medium");
	});

	test("takes the first effort when the model names no default", () => {
		expect(effortForModel("max", info({ efforts: ["low", "medium"] }))).toBe("low");
	});

	test("keeps the effort when the model is unknown or lists no efforts", () => {
		expect(effortForModel("max", undefined)).toBe("max");
		expect(effortForModel("max", info({}))).toBe("max");
		expect(effortForModel("max", info({ efforts: [] }))).toBe("max");
	});
});
