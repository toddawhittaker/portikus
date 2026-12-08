import { describe, expect, test } from "vitest";
import {
	AI_NOTICE_VERSION,
	AiBaseUrl,
	AiUsageResponse,
	aiAddressKey,
	aiHost,
	isAiBaseUrl,
	PriceSourceUrl,
	priceSourceProblem,
	UpdateAiSettingsRequest,
} from "./ai.js";

describe("AI base address", () => {
	test.each([
		"https://api.openai.com/v1",
		"https://api.anthropic.com",
		"https://openrouter.ai/api/v1/",
		"https://api.openai.com:443/v1",
	])("accepts hosted provider %s", (url) => {
		expect(AiBaseUrl.safeParse(url).success).toBe(true);
	});

	test.each([
		"http://api.openai.com/v1",
		"https://127.0.0.1/v1",
		"https://10.0.0.5/v1",
		"https://192.168.1.2",
		"https://8.8.8.8/v1",
		"https://[2001:db8::1]/v1",
		"https://[::1]/v1",
		"https://localhost/v1",
		"https://models.localhost",
		"https://intranet/v1",
		"https://user:pass@api.openai.com/v1",
		"https://api.openai.com/v1?key=x",
		"https://api.openai.com/v1#frag",
		"ftp://api.openai.com",
		"not a url",
		// The server proxy opens port 443 only.
		"https://api.openai.com:8443/v1",
		"https://api.openai.com:80/v1",
		// A trailing dot does not hide a local name or make a bare dot a host.
		"https://localhost./v1",
		"https://./v1",
	])("refuses %s", (url) => {
		expect(AiBaseUrl.safeParse(url).success).toBe(false);
	});
});

describe("price source address", () => {
	test.each([
		"https://developers.openai.com/api/docs/pricing",
		"https://developers.openai.com/api/docs/pricing?latest-pricing-expanded=true",
		"https://platform.claude.com/docs/en/about-claude/pricing?a=1&b=2",
		"https://prices.example.com:443/llm?x=y",
	])("accepts %s", (url) => {
		expect(PriceSourceUrl.safeParse(url).success).toBe(true);
		expect(priceSourceProblem(url)).toBeNull();
	});

	test.each([
		["https://prices.example.com/llm#table", /#/],
		["https://prices.example.com/llm?x=y#table", /#/],
		["https://8.8.8.8/pricing?x=y", /IP address/],
		["https://[2001:db8::1]/pricing", /IP address/],
		["https://127.0.0.1/pricing", /IP address/],
		["https://localhost/pricing?x=y", /private or local/],
		["https://models.localhost/pricing", /private or local/],
		["https://localhost./pricing", /private or local/],
		["http://prices.example.com/llm?x=y", /https/],
		["not a url", /https/],
		["https://user:pass@prices.example.com/llm", /user name/],
		["https://prices.example.com:8443/llm?x=y", /port 443/],
		["https://intranet/pricing?x=y", /full host name/],
	])("refuses %s and says why", (url, reason) => {
		expect(PriceSourceUrl.safeParse(url).success).toBe(false);
		expect(priceSourceProblem(url)).toMatch(reason);
	});

	test("the error message of the schema is the reason", () => {
		const parsed = PriceSourceUrl.safeParse("https://8.8.8.8/pricing");
		expect(parsed.error?.issues[0]?.message).toBe(
			priceSourceProblem("https://8.8.8.8/pricing"),
		);
	});

	test("a provider base address with a query string is still refused", () => {
		const url = "https://api.openai.com/v1?x=y";
		expect(isAiBaseUrl(url)).toBe(false);
		expect(AiBaseUrl.safeParse(url).success).toBe(false);
		expect(UpdateAiSettingsRequest.safeParse({ baseUrl: url }).success).toBe(false);
	});

	test("the settings request takes a price source with a query string", () => {
		const url =
			"https://developers.openai.com/api/docs/pricing?latest-pricing-expanded=true";
		expect(UpdateAiSettingsRequest.safeParse({ priceSources: [url] }).success).toBe(
			true,
		);
		expect(
			UpdateAiSettingsRequest.safeParse({ priceSources: [`${url}#t`] }).success,
		).toBe(false);
	});
});

describe("aiHost and aiAddressKey", () => {
	test("a host is lowercased and loses one trailing dot", () => {
		expect(aiHost("https://API.OpenAI.com./v1")).toBe("api.openai.com");
		expect(aiHost("https://api.openai.com/v1")).toBe("api.openai.com");
	});

	test("the address key is the same for spellings of one address", () => {
		const key = aiAddressKey("https://api.openai.com/v1");
		for (const same of [
			"https://API.openai.com/v1",
			"https://api.openai.com./v1",
			"https://api.openai.com/v1/",
			"https://api.openai.com:443/v1",
		]) {
			expect(aiAddressKey(same), same).toBe(key);
		}
	});

	test("another host, port or path is another address", () => {
		const key = aiAddressKey("https://api.openai.com/v1");
		for (const other of [
			"https://api.openai.com/v2",
			"https://api.openai.com",
			"https://openai.example.com/v1",
			"https://api.openai.com:8443/v1",
		]) {
			expect(aiAddressKey(other), other).not.toBe(key);
		}
	});
});

describe("UpdateAiSettingsRequest", () => {
	test("every field is optional, so an empty body changes nothing", () => {
		expect(UpdateAiSettingsRequest.parse({})).toEqual({});
	});

	test("an absent key is left out, so the stored key stays", () => {
		const body = UpdateAiSettingsRequest.parse({ model: "gpt-6.1" });
		expect("key" in body).toBe(false);
	});

	test("an empty or blank key is refused", () => {
		expect(UpdateAiSettingsRequest.safeParse({ key: "" }).success).toBe(false);
		expect(UpdateAiSettingsRequest.safeParse({ key: "   " }).success).toBe(false);
	});

	test("a key comes with the provider kind and base address it is for", () => {
		const where = { providerKind: "anthropic", baseUrl: "https://api.anthropic.com" };
		expect(UpdateAiSettingsRequest.safeParse({ ...where, key: "sk-1" }).success).toBe(
			true,
		);
		for (const body of [
			{ key: "sk-1" },
			{ key: "sk-1", providerKind: "anthropic" },
			{ key: "sk-1", baseUrl: "https://api.anthropic.com" },
		]) {
			const parsed = UpdateAiSettingsRequest.safeParse(body);
			expect(parsed.success, JSON.stringify(body)).toBe(false);
			expect(parsed.error?.issues[0]?.path).toEqual(["key"]);
		}
	});

	test("clearing and setting the key at once is refused", () => {
		expect(
			UpdateAiSettingsRequest.safeParse({ key: "sk-1", clearKey: true }).success,
		).toBe(false);
		expect(UpdateAiSettingsRequest.safeParse({ clearKey: true }).success).toBe(true);
	});

	test("caps are positive integers under their maxima", () => {
		for (const bad of [0, -1, 1.5, 1e12]) {
			expect(UpdateAiSettingsRequest.safeParse({ monthlyTokenCap: bad }).success).toBe(
				false,
			);
			expect(
				UpdateAiSettingsRequest.safeParse({ conversationTokenBudget: bad }).success,
			).toBe(false);
		}
		expect(
			UpdateAiSettingsRequest.safeParse({
				monthlyTokenCap: 5_000_000,
				conversationTokenBudget: 200_000,
			}).success,
		).toBe(true);
	});

	test("unknown fields are refused", () => {
		expect(UpdateAiSettingsRequest.safeParse({ keyHint: "abcd" }).success).toBe(false);
	});

	test("the proxy host offer is a boolean", () => {
		expect(UpdateAiSettingsRequest.parse({ addProxyHost: true })).toEqual({
			addProxyHost: true,
		});
	});
});

test("the notice version is 2", () => {
	expect(AI_NOTICE_VERSION).toBe(2);
});

test("an AI usage response round-trips and refuses a negative count", () => {
	const counts = {
		inputTokens: 1,
		outputTokens: 2,
		cacheReadTokens: 3,
		cacheWriteTokens: 4,
	};
	const body = {
		days: 30,
		from: "2026-10-12",
		to: "2026-11-10",
		users: [
			{
				userId: null,
				displayName: "Weekly price check",
				purpose: "pricing",
				model: "m",
				...counts,
				dollars: null,
			},
		],
		daily: [{ day: "2026-11-10", purpose: "pricing", ...counts }],
		totals: counts,
		dollars: null,
		dollarsPartial: false,
		month: { usedTokens: 3, capTokens: 100 },
	};
	expect(AiUsageResponse.parse(body)).toEqual(body);
	expect(AiUsageResponse.parse({ ...body, dollars: 1.5 }).dollars).toBe(1.5);
	expect(AiUsageResponse.safeParse({ ...body, dollars: -1 }).success).toBe(false);
	expect(
		AiUsageResponse.safeParse({ ...body, dollarsPartial: undefined }).success,
	).toBe(false);
	const triage = {
		...body,
		daily: [{ day: "2026-11-10", purpose: "triage", ...counts }],
	};
	expect(AiUsageResponse.safeParse(triage).success).toBe(true);
	expect(
		AiUsageResponse.safeParse({ ...body, totals: { ...counts, inputTokens: -1 } })
			.success,
	).toBe(false);
});

test("the triage switches and daily limit are optional, and the limit stays within 0 to 100", () => {
	expect(UpdateAiSettingsRequest.safeParse({}).success).toBe(true);
	expect(
		UpdateAiSettingsRequest.safeParse({
			triageEnabled: true,
			triageForward: true,
			triageDailyLimit: 0,
		}).success,
	).toBe(true);
	expect(UpdateAiSettingsRequest.safeParse({ triageDailyLimit: 100 }).success).toBe(
		true,
	);
	for (const bad of [-1, 101, 2.5]) {
		expect(UpdateAiSettingsRequest.safeParse({ triageDailyLimit: bad }).success).toBe(
			false,
		);
	}
});
