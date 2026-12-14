import { randomUUID } from "node:crypto";
import type { ChatAttachment } from "@portikus/contracts";
import type { ChatSink } from "../agent.js";
import { SHELL_RUNNING_MESSAGE } from "../shell-command.js";
import type { AppServerClient as Client } from "./app-server.js";
import { turnStatus } from "./history.js";
import { type CodexInput, codexInput } from "./input.js";
import type { SandboxPolicy } from "./modes.js";
import {
	parsed,
	type TurnError,
	TurnNotification,
	TurnStartResult,
} from "./protocol.js";
import type { CodexRequests } from "./requests.js";
import { type Collaboration, type Settings, turnStartParams } from "./settings.js";
import type { CodexShell } from "./shell.js";

export const SIGN_IN_MESSAGE =
	"Sign in to Codex in a Codex (TUI) tab, or run codex login --device-auth";
export const BUSY_MESSAGE = "Wait for Codex to finish, or stop it first.";

/** What an error a turn ended with tells the student. */
function errorText(error: TurnError | null | undefined): string {
	if (error?.codexErrorInfo === "unauthorized") return SIGN_IN_MESSAGE;
	const message = error?.message?.trim();
	return message ? message.slice(0, 500) : "Codex hit an error.";
}

export interface CodexTurnsOptions {
	homeDir: string;
	projectDir: string;
	sink: () => ChatSink;
	/** The app-server, started and on its thread. */
	ready: () => Promise<Client>;
	/** The app-server now running, if any; it may be stopped or still starting. */
	client: () => Client | null;
	threadId: () => string | null;
	settings: () => Settings;
	workspace: () => SandboxPolicy;
	shell: CodexShell;
	requests: CodexRequests;
}

/**
 * The turn a Codex chat is running: when it starts, steers, is stopped and
 * ends, and the messages that wait for it to end (SPEC.md §10.8). The chat
 * agent routes the app-server's turn events here and reads `running`.
 */
export class CodexTurns {
	private turnId: string | null = null;
	private turnRunning = false;
	/** A send is reading its attachments before its turn starts; a second send steers. */
	private sending: Promise<void> | null = null;
	/** Stop was pressed before Codex gave the turn's id; it is sent when the id arrives. */
	private stopPending = false;
	/** Resolves once the running turn's id is known, for a steer. */
	private turnStart: Promise<void> | null = null;
	/** The turn has shown its error already. */
	private turnErrorShown = false;
	/** The plan a Plan turn ended with, which its card asks about. */
	private plan: { id: string; text: string } | null = null;
	/** Messages that wait for the running turn to end, such as a deny reason after Cancel. */
	private afterTurn: string[] = [];
	/** The collaboration mode last sent; Codex keeps it for later turns. */
	private collaboration: Collaboration = "default";

	constructor(private readonly options: CodexTurnsOptions) {}

	get running(): boolean {
		return this.turnRunning;
	}

	/** A turn is running or a send is still starting one. */
	get busy(): boolean {
		return this.turnRunning || this.sending !== null;
	}

	/** A `!` command is about to run: a Stop pressed before it is not meant for it. */
	clearPendingStop(): void {
		this.stopPending = false;
	}

	/** The conversation is new: Codex has no collaboration mode to keep. */
	resetCollaboration(): void {
		this.collaboration = "default";
	}

	/** The plan the turn ended with, asked about once the turn is done. */
	planReady(plan: { id: string; text: string }): void {
		this.plan = plan;
	}

	/** An error notification: it is shown now, so the turn's end does not show it again. */
	errored(error: TurnError | null | undefined): void {
		this.turnErrorShown = true;
		this.turnFailed(error);
	}

	started(params: unknown): void {
		const turn = parsed(TurnNotification, params)?.turn;
		if (!turn) return;
		if (!this.options.shell.claimsTurn(turn.id, this.turnRunning)) {
			this.turnId = turn.id;
			if (!this.turnRunning) this.begin();
		}
		this.interruptIfPending();
	}

	completed(params: unknown): void {
		const turn = parsed(TurnNotification, params)?.turn;
		if (!turn) return;
		if (this.options.shell.endsWith(turn.id)) return;
		if (!this.turnRunning) return;
		this.finish(turnStatus(turn.status), turn.error ?? null);
	}

	private interruptIfPending(): void {
		if (!this.stopPending) return;
		this.stopPending = false;
		void this.interrupt();
	}

	private begin(): void {
		this.turnRunning = true;
		this.stopPending = false;
		this.turnErrorShown = false;
		this.plan = null;
		this.options.sink().emit({ type: "turn.started", at: Date.now() });
	}

	finish(status: "done" | "interrupted" | "error", error: TurnError | null): void {
		this.turnRunning = false;
		this.turnId = null;
		this.turnStart = null;
		this.stopPending = false;
		if (error && !this.turnErrorShown) this.turnFailed(error);
		this.options.sink().emit({ type: "turn.finished", status, at: Date.now() });
		const plan = this.plan;
		this.plan = null;
		if (plan && status === "done") this.options.requests.askAboutPlan(plan);
		for (const message of this.afterTurn.splice(0)) {
			void this.startOrQueue(message).catch(() => undefined);
		}
	}

	/** Show a turn's error; one that says the student is signed out also shows the warning. */
	private turnFailed(error: TurnError | null | undefined): void {
		const sink = this.options.sink();
		if (error?.codexErrorInfo === "unauthorized") sink.signIn("signedOut");
		sink.emit({ type: "error", message: errorText(error) });
	}

	/**
	 * A deny reason, sent as the student's next message: into the running
	 * turn when Codex goes on with it, else once the turn ends.
	 */
	async deliver(message: string, steerable: boolean): Promise<void> {
		if (this.turnRunning && steerable) {
			try {
				await this.steer(message);
				return;
			} catch {
				// The turn ended first; the message starts the next one.
			}
		}
		if (this.turnRunning) this.afterTurn.push(message);
		else await this.startOrQueue(message).catch(() => undefined);
	}

	async interrupt(): Promise<void> {
		const { shell } = this.options;
		if (!shell.running && !this.turnRunning) return;
		const turnId = shell.running ? shell.turnId : this.turnId;
		const client = this.options.client();
		const threadId = this.options.threadId();
		// Codex may still be starting; the Stop is sent once the turn's id arrives.
		if (!turnId || !client || !threadId) {
			this.stopPending = true;
			return;
		}
		await client.request("turn/interrupt", { threadId, turnId }).catch(() => undefined);
	}

	/**
	 * Send text as the student's message, never as a `!` or `/` command: the
	 * text is a deny reason or a plan answer, not something typed in the box.
	 */
	async startOrQueue(text: string, attachments: ChatAttachment[] = []): Promise<void> {
		if (this.options.shell.running) throw new Error(SHELL_RUNNING_MESSAGE);
		if (this.turnRunning) return this.steer(text, attachments);
		while (this.sending) {
			// An earlier send is still starting its turn; this one joins it.
			await this.sending;
			if (this.turnRunning) return this.steer(text, attachments);
		}
		const started = this.startTurn(text, attachments);
		const sending = started.then(
			() => undefined,
			() => undefined,
		);
		this.sending = sending;
		try {
			await started;
		} finally {
			if (this.sending === sending) this.sending = null;
		}
	}

	private input(text: string, attachments: ChatAttachment[]): Promise<CodexInput[]> {
		return codexInput(this.options.homeDir, this.options.projectDir, text, attachments);
	}

	private async startTurn(text: string, attachments: ChatAttachment[]): Promise<void> {
		const input = await this.input(text, attachments);
		if (input.length === 0) return;
		const client = await this.options.ready();
		const messageId = this.userMessage(text, attachments);
		this.begin();
		const settings = this.options.settings();
		const collaboration = settings.mode === "plan" ? "plan" : "default";
		const start = client.request("turn/start", {
			...turnStartParams(
				this.options.threadId(),
				input,
				settings,
				this.options.workspace(),
				collaboration,
				this.collaboration,
			),
			clientUserMessageId: messageId,
		});
		this.turnStart = start.then(
			(result) => {
				const turn = parsed(TurnStartResult, result)?.turn;
				if (turn && this.turnRunning) {
					this.turnId ??= turn.id;
					this.interruptIfPending();
				}
			},
			() => undefined,
		);
		try {
			await start;
			this.collaboration = collaboration;
		} catch (error) {
			if (this.turnRunning) this.finish("error", null);
			throw new Error(error instanceof Error ? error.message : "Codex did not start.");
		}
	}

	/** Add a message to the running turn. */
	private async steer(text: string, attachments: ChatAttachment[] = []): Promise<void> {
		const input = await this.input(text, attachments);
		if (input.length === 0) return;
		await this.turnStart;
		const client = this.options.client();
		if (!client || !this.turnId) throw new Error(BUSY_MESSAGE);
		const messageId = randomUUID();
		try {
			await client.request("turn/steer", {
				threadId: this.options.threadId(),
				input,
				expectedTurnId: this.turnId,
				clientUserMessageId: messageId,
			});
		} catch {
			throw new Error("Codex cannot take a message right now. Wait, or stop it first.");
		}
		this.userMessage(text, attachments, messageId);
	}

	/**
	 * Show the student's message. Its id goes to Codex as the message's
	 * client id, which the rebuilt history keeps, so whatever is placed after
	 * it, such as an automatic handoff notice, survives a reload (SPEC.md §10.8).
	 */
	userMessage(
		text: string,
		attachments: ChatAttachment[],
		id: string = randomUUID(),
	): string {
		this.options.sink().emit({
			type: "message",
			id,
			role: "user",
			markdown: text,
			...(attachments.length > 0 ? { attachments } : {}),
		});
		return id;
	}
}
