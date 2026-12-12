import type { ChatModelInfo } from "@portikus/contracts";
import { describe, expect, test } from "vitest";
import { type ClaudeSettings, nextClaudeSettings } from "./claude-settings.js";

const model = (value: string, extra: Partial<ChatModelInfo> = {}): ChatModelInfo => ({
	value,
	displayName: value,
	description: "",
	supportsAutoMode: true,
	...extra,
});

const MODELS: ChatModelInfo[] = [
	model("opus", { efforts: ["low", "medium", "max"] }),
	model("sonnet", { efforts: ["low", "medium", "high"], defaultEffort: "medium" }),
	model("haiku", { efforts: ["low", "medium"], supportsAutoMode: false }),
];

const START: ClaudeSettings = { model: "opus", effort: "medium", mode: "auto" };

describe("nextClaudeSettings", () => {
	test("an empty change sends nothing", () => {
		expect(nextClaudeSettings(START, {}, MODELS)).toEqual({});
	});

	test("each field alone is sent as given", () => {
		expect(nextClaudeSettings(START, { effort: "low" }, MODELS)).toEqual({
			effort: "low",
		});
		expect(nextClaudeSettings(START, { effort: "medium" }, MODELS)).toEqual({
			effort: "medium",
		});
		expect(nextClaudeSettings(START, { mode: "plan" }, MODELS)).toEqual({
			mode: "plan",
		});
	});

	test("a new model at Auto re-sends the mode its start would take", () => {
		expect(nextClaudeSettings(START, { model: "sonnet" }, MODELS)).toEqual({
			model: "sonnet",
			mode: "auto",
		});
		expect(nextClaudeSettings(START, { model: "haiku" }, MODELS)).toEqual({
			model: "haiku",
			mode: "default",
		});
	});

	test("a new model away from Auto leaves the mode alone", () => {
		const plan = { ...START, mode: "plan" as const };
		expect(nextClaudeSettings(plan, { model: "haiku" }, MODELS)).toEqual({
			model: "haiku",
		});
	});

	test("a new model that lacks the effort moves it to its default", () => {
		const max = { ...START, effort: "max" };
		expect(nextClaudeSettings(max, { model: "sonnet" }, MODELS)).toEqual({
			model: "sonnet",
			effort: "medium",
			mode: "auto",
		});
	});

	test("a named effort and mode win over the ones a model would imply", () => {
		const max = { ...START, effort: "max" };
		expect(
			nextClaudeSettings(max, { model: "haiku", effort: "low", mode: "plan" }, MODELS),
		).toEqual({ model: "haiku", effort: "low", mode: "plan" });
	});

	test("without a model list, a model change keeps the effort", () => {
		expect(nextClaudeSettings(START, { model: "sonnet" }, null)).toEqual({
			model: "sonnet",
			mode: "auto",
		});
		expect(nextClaudeSettings(START, { effort: "max" }, null)).toEqual({
			effort: "max",
		});
	});

	test("a mode Claude does not offer is refused", () => {
		expect(() => nextClaudeSettings(START, { mode: "onRequest" }, MODELS)).toThrow(
			"Claude has no such permission mode.",
		);
	});

	test("an effort the model does not offer is refused, checked against the new model", () => {
		expect(() => nextClaudeSettings(START, { effort: "high" }, MODELS)).toThrow(
			"This model does not offer that effort.",
		);
		expect(
			nextClaudeSettings(START, { model: "sonnet", effort: "high" }, MODELS),
		).toEqual({ model: "sonnet", effort: "high", mode: "auto" });
	});

	test("an effort the SDK has no level for is refused even when listed", () => {
		const odd = [model("opus", { efforts: ["low", "ultra"] })];
		expect(() => nextClaudeSettings(START, { effort: "ultra" }, odd)).toThrow(
			"This model does not offer that effort.",
		);
	});

	test("the mode is checked before the effort", () => {
		expect(() =>
			nextClaudeSettings(START, { mode: "onRequest", effort: "ultra" }, MODELS),
		).toThrow("Claude has no such permission mode.");
	});
});
