import {
	AgentCallError,
	AgentStreamError,
	agentErrorFrom,
	callAgent,
	readJson as readCappedJson,
	throwOnRedirect,
	unreachable,
} from "@portikus/agent-client";
import {
	AGENT_LOG_MAX_REPLY_BYTES,
	AgentCreateProjectRequest,
	AgentCreateRecoveryPointRequest,
	AgentCreateRecoveryPointResponse,
	AgentCreateTerminalRequest,
	AgentCreateTerminalResponse,
	AgentDuplicateProjectRequest,
	AgentListeningService,
	AgentLogResponse,
	AgentProject,
	AgentProjectList,
	AgentRecoveryAsideList,
	AgentRenameProjectRequest,
	AgentRestoreRecoveryPointRequest,
	AgentSwitchChatRequest,
	AgentTerminalsExit,
	DIRECTORY_ID_HEADER,
	type LanguageServerId,
	type LogLevel,
	LoopbackForward,
	LoopbackForwardRequest,
	ProcessPriorityRequest,
	ProcessPriorityResponse,
	ProcessStopRequest,
	ProcessStopResponse,
	ProcessTreeStopRequest,
	ProcessTreeStopResponse,
	SetLogLevelRequest,
	type TerminalAttachMode,
	type TerminalQuestionAnswer,
} from "@portikus/contracts";
import type { Database } from "@portikus/db";
import type { Selectable } from "kysely";
import { z } from "zod";

export { readCapped } from "@portikus/agent-client";
export { AgentCallError, AgentStreamError };

/**
 * Read an agent JSON body under the byte cap (SPEC.md §24.6). In the API a
 * body that breaks mid-stream reads as undefined, so a route answers that the
 * reply could not be read rather than failing with a 500.
 */
export async function readJson(
	response: Response,
	limitBytes?: number,
): Promise<unknown> {
	try {
		return await readCappedJson(response, limitBytes);
	} catch (error) {
		if (error instanceof AgentStreamError) return undefined;
		throw error;
	}
}

/** How long any one agent call may take before it is treated as unreachable. */
export const AGENT_TIMEOUT_MS = 5000;

/**
 * The agent's own probe may take 3 s (2 s of plain HTTP, then 1 s of TLS), so
 * the API waits a little longer than that (SPEC.md section 14).
 */
export const AGENT_PROBE_TIMEOUT_MS = 3500;

/**
 * Stopping waits three seconds for SIGTERM before SIGKILL, so the agent needs
 * longer than the usual call (SPEC.md 18.2).
 */
const STOP_TIMEOUT_MS = 20_000;

/** A chat's host reads its whole conversation before an agent swap (SPEC.md §10.8). */
const CHAT_SWITCH_TIMEOUT_MS = 45_000;

/** Creating a project may clone a repository, which is slow. */
const AGENT_CREATE_PROJECT_TIMEOUT_MS = 5 * 60 * 1000;

/** Copying a whole project tree is as slow as a clone, so it gets the same budget. */
const AGENT_DUPLICATE_PROJECT_TIMEOUT_MS = AGENT_CREATE_PROJECT_TIMEOUT_MS;

/** Archiving or restoring a project walks the whole tree, as a copy does. */
const AGENT_RECOVERY_TIMEOUT_MS = AGENT_CREATE_PROJECT_TIMEOUT_MS;

/** Extracting a zip writes up to a gigabyte, as a copy does. */
export const AGENT_EXTRACT_TIMEOUT_MS = AGENT_CREATE_PROJECT_TIMEOUT_MS;

/**
 * How long the agent has to send response headers for a download. The agent
 * walks the tree for its size check before the headers go out, and a slow
 * disk can make that walk long.
 */
export const AGENT_DOWNLOAD_HEADERS_TIMEOUT_MS = 10 * 60 * 1000;

/**
 * The control plane's side of the workspace agent API (ADR 0009, SPEC.md §9.7).
 * The bearer token is per workspace and must never be logged (SPEC.md §24.8).
 */
export class AgentClient {
	private readonly address: string;
	private readonly port: number;
	private readonly token: string;
	/** Headers every call carries: the directory identity a bound client expects. */
	private readonly headers: Record<string, string>;

	constructor(
		address: string,
		port: number,
		token: string,
		directoryId: string | null = null,
	) {
		this.address = address;
		this.port = port;
		this.token = token;
		this.headers = directoryId === null ? {} : { [DIRECTORY_ID_HEADER]: directoryId };
	}

	/**
	 * A client whose every call names the directory identity a project row
	 * recorded, so the agent refuses the call when another directory now has
	 * the row's slug (SPEC.md §7.6). A row with none recorded yet is served as
	 * before.
	 */
	forDirectory(directoryId: string | null): AgentClient {
		return new AgentClient(this.address, this.port, this.token, directoryId);
	}

	/**
	 * The websocket URL a browser attachment is piped to. A live help attach
	 * names its mode; the student's own attach has none (ADR 0063).
	 */
	attachUrl(
		terminalId: string,
		cols: number,
		rows: number,
		mode?: TerminalAttachMode,
	): string {
		const query = new URLSearchParams({ cols: String(cols), rows: String(rows) });
		if (mode) query.set("mode", mode);
		return `ws://${this.address}:${this.port}/terminals/${terminalId}/attach?${query}`;
	}

	/** The websocket URL the project's filesystem events are piped from. */
	projectEventsUrl(slug: string): string {
		return `ws://${this.address}:${this.port}${projectUrl(slug)}/events`;
	}

	/** The websocket URL a chat tab's relay is piped to (SPEC.md §9.7). */
	chatUrl(terminalId: string): string {
		return `ws://${this.address}:${this.port}/terminals/${terminalId}/chat`;
	}

	/** The websocket URL a project's language server is reached on (SPEC.md §13.6). */
	languageServerUrl(slug: string, server: LanguageServerId): string {
		return `ws://${this.address}:${this.port}${projectUrl(slug)}/language-servers/${server}`;
	}

	/** The websocket URL the workspace's listening-port changes arrive on. */
	listeningEventsUrl(): string {
		return `ws://${this.address}:${this.port}/listening/events`;
	}

	/** Ask the agent to open a loopback forward (BROWSER-HANDLING.md §11.1). */
	async openForward(port: number): Promise<LoopbackForward> {
		return this.call(
			"POST",
			"/forwards",
			LoopbackForwardRequest.parse({ port }),
			AGENT_TIMEOUT_MS,
			LoopbackForward,
		);
	}

	/** Stop what holds a port inside the workspace (SPEC.md 18.2). */
	async stopListener(port: number): Promise<void> {
		await this.call("POST", `/listening/${port}/stop`, undefined, STOP_TIMEOUT_MS);
	}

	/**
	 * Ask the agent to settle whether a port speaks TLS. The
	 * agent is untrusted, so an answer about another port is a failed agent.
	 */
	async probeProtocol(port: number): Promise<AgentListeningService> {
		const { service } = await this.call(
			"POST",
			`/listening/${port}/probe`,
			undefined,
			AGENT_PROBE_TIMEOUT_MS,
			z.object({ service: AgentListeningService }),
		);
		if (service.port !== port) throw badAnswer();
		return service;
	}

	/**
	 * Stop one process (SPEC.md §18.3). The agent is untrusted, so an answer
	 * that is malformed or names another PID is treated as a failed agent.
	 */
	stopProcess(pid: number, input: ProcessStopRequest): Promise<ProcessStopResponse> {
		return this.processCall(
			pid,
			"stop",
			ProcessStopRequest.parse(input),
			ProcessStopResponse,
		);
	}

	/** Stop a process and its children (SPEC.md §18.3), checked like {@link stopProcess}. */
	stopProcessTree(
		pid: number,
		input: ProcessTreeStopRequest,
	): Promise<ProcessTreeStopResponse> {
		return this.processCall(
			pid,
			"stop-tree",
			ProcessTreeStopRequest.parse(input),
			ProcessTreeStopResponse,
		);
	}

	/** Lower a process tree's priority (SPEC.md §18.3), checked like {@link stopProcess}. */
	lowerProcessPriority(
		pid: number,
		input: ProcessPriorityRequest,
	): Promise<ProcessPriorityResponse> {
		return this.processCall(
			pid,
			"lower-priority",
			ProcessPriorityRequest.parse(input),
			ProcessPriorityResponse,
		);
	}

	/** One of the process routes; an answer naming another PID is a failed agent. */
	private async processCall<T extends { pid: number }>(
		pid: number,
		action: string,
		body: unknown,
		schema: z.ZodType<T>,
	): Promise<T> {
		const answer = await this.call(
			"POST",
			`/processes/${pid}/${action}`,
			body,
			STOP_TIMEOUT_MS,
			schema,
		);
		if (answer.pid !== pid) throw badAnswer();
		return answer;
	}

	/**
	 * Close a loopback forward. Best effort: a forward that is already gone,
	 * or an agent that has stopped, leaves nothing for us to clean up.
	 */
	async closeForward(port: number): Promise<void> {
		await this.call("DELETE", `/forwards/${port}`).catch(() => undefined);
	}

	/** The websocket URL one check run's output is piped from (SPEC.md §18.1). */
	checkOutputUrl(slug: string, checkId: string): string {
		return `ws://${this.address}:${this.port}${projectUrl(slug)}/checks/${encodeURIComponent(checkId)}/runs/current`;
	}

	/** The Authorization header for the agent. Never log the result. */
	authHeader(): string {
		return `Bearer ${this.token}`;
	}

	/** How the workspace's terminals unit last stopped (SPEC.md §9.7). */
	async terminalsExit(): Promise<AgentTerminalsExit["exit"]> {
		const reply = await this.call(
			"GET",
			"/terminals/last-exit",
			undefined,
			AGENT_TIMEOUT_MS,
			AgentTerminalsExit,
		);
		return reply.exit;
	}

	async createTerminal(
		input: AgentCreateTerminalRequest,
	): Promise<AgentCreateTerminalResponse> {
		const payload = await this.call(
			"POST",
			"/terminals",
			AgentCreateTerminalRequest.parse(input),
		);
		// An agent that has not started recording baselines still answers with
		// its older terminal body. Missing ids are null; a wrong type is not.
		const record =
			payload !== null && typeof payload === "object"
				? (payload as Record<string, unknown>)
				: {};
		const parsed = AgentCreateTerminalResponse.safeParse({
			baselineObjectId: record.baselineObjectId ?? null,
			baselineHead: record.baselineHead ?? null,
		});
		if (!parsed.success) throw badAnswer();
		return parsed.data;
	}

	/** Run the other coding agent in a chat tab, handed the conversation (SPEC.md §10.8). */
	async switchChatAgent(
		terminalId: string,
		input: AgentSwitchChatRequest,
	): Promise<void> {
		await this.call(
			"POST",
			`/terminals/${terminalId}/chat-agent`,
			AgentSwitchChatRequest.parse(input),
			CHAT_SWITCH_TIMEOUT_MS,
		);
	}

	async deleteTerminal(terminalId: string): Promise<void> {
		await this.call("DELETE", `/terminals/${terminalId}`);
	}

	/**
	 * Hand the agent a terminal question's answer. False when no question
	 * waits (answered in the terminal, or timed out). The body is never logged
	 * (SPEC.md 24.1).
	 */
	async answerTerminalQuestion(
		terminalId: string,
		answer: TerminalQuestionAnswer,
	): Promise<boolean> {
		const response = await this.fetchRaw("POST", `/terminals/${terminalId}/question`, {
			headers: { "content-type": "application/json" },
			body: Buffer.from(JSON.stringify(answer)),
			signal: AbortSignal.timeout(AGENT_TIMEOUT_MS),
		});
		if (response.status === 409) return false;
		if (!response.ok) throw await readAgentError(response);
		return true;
	}

	/** Set how much this workspace's agent logs, while it runs (ADR 0012). */
	async setLogLevel(level: LogLevel | null): Promise<void> {
		await this.call("PUT", "/log-level", SetLogLevelRequest.parse({ level }));
	}

	/**
	 * The agent's own recent warnings (ADR 0060). The agent is untrusted: the
	 * reply is read under a cap, control characters are removed from every
	 * string, and anything off the schema is refused (SPEC.md 24.1).
	 */
	async readAgentLog(): Promise<AgentLogResponse> {
		const response = await this.fetchRaw("GET", "/log", {
			signal: AbortSignal.timeout(AGENT_TIMEOUT_MS),
		});
		if (!response.ok) throw await readAgentError(response);
		let payload: unknown;
		try {
			payload = await readCappedJson(response, AGENT_LOG_MAX_REPLY_BYTES);
		} catch {
			throw new AgentCallError(
				"AGENT_UNAVAILABLE",
				"The workspace agent sent a log that is too large to read.",
			);
		}
		const parsed = AgentLogResponse.safeParse(stripControlCharacters(payload));
		if (!parsed.success) {
			throw new AgentCallError(
				"AGENT_UNAVAILABLE",
				"The workspace agent sent a log we could not read.",
			);
		}
		return parsed.data;
	}

	async listProjects(): Promise<AgentProjectList> {
		return this.call("GET", "/projects", undefined, AGENT_TIMEOUT_MS, AgentProjectList);
	}

	async createProject(input: {
		slug: string;
		source: "new" | "clone" | "template";
		url?: string;
		gitInit: boolean;
	}): Promise<AgentProject> {
		return this.call(
			"POST",
			"/projects",
			AgentCreateProjectRequest.parse(input),
			AGENT_CREATE_PROJECT_TIMEOUT_MS,
			AgentProject,
		);
	}

	async renameProject(slug: string, to: string): Promise<void> {
		await this.call(
			"POST",
			`${projectUrl(slug)}/rename`,
			AgentRenameProjectRequest.parse({ to }),
		);
	}

	async duplicateProject(slug: string, to: string): Promise<void> {
		await this.call(
			"POST",
			`${projectUrl(slug)}/duplicate`,
			AgentDuplicateProjectRequest.parse({ to }),
			AGENT_DUPLICATE_PROJECT_TIMEOUT_MS,
		);
	}

	async deleteProject(slug: string): Promise<void> {
		await this.call("DELETE", projectUrl(slug));
	}

	async gitInit(slug: string): Promise<void> {
		await this.call("POST", `${projectUrl(slug)}/git-init`);
	}

	/** Archive a project into a recovery point (SPEC.md §15, ADR 0020). */
	async createRecoveryPoint(
		slug: string,
		input: AgentCreateRecoveryPointRequest,
		timeoutMs: number = AGENT_RECOVERY_TIMEOUT_MS,
	): Promise<AgentCreateRecoveryPointResponse> {
		return this.call(
			"POST",
			`${projectUrl(slug)}/recovery-points`,
			AgentCreateRecoveryPointRequest.parse(input),
			timeoutMs,
			AgentCreateRecoveryPointResponse,
		);
	}

	/** Put a project back to a recovery point (SPEC.md §15.8). */
	async restoreRecoveryPoint(
		slug: string,
		pointId: string,
		input: AgentRestoreRecoveryPointRequest,
	): Promise<void> {
		await this.call(
			"POST",
			`${projectUrl(slug)}/recovery-points/${encodeURIComponent(pointId)}/restore`,
			AgentRestoreRecoveryPointRequest.parse(input),
			AGENT_RECOVERY_TIMEOUT_MS,
		);
	}

	/** Folders failed restores left in ~/projects (SPEC.md §15.10). */
	async listRecoveryAsides(): Promise<AgentRecoveryAsideList["folders"]> {
		const reply = await this.call(
			"GET",
			"/recovery-asides",
			undefined,
			AGENT_TIMEOUT_MS,
			AgentRecoveryAsideList,
		);
		return reply.folders;
	}

	/** Delete one such folder, which may hold many files. */
	async deleteRecoveryAside(projectId: string, pointId: string): Promise<void> {
		await this.call(
			"DELETE",
			`/recovery-asides/${encodeURIComponent(projectId)}/${encodeURIComponent(pointId)}`,
			undefined,
			AGENT_RECOVERY_TIMEOUT_MS,
		);
	}

	/** Remove every archive of a deleted project (SPEC.md §15.7). */
	async deleteProjectRecoveryPoints(projectId: string): Promise<void> {
		await this.call("DELETE", `/recovery-points/${encodeURIComponent(projectId)}`);
	}

	/**
	 * The upstream zip response, still streaming. The agent zips while it
	 * sends, after a size check; once bytes are flowing there is no further cap. Aborting `cancel` drops the upstream
	 * request, which makes the agent stop zipping. No paths is the whole
	 * project, one is a directory, several are a selection (SPEC.md §11.2).
	 */
	async downloadProject(
		slug: string,
		relPaths: readonly string[] = [],
		cancel?: AbortSignal,
	): Promise<Response> {
		const controller = new AbortController();
		const headersTimer = setTimeout(
			() => controller.abort(),
			AGENT_DOWNLOAD_HEADERS_TIMEOUT_MS,
		);
		let response: Response;
		try {
			response = await fetch(
				`http://${this.address}:${this.port}${projectUrl(slug)}/archive` +
					archiveQuery(relPaths),
				{
					method: "GET",
					headers: { ...this.headers, authorization: this.authHeader() },
					signal: cancel
						? AbortSignal.any([controller.signal, cancel])
						: controller.signal,
					redirect: "manual",
				},
			);
		} catch {
			throw unreachable();
		} finally {
			clearTimeout(headersTimer);
		}
		throwOnRedirect(response);
		if (!response.ok) {
			throw await readAgentError(response);
		}
		return response;
	}

	/**
	 * A raw call to the agent, with both bodies left as streams. File reads,
	 * writes and archives can be far larger than the JSON cap, so nothing here
	 * is buffered; the caller decides what to do with the response
	 * (SPEC.md §5.2, §11.2).
	 */
	async fetchRaw(
		method: string,
		path: string,
		options: {
			headers?: Record<string, string>;
			body?: Buffer | ReadableStream<Uint8Array>;
			signal?: AbortSignal;
		} = {},
	): Promise<Response> {
		let response: Response;
		try {
			response = await fetch(`http://${this.address}:${this.port}${path}`, {
				method,
				// The token goes on last: a caller cannot override it.
				headers: {
					...options.headers,
					...this.headers,
					authorization: this.authHeader(),
				},
				body: options.body,
				...(options.signal ? { signal: options.signal } : {}),
				// Required by undici whenever the request body is a stream.
				duplex: "half",
				redirect: "manual",
			} as RequestInit);
		} catch {
			throw unreachable();
		}
		throwOnRedirect(response);
		return response;
	}

	/**
	 * One JSON call. With a schema the reply must match it, so a malformed
	 * answer is a failed agent (SPEC.md §24.6) rather than a stray ZodError.
	 */
	private call(
		method: string,
		path: string,
		body?: unknown,
		timeoutMs?: number,
	): Promise<unknown>;
	private call<T>(
		method: string,
		path: string,
		body: unknown,
		timeoutMs: number,
		schema: z.ZodType<T>,
	): Promise<T>;
	private async call(
		method: string,
		path: string,
		body?: unknown,
		timeoutMs: number = AGENT_TIMEOUT_MS,
		schema?: z.ZodType,
	): Promise<unknown> {
		const payload = await callAgent(
			{
				address: this.address,
				port: this.port,
				token: this.token,
				headers: this.headers,
			},
			method,
			path,
			body,
			timeoutMs,
		);
		if (!schema) return payload;
		const parsed = schema.safeParse(payload);
		if (!parsed.success) throw badAnswer();
		return parsed.data;
	}
}

/** `/projects/<slug>`, with the slug encoded as every agent URL needs. */
function projectUrl(slug: string): string {
	return `/projects/${encodeURIComponent(slug)}`;
}

/** The agent answered, but not in the shape its contract promises. */
function badAnswer(): AgentCallError {
	return new AgentCallError(
		"AGENT_UNAVAILABLE",
		"The workspace agent sent an answer we could not read.",
	);
}

// C0 and C1 controls and DEL: an agent must not be able to forge a line
// break or a terminal escape in the admin page.
function isControl(code: number): boolean {
	return code <= 0x1f || (code >= 0x7f && code <= 0x9f);
}

/** A copy of a JSON value with control characters removed from every string. */
function stripControlCharacters(value: unknown): unknown {
	if (typeof value === "string") {
		return Array.from(value)
			.filter((char) => !isControl(char.codePointAt(0) ?? 0))
			.join("");
	}
	if (Array.isArray(value)) return value.map(stripControlCharacters);
	if (value !== null && typeof value === "object") {
		return Object.fromEntries(
			Object.entries(value).map(([key, inner]) => [key, stripControlCharacters(inner)]),
		);
	}
	return value;
}

/** An agent error body is a short JSON object, so it gets a small budget (SPEC.md §24.2). */
export const AGENT_ERROR_BODY_LIMIT_BYTES = 16 * 1024;
export const AGENT_ERROR_BODY_TIMEOUT_MS = 10_000;

/**
 * Read a whole body under a byte cap and a time budget, so a stalled or
 * endless agent reply cannot hold the connection (SPEC.md §24.2). Null once
 * it passes `limitBytes`; an AgentStreamError when it breaks or runs past
 * `timeoutMs`. Either way the rest is cancelled, which drops the connection.
 */
export async function readBounded(
	response: Response,
	limitBytes: number,
	timeoutMs: number,
): Promise<Buffer | null> {
	const body = response.body;
	if (!body) return Buffer.alloc(0);
	const reader = body.getReader();
	let timedOut = false;
	const timer = setTimeout(() => {
		timedOut = true;
		reader.cancel().catch(() => {});
	}, timeoutMs);
	const chunks: Uint8Array[] = [];
	let total = 0;
	try {
		while (true) {
			const { done, value } = await reader.read();
			if (timedOut) throw new AgentStreamError();
			if (done) break;
			total += value.byteLength;
			if (total > limitBytes) {
				reader.cancel().catch(() => {});
				return null;
			}
			chunks.push(value);
		}
	} catch {
		reader.cancel().catch(() => {});
		throw new AgentStreamError();
	} finally {
		clearTimeout(timer);
	}
	return Buffer.concat(chunks);
}

/** A JSON body read by {@link readBounded}; undefined for anything it cannot use. */
export async function readBoundedJson(
	response: Response,
	limitBytes: number,
	timeoutMs: number,
): Promise<unknown> {
	try {
		const body = await readBounded(response, limitBytes, timeoutMs);
		return body === null ? undefined : JSON.parse(body.toString("utf8"));
	} catch {
		return undefined;
	}
}

/** The failure an unsuccessful agent response stands for, read from its error body. */
export async function readAgentError(response: Response): Promise<AgentCallError> {
	let body: Buffer | null;
	try {
		body = await readBounded(
			response,
			AGENT_ERROR_BODY_LIMIT_BYTES,
			AGENT_ERROR_BODY_TIMEOUT_MS,
		);
	} catch {
		return agentErrorFrom(undefined, response.status);
	}
	if (body === null) {
		return new AgentCallError(
			"AGENT_UNAVAILABLE",
			"agent response too large",
			response.status,
		);
	}
	let payload: unknown;
	try {
		payload = JSON.parse(body.toString("utf8"));
	} catch {
		payload = undefined;
	}
	return agentErrorFrom(payload, response.status);
}

/** Build a client for a workspace row, or null when it has no agent yet. */
export function agentClientFor(
	row: Pick<Selectable<Database["workspaces"]>, "agent_address" | "agent_token">,
	agentPort: number,
): AgentClient | null {
	const { agent_address: address, agent_token: token } = row;
	if (!address || !token) return null;
	return new AgentClient(address, agentPort, token);
}

/** `?path=a&path=b` for an archive request; empty for the whole project. */
export function archiveQuery(relPaths: readonly string[], check = false): string {
	const search = new URLSearchParams();
	for (const path of relPaths) search.append("path", path);
	if (check) search.set("check", "1");
	const text = search.toString();
	return text === "" ? "" : `?${text}`;
}
