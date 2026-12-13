import { chmod, unlink } from "node:fs/promises";
import { createServer, type Server, type Socket } from "node:net";
import {
	type ChatAttachment,
	ChatClientMessage,
	type ChatClientMessage as ChatClientMessageType,
	type ChatCommand,
	type ChatMcpServer,
	type ChatModeInfo,
	type ChatModelInfo,
	type ChatOpenCard,
	type ChatServerEvent,
	type ChatSessionRule,
	type ChatSignIn,
	type CodingAgent,
	isShellCommand,
	MAX_ATTACHMENTS_PER_TERMINAL,
	MAX_CHAT_CLIENT_FRAME_BYTES,
	MAX_CHAT_SERVER_FRAME_BYTES,
} from "@portikus/contracts";
import type { Logger } from "@portikus/observability";
import type {
	ChatAgent,
	ChatEventBody,
	ChatSettings,
	ChatSink,
	ContextFigures,
} from "./agent.js";
import { type Clock, systemClock } from "./auto-handoff.js";
import { AutoHandoffNotes, type ChatGrowth, NO_GROWTH } from "./auto-handoff-notes.js";
import { type FreshDivider, FreshStart, HANDOFF_COMMAND_INFO } from "./fresh-start.js";
import { capLog, lastTurns, newHandoffId, turnsFromEvents } from "./handoff.js";
import { OpenCards } from "./open-cards.js";
import { otherAgent } from "./other-agent.js";
import {
	type ChatSwapState,
	dropPendingSwitch,
	readAutoHandoff,
	readChatSession,
	writeAutoHandoff,
	writePendingSwitch,
	writeSwapState,
} from "./session-record.js";
import { SIDE_COMMAND_INFO, SideConversation, sideCommand } from "./side.js";
import { chatSocketPath, privateDirectory, readLines, writeLine } from "./wire.js";

export interface ChatCoreOptions {
	terminalId: string;
	socketDir: string;
	homeDir: string;
	/** The project the chat works in, where handoff notes are saved. */
	projectDir: string;
	log: Logger;
	/**
	 * The tab's state across agent swaps, as `takeSwapState` read it, and
	 * whether this start is a swap (SPEC.md §10.8).
	 */
	swap?: { state: ChatSwapState | null; switched: boolean };
	/** How long a host that prepared a swap waits to be replaced; a test shortens it. */
	replacedWithinMs?: number;
	/** How long a fresh start waits for the agent's new conversation; a test shortens it. */
	resetWithinMs?: number;
	/** The automatic handoff's clock; a test's never sleeps. */
	clock?: Clock;
}

/** Why a chat cannot swap agents now; one sentence the student can act on. */
export const SWITCH_BUSY_MESSAGE =
	"Wait for the reply to finish before switching agents.";

/** Why a swap to the agent already running is refused. */
export const SWITCH_SAME_AGENT_MESSAGE = "This chat already uses that agent.";

/**
 * Longer than the workspace agent takes to put the next host in place, so
 * a host still running after it was never replaced and takes the chat back.
 */
const REPLACED_WITHIN_MS = 60_000;

/** Longer than either agent takes to start a new conversation. */
const RESET_WITHIN_MS = 60_000;
/** How often a fresh start looks again for the new conversation. */
const RESET_POLL_MS = 50;

interface Client {
	socket: Socket;
	/**
	 * Live events held, unnumbered, until this client's snapshot and replay
	 * have gone; they are numbered as they are flushed.
	 */
	held: ChatEventBody[] | null;
	/** The subagent this attachment watches last; one watch per attachment. */
	watching: string | null;
}

/**
 * One chat tab's host (SPEC.md §10.2, §10.8), whatever the agent. It runs
 * in tmux session `pk-<id>`, so it outlives a workspace-agent restart, and
 * serves each browser attachment, relayed by the agent, as one connection
 * on a Unix socket only the workspace user can open. The agent's driver
 * does the rest (ADR 0069).
 */
export class ChatCore {
	private readonly clients = new Set<Client>();
	private readonly cards = new OpenCards((event) => this.broadcast(event));
	private server: Server | null = null;
	private seq = 0;
	private turnRunning = false;
	/** The assistant text streamed so far in this turn, for an attach. */
	private partial: { id: string; text: string } | null = null;
	private models: ChatModelInfo[] | null = null;
	private settings: ChatSettings | null = null;
	private commands: ChatCommand[] | null = null;
	private modes: ChatModeInfo[] | null = null;
	private mcp: ChatMcpServer[] | null = null;
	/** What the agent last said about the student's sign-in; null until it has. */
	private signIn: ChatSignIn | null = null;
	private rules: ChatSessionRule[] = [];
	/** The tab's swaps so far; null until the first. */
	private swap: ChatSwapState | null;
	/** A swap is prepared, and the host waits to be replaced. */
	private switching = false;
	/** Sends, `!` commands among them, that have arrived and not yet returned. */
	private sends = 0;
	/** Takes the chat back if no host replaces this one. */
	private takeBackTimer: NodeJS.Timeout | null = null;
	private closing: Promise<void> = Promise.resolve();
	/**
	 * How this conversation has grown, counted here so a reloading browser
	 * keeps it (SPEC.md section 10.8). A resumed session counts from the resume;
	 * a restarted host takes it up from the automatic handoff's state.
	 */
	private growth: ChatGrowth = { ...NO_GROWTH };
	/** The latest figures, re-sent when a finished turn is recorded. */
	private lastFigures: ContextFigures | null = null;
	/** The last used-token figure, to see a compaction no driver reported. */
	private lastUsedTokens = 0;
	/** A compaction happened; the next figures restart the growth counts (SPEC.md §10.8). */
	private compacted = false;
	/** Conversation resets so far, so a fresh start can see its own arrive. */
	private resets = 0;
	private readonly fresh: FreshStart;
	private readonly auto: AutoHandoffNotes;
	private readonly side: SideConversation;

	private readonly sink: ChatSink = {
		emit: (event) => this.relay(event),
		models: (models) => {
			if (same(models, this.models)) return;
			this.models = models;
			this.broadcast({ type: "models", models });
		},
		settings: (settings) => {
			this.settings = settings;
			this.broadcast({ type: "settings", ...settings });
		},
		commands: (commands) => {
			// Every agent's chat offers /handoff; the core runs it (SPEC.md §10.8).
			const listed = [
				...commands.filter(
					(command) =>
						command.name !== HANDOFF_COMMAND_INFO.name &&
						command.name !== SIDE_COMMAND_INFO.name,
				),
				{ ...HANDOFF_COMMAND_INFO },
				// Only a driver that answers side questions offers /btw (SPEC.md §10.2).
				...(this.agent.askSide ? [{ ...SIDE_COMMAND_INFO }] : []),
			];
			if (same(listed, this.commands)) return;
			this.commands = listed;
			this.broadcast({ type: "commands", commands: listed });
		},
		modes: (modes) => {
			if (same(modes, this.modes)) return;
			this.modes = modes;
			this.broadcast({ type: "modes", modes });
		},
		mcp: (servers) => {
			if (same(servers, this.mcp)) return;
			this.mcp = servers;
			this.broadcast({ type: "mcp", servers });
		},
		context: (figures, request) => {
			// A drop of more than half with no reset is a compaction the agent did not report.
			const last = this.lastUsedTokens;
			if (figures.usedTokens > 0 && figures.usedTokens < last / 2)
				this.compacted = true;
			if (figures.usedTokens > 0) this.lastUsedTokens = figures.usedTokens;
			this.lastFigures = figures;
			if (this.compacted && figures.usedTokens > 0) {
				this.compacted = false;
				this.growth = { ...NO_GROWTH, startTokens: figures.usedTokens };
				this.auto.growthChanged();
			} else if (request && figures.usedTokens > 0) {
				if (this.growth.startTokens === 0) this.growth.startTokens = figures.usedTokens;
				this.growth.requests += 1;
			}
			this.auto.update(figures);
			this.broadcast(this.contextEvent(figures));
		},
		compacted: () => {
			this.compacted = true;
		},
		signIn: (state) => {
			this.signIn = state;
			this.broadcast({ type: "signIn", state });
		},
		rules: (rules) => {
			this.rules = rules;
			this.broadcast({ type: "rules", rules });
		},
		openCard: (card, settle, signal) => this.cards.open(card, settle, signal),
		conversationReset: (context) => this.conversationReset(context),
	};

	constructor(
		private readonly options: ChatCoreOptions,
		private readonly agent: ChatAgent,
		private readonly agentName: CodingAgent,
	) {
		this.swap = options.swap?.state ?? null;
		this.side = new SideConversation({
			terminalId: options.terminalId,
			agent,
			broadcast: (line) => {
				// An attachment still replaying gets the whole side conversation after.
				for (const client of this.clients)
					if (!client.held) writeLine(client.socket, line);
			},
		});
		this.fresh = new FreshStart({
			projectDir: this.options.projectDir,
			log: this.options.log,
			busy: () => this.busy() || this.switching,
			send: (text, attachments) => this.sendText(text, attachments ?? []),
			reset: () => this.newConversation(),
			broadcast: (event) => this.broadcast(event),
			recordDivider: (divider) => this.recordDivider(divider),
			divider: (id) => this.freshDivider(id),
		});
		this.auto = new AutoHandoffNotes({
			homeDir: this.options.homeDir,
			terminalId: this.options.terminalId,
			log: this.options.log,
			clock: this.options.clock ?? systemClock,
			fresh: this.fresh,
			idle: () => !this.busy() && !this.switching && this.fresh.idle,
			growth: () => this.growth,
			broadcast: (event) => this.broadcast(event),
		});
	}

	get socketPath(): string {
		return chatSocketPath(this.options.socketDir, this.options.terminalId);
	}

	/** Start the agent, then listen on the socket. */
	async start(): Promise<void> {
		await privateDirectory(this.options.socketDir);
		await unlink(this.socketPath).catch(() => undefined);
		if (this.options.swap?.switched) await this.forgetOtherAgentFigures();
		await this.agent.start(this.sink);
		await this.adoptHandoff();
		// A restarted host keeps the conversation's start size, which the automatic note needs.
		const growth = await this.auto.load();
		if (growth) this.growth = growth;
		await this.listen();
	}

	/**
	 * The saved figures and growth describe the other agent's cache and count,
	 * so a swap drops them before anything seeds from them, now or after a
	 * restart (SPEC.md §10.8). Notices and the written flag stay.
	 */
	private async forgetOtherAgentFigures(): Promise<void> {
		const { homeDir, terminalId } = this.options;
		const record = await readAutoHandoff(homeDir, terminalId);
		if (!record) return;
		const { growth: _, ...kept } = record;
		await writeAutoHandoff(homeDir, terminalId, { ...kept, figures: null }).catch(() =>
			this.options.log.warn("could not record the automatic handoff"),
		);
	}

	private async listen(): Promise<void> {
		const server = createServer((socket) => {
			void this.attach(socket);
		});
		await new Promise<void>((resolve, reject) => {
			server.once("error", reject);
			server.listen(this.socketPath, () => resolve());
		});
		await chmod(this.socketPath, 0o600);
		this.server = server;
		this.options.log.info("chat host listening");
	}

	/** Stop the agent and close every attachment. The conversation stays. */
	async stop(): Promise<void> {
		if (this.takeBackTimer) clearTimeout(this.takeBackTimer);
		this.auto.stop();
		await this.side.end();
		await this.agent.stop();
		for (const client of this.clients) client.socket.destroy();
		this.clients.clear();
		await this.closeListener();
		await this.auto.settled();
	}

	/**
	 * Stop listening and remove the socket, once: a host replaced by a swap
	 * must not remove its successor's. Open attachments stay until they end.
	 */
	private closeListener(): Promise<void> {
		const server = this.server;
		if (!server) return Promise.resolve();
		this.server = null;
		const closed = new Promise<void>((resolve) => server.close(() => resolve()));
		const removed = unlink(this.socketPath).catch(() => undefined);
		return Promise.all([closed, removed]).then(() => undefined);
	}

	/**
	 * After a swap, hand the agent the conversation it missed and mark the
	 * place with a divider; after a later restart, let it find its place.
	 * The handoff's content is never logged (ADR 0012).
	 */
	private async adoptHandoff(): Promise<void> {
		const state = this.swap;
		if (!state) return;
		const switched = this.options.swap?.switched === true;
		const handoff = switched
			? { id: newHandoffId(), from: this.previousAgent(), droppedTurns: 0 }
			: state.handoff;
		if (!handoff) return;
		let dropped = 0;
		let failed = false;
		try {
			dropped = await this.agent.adoptHandoff({
				id: handoff.id,
				from: handoff.from,
				log: state.log,
			});
		} catch {
			failed = true;
			this.options.log.warn("could not hand the conversation over");
		}
		if (!switched) return;
		// The divider must not say the agent has the conversation when it does not.
		const divider: ChatEventBody = {
			type: "handoff",
			from: handoff.from,
			to: this.agentName,
			droppedTurns: dropped,
			...(failed ? { failed: true as const } : {}),
		};
		this.swap = {
			...state,
			earlier: [...state.earlier, divider],
			handoff: { ...handoff, droppedTurns: dropped },
		};
		await this.saveSwap();
		this.options.log.info({ droppedTurns: dropped }, "chat agent swapped in");
		this.broadcast(divider);
	}

	private previousAgent(): CodingAgent {
		return this.swap?.log.at(-1)?.agent ?? otherAgent(this.agentName);
	}

	private async saveSwap(): Promise<void> {
		await writeSwapState(
			this.options.homeDir,
			this.options.terminalId,
			this.swap,
		).catch(() => this.options.log.warn("could not record the chat's agent swap"));
	}

	/**
	 * Prepare a swap to the other agent (SPEC.md §10.8): record what the
	 * chat shows so far and this agent's part of the conversation for the
	 * next host, then stop listening. Closing the asker's connection says it
	 * is done; the workspace agent then puts the other agent's host here.
	 */
	private async prepareSwitch(client: Client, to: CodingAgent): Promise<void> {
		if (to === this.agentName) throw new Error(SWITCH_SAME_AGENT_MESSAGE);
		if (this.switching || this.busy() || this.fresh.active)
			throw new Error(SWITCH_BUSY_MESSAGE);
		this.switching = true;
		try {
			const [own, shown, session] = await Promise.all([
				this.agent.transcript(),
				this.agent.history(false).then((history) => ({
					...history,
					events: this.auto.place(history.events),
				})),
				readChatSession(this.options.homeDir, this.options.terminalId),
			]);
			// A turn the agent began during the read would be missing from it.
			if (this.busy()) throw new Error(SWITCH_BUSY_MESSAGE);
			const state = this.swap;
			const earlier = lastTurns([...(state?.earlier ?? []), ...shown.events]);
			await writePendingSwitch(this.options.homeDir, this.options.terminalId, to, {
				sessions: {
					...state?.sessions,
					...(session ? { [this.agentName]: session } : {}),
				},
				earlier: earlier.events,
				truncated: (state?.truncated ?? false) || shown.truncated || earlier.truncated,
				log: capLog([
					...(state?.log ?? []),
					{ agent: this.agentName, turns: turnsFromEvents(own) },
				]),
				handoff: null,
			});
		} catch (error) {
			this.switching = false;
			throw error;
		}
		await this.side.end();
		this.options.log.info({ to }, "chat agent swap prepared");
		this.closing = this.closeListener();
		client.socket.end();
		this.takeBackTimer = setTimeout(
			() => void this.takeBack(),
			this.options.replacedWithinMs ?? REPLACED_WITHIN_MS,
		);
		this.takeBackTimer.unref();
	}

	/** Whether anything is under way that a swap now would cut off. */
	private busy(): boolean {
		return (
			this.sends > 0 ||
			this.turnRunning ||
			this.cards.current.length > 0 ||
			this.agent.inProgress().length > 0
		);
	}

	/**
	 * No host replaced this one, as when the workspace agent failed after
	 * the swap was prepared: forget the swap and serve the chat again.
	 */
	private async takeBack(): Promise<void> {
		this.takeBackTimer = null;
		await this.closing;
		await dropPendingSwitch(this.options.homeDir, this.options.terminalId);
		this.switching = false;
		try {
			await this.listen();
			this.options.log.warn("chat agent swap not taken up; chat resumed");
		} catch {
			this.options.log.error("chat agent swap not taken up; could not listen again");
		}
	}

	/** Broadcast one event, keeping the turn's state and streaming reply for late attachers. */
	private relay(event: ChatEventBody): void {
		let recorded = false;
		if (event.type === "turn.started") {
			this.turnRunning = true;
		} else if (event.type === "turn.finished") {
			this.turnRunning = false;
			this.partial = null;
			recorded = this.recordTurnEnd();
		} else if (event.type === "text.delta") {
			const text = this.partial?.id === event.messageId ? this.partial.text : "";
			this.partial = { id: event.messageId, text: text + event.text };
		} else if (event.type === "message" && this.partial?.id === event.id) {
			this.partial = null;
		}
		this.fresh.observe(event);
		this.broadcast(event);
		if (recorded && this.lastFigures)
			this.broadcast(this.contextEvent(this.lastFigures));
	}

	/**
	 * A turn ended, so every message sent so far is done. The fresh-chat
	 * estimate takes its rates from finished messages only, and keeps the first
	 * message, the agent's warm-up, apart from them (SPEC.md §10.8).
	 */
	private recordTurnEnd(): boolean {
		const growth = this.growth;
		if (growth.messages === 0 || this.lastUsedTokens === 0) return false;
		if (growth.messages === 1 && growth.firstMessageTokens === 0) {
			growth.firstMessageTokens = this.lastUsedTokens;
			growth.firstMessageRequests = growth.requests;
		}
		growth.doneMessages = growth.messages;
		growth.doneTokens = this.lastUsedTokens;
		growth.doneRequests = growth.requests;
		this.auto.growthChanged();
		return true;
	}

	/**
	 * Ask the agent for a new conversation, as a typed /clear does, and wait
	 * until it has one and is idle again.
	 */
	private async newConversation(): Promise<void> {
		const before = this.resets;
		await this.sendText("/clear", []);
		const deadline = Date.now() + (this.options.resetWithinMs ?? RESET_WITHIN_MS);
		while (this.resets === before || this.busy()) {
			if (Date.now() > deadline) throw new Error("no new conversation");
			await new Promise((resolve) => setTimeout(resolve, RESET_POLL_MS));
		}
	}

	/** Keep a fresh start's divider before the new conversation, as a swap's is kept. */
	private async recordDivider(divider: FreshDivider): Promise<void> {
		const earlier = this.swap?.earlier ?? [];
		const at = earlier.findIndex(
			(event) => event.type === "handoff.fresh" && event.id === divider.id,
		);
		this.swap = {
			sessions: this.swap?.sessions ?? {},
			earlier:
				at === -1
					? [...earlier, divider]
					: earlier.map((event, index) => (index === at ? divider : event)),
			truncated: this.swap?.truncated ?? false,
			log: this.swap?.log ?? [],
			handoff: this.swap?.handoff ?? null,
		};
		await this.saveSwap();
	}

	private freshDivider(id: string): FreshDivider | null {
		const found = this.swap?.earlier.find(
			(event) => event.type === "handoff.fresh" && event.id === id,
		);
		return found?.type === "handoff.fresh" ? found : null;
	}

	/** A message from the student, or one Portikus sends for them; counted for the fresh-chat estimate. */
	private async sendText(text: string, attachments: ChatAttachment[]): Promise<void> {
		// Counted from arrival, so a swap cannot start while a turn is still starting.
		this.sends += 1;
		// A `!` command or a command the driver runs itself reaches no model.
		if (!isShellCommand(text) && !this.agent.runsLocally(text, attachments)) {
			this.growth.messages += 1;
			this.auto.growthChanged();
		}
		try {
			await this.agent.send(text, attachments);
		} finally {
			this.sends -= 1;
		}
	}

	private conversationReset(context: ContextFigures | null): void {
		this.resets += 1;
		this.partial = null;
		this.growth = { ...NO_GROWTH };
		this.lastFigures = context;
		this.lastUsedTokens = 0;
		this.compacted = false;
		this.auto.reset();
		// A new conversation starts with nothing from before a swap.
		if (this.swap) {
			this.swap = null;
			void this.saveSwap();
		}
		this.cards.clearDecisions();
		void this.side.end();
		for (const client of this.clients) {
			// Mid-attach, its replay is of the old conversation; it reattaches.
			if (client.held) {
				client.socket.destroy();
				continue;
			}
			writeLine(
				client.socket,
				JSON.stringify(this.snapshot(this.cards.current, this.turnRunning, false)),
			);
			// No lists: an attached tab already has them, since a change is broadcast.
			this.writeState(client.socket, [], context);
			// A note under review outlives a /clear the student typed meanwhile.
			const review = this.fresh.reviewEvent();
			if (review) writeLine(client.socket, this.frame(review));
		}
	}

	private async attach(socket: Socket): Promise<void> {
		if (this.clients.size >= MAX_ATTACHMENTS_PER_TERMINAL) {
			writeLine(
				socket,
				this.frame({ type: "error", message: "Too many open chat views." }),
			);
			socket.end();
			return;
		}
		const client: Client = { socket, held: [], watching: null };
		this.clients.add(client);
		socket.on("close", () => {
			this.clients.delete(client);
			if (client.watching) this.agent.unwatchSubagent(socket, client.watching);
		});
		socket.on("error", () => socket.destroy());
		readLines(socket, MAX_CHAT_CLIENT_FRAME_BYTES, (line) => {
			void this.onLine(client, line);
		});
		this.options.log.info({ attachments: this.clients.size }, "chat attached");

		// The state as of now; anything that changes during the read below
		// arrives as a held event after the replay.
		const partial = this.partial;
		const cards = this.cards.current;
		const turnRunning = this.turnRunning;
		const own = await this.agent.history(turnRunning);
		const history = this.withEarlier({ ...own, events: this.auto.place(own.events) });
		writeLine(
			socket,
			JSON.stringify(this.snapshot(cards, turnRunning, history.truncated)),
		);
		const replayed = [...history.events, ...this.cards.replayDecisions(history.events)];
		for (const event of replayed) this.write(socket, event);
		this.sendInProgress(socket, partial, history.events);
		const held = client.held ?? [];
		client.held = null;
		for (const event of held) this.write(socket, event);
		for (const line of this.side.replay()) writeLine(socket, line);
		const review = this.fresh.reviewEvent();
		if (review && !held.some((event) => event.type === "handoff.review")) {
			this.write(socket, review);
		}
		const models = this.models;
		if (models && !held.some((event) => event.type === "models")) {
			writeLine(socket, this.frame({ type: "models", models }));
		}
		const modes = this.modes;
		if (modes && !held.some((event) => event.type === "modes")) {
			writeLine(socket, this.frame({ type: "modes", modes }));
		}
		this.writeState(socket, held, history.context, {
			commands: this.commands,
			mcp: this.mcp,
		});
	}

	/**
	 * The per-tab state after a snapshot, in this order: settings, rules,
	 * the lists an attach adds, sign-in, context. A figure or list that
	 * arrived while the replay was read was already sent, held.
	 */
	private writeState(
		socket: Socket,
		held: ChatEventBody[],
		context: ContextFigures | null | undefined,
		lists?: { commands: ChatCommand[] | null; mcp: ChatMcpServer[] | null },
	): void {
		if (this.settings) writeLine(socket, this.frame(this.settingsEvent(this.settings)));
		writeLine(socket, this.frame({ type: "rules", rules: this.rules }));
		const commands = lists?.commands;
		if (commands) writeLine(socket, this.frame({ type: "commands", commands }));
		const servers = lists?.mcp;
		if (servers && !held.some((event) => event.type === "mcp")) {
			writeLine(socket, this.frame({ type: "mcp", servers }));
		}
		const signIn = this.signIn;
		if (signIn && !held.some((event) => event.type === "signIn")) {
			writeLine(socket, this.frame({ type: "signIn", state: signIn }));
		}
		if (context && !held.some((event) => event.type === "context")) {
			writeLine(socket, this.frame(this.contextEvent(context)));
		}
	}

	/** The agent's history after what the chat showed before its swaps, kept to the replay limit. */
	private withEarlier<T extends { events: ChatEventBody[]; truncated: boolean }>(
		history: T,
	): T {
		if (!this.swap) return history;
		const kept = lastTurns([...this.swap.earlier, ...history.events]);
		return {
			...history,
			events: kept.events,
			truncated: this.swap.truncated || history.truncated || kept.truncated,
		};
	}

	/**
	 * What the history cannot hold: the reply streaming now, as one delta
	 * that later deltas append to, then what the agent has running that the
	 * history does not already show.
	 */
	private sendInProgress(
		socket: Socket,
		partial: { id: string; text: string } | null,
		history: readonly ChatEventBody[],
	): void {
		if (partial) {
			this.write(socket, {
				type: "text.delta",
				messageId: partial.id,
				text: partial.text,
			});
		}
		const shown = new Set(history.map(keyOf));
		for (const event of this.agent.inProgress()) {
			const key = keyOf(event);
			if (key === null || !shown.has(key)) this.write(socket, event);
		}
	}

	private async onLine(client: Client, line: string): Promise<void> {
		let parsed: ChatClientMessageType;
		try {
			const result = ChatClientMessage.safeParse(JSON.parse(line));
			if (!result.success) throw new Error("bad frame");
			parsed = result.data;
		} catch {
			client.socket.destroy();
			return;
		}
		try {
			await this.onMessage(client, parsed);
		} catch (error) {
			const message = error instanceof Error ? error.message : "That did not work.";
			writeLine(client.socket, this.frame({ type: "error", message }));
		}
	}

	private async onMessage(
		client: Client,
		message: ChatClientMessageType,
	): Promise<void> {
		if (this.switching) throw new Error("This chat is switching agents.");
		switch (message.type) {
			case "subagent.watch":
				client.watching = message.toolUseId;
				return this.agent.watchSubagent(client.socket, message.toolUseId);
			case "subagent.unwatch":
				return this.agent.unwatchSubagent(client.socket, message.toolUseId);
			case "rename": {
				// The asker alone hears the answer: a broadcast `error` could be another's.
				const result = await this.agent.rename(message.title);
				return writeLine(client.socket, JSON.stringify(result));
			}
			case "send": {
				// A typed /btw is a side question and never reaches the main conversation.
				const side = this.agent.askSide ? sideCommand(message.text) : null;
				if (side === "open") return;
				if (side) return this.side.ask(side.question);
				if (message.text.trim() === `/${HANDOFF_COMMAND_INFO.name}`)
					return this.fresh.start();
				if (!isShellCommand(message.text)) this.auto.studentSent();
				return this.sendText(message.text, message.attachments ?? []);
			}
			case "permission.answer":
				return this.cards.answer(message.id, {
					type: "permission",
					optionId: message.optionId,
					message: message.message,
				});
			case "question.answer":
				return this.cards.answer(message.id, {
					type: "question",
					answers: message.answers,
					notes: message.notes,
				});
			case "rule.revoke":
				return this.agent.revokeRule(message.rule);
			case "interrupt":
				return this.agent.interrupt();
			case "set": {
				const { type: _, ...change } = message;
				return this.agent.set(change);
			}
			case "agent.switch":
				return this.prepareSwitch(client, message.agent);
			case "signIn.check":
				return this.agent.checkSignIn();
			case "handoff.start":
				return this.fresh.start();
			case "handoff.edit":
				return this.fresh.edit(message.id, message.markdown);
			case "handoff.cancel":
				return this.fresh.cancel(message.id);
			case "handoff.continue":
				return this.fresh.continue(message.id);
			case "handoff.auto.continue":
				return this.auto.continue(message);
			case "handoff.auto.copy": {
				const text = await this.auto.copy(message.id);
				if (text === null) return;
				// To the asker alone, with no seq, as `rename.result` is.
				return writeLine(
					client.socket,
					JSON.stringify({ type: "handoff.prompt", id: message.id, text }),
				);
			}
			case "handoff.resend":
				return this.fresh.resend(message.id);
			case "side.ask":
				return this.side.ask(message.text);
			case "side.stop":
				return this.side.stop();
			case "side.end":
				return this.side.end();
			default:
				return assertHandled(message);
		}
	}

	private snapshot(
		cards: readonly ChatOpenCard[],
		turnRunning: boolean,
		truncated: boolean,
	): Extract<ChatServerEvent, { type: "snapshot" }> {
		return {
			type: "snapshot",
			sessionId: this.options.terminalId,
			seq: this.seq,
			cards: [...cards],
			turnRunning,
			truncated,
		};
	}

	private settingsEvent(settings: ChatSettings): ChatEventBody {
		return { type: "settings", ...settings };
	}

	private contextEvent(context: ContextFigures): ChatEventBody {
		return { type: "context", ...context, now: Date.now(), growth: { ...this.growth } };
	}

	private frame(event: ChatEventBody): string {
		this.seq += 1;
		return JSON.stringify({
			...event,
			sessionId: this.options.terminalId,
			seq: this.seq,
		});
	}

	/** Write one event to one attachment if it fits a frame; the core owns the cap for every driver. */
	private write(socket: Socket, event: ChatEventBody): void {
		const line = this.fitted(event);
		if (line !== null) writeLine(socket, line);
	}

	private broadcast(event: ChatEventBody): void {
		let line: string | null | undefined;
		for (const client of this.clients) {
			if (client.held) {
				client.held.push(event);
				continue;
			}
			if (line === undefined) line = this.fitted(event);
			if (line !== null) writeLine(client.socket, line);
		}
	}

	/**
	 * The event as one numbered frame, or null when it is larger than a
	 * frame: it cannot be relayed, and the agent's own record keeps it.
	 * Images over the cap never get here; the driver has made them
	 * `imageOmitted`.
	 */
	private fitted(event: ChatEventBody): string | null {
		const line = this.frame(event);
		return Buffer.byteLength(line, "utf8") <= MAX_CHAT_SERVER_FRAME_BYTES ? line : null;
	}
}

/** Whether a driver's list is the one already held, compared by content. */
function same(list: unknown, held: unknown): boolean {
	return JSON.stringify(list) === JSON.stringify(held);
}

/** Compile-time proof that onMessage handles every client message; a new one fails the build here. */
function assertHandled(_message: never): never {
	throw new Error("That message is not supported.");
}

/** An event's type and id, or null for an event with no id. */
function keyOf(event: ChatEventBody): string | null {
	return "id" in event && typeof event.id === "string"
		? `${event.type}:${event.id}`
		: null;
}
