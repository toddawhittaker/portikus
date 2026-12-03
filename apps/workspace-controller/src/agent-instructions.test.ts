/**
 * The platform's agent instructions are system files rewritten at every
 * start from one template (SPEC.md §3).
 */
import { spawnSync } from "node:child_process";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AGENT_USAGE_PORT, TERMINAL_QUESTION_TIMEOUT_MS } from "@portikus/contracts";
import { parse } from "smol-toml";
import { beforeEach, describe, expect, test } from "vitest";
import {
	AGENT_SCRIPTS_DIR,
	CLAUDE_EXPLORE_AGENT,
	CLAUDE_EXPLORE_AGENT_PATH,
	CLAUDE_MANAGED_AGENTS_DIR,
	CLAUDE_MANAGED_SETTINGS_PATH,
	CLAUDE_SEED_MARKER_PATH,
	CLAUDE_STUDENT_EXPLORE_PATH,
	CLAUDE_SYSTEM_PATH,
	CLAUDE_USER_SETTINGS_PATH,
	CODEX_MANAGED_PATH,
	CODEX_SYSTEM_PATH,
	codexManagedConfig,
	codexSystemConfig,
	seedClaudeSettings,
	seedClaudeUserSettings,
	writeAgentInstructions,
	writeClaudeManagedSettings,
	yieldExploreToStudent,
} from "./agent-instructions.js";
import { FakeFiles } from "./fake-files.js";

const TEMPLATE = 'Use "portikus-open".\nA \\ backslash.\n';

let files: FakeFiles;
let templatePath: string;

beforeEach(() => {
	files = new FakeFiles();
	files.files.set("/etc/claude-code", { type: "directory", content: "" });
	files.files.set("/etc/codex", { type: "directory", content: "" });
	templatePath = join(mkdtempSync(join(tmpdir(), "agent-instructions-")), "t.md");
	writeFileSync(templatePath, TEMPLATE);
});

describe("writeAgentInstructions", () => {
	test("writes the three system files, root-owned and 0644", async () => {
		expect(await writeAgentInstructions(files, "ws-a", templatePath)).toBe(true);
		expect(files.files.get(CLAUDE_SYSTEM_PATH)).toEqual({
			type: "file",
			content: TEMPLATE,
			mode: "0644",
			uid: 0,
		});
		expect(files.files.get(CODEX_SYSTEM_PATH)?.content).toBe(codexSystemConfig());
		expect(files.files.get(CODEX_SYSTEM_PATH)?.mode).toBe("0644");
		expect(files.files.get(CODEX_MANAGED_PATH)).toEqual({
			type: "file",
			content: codexManagedConfig(TEMPLATE),
			mode: "0644",
			uid: 0,
		});
	});

	test("an edited file is rewritten at the next start", async () => {
		files.files.set(CLAUDE_SYSTEM_PATH, { type: "file", content: "edited" });
		files.files.set(CODEX_SYSTEM_PATH, { type: "file", content: "edited" });
		files.files.set(CODEX_MANAGED_PATH, { type: "file", content: "edited" });
		await writeAgentInstructions(files, "ws-a", templatePath);
		expect(files.files.get(CLAUDE_SYSTEM_PATH)?.content).toBe(TEMPLATE);
		expect(files.files.get(CODEX_SYSTEM_PATH)?.content).toBe(codexSystemConfig());
		expect(files.files.get(CODEX_MANAGED_PATH)?.content).toBe(
			codexManagedConfig(TEMPLATE),
		);
	});

	test("a deleted file and folder come back", async () => {
		files.files.clear();
		await writeAgentInstructions(files, "ws-a", templatePath);
		expect(files.files.get("/etc/claude-code")?.type).toBe("directory");
		expect(files.files.get(CLAUDE_SYSTEM_PATH)?.content).toBe(TEMPLATE);
		expect(files.files.get(CODEX_SYSTEM_PATH)?.content).toBe(codexSystemConfig());
		expect(files.files.get(CODEX_MANAGED_PATH)?.content).toBe(
			codexManagedConfig(TEMPLATE),
		);
	});

	test("an older start's instructions and hooks in config.toml are replaced, not doubled", async () => {
		files.files.set(CODEX_SYSTEM_PATH, {
			type: "file",
			content:
				'developer_instructions = "old"\n[[hooks.Stop]]\n[[hooks.Stop.hooks]]\ntype = "command"\n',
		});
		await writeAgentInstructions(files, "ws-a", templatePath);
		const kept = files.files.get(CODEX_SYSTEM_PATH)?.content ?? "";
		expect(kept).not.toContain("developer_instructions");
		expect(kept).not.toContain("hooks");
	});

	test("a host without the template writes nothing", async () => {
		const missing = join(tmpdir(), "no-such-dir-e28i", "t.md");
		expect(await writeAgentInstructions(files, "ws-a", missing)).toBe(false);
		expect(files.files.has(CLAUDE_SYSTEM_PATH)).toBe(false);
	});

	test("a named pipe, link or other type is deleted then written, never opened", async () => {
		for (const type of ["fifo", "symlink", "socket"]) {
			files.ops = [];
			files.files.set(CLAUDE_SYSTEM_PATH, { type, content: "" });
			files.files.set(CODEX_SYSTEM_PATH, { type, content: "" });
			files.files.set(CODEX_MANAGED_PATH, { type, content: "" });
			files.files.set(CLAUDE_EXPLORE_AGENT_PATH, { type, content: "" });
			expect(await writeAgentInstructions(files, "ws-a", templatePath)).toBe(true);
			expect(files.ops).toEqual([
				"POST /etc/claude-code",
				`DELETE ${CLAUDE_SYSTEM_PATH}`,
				`POST ${CLAUDE_SYSTEM_PATH}`,
				"POST /etc/claude-code",
				"POST /etc/claude-code/.claude",
				`POST ${CLAUDE_MANAGED_AGENTS_DIR}`,
				`DELETE ${CLAUDE_EXPLORE_AGENT_PATH}`,
				`POST ${CLAUDE_EXPLORE_AGENT_PATH}`,
				"POST /etc/codex",
				`DELETE ${CODEX_MANAGED_PATH}`,
				`POST ${CODEX_MANAGED_PATH}`,
				"POST /etc/codex",
				`DELETE ${CODEX_SYSTEM_PATH}`,
				`POST ${CODEX_SYSTEM_PATH}`,
			]);
			expect(files.files.get(CLAUDE_SYSTEM_PATH)?.content).toBe(TEMPLATE);
		}
	});

	test("a directory at the file path is refused", async () => {
		files.files.set(CLAUDE_SYSTEM_PATH, { type: "directory", content: "" });
		files.files.set(`${CLAUDE_SYSTEM_PATH}/x`, { type: "file", content: "" });
		await expect(writeAgentInstructions(files, "ws-a", templatePath)).rejects.toThrow(
			/cannot be replaced/,
		);
		expect(files.files.get(CLAUDE_SYSTEM_PATH)?.type).toBe("directory");
	});

	test("a pipe where the folder belongs is refused", async () => {
		files.files.set("/etc/claude-code", { type: "fifo", content: "" });
		await expect(writeAgentInstructions(files, "ws-a", templatePath)).rejects.toThrow(
			/not a directory/,
		);
	});

	test("one file that cannot be written does not skip the other", async () => {
		files.files.set("/etc/claude-code", { type: "file", content: "student" });
		await expect(writeAgentInstructions(files, "ws-a", templatePath)).rejects.toThrow(
			CLAUDE_SYSTEM_PATH,
		);
		expect(files.files.get(CODEX_SYSTEM_PATH)?.content).toBe(codexSystemConfig());
		expect(files.files.get(CODEX_MANAGED_PATH)?.content).toBe(
			codexManagedConfig(TEMPLATE),
		);
	});

	test("a Codex file that cannot be written does not skip the other", async () => {
		files.files.set(CODEX_MANAGED_PATH, { type: "directory", content: "" });
		files.files.set(`${CODEX_MANAGED_PATH}/x`, { type: "file", content: "" });
		await expect(writeAgentInstructions(files, "ws-a", templatePath)).rejects.toThrow(
			CODEX_MANAGED_PATH,
		);
		expect(files.files.get(CLAUDE_SYSTEM_PATH)?.content).toBe(TEMPLATE);
		expect(files.files.get(CODEX_SYSTEM_PATH)?.content).toBe(codexSystemConfig());
	});
});

describe("writeClaudeManagedSettings", () => {
	const SETTINGS = '{"env": {"BROWSER": "", "DISABLE_AUTOUPDATER": "1"}}';
	let settingsPath: string;

	beforeEach(() => {
		settingsPath = join(mkdtempSync(join(tmpdir(), "managed-settings-")), "s.json");
		writeFileSync(settingsPath, SETTINGS);
	});

	test("writes the settings root-owned and 0644, over an edit", async () => {
		files.files.set(CLAUDE_MANAGED_SETTINGS_PATH, { type: "file", content: "{}" });
		expect(await writeClaudeManagedSettings(files, "ws-a", settingsPath)).toBe(true);
		expect(files.files.get(CLAUDE_MANAGED_SETTINGS_PATH)).toEqual({
			type: "file",
			content: SETTINGS,
			mode: "0644",
			uid: 0,
		});
	});

	test("a deleted /etc/claude-code comes back with the settings", async () => {
		files.files.clear();
		await writeClaudeManagedSettings(files, "ws-a", settingsPath);
		expect(files.files.get("/etc/claude-code")?.type).toBe("directory");
		expect(files.files.get(CLAUDE_MANAGED_SETTINGS_PATH)?.content).toBe(SETTINGS);
	});

	test("a host without the template writes nothing", async () => {
		const missing = join(tmpdir(), "no-such-dir-e37", "s.json");
		expect(await writeClaudeManagedSettings(files, "ws-a", missing)).toBe(false);
		expect(files.ops).toEqual([]);
	});

	test("a named pipe, link or other type is deleted then written, never opened", async () => {
		for (const type of ["fifo", "symlink", "socket"]) {
			files.ops = [];
			files.files.set(CLAUDE_MANAGED_SETTINGS_PATH, { type, content: "" });
			await writeClaudeManagedSettings(files, "ws-a", settingsPath);
			expect(files.ops).toEqual([
				"POST /etc/claude-code",
				`DELETE ${CLAUDE_MANAGED_SETTINGS_PATH}`,
				`POST ${CLAUDE_MANAGED_SETTINGS_PATH}`,
			]);
			expect(files.files.get(CLAUDE_MANAGED_SETTINGS_PATH)?.content).toBe(SETTINGS);
		}
	});

	test("a directory at the file path is refused", async () => {
		files.files.set(CLAUDE_MANAGED_SETTINGS_PATH, { type: "directory", content: "" });
		files.files.set(`${CLAUDE_MANAGED_SETTINGS_PATH}/x`, { type: "file", content: "" });
		await expect(
			writeClaudeManagedSettings(files, "ws-a", settingsPath),
		).rejects.toThrow(/cannot be replaced/);
		expect(files.files.get(CLAUDE_MANAGED_SETTINGS_PATH)?.type).toBe("directory");
	});
});

describe("codexSystemConfig", () => {
	test("holds the update switch the image ships and the 20-minute multi-agent wait floor", () => {
		expect(codexSystemConfig()).toBe(
			"# Written by Portikus at every workspace start; edits do not last.\n" +
				"check_for_update_on_startup = false\n" +
				"\n[features.multi_agent_v2]\n" +
				"enabled = true\n" +
				"min_wait_timeout_ms = 1200000\n" +
				"default_wait_timeout_ms = 1200000\n",
		);
	});

	test("parses as TOML with the wait under the newer toolset, below the 30-minute cache", () => {
		const config = parse(codexSystemConfig()) as {
			check_for_update_on_startup: unknown;
			features: {
				multi_agent_v2: {
					enabled: unknown;
					min_wait_timeout_ms: number;
					default_wait_timeout_ms: number;
				};
			};
		};
		expect(config.check_for_update_on_startup).toBe(false);
		expect(config.features.multi_agent_v2.enabled).toBe(true);
		expect(config.features.multi_agent_v2.min_wait_timeout_ms).toBe(20 * 60 * 1000);
		expect(config.features.multi_agent_v2.default_wait_timeout_ms).toBe(20 * 60 * 1000);
	});

	test("matches the image's copy, apart from comments", () => {
		const recipe = readFileSync(
			join(import.meta.dirname, "../../../infra/workspace-image/portikus.yaml"),
			"utf8",
		);
		const entry = recipe.split("- path: /etc/codex/config.toml")[1] ?? "";
		const body = entry.split("content: |-\n")[1]?.split("\n\n# ")[0] ?? "";
		const imageCopy = body.replace(/^ {4}/gm, "");
		expect(parse(imageCopy)).toEqual(parse(codexSystemConfig()));
	});

	test("holds none of what the managed file owns, so nothing runs twice", () => {
		const config = codexSystemConfig();
		for (const owned of ["developer_instructions", "[[hooks", "[otel]", "[features]"]) {
			expect(config).not.toContain(owned);
		}
	});
});

describe("codexManagedConfig", () => {
	/** Every hook: event, matcher, then the script and its arguments. */
	const HOOKS: [event: string, matcher: string | undefined, command: string][] = [
		["UserPromptSubmit", undefined, "portikus-agent-state codex working"],
		["UserPromptSubmit", undefined, "portikus-agent-subagent user_prompt_submit"],
		["PreToolUse", "request_user_input", "portikus-agent-state codex needs-input"],
		["PostToolUse", undefined, "portikus-agent-state codex working"],
		["PermissionRequest", undefined, "portikus-agent-state codex needs-input"],
		["SubagentStart", undefined, "portikus-agent-subagent subagent_start"],
		["SubagentStop", undefined, "portikus-agent-subagent subagent_stop"],
		["Stop", undefined, "portikus-agent-state codex finished"],
		["Interrupt", undefined, "portikus-agent-state codex finished"],
		["SessionEnd", undefined, "portikus-agent-state codex clear"],
	];

	type Group = {
		matcher?: string;
		hooks: { type: string; command: string; timeout: number }[];
	};
	const parsed = () =>
		parse(codexManagedConfig(TEMPLATE)) as {
			developer_instructions: string;
			check_for_update_on_startup?: unknown;
			features: Record<string, unknown>;
			otel: Record<string, unknown>;
			hooks: Record<string, Group[]>;
		};

	test("quotes the template as a TOML basic string, so Codex gets it exactly", () => {
		const config = codexManagedConfig(TEMPLATE);
		expect(config).toContain(
			'developer_instructions = "Use \\"portikus-open\\".\\nA \\\\ backslash.\\n"\n',
		);
		expect(parsed().developer_instructions).toBe(TEMPLATE);
	});

	test("turns the Codex daemon off, so hooks carry their own terminal's id", () => {
		expect(parsed().features).toEqual({ daemon_auto_start: false });
	});

	test("sends metrics, and only metrics, to the usage receiver as JSON with prompts off", () => {
		const config = codexManagedConfig(TEMPLATE);
		const otel = config.split("\n[otel]\n")[1]?.split("\n[[hooks.")[0] ?? "";
		// Every top-level key comes before the tables, or TOML would read it as a table key.
		expect(config.indexOf("developer_instructions")).toBeLessThan(
			config.indexOf("[features]"),
		);
		expect(otel).toContain("log_user_prompt = false\n");
		expect(otel).toContain('exporter = "none"\n');
		expect(otel).toContain('trace_exporter = "none"\n');
		expect(otel).toContain(
			`metrics_exporter = { otlp-http = { endpoint = "http://127.0.0.1:${AGENT_USAGE_PORT}/v1/metrics", protocol = "json" } }\n`,
		);
		expect(parsed().otel.log_user_prompt).toBe(false);
	});

	test("holds the hook tables after every other table", () => {
		const config = codexManagedConfig(TEMPLATE);
		expect(config.indexOf("[otel]")).toBeLessThan(config.indexOf("[[hooks."));
		expect(config.indexOf("[features]")).toBeLessThan(config.indexOf("[[hooks."));
	});

	test("leaves the update switch to the system file", () => {
		expect(parsed().check_for_update_on_startup).toBeUndefined();
	});

	test("hooks each event to its script, with a 5-second backstop and only the listed matchers", () => {
		const groups = parsed().hooks;
		expect(Object.keys(groups).sort()).toEqual(
			[...new Set(HOOKS.map(([event]) => event))].sort(),
		);
		const seen: [string, string | undefined, string][] = [];
		for (const [event, list] of Object.entries(groups)) {
			for (const group of list) {
				// One command per group, so each matcher applies to exactly one script.
				expect(group.hooks).toHaveLength(1);
				const hook = group.hooks[0];
				expect(hook?.type).toBe("command");
				expect(hook?.timeout).toBe(5);
				const command = hook?.command ?? "";
				expect(command.startsWith(`${AGENT_SCRIPTS_DIR}/`)).toBe(true);
				seen.push([event, group.matcher, command.slice(AGENT_SCRIPTS_DIR.length + 1)]);
			}
		}
		expect(seen).toHaveLength(HOOKS.length);
		for (const hook of HOOKS) expect(seen).toContainEqual(hook);
	});

	test("a question the student sees in the Codex terminal marks the tab needing input, and answering clears it", () => {
		const { hooks } = parsed();
		const asks = hooks.PreToolUse ?? [];
		expect(asks).toHaveLength(1);
		expect(asks[0]?.matcher).toBe("request_user_input");
		expect(asks[0]?.hooks[0]?.command).toBe(
			`${AGENT_SCRIPTS_DIR}/portikus-agent-state codex needs-input`,
		);
		// The unmatched PostToolUse that follows the answer is what clears it.
		const after = hooks.PostToolUse ?? [];
		expect(after).toHaveLength(1);
		expect(after[0]?.matcher).toBeUndefined();
		expect(after[0]?.hooks[0]?.command).toBe(
			`${AGENT_SCRIPTS_DIR}/portikus-agent-state codex working`,
		);
	});

	test("the subagent hooks read nothing themselves: only the subagent script sees their input", () => {
		const { hooks } = parsed();
		for (const event of ["SubagentStart", "SubagentStop"]) {
			const commands = (hooks[event] ?? []).flatMap((g) =>
				g.hooks.map((h) => h.command),
			);
			expect(commands).toEqual([
				`${AGENT_SCRIPTS_DIR}/portikus-agent-subagent ${event === "SubagentStart" ? "subagent_start" : "subagent_stop"}`,
			]);
		}
	});
});

describe("the shipped template", () => {
	const text = readFileSync(
		join(import.meta.dirname, "../../workspace-agent/agent-instructions.md"),
		"utf8",
	);

	test("carries the platform rules and the preloaded-image advice", () => {
		expect(text).toContain("/usr/local/bin/portikus-open");
		expect(text).toContain("Never commit");
		expect(text).toContain("docker image ls");
		// SPEC.md §24.1: the chat shows local images, so Claude is told where to save them.
		expect(text).toContain("![Home page screenshot](.portikus/images/home.png)");
		expect(text).not.toMatch(/#\d{3}|SPEC|ADR/);
	});

	// Browser test runs are the bursty part of a class's load: agents are told
	// to keep them small, in the file both Claude Code and Codex are given.
	test("tells both agents to run only the changed Playwright specs, with two workers", async () => {
		const written = new FakeFiles();
		written.files.set("/etc/claude-code", { type: "directory", content: "" });
		written.files.set("/etc/codex", { type: "directory", content: "" });
		const templateFile = join(
			import.meta.dirname,
			"../../workspace-agent/agent-instructions.md",
		);
		await writeAgentInstructions(written, "ws-a", templateFile);
		const codex = parse(written.files.get(CODEX_MANAGED_PATH)?.content ?? "") as {
			developer_instructions: string;
		};
		for (const body of [
			written.files.get(CLAUDE_SYSTEM_PATH)?.content ?? "",
			codex.developer_instructions,
		]) {
			const flat = body.replace(/\s+/g, " ");
			expect(flat).toContain(
				"only the specs for the code you changed, with `--workers=2`",
			);
			expect(flat).toContain(
				"Run the full suite only when the student asks, or before they submit",
			);
		}
	});
});

describe("the shipped managed settings", () => {
	test("match what the workspace image writes", () => {
		const shipped = readFileSync(
			join(import.meta.dirname, "../../workspace-agent/claude-managed-settings.json"),
			"utf8",
		);
		const recipe = readFileSync(
			join(import.meta.dirname, "../../../infra/workspace-image/portikus.yaml"),
			"utf8",
		);
		const entry =
			recipe.split("- path: /etc/claude-code/managed-settings.json")[1] ?? "";
		const imageContent = entry.split("content: |-\n")[1]?.split("\n")[0]?.trim();
		expect(JSON.parse(shipped)).toEqual(JSON.parse(imageContent ?? ""));
	});

	test("hook every agent state and subagent event to its script, in the background, and wait only for questions", () => {
		const { hooks } = JSON.parse(
			readFileSync(
				join(import.meta.dirname, "../../workspace-agent/claude-managed-settings.json"),
				"utf8",
			),
		) as {
			hooks: Record<
				string,
				{
					matcher?: string;
					hooks: { type: string; command: string; async?: boolean; timeout?: number }[];
				}[]
			>;
		};
		const question = `${AGENT_SCRIPTS_DIR}/portikus-agent-question`;
		const wired = Object.entries(hooks).flatMap(([event, groups]) =>
			groups.flatMap((group) =>
				group.hooks.map((hook) => {
					// The question hook waits for the browser's answer, up to the limit.
					if (hook.command === question) {
						expect(hook).toEqual({
							type: "command",
							command: question,
							timeout: TERMINAL_QUESTION_TIMEOUT_MS / 1000,
						});
					} else {
						expect(hook).toMatchObject({ type: "command", async: true });
					}
					return `${event} ${group.matcher ?? "*"} ${hook.command}`;
				}),
			),
		);
		const script = `${AGENT_SCRIPTS_DIR}/portikus-agent-state claude`;
		const subagent = `${AGENT_SCRIPTS_DIR}/portikus-agent-subagent`;
		expect(wired.sort()).toEqual(
			[
				`UserPromptSubmit * ${script} working`,
				`PostToolUse * ${script} working`,
				`PreToolUse AskUserQuestion|ExitPlanMode ${script} needs-input`,
				`PermissionRequest * ${script} needs-input`,
				`Notification elicitation_dialog|elicitation_url_dialog ${script} needs-input`,
				`Notification idle_prompt ${script} finished`,
				`Stop * ${script} finished`,
				`StopFailure * ${script} finished`,
				`SessionEnd * ${script} clear`,
				`PreToolUse Agent|Task ${subagent} pre_tool_use`,
				`PostToolUse Agent|Task ${subagent} post_tool_use`,
				`PostToolUseFailure Agent|Task ${subagent} post_tool_use_failure`,
				`SubagentStop * ${subagent} subagent_stop`,
				`SubagentStart * ${subagent} subagent_resume`,
				`PostToolUse ^(Bash|Agent|Task)$ ${subagent} background_started`,
				`UserPromptSubmit * ${subagent} user_prompt_submit`,
				`Stop * ${subagent} stop`,
				`PreToolUse AskUserQuestion ${question}`,
			].sort(),
		);
	});

	test("replace the status line with the limits script", () => {
		const { statusLine } = JSON.parse(
			readFileSync(
				join(import.meta.dirname, "../../workspace-agent/claude-managed-settings.json"),
				"utf8",
			),
		) as { statusLine: unknown };
		expect(statusLine).toEqual({
			type: "command",
			command: `${AGENT_SCRIPTS_DIR}/portikus-claude-status`,
		});
	});

	test("name only scripts the workspace agent ships", () => {
		const shipped = readFileSync(
			join(import.meta.dirname, "../../workspace-agent/claude-managed-settings.json"),
			"utf8",
		);
		const scripts = new Set(
			[
				...shipped.matchAll(/\/opt\/portikus\/workspace-agent\/scripts\/([a-z-]+)/g),
			].map((m) => m[1] ?? ""),
		);
		expect([...scripts].sort()).toEqual([
			"portikus-agent-question",
			"portikus-agent-state",
			"portikus-agent-subagent",
			"portikus-claude-status",
		]);
		for (const name of scripts) {
			expect(
				statSync(join(import.meta.dirname, "../../workspace-agent/scripts", name))
					.mode & 0o111,
			).not.toBe(0);
		}
	});

	test("export usage metrics to the loopback receiver, and no logs or prompts", () => {
		const { env } = JSON.parse(
			readFileSync(
				join(import.meta.dirname, "../../workspace-agent/claude-managed-settings.json"),
				"utf8",
			),
		) as { env: Record<string, string> };
		expect(env).toMatchObject({
			CLAUDE_CODE_ENABLE_TELEMETRY: "1",
			OTEL_METRICS_EXPORTER: "otlp",
			OTEL_LOGS_EXPORTER: "none",
			OTEL_EXPORTER_OTLP_PROTOCOL: "http/json",
			OTEL_EXPORTER_OTLP_ENDPOINT: `http://127.0.0.1:${AGENT_USAGE_PORT}`,
			OTEL_EXPORTER_OTLP_METRICS_TEMPORALITY_PREFERENCE: "delta",
		});
		// Prompt and tool content stay off; their absence is the default.
		for (const key of [
			"OTEL_LOG_USER_PROMPTS",
			"OTEL_LOG_ASSISTANT_RESPONSES",
			"OTEL_LOG_TOOL_DETAILS",
			"OTEL_LOG_TOOL_CONTENT",
			"OTEL_LOG_RAW_API_BODIES",
		]) {
			expect(env).not.toHaveProperty(key);
		}
	});
});

describe("the platform's Explore agent", () => {
	test("is written root-owned and 0644 in Claude Code's managed agents folder", async () => {
		await writeAgentInstructions(files, "ws-a", templatePath);
		expect(files.files.get(CLAUDE_MANAGED_AGENTS_DIR)).toMatchObject({
			type: "directory",
			mode: "0755",
			uid: 0,
		});
		expect(files.files.get(CLAUDE_EXPLORE_AGENT_PATH)).toEqual({
			type: "file",
			content: CLAUDE_EXPLORE_AGENT,
			mode: "0644",
			uid: 0,
		});
	});

	test("replaces the built-in Explore by name, runs on Haiku, and stays read-only", () => {
		const front = CLAUDE_EXPLORE_AGENT.split("---\n")[1] ?? "";
		expect(front).toMatch(/^name: Explore$/m);
		expect(front).toMatch(/^model: haiku$/m);
		expect(front).toMatch(/^description: \S/m);
		const tools = /^tools: (.*)$/m.exec(front)?.[1]?.split(", ") ?? [];
		expect(tools).not.toContain("Edit");
		expect(tools).not.toContain("Write");
	});
});

describe("seedClaudeSettings", () => {
	test("a missing file gets the GUI chat's starting model and effort", () => {
		expect(JSON.parse(seedClaudeSettings(null) ?? "")).toEqual({
			model: "opus",
			effortLevel: "medium",
		});
	});

	test("other keys are kept, in order", () => {
		const out = seedClaudeSettings('{"theme":"dark","env":{"A":"1"}}') ?? "";
		expect(Object.keys(JSON.parse(out))).toEqual([
			"theme",
			"env",
			"model",
			"effortLevel",
		]);
		expect(JSON.parse(out).env).toEqual({ A: "1" });
	});

	test("the student's own model and effort win", () => {
		const own = '{\n    "model": "sonnet",\n    "effortLevel": "high"\n}';
		expect(seedClaudeSettings(own)).toBe(own);
		const out = JSON.parse(seedClaudeSettings('{"model":"sonnet"}') ?? "");
		expect(out).toEqual({ model: "sonnet", effortLevel: "medium" });
	});

	test("text that is not a JSON object is left alone", () => {
		for (const text of ["{ not json", "[]", "null", '"x"', ""]) {
			expect(seedClaudeSettings(text)).toBeNull();
		}
	});
});

describe("seedClaudeUserSettings", () => {
	let home: string;
	const settingsPath = () => join(home, ".claude/settings.json");
	const markerPath = () => join(home, ".claude/.portikus-seeded");

	/** Runs the exec's command on this machine, with the student's home moved to a temp folder. */
	const client = {
		calls: [] as { user?: number }[],
		async exec(_name: string, command: string[], opts: { user?: number }) {
			client.calls.push(opts);
			const args = command.map((a) => a.replaceAll("/home/student", home));
			const run = spawnSync(args[0] ?? "", args.slice(1));
			return { status: run.status, stdout: run.stdout, tooLarge: false };
		},
	};

	beforeEach(() => {
		home = mkdtempSync(join(tmpdir(), "claude-seed-"));
		client.calls = [];
	});

	test("the paths are in the student's home", () => {
		expect(CLAUDE_USER_SETTINGS_PATH).toBe("/home/student/.claude/settings.json");
		expect(CLAUDE_SEED_MARKER_PATH.startsWith("/home/student/.claude/")).toBe(true);
	});

	test("a missing file is created, the student's alone, with the marker", async () => {
		expect(await seedClaudeUserSettings(client, "ws-a")).toBe(true);
		expect(JSON.parse(readFileSync(settingsPath(), "utf8"))).toEqual({
			model: "opus",
			effortLevel: "medium",
		});
		expect(statSync(settingsPath()).mode & 0o777).toBe(0o600);
		expect(readFileSync(markerPath(), "utf8")).toBe("1\n");
		expect(client.calls.every((c) => c.user === 1000)).toBe(true);
	});

	test("a file with other keys keeps them and its mode", async () => {
		mkdirSync(join(home, ".claude"));
		writeFileSync(settingsPath(), '{"theme":"dark"}', { mode: 0o644 });
		expect(await seedClaudeUserSettings(client, "ws-a")).toBe(true);
		expect(JSON.parse(readFileSync(settingsPath(), "utf8"))).toEqual({
			theme: "dark",
			model: "opus",
			effortLevel: "medium",
		});
		expect(statSync(settingsPath()).mode & 0o777).toBe(0o644);
		expect(existsSync(`${settingsPath()}.portikus-tmp`)).toBe(false);
	});

	test("the student's own model and effort leave the file byte for byte", async () => {
		mkdirSync(join(home, ".claude"));
		const own = '{ "model": "sonnet", "effortLevel": "low" }\n';
		writeFileSync(settingsPath(), own);
		expect(await seedClaudeUserSettings(client, "ws-a")).toBe(true);
		expect(readFileSync(settingsPath(), "utf8")).toBe(own);
		expect(existsSync(markerPath())).toBe(true);
	});

	test("once seeded, a deleted key stays deleted", async () => {
		await seedClaudeUserSettings(client, "ws-a");
		writeFileSync(settingsPath(), '{"theme":"dark"}');
		expect(await seedClaudeUserSettings(client, "ws-a")).toBe(false);
		expect(readFileSync(settingsPath(), "utf8")).toBe('{"theme":"dark"}');
	});

	test("an unparseable file is left untouched and no marker is written", async () => {
		mkdirSync(join(home, ".claude"));
		writeFileSync(settingsPath(), "{ broken");
		expect(await seedClaudeUserSettings(client, "ws-a")).toBe(false);
		expect(readFileSync(settingsPath(), "utf8")).toBe("{ broken");
		expect(existsSync(markerPath())).toBe(false);
	});

	test("a folder where the file belongs is left alone", async () => {
		mkdirSync(settingsPath(), { recursive: true });
		expect(await seedClaudeUserSettings(client, "ws-a")).toBe(false);
		expect(existsSync(markerPath())).toBe(false);
	});

	test("a file over the size limit is left alone", async () => {
		const big = {
			exec: async () => ({ status: 0, stdout: Buffer.from(""), tooLarge: true }),
		};
		expect(await seedClaudeUserSettings(big, "ws-a")).toBe(false);
	});

	test("a failed or timed-out read is an error and writes nothing", async () => {
		for (const status of [124, null]) {
			const calls: string[][] = [];
			const failing = {
				exec: async (_name: string, command: string[]) => {
					calls.push(command);
					return { status, stdout: Buffer.from(""), tooLarge: false };
				},
			};
			await expect(seedClaudeUserSettings(failing, "ws-a")).rejects.toThrow(
				`exited with ${status}`,
			);
			expect(calls).toHaveLength(1);
		}
	});

	test("a failed write is an error", async () => {
		let n = 0;
		const failing = {
			exec: async () => ({
				status: n++ === 0 ? 3 : 1,
				stdout: Buffer.from(""),
				tooLarge: false,
			}),
		};
		await expect(seedClaudeUserSettings(failing, "ws-a")).rejects.toThrow(
			/exited with 1/,
		);
	});
});

describe("yieldExploreToStudent", () => {
	/** Files as the start leaves them, with an exec that answers the student's check. */
	function client(status: number | null) {
		const fake = Object.assign(files, {
			checks: [] as { command: string[]; user?: number }[],
			async exec(_name: string, command: string[], opts: { user?: number }) {
				fake.checks.push({ command, user: opts.user });
				return { status, stdout: Buffer.from(""), tooLarge: false };
			},
		});
		return fake;
	}

	beforeEach(async () => {
		await writeAgentInstructions(files, "ws-a", templatePath);
	});

	test("the student's own Explore removes the platform's copy", async () => {
		const c = client(0);
		expect(await yieldExploreToStudent(c, "ws-a")).toBe(true);
		expect(files.files.has(CLAUDE_EXPLORE_AGENT_PATH)).toBe(false);
		expect(c.checks).toEqual([
			{
				command: ["timeout", "10", "test", "-e", CLAUDE_STUDENT_EXPLORE_PATH],
				user: 1000,
			},
		]);
	});

	test("with the student's own Explore and no copy left, nothing fails", async () => {
		files.files.delete(CLAUDE_EXPLORE_AGENT_PATH);
		expect(await yieldExploreToStudent(client(0), "ws-a")).toBe(true);
	});

	test("without the student's own Explore, the platform's copy stays", async () => {
		expect(await yieldExploreToStudent(client(1), "ws-a")).toBe(false);
		expect(files.files.get(CLAUDE_EXPLORE_AGENT_PATH)?.content).toBe(
			CLAUDE_EXPLORE_AGENT,
		);
	});

	test("a failed or timed-out check is an error and keeps the platform's copy", async () => {
		for (const status of [124, null]) {
			await expect(yieldExploreToStudent(client(status), "ws-a")).rejects.toThrow(
				`exited with ${status}`,
			);
			expect(files.files.has(CLAUDE_EXPLORE_AGENT_PATH)).toBe(true);
		}
	});

	test("a delete that fails for another reason is an error", async () => {
		const c = client(0);
		c.deleteFile = async () => {
			throw new Error("boom");
		};
		await expect(yieldExploreToStudent(c, "ws-a")).rejects.toThrow(/boom/);
	});
});
