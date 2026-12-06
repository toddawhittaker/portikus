import { afterEach, expect, test, vi } from "vitest";
import {
	InstitutionalKeyRefused,
	launcherFields,
	refuseInstitutionalKey,
	warnProviderKeysInEnv,
} from "./launcher-env.js";

/**
 * SPEC.md §10.6: in production no shared institutional provider key reaches a
 * workspace launch or chat-switch contract; development keeps forwarding.
 * Every key here is a synthetic value.
 */

const CLAUDE_KEY = "sk-ant-synthetic-test-key";
const CODEX_KEY = "sk-synthetic-openai-test-key";

afterEach(() => vi.unstubAllEnvs());

function withKeys() {
	vi.stubEnv("ANTHROPIC_API_KEY", CLAUDE_KEY);
	vi.stubEnv("OPENAI_API_KEY", CODEX_KEY);
}

test("in production a launcher forwards its kind and never a key", () => {
	withKeys();
	expect(launcherFields("claude", "production")).toEqual({ agent: "claude" });
	expect(launcherFields("codex", "production")).toEqual({ agent: "codex" });
	expect(launcherFields(undefined, "production")).toEqual({});
});

test.each(["development", "test"] as const)(
	"in %s the matching key is still forwarded",
	(mode) => {
		withKeys();
		expect(launcherFields("claude", mode)).toEqual({
			agent: "claude",
			institutionalEnv: { ANTHROPIC_API_KEY: CLAUDE_KEY },
		});
		expect(launcherFields("codex", mode)).toEqual({
			agent: "codex",
			institutionalEnv: { OPENAI_API_KEY: CODEX_KEY },
		});
	},
);

test("the guard throws INSTITUTIONAL_KEY_REFUSED for a production body carrying a key", () => {
	const launch = {
		agent: "claude",
		institutionalEnv: { ANTHROPIC_API_KEY: CLAUDE_KEY },
	};
	const swap = {
		agent: "codex",
		previousInstitutionalEnv: { ANTHROPIC_API_KEY: CLAUDE_KEY },
	};
	for (const body of [launch, swap]) {
		let thrown: unknown;
		try {
			refuseInstitutionalKey(body, "production");
		} catch (error) {
			thrown = error;
		}
		expect(thrown).toBeInstanceOf(InstitutionalKeyRefused);
		expect((thrown as InstitutionalKeyRefused).code).toBe("INSTITUTIONAL_KEY_REFUSED");
		// The message names no key value.
		expect((thrown as Error).message).not.toContain(CLAUDE_KEY);
	}
});

test("the guard lets a clean production body and any development body through", () => {
	expect(() => refuseInstitutionalKey({ agent: "claude" }, "production")).not.toThrow();
	expect(() =>
		refuseInstitutionalKey(
			{ institutionalEnv: { ANTHROPIC_API_KEY: CLAUDE_KEY } },
			"development",
		),
	).not.toThrow();
});

test("at start in production one warning names each set provider variable, never its value", () => {
	withKeys();
	const lines: string[] = [];
	warnProviderKeysInEnv("production", (message) => lines.push(message));
	expect(lines).toHaveLength(1);
	expect(lines[0]).toContain("ANTHROPIC_API_KEY");
	expect(lines[0]).toContain("OPENAI_API_KEY");
	expect(lines.join("\n")).not.toContain(CLAUDE_KEY);
	expect(lines.join("\n")).not.toContain(CODEX_KEY);
});

test("at start the warning names only the variables that are set, and is silent otherwise", () => {
	const lines: string[] = [];
	vi.stubEnv("ANTHROPIC_API_KEY", "");
	vi.stubEnv("OPENAI_API_KEY", "");
	warnProviderKeysInEnv("production", (message) => lines.push(message));
	expect(lines).toEqual([]);
	vi.stubEnv("OPENAI_API_KEY", CODEX_KEY);
	warnProviderKeysInEnv("production", (message) => lines.push(message));
	expect(lines).toHaveLength(1);
	expect(lines[0]).toContain("OPENAI_API_KEY");
	expect(lines[0]).not.toContain("ANTHROPIC_API_KEY");
});

test("outside production the start check says nothing", () => {
	withKeys();
	const lines: string[] = [];
	warnProviderKeysInEnv("development", (message) => lines.push(message));
	expect(lines).toEqual([]);
});
