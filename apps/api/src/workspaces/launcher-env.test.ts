import { randomBytes } from "node:crypto";
import { afterEach, expect, test, vi } from "vitest";
import {
	InstitutionalKeyRefused,
	launcherFields,
	refuseInstitutionalKey,
	sharedProviderKeys,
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

/** A per-student key made at run time, so no key-shaped literal is committed. */
function studentKey(prefix: string): string {
	return `${prefix}${randomBytes(18).toString("hex")}`;
}

test("an owner's own key goes to the launcher of its provider, in production too", () => {
	withKeys();
	const own = studentKey("sk-ant-test-");
	expect(launcherFields("claude", "production", own)).toEqual({
		agent: "claude",
		institutionalEnv: { ANTHROPIC_API_KEY: own },
	});
	const openai = studentKey("sk-test-");
	expect(launcherFields("codex", "production", openai)).toEqual({
		agent: "codex",
		institutionalEnv: { OPENAI_API_KEY: openai },
	});
	// Outside production the owner's key wins over this process's own.
	expect(launcherFields("claude", "development", own).institutionalEnv).toEqual({
		ANTHROPIC_API_KEY: own,
	});
});

test("in production the guard lets through only the owner's keys, never this process's own", () => {
	withKeys();
	const own = studentKey("sk-ant-test-");
	const other = studentKey("sk-ant-test-");
	const launch = { agent: "claude", institutionalEnv: { ANTHROPIC_API_KEY: own } };
	expect(() => refuseInstitutionalKey(launch, "production", [own])).not.toThrow();
	expect(() => refuseInstitutionalKey(launch, "production", [other])).toThrow(
		InstitutionalKeyRefused,
	);
	expect(() => refuseInstitutionalKey(launch, "production", [undefined])).toThrow(
		InstitutionalKeyRefused,
	);
	const shared = {
		agent: "claude",
		institutionalEnv: { ANTHROPIC_API_KEY: CLAUDE_KEY },
	};
	expect(() => refuseInstitutionalKey(shared, "production", [CLAUDE_KEY])).toThrow(
		InstitutionalKeyRefused,
	);
	const swap = {
		agent: "codex",
		previousInstitutionalEnv: { ANTHROPIC_API_KEY: own },
	};
	expect(() =>
		refuseInstitutionalKey(swap, "production", [undefined, own]),
	).not.toThrow();
	expect(() => refuseInstitutionalKey(swap, "production", [])).toThrow(
		InstitutionalKeyRefused,
	);
});

test("the shared keys are only the provider variables this process has", () => {
	vi.stubEnv("ANTHROPIC_API_KEY", "");
	vi.stubEnv("OPENAI_API_KEY", CODEX_KEY);
	expect(sharedProviderKeys()).toEqual([CODEX_KEY]);
});
