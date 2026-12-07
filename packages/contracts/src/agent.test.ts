import { expect, test } from "vitest";
import {
	AgentCreateProjectRequest,
	AgentCreateTerminalRequest,
	AgentCreateTerminalResponse,
	AgentDuplicateProjectRequest,
	AgentError,
	AgentHealthResponse,
	AgentProjectList,
	AgentRenameProjectRequest,
	AgentTerminalList,
	StartInstanceRequest,
} from "./index.js";

const terminalId = "550e8400-e29b-41d4-a716-446655440000";

test("AgentHealthResponse accepts only ok true", () => {
	expect(AgentHealthResponse.parse({ ok: true })).toEqual({ ok: true });
	expect(AgentHealthResponse.safeParse({ ok: false }).success).toBe(false);
});

test("AgentTerminalList round-trips", () => {
	const input = {
		terminals: [{ id: terminalId, cwd: "/home/student", attachments: 2 }],
	};
	expect(AgentTerminalList.parse(input)).toEqual(input);
});

test("AgentCreateTerminalRequest requires an id, a cwd, a theme and a zone", () => {
	const input = {
		id: terminalId,
		cwd: "/home/student",
		theme: "light",
		timezone: "Europe/Berlin",
	};
	expect(AgentCreateTerminalRequest.parse(input)).toEqual(input);
	expect(AgentCreateTerminalRequest.safeParse({ cwd: "/home/student" }).success).toBe(
		false,
	);
	// The theme decides COLORFGBG in the shell, so it is required.
	expect(
		AgentCreateTerminalRequest.safeParse({ id: terminalId, cwd: "/home/student" })
			.success,
	).toBe(false);
	// The zone becomes TZ in the shell, so it is required and
	// only a known zone name is taken.
	expect(
		AgentCreateTerminalRequest.safeParse({ ...input, timezone: undefined }).success,
	).toBe(false);
	expect(
		AgentCreateTerminalRequest.safeParse({ ...input, timezone: "Mars/Olympus" })
			.success,
	).toBe(false);
	expect(
		AgentCreateTerminalRequest.safeParse({ ...input, name: "shell" }).success,
	).toBe(false);
});

test("AgentCreateTerminalRequest takes a launcher agent and only the two institutional keys", () => {
	const input = {
		id: terminalId,
		cwd: "/home/student",
		theme: "dark" as const,
		timezone: "America/New_York",
		agent: "codex" as const,
		institutionalEnv: { OPENAI_API_KEY: "sk-test" },
	};
	expect(AgentCreateTerminalRequest.parse(input)).toEqual(input);
	expect(
		AgentCreateTerminalRequest.parse({
			...input,
			agent: "claude",
			institutionalEnv: { ANTHROPIC_API_KEY: "sk-ant" },
		}).agent,
	).toBe("claude");
	const { agent: _agent, institutionalEnv: _env, ...plain } = input;
	expect(AgentCreateTerminalRequest.parse(plain)).toEqual(plain);
	expect(
		AgentCreateTerminalRequest.safeParse({ ...plain, agent: "gemini" }).success,
	).toBe(false);
	expect(
		AgentCreateTerminalRequest.safeParse({ ...plain, command: "codex" }).success,
	).toBe(false);
	expect(
		AgentCreateTerminalRequest.safeParse({
			...plain,
			institutionalEnv: { PATH: "/usr/bin" },
		}).success,
	).toBe(false);
	expect(
		AgentCreateTerminalRequest.safeParse({
			...plain,
			institutionalEnv: { ANTHROPIC_API_KEY: "k", EXTRA: "no" },
		}).success,
	).toBe(false);
});

test("AgentCreateTerminalResponse carries the two baseline ids or null", () => {
	const sha = "a".repeat(40);
	expect(
		AgentCreateTerminalResponse.parse({
			baselineObjectId: sha,
			baselineHead: null,
		}),
	).toEqual({ baselineObjectId: sha, baselineHead: null });
	expect(
		AgentCreateTerminalResponse.safeParse({
			baselineObjectId: 1,
			baselineHead: null,
		}).success,
	).toBe(false);
	expect(AgentCreateTerminalResponse.safeParse({}).success).toBe(false);
});

test("AgentError round-trips and rejects an unknown code", () => {
	const input = { error: { code: "TERMINAL_LIMIT" as const, message: "too many" } };
	expect(AgentError.parse(input)).toEqual(input);
	expect(AgentError.safeParse({ error: { code: "BOOM", message: "x" } }).success).toBe(
		false,
	);
});

test("AgentError refuses a message longer than 500 characters", () => {
	const at = (length: number) => ({
		error: { code: "INTERNAL", message: "m".repeat(length) },
	});
	expect(AgentError.safeParse(at(500)).success).toBe(true);
	expect(AgentError.safeParse(at(501)).success).toBe(false);
});

test("StartInstanceRequest requires a 64-character hex agent token", () => {
	const token = "a".repeat(64);
	expect(
		StartInstanceRequest.parse({
			agentToken: token,
			hostname: "tw7",
			previewHostSuffix: "preview.portikus.school.edu",
			timezone: "America/New_York",
		}),
	).toEqual({
		agentToken: token,
		hostname: "tw7",
		previewHostSuffix: "preview.portikus.school.edu",
		timezone: "America/New_York",
		timeoutSeconds: 60,
	});
	expect(StartInstanceRequest.safeParse({}).success).toBe(false);
	expect(StartInstanceRequest.safeParse({ agentToken: "a".repeat(63) }).success).toBe(
		false,
	);
	expect(StartInstanceRequest.safeParse({ agentToken: "A".repeat(64) }).success).toBe(
		false,
	);
});

test("AgentProjectList round-trips and rejects a bad slug", () => {
	const input = { projects: [{ slug: "demo", isGitRepo: true }] };
	expect(AgentProjectList.parse(input)).toEqual(input);
	expect(
		AgentProjectList.safeParse({ projects: [{ slug: "Demo", isGitRepo: true }] })
			.success,
	).toBe(false);
});

test("AgentCreateProjectRequest requires an explicit gitInit", () => {
	expect(
		AgentCreateProjectRequest.parse({ slug: "demo", source: "new", gitInit: false }),
	).toEqual({ slug: "demo", source: "new", gitInit: false });
	expect(
		AgentCreateProjectRequest.safeParse({ slug: "demo", source: "new" }).success,
	).toBe(false);
	expect(
		AgentCreateProjectRequest.safeParse({
			slug: "demo",
			source: "clone",
			url: "file:///tmp/x",
			gitInit: false,
		}).success,
	).toBe(false);
	expect(
		AgentCreateProjectRequest.safeParse({
			slug: "demo",
			source: "new",
			gitInit: true,
			extra: 1,
		}).success,
	).toBe(false);
});

test("rename and duplicate take a target slug", () => {
	expect(AgentRenameProjectRequest.parse({ to: "renamed" })).toEqual({ to: "renamed" });
	expect(AgentDuplicateProjectRequest.parse({ to: "copy" })).toEqual({ to: "copy" });
	expect(AgentRenameProjectRequest.safeParse({ to: "../escape" }).success).toBe(false);
	expect(
		AgentDuplicateProjectRequest.safeParse({ to: "copy", from: "demo" }).success,
	).toBe(false);
});

test("AgentError accepts the project error codes", () => {
	for (const code of [
		"PROJECT_EXISTS",
		"PROJECT_NOT_FOUND",
		"INVALID_SLUG",
		"INVALID_URL",
		"GIT_FAILED",
	]) {
		expect(AgentError.safeParse({ error: { code, message: "no" } }).success).toBe(true);
	}
});

test("StartInstanceRequest requires a known timezone", () => {
	const base = {
		agentToken: "a".repeat(64),
		hostname: "tw7",
		previewHostSuffix: "preview.portikus.school.edu",
	};
	expect(StartInstanceRequest.safeParse(base).success).toBe(false);
	expect(
		StartInstanceRequest.safeParse({ ...base, timezone: "Mars/Olympus" }).success,
	).toBe(false);
	expect(
		StartInstanceRequest.safeParse({ ...base, timezone: "Europe/Berlin" }).success,
	).toBe(true);
});

test("StartInstanceRequest requires a DNS-name preview host suffix", () => {
	const base = {
		agentToken: "a".repeat(64),
		hostname: "tw7",
		timezone: "America/New_York",
	};
	// Missing, uppercase, and shell-metacharacter suffixes are all refused.
	expect(StartInstanceRequest.safeParse(base).success).toBe(false);
	expect(
		StartInstanceRequest.safeParse({ ...base, previewHostSuffix: "Preview.School.Edu" })
			.success,
	).toBe(false);
	expect(
		StartInstanceRequest.safeParse({ ...base, previewHostSuffix: "a.b; rm -rf /" })
			.success,
	).toBe(false);
	expect(
		StartInstanceRequest.safeParse({ ...base, previewHostSuffix: "preview.localhost" })
			.success,
	).toBe(true);
});
