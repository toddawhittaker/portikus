/**
 * A chat tab's centre pane (SPEC.md §8.3, §10.8): the conversation, the
 * cards waiting for an answer docked below it so they never scroll away,
 * and the composer at the bottom. Cards and the turn's state are announced
 * politely (SPEC.md §25.8); no ticking time is. A card never takes the
 * keyboard from where the student is typing: an Enter meant for a message
 * must not grant a permission. `/btw` opens the side conversation in a
 * split beside it (SPEC.md §10.2), which the saved layout never holds.
 */
import {
	type ChatOpenCard,
	CODING_AGENT_LABEL,
	type CodingAgent,
	MAX_CHAT_SIDE_TEXT_CHARS,
	Terminal,
} from "@portikus/contracts";
import { IconButton, PaneHandle, Skeleton } from "@portikus/ui";
import {
	useCallback,
	useContext,
	useEffect,
	useId,
	useLayoutEffect,
	useMemo,
	useRef,
	useState,
	useSyncExternalStore,
} from "react";
import { Group, Panel } from "react-resizable-panels";
import { useStore } from "zustand";
import { useShallow } from "zustand/react/shallow";
import { agentTabName, CODING_AGENT_NAME } from "../agents/codingAgentName.js";
import { sendJson } from "../api/request.js";
import { useGitStatus } from "../files/useGitStatus.js";
import { LayoutStoreContext } from "../layout/store.js";
import { layoutTerminalIds, tabOfPane } from "../layout/tree.js";
import { useProjects } from "../projects/queries.js";
import { useAgentStatusStore } from "../terminal/codingAgentStatus.js";
import { isLeaveShortcut } from "../terminal/leaveShortcut.js";
import { useTerminals } from "../terminal/useTerminals.js";
import { speakingId, stop as stopReading } from "../voice/speak.js";
import { Composer, type ComposerHandle } from "./Composer.js";
import { AgentSwitchReported } from "./ComposerPickers.js";
import { ChatAgentContext } from "./chatAgent.js";
import { type ChatState, type ChatStore, isEmptyChat, sideBusy } from "./chatStore.js";
import { dropComposerDraft } from "./composerDraft.js";
import { ChatFilesProvider, useChatFiles } from "./FileLinks.js";
import { askNotePrompt } from "./freshStart.js";
import { type FreshStartActions, FreshStartContext } from "./HandoffDivider.js";
import { HandoffReviewCard } from "./HandoffReviewCard.js";
import { ImageViewerProvider } from "./ImageViewer.js";
import { type FileOpener, MessageList } from "./MessageList.js";
import { PermissionCard, permissionHeading } from "./PermissionCard.js";
import { QuestionCard } from "./QuestionCard.js";
import {
	overlayOpen,
	useReadAloud,
	useReadNewReplies,
	useStopWhenLeaving,
} from "./readAloud.js";
import { useToolReveal } from "./revealTool.js";
import { SessionRules } from "./SessionRules.js";
import {
	SIDE_BUSY,
	SIDE_NOT_SENT,
	SidePanel,
	type SidePanelHandle,
	sideTooLong,
} from "./SidePanel.js";
import { SignInBanner } from "./SignInBanner.js";
import { SubagentPanel } from "./SubagentPanel.js";
import {
	SubagentOpenerContext,
	type SubagentTarget,
	takeSubagentRequest,
	useSubagentRequest,
} from "./subagentView.js";
import { requestedTitle } from "./toolView.js";
import { useChatSession } from "./useChatSession.js";
import { useFollowEnd } from "./useFollowEnd.js";
import { waitingText } from "./waiting.js";
import "./chat.css";

export interface ChatViewProps {
	workspaceId: string;
	projectId: string;
	terminalId: string;
	visible: boolean;
	/** The pane is the focused one as it mounts, so the message box takes the keyboard. */
	focused: boolean;
	/** Alt+Shift+Q: move the keyboard out to the tab strip. */
	onLeave: () => void;
}

/** The parts of the chat this view draws; any other change, as to the composer's, leaves it alone. */
type ViewState = Pick<
	ChatState,
	| "items"
	| "turns"
	| "currentTurnId"
	| "truncated"
	| "loaded"
	| "cards"
	| "handoffReview"
	| "snapshotAt"
	| "connection"
	| "settings"
	| "signIn"
	| "sideOpen"
>;

function selectView(state: ChatState): ViewState {
	return {
		items: state.items,
		turns: state.turns,
		currentTurnId: state.currentTurnId,
		truncated: state.truncated,
		loaded: state.loaded,
		cards: state.cards,
		handoffReview: state.handoffReview,
		snapshotAt: state.snapshotAt,
		connection: state.connection,
		settings: state.settings,
		signIn: state.signIn,
		sideOpen: state.sideOpen,
	};
}

/** The chat's agent as a speaker: "Claude", "Codex"; Claude until the host says. */
function agentOf(state: Pick<ChatState, "settings">): CodingAgent {
	return state.settings?.agent ?? "claude";
}

function announcement(state: ViewState): string {
	const name = CODING_AGENT_LABEL[agentOf(state)];
	const card = state.cards[0];
	if (card) {
		const waiting = state.cards.length - 1;
		return waiting > 0
			? `${cardAnnouncement(card, name)} ${waitingText(waiting)}`
			: cardAnnouncement(card, name);
	}
	// A command is not a turn: its end is said when it is the newest thing in the chat.
	const newest = state.items.at(-1);
	if (newest?.kind === "shell" && newest.state === "done") {
		if (newest.exitCode === null) return "Command stopped.";
		return newest.exitCode === 0
			? "Command finished."
			: `Command failed with exit code ${newest.exitCode}.`;
	}
	if (state.currentTurnId !== null) return `${name} is working.`;
	const last = Object.values(state.turns).at(-1);
	if (last?.status === "done") return `${name} finished.`;
	if (last?.status === "interrupted") return `${name} stopped.`;
	if (last?.status === "error") return `${name}'s turn failed.`;
	return "";
}

function cardAnnouncement(card: ChatOpenCard, name: string): string {
	if (card.type === "permission") {
		// The words of the card's heading, said as a sentence unless it asks.
		const heading = permissionHeading(card, name);
		return heading.endsWith("?") ? heading : `${heading}.`;
	}
	return card.questions.length === 1
		? `${name} has a question: ${card.questions[0]?.question ?? ""}`
		: `${name} has ${card.questions.length} questions.`;
}

const CONNECTION_TEXT: Partial<Record<ChatState["connection"], string>> = {
	reconnecting: "Reconnecting…",
	lost: "This chat lost its connection. Reload the page to try again.",
	tooMany:
		"You have too many chats and terminals open across your browser tabs. Close some, then reload the page.",
	notFound: "This chat is no longer available. Close the tab and start a new one.",
};

/** Below this width the side conversation sits under the chat, not beside it. */
const SIDE_BESIDE_PX = 640;

const NO_SUBSCRIBE = () => () => {};

/** The chat's name as the project list shows it: its title, or its agent's tab name. */
function useChatName(terminalId: string, agent: CodingAgent): string {
	const status = useAgentStatusStore();
	return useSyncExternalStore(status ? status.subscribe : NO_SUBSCRIBE, () => {
		const row = status
			?.getSnapshot()
			.terminals.find((one) => one.terminalId === terminalId);
		return row?.title ?? agentTabName(agent, "chat");
	});
}

/** Whether the chat is wide enough to put the side conversation beside it. */
function useWide(element: React.RefObject<HTMLElement | null>): boolean {
	const [wide, setWide] = useState(true);
	useLayoutEffect(() => {
		const box = element.current;
		if (!box || typeof ResizeObserver === "undefined") return;
		const observer = new ResizeObserver(([entry]) => {
			if (entry) setWide(entry.contentRect.width >= SIDE_BESIDE_PX);
		});
		observer.observe(box);
		return () => observer.disconnect();
	}, [element]);
	return wide;
}

/** Ways into a new chat; a click puts one in the message box to edit, never sends it. */
const STARTERS = [
	"Explain how this project is organised",
	"Find a bug and explain it before fixing it",
	"Write tests for the main file",
] as const;

/** The chat with its images' viewer around it, so a reply or a tool can open one. */
export function ChatView(props: ChatViewProps) {
	return (
		<ImageViewerProvider workspaceId={props.workspaceId} projectId={props.projectId}>
			<ChatViewBody {...props} />
		</ImageViewerProvider>
	);
}

/**
 * The work area's own open-file action, given to the chat so a changed file
 * opens where the file tree would open it: its diff in a Git repository, the
 * file otherwise. Null outside a work area.
 */
function useFileOpener(workspaceId: string, projectId: string): FileOpener | null {
	const layout = useContext(LayoutStoreContext);
	const git = useGitStatus(workspaceId, projectId);
	const projects = useProjects(workspaceId, "active");
	const slug = projects.data?.find((project) => project.id === projectId)?.slug;
	const repo = git.data?.repo === true;
	return useMemo(
		() =>
			layout === null
				? null
				: {
						slug,
						open: (path: string) =>
							layout.getState().openFile(path, repo ? { diff: true } : undefined),
					},
		[layout, slug, repo],
	);
}

/**
 * The cards waiting for an answer, docked below the conversation: the front
 * card, or the handoff note under review when no card waits.
 */
function CardDock({
	store,
	state,
	takeFocus,
	takeReviewFocus,
	onFocus,
}: {
	store: ChatStore;
	state: ViewState;
	takeFocus: () => boolean;
	takeReviewFocus: () => boolean;
	onFocus: () => void;
}) {
	const card = state.cards[0];
	const review = state.handoffReview;
	const waiting = state.cards.length - 1;
	if (!card && !review) return null;
	// A snapshot brings each open card again, with fresh state, so an answer lost
	// in a dropped connection can be given again.
	const cardKey = `${card?.id ?? review?.id}:${state.snapshotAt}`;
	return (
		// biome-ignore lint/a11y/noStaticElementInteractions: only notes where focus was; the cards hold the controls
		<div className="pk-chat-cards" data-testid="chat-cards" onFocus={onFocus}>
			{card?.type === "question" ? (
				<QuestionCard
					key={cardKey}
					card={card}
					takeFocus={takeFocus}
					waiting={waiting}
					onAnswer={(answers, notes) =>
						store.getState().answerQuestion(card.id, answers, notes)
					}
				/>
			) : card ? (
				<PermissionCard
					key={cardKey}
					card={card}
					takeFocus={takeFocus}
					waiting={waiting}
					onAnswer={(optionId, extras) =>
						store.getState().answerPermission(card.id, optionId, extras)
					}
				/>
			) : review ? (
				<HandoffReviewCard
					key={cardKey}
					review={review}
					takeFocus={takeReviewFocus}
					onContinue={() => store.getState().continueHandoff(review.id)}
					onEdit={(markdown) => store.getState().editHandoff(review.id, markdown)}
					onCancel={() => store.getState().cancelHandoff(review.id)}
				/>
			) : null}
		</div>
	);
}

/**
 * What a fresh start's divider can do: open its note in the work area's
 * editor, and send a failed first message again (SPEC.md §10.8).
 */
function useFreshStartActions(store: ChatStore): FreshStartActions {
	const layout = useContext(LayoutStoreContext);
	return useMemo(
		() => ({
			openNote:
				layout === null ? null : (path: string) => layout.getState().openFile(path),
			resend: (id: string) => store.getState().resendHandoff(id),
			startFresh: (id: string) => store.getState().startFreshFromNote(id),
			copyPrompt: (id: string) => askNotePrompt(store, id),
		}),
		[layout, store],
	);
}

/**
 * Swap the other agent into this chat (SPEC.md §10.8). An empty chat is
 * replaced by a new chat of the other agent, through the same create and
 * close a New chat uses: with nothing said yet, nothing is lost. A chat with
 * history keeps its tab: the API swaps its agent in place, handing over the
 * conversation, and the chat reconnects to the new agent as soon as it
 * listens. Null outside a work area.
 */
function useAgentSwitch(
	workspaceId: string,
	projectId: string,
	terminalId: string,
	empty: boolean,
	expectRestart: () => void,
): ((agent: CodingAgent) => Promise<void>) | null {
	const layout = useContext(LayoutStoreContext);
	// The work area polls the list; this only creates, changes and closes.
	const terminals = useTerminals(workspaceId, projectId, false);
	// Read through a ref so the swap keeps its identity, and the composer is not drawn again, as the list changes.
	const terminalsNow = useRef(terminals);
	terminalsNow.current = terminals;
	return useMemo(() => {
		if (layout === null) return null;
		if (!empty) {
			return async (agent: CodingAgent) => {
				// The old host can go before the API answers.
				expectRestart();
				await sendJson(
					Terminal,
					`/workspaces/${workspaceId}/terminals/${terminalId}`,
					{ agent },
					"PATCH",
				);
				// The left pane and a reload follow the tab's new agent.
				terminalsNow.current.refetch();
			};
		}
		return async (agent: CodingAgent) => {
			// A failed create is the hook's toast; this chat stays, and says no more.
			const created = await terminalsNow.current
				.create({ kind: "chat", agent })
				.catch(() => Promise.reject(new AgentSwitchReported()));
			layout.getState().replaceLeaf(terminalId, created.id);
			layout.getState().setFocused(created.id);
			void terminalsNow.current
				.close(terminalId)
				.then(() => dropComposerDraft(workspaceId, terminalId))
				.catch(() => {});
			terminalsNow.current.refetch();
		};
	}, [layout, empty, workspaceId, terminalId, expectRestart]);
}

/**
 * Put the keyboard in the agent's own terminal, where the student signs in
 * (SPEC.md §10.2): its open tab if there is one, else a new tab. Null
 * outside a work area.
 */
function useAgentTerminal(
	workspaceId: string,
	projectId: string,
): ((agent: CodingAgent) => Promise<void>) | null {
	const layout = useContext(LayoutStoreContext);
	const terminals = useTerminals(workspaceId, projectId, false);
	if (layout === null) return null;
	return async (agent) => {
		const state = layout.getState();
		const shown = layoutTerminalIds(state.layout);
		const open = terminals.terminals.find(
			(terminal) =>
				terminal.kind === "terminal" &&
				terminal.agent === agent &&
				terminal.endedAt === null &&
				shown.includes(terminal.id),
		);
		const tab = open ? tabOfPane(state.layout, open.id) : null;
		if (open && tab) {
			state.setActive(tab);
			state.setFocused(open.id);
			return;
		}
		// A failed create is the hook's toast.
		const created = await terminals.create({ agent }).catch(() => null);
		if (!created) return;
		layout.getState().addTab(created.id);
		layout.getState().setFocused(created.id);
		terminals.refetch();
	};
}

function ChatViewBody({
	workspaceId,
	projectId,
	terminalId,
	visible,
	focused,
	onLeave,
}: ChatViewProps) {
	const { store, expectRestart } = useChatSession(workspaceId, projectId, terminalId);
	const state = useStore(store, useShallow(selectView));
	const { on: readingAloud, set: setReadAloud } = useReadAloud(workspaceId, projectId);
	// One object while the setting holds, so the composer is not drawn again for it.
	const readAloud = useMemo(
		() => ({ on: readingAloud, set: setReadAloud }),
		[readingAloud, setReadAloud],
	);
	const opener = useFileOpener(workspaceId, projectId);
	const files = useChatFiles(workspaceId, projectId, opener?.slug);
	const freshStart = useFreshStartActions(store);
	const empty = useStore(store, isEmptyChat);
	const switchAgent = useAgentSwitch(
		workspaceId,
		projectId,
		terminalId,
		empty,
		expectRestart,
	);
	const openAgentTerminal = useAgentTerminal(workspaceId, projectId);
	const program = CODING_AGENT_NAME[agentOf(state)];
	useReadNewReplies(store, readAloud.on, visible);
	useStopWhenLeaving(store, visible);
	const root = useRef<HTMLDivElement | null>(null);
	const composer = useRef<ComposerHandle | null>(null);
	const log = useRef<HTMLDivElement | null>(null);
	const content = useRef<HTMLDivElement | null>(null);
	const cardsHadFocus = useRef(false);
	const ids = useId();
	const follow = useFollowEnd(log, content, visible);
	// A subagent picked in the project list opens at its tool row (SPEC.md §8.2).
	useToolReveal(terminalId, log, visible, state.items);
	const [subagent, setSubagent] = useState<SubagentTarget | null>(null);
	/** Where the keyboard goes back to when the subagent view closes. */
	const beforeSubagent = useRef<{
		element: HTMLElement | null;
		toolUseId: string;
	} | null>(null);
	// Read through a ref so the opener keeps its identity as items arrive.
	const items = useRef(state.items);
	items.current = state.items;
	const showSubagent = useCallback(
		(target: SubagentTarget, element: HTMLElement | null) => {
			beforeSubagent.current = { element, toolUseId: target.toolUseId };
			// A Codex child is titled by its starting row however it is opened.
			setSubagent({
				...target,
				title: requestedTitle(items.current, target.toolUseId, target.title),
			});
		},
		[],
	);
	// From an Agent card, the keyboard goes back to the button that opened it.
	const openSubagent = useCallback(
		(target: SubagentTarget) => {
			const active = document.activeElement;
			showSubagent(target, active instanceof HTMLElement ? active : null);
		},
		[showSubagent],
	);
	// From the project list, it opens once this chat is on screen, and the
	// keyboard goes back to the Agent card's row, as the row's link promises.
	const requested = useSubagentRequest(terminalId);
	// The chat's own row closes the view; the keyboard stays on the row, as
	// that row's link leaves it.
	useEffect(() => {
		if (requested === undefined || !visible) return;
		takeSubagentRequest(terminalId);
		if (requested) {
			showSubagent(requested, null);
		} else {
			beforeSubagent.current = null;
			setSubagent(null);
		}
	}, [requested, visible, terminalId, showSubagent]);
	// biome-ignore lint/correctness/useExhaustiveDependencies: runs as the view closes
	useLayoutEffect(() => {
		const before = beforeSubagent.current;
		if (subagent || !before) return;
		beforeSubagent.current = null;
		const card = log.current?.querySelector<HTMLElement>(
			`details[data-testid="chat-tool-${CSS.escape(before.toolUseId)}"] > summary`,
		);
		const back = before.element?.isConnected ? before.element : card;
		if (back) back.focus({ preventScroll: true });
		else focusComposer();
	}, [subagent]);
	const card = state.cards[0];
	const review = state.handoffReview;
	// A permission card's id is the id of the tool call it asks about.
	const asking = useMemo(
		() =>
			new Set(
				state.cards.flatMap((one) => (one.type === "permission" ? [one.id] : [])),
			),
		[state.cards],
	);

	const chatName = useChatName(terminalId, agentOf(state));
	const wide = useWide(root);
	const side = useRef<SidePanelHandle | null>(null);
	/** Times the student opened the side pane, so its box takes the keyboard; a replay on reload does not. */
	const [sideAsked, setSideAsked] = useState(0);
	const sideFocused = useRef(0);
	useLayoutEffect(() => {
		if (!state.sideOpen || sideAsked === sideFocused.current) return;
		sideFocused.current = sideAsked;
		side.current?.focus();
	}, [state.sideOpen, sideAsked]);

	/** `/btw` from the composer: open the side pane, asking its question if there is one. */
	const openSide = useCallback(
		(question: string): string | null => {
			const now = store.getState();
			if (question.length > MAX_CHAT_SIDE_TEXT_CHARS)
				return sideTooLong(question.length);
			if (question !== "" && sideBusy(now)) return SIDE_BUSY;
			if (question !== "" && !now.askSide(question)) return SIDE_NOT_SENT;
			if (!now.openSide()) return SIDE_NOT_SENT;
			setSideAsked((times) => times + 1);
			return null;
		},
		[store],
	);

	function closeSide() {
		store.getState().endSide();
		focusComposer();
	}

	// Opening a chat from the launcher puts the keyboard in its message box.
	// biome-ignore lint/correctness/useExhaustiveDependencies: only as the chat first appears
	useEffect(() => {
		if (focused) focusComposer();
	}, []);

	// Where ResizeObserver is missing, new content still keeps the end in view;
	// a student reading back is told it came instead.
	// biome-ignore lint/correctness/useExhaustiveDependencies: runs whenever the conversation changes
	useLayoutEffect(() => {
		follow.arrived();
	}, [state.items]);

	// So does a turn's working line, and a card docking below the log, which makes it shorter.
	// biome-ignore lint/correctness/useExhaustiveDependencies: runs whenever the turn or the dock changes
	useLayoutEffect(() => {
		const box = log.current;
		if (box && !follow.away) box.scrollTop = box.scrollHeight;
	}, [state.currentTurnId, card?.id]);

	// A card answered here or in another browser takes the focus with it; put it somewhere useful.
	// biome-ignore lint/correctness/useExhaustiveDependencies: runs when the front card changes
	useLayoutEffect(() => {
		if (!cardsHadFocus.current) return;
		cardsHadFocus.current = false;
		// Focus that moved on by itself stays where it went.
		const active = document.activeElement;
		if (active !== null && active !== document.body) return;
		const control = root.current?.querySelector<HTMLElement>(
			".pk-chat-cards input, .pk-chat-cards button",
		);
		if (control) control.focus({ preventScroll: true });
		else focusComposer();
	}, [card?.id, review?.id]);

	/** A new card takes the keyboard only when nothing holds it; the announcement covers the rest. */
	function takeFocus(): boolean {
		if (!visible) return false;
		const active = document.activeElement;
		return active === null || active === document.body;
	}

	/** The note the student asked for takes the keyboard unless focus is outside this chat. */
	function takeReviewFocus(): boolean {
		if (!visible) return false;
		const active = document.activeElement;
		return (
			active === null || active === document.body || !!root.current?.contains(active)
		);
	}

	function focusComposer() {
		composer.current?.focus();
	}

	function jumpToLatest() {
		follow.toEnd();
		// The button goes away with its own click, so the keyboard needs a new home.
		focusComposer();
	}

	const notice = CONNECTION_TEXT[state.connection];

	return (
		// The conversation's byline, cards and notes name this chat's agent.
		<ChatAgentContext.Provider value={state.settings?.agent ?? "claude"}>
			<ChatFilesProvider value={files}>
				{/* biome-ignore lint/a11y/noStaticElementInteractions: one shortcut for the whole chat, as a terminal has */}
				<div
					ref={root}
					className="pk-chat"
					data-testid={`chat-view-${terminalId}`}
					onKeyDown={(event) => {
						// Escape stops the speech, unless a menu or dialog is open and it is theirs.
						if (event.key === "Escape" && speakingId() !== null && !overlayOpen()) {
							stopReading();
						}
						if (!isLeaveShortcut(event.nativeEvent)) return;
						event.preventDefault();
						onLeave();
					}}
				>
					<Group
						className={`pk-split pk-chat-split${wide ? "" : " is-stacked"}`}
						orientation={wide ? "horizontal" : "vertical"}
					>
						<Panel id={`chat-${terminalId}`} className="pk-split-panel" minSize="30%">
							<div className="pk-chat-body">
								<div className="pk-chat-main" data-subagent={subagent ? "" : undefined}>
									<div
										ref={log}
										className="pk-chat-scroll"
										data-testid="chat-scroll"
										onScroll={follow.onScroll}
										// The subagent card floats over the log; the keyboard stays out from behind it.
										inert={subagent !== null}
									>
										<div ref={content} className="pk-chat-column">
											{!state.loaded ? (
												<div className="pk-chat-loading" data-testid="chat-loading">
													<span className="sr-only">Loading the conversation…</span>
													<Skeleton lines={3} width="60%" />
												</div>
											) : state.items.length === 0 && state.currentTurnId === null ? (
												<div className="pk-chat-empty" data-testid="chat-empty">
													<p className="pk-chat-empty-title">No messages yet</p>
													<p className="pk-chat-muted">
														Ask {program} about this project below, or start from one of
														these. The conversation is kept in your workspace, not by
														Portikus.
													</p>
													<ul className="pk-chat-starters">
														{STARTERS.map((starter) => (
															<li key={starter}>
																<button
																	type="button"
																	className="pk-chat-starter pk-focus-ring"
																	onClick={() => composer.current?.fill(starter)}
																>
																	{starter}
																</button>
															</li>
														))}
													</ul>
												</div>
											) : (
												<SubagentOpenerContext.Provider value={openSubagent}>
													<FreshStartContext.Provider value={freshStart}>
														<MessageList
															items={state.items}
															turns={state.turns}
															currentTurnId={state.currentTurnId}
															truncated={state.truncated}
															asking={asking}
															opener={opener}
														/>
													</FreshStartContext.Provider>
												</SubagentOpenerContext.Provider>
											)}
										</div>
									</div>
									{subagent ? (
										<SubagentPanel
											chat={store}
											target={subagent}
											opener={opener}
											onClose={() => setSubagent(null)}
										/>
									) : null}
									{follow.away && !subagent ? (
										<div className="pk-chat-jump">
											<IconButton
												icon="chevron-down"
												label="Jump to latest"
												variant="secondary"
												className="pk-chat-jump-button"
												data-testid="chat-jump"
												data-fresh={follow.fresh || undefined}
												aria-describedby={follow.fresh ? `${ids}-fresh` : undefined}
												onClick={jumpToLatest}
											/>
											{follow.fresh ? (
												<>
													<span className="pk-chat-jump-dot" aria-hidden={true} />
													<span id={`${ids}-fresh`} className="sr-only">
														Something new arrived below
													</span>
												</>
											) : null}
										</div>
									) : null}
								</div>
								<p
									className="pk-chat-notice"
									role="status"
									aria-live="polite"
									data-testid="chat-connection"
								>
									{notice}
								</p>
								<CardDock
									store={store}
									state={state}
									takeFocus={takeFocus}
									takeReviewFocus={takeReviewFocus}
									onFocus={() => {
										cardsHadFocus.current = true;
									}}
								/>
								<SessionRules store={store} />
								<div className="pk-chat-composer">
									{state.signIn === "signedOut" && state.settings ? (
										<SignInBanner
											store={store}
											agent={state.settings.agent}
											onOpenTerminal={
												openAgentTerminal
													? () => {
															const agent = state.settings?.agent;
															if (agent) void openAgentTerminal(agent);
														}
													: undefined
											}
										/>
									) : null}
									<Composer
										store={store}
										readAloud={readAloud}
										workspaceId={workspaceId}
										projectId={projectId}
										terminalId={terminalId}
										onSwitchAgent={switchAgent ?? undefined}
										onSide={openSide}
										handle={composer}
									/>
								</div>
							</div>
						</Panel>
						{state.sideOpen ? (
							<>
								<PaneHandle
									orientation={wide ? "vertical" : "horizontal"}
									label="Resize the side conversation"
								/>
								<Panel
									id={`side-${terminalId}`}
									className="pk-split-panel"
									defaultSize="40%"
									minSize="20%"
								>
									<SidePanel
										store={store}
										chatName={chatName}
										opener={opener}
										handle={side}
										onClose={closeSide}
									/>
								</Panel>
							</>
						) : null}
					</Group>
					<p className="sr-only" aria-live="polite" data-testid="chat-announcer">
						{announcement(state)}
					</p>
				</div>
			</ChatFilesProvider>
		</ChatAgentContext.Provider>
	);
}
