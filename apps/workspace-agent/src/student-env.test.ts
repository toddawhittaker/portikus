import { describe, expect, test } from "vitest";
import { AGENT_ONLY_VARIABLES, studentEnv } from "./student-env.js";

describe("studentEnv", () => {
	test("drops what the agent's unit sets for the agent and keeps what tools need", () => {
		const env = studentEnv({
			NODE_ENV: "production",
			LOG_LEVEL: "info",
			TMUX_EXTERNAL_SERVER: "true",
			RUNTIME_DIRECTORY: "/run/portikus",
			PORT: "7400",
			PATH: "/usr/bin:/bin",
			HOME: "/home/student",
			LANG: "C.UTF-8",
			TERM: "xterm-256color",
			SHELL: "/bin/bash",
			PORTIKUS_CHAT_TAB: "1",
			ANTHROPIC_API_KEY: undefined,
		});
		expect(env).toEqual({
			PATH: "/usr/bin:/bin",
			HOME: "/home/student",
			LANG: "C.UTF-8",
			TERM: "xterm-256color",
			SHELL: "/bin/bash",
			PORTIKUS_CHAT_TAB: "1",
		});
	});

	test("keeps the preview variables the platform sets for the whole workspace", () => {
		const env = studentEnv({
			PORTIKUS_PREVIEW: "true",
			PORTIKUS_PREVIEW_HOST_SUFFIX: "preview.example.org",
			__VITE_ADDITIONAL_SERVER_ALLOWED_HOSTS: ".preview.example.org",
		});
		expect(env).toEqual({
			PORTIKUS_PREVIEW: "true",
			PORTIKUS_PREVIEW_HOST_SUFFIX: "preview.example.org",
			__VITE_ADDITIONAL_SERVER_ALLOWED_HOSTS: ".preview.example.org",
		});
	});

	test("every setting the agent's config reads is agent-only", () => {
		for (const name of [
			"NODE_ENV",
			"PORT",
			"LOG_LEVEL",
			"TOKEN_PATH",
			"HOME_DIR",
			"RECOVERY_ROOT",
			"TMUX_SOCKET_NAME",
			"TMUX_EXTERNAL_SERVER",
		]) {
			expect(AGENT_ONLY_VARIABLES).toContain(name);
		}
		expect(AGENT_ONLY_VARIABLES).not.toContain("HOME");
		expect(AGENT_ONLY_VARIABLES).not.toContain("PATH");
	});

	test("reads the agent's own environment by default and never changes it", () => {
		const before = process.env.NODE_ENV;
		const env = studentEnv();
		expect(env.NODE_ENV).toBeUndefined();
		expect(env.PATH).toBe(process.env.PATH);
		expect(process.env.NODE_ENV).toBe(before);
	});
});
