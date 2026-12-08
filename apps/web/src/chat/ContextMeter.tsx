/**
 * What this chat tab has used up, on the line under its pickers (SPEC.md §10.8): how full
 * the agent's context is, always, as "34.2k / 1M" with a bar, and the time until the prompt
 * cache goes cold, while the host reports one (Claude does; Codex gives no cache timing,
 * so a Codex chat shows the tokens alone). Both come from the
 * `context` event, so each chat tab shows its own conversation. The look steps
 * up as the window fills, at 25, 50 and 75%, and turns to the error look from 90%.
 *
 * A third item estimates how many more messages are worth sending before a
 * fresh chat would use less of the student's plan (restartEstimate.ts), counting
 * a cold cache's re-write when the cache has expired. Once
 * it would, a button beside it starts fresh with a handoff note, as
 * `/handoff` does.
 *
 * The ticking digits are hidden from assistive technology; a stable sentence
 * carries the same meaning, and the row's status region announces crossing
 * 75 and 90% once each, the steps worth acting on (SPEC.md §25.8).
 */
import { Button, Icon, Meter } from "@portikus/ui";
import { useEffect, useRef, useState } from "react";
import { useStore } from "zustand";
import { stopTime } from "../shell/useCountdown.js";
import { selectCacheColdAt, useCacheCold } from "./cacheCold.js";
import type { ChatState, ChatStore } from "./chatStore.js";
import {
	estimateRestart,
	loadPriceTable,
	priceRatios,
	pricingModel,
} from "./restartEstimate.js";

/** The looks the meter steps through, from this share of the window up. */
const STEPS = [
	{ from: 90, level: "full" },
	{ from: 75, level: "warning" },
	{ from: 50, level: "half" },
	{ from: 25, level: "rising" },
	{ from: 0, level: "low" },
] as const;
/** The nearly-full look: the Meter adds the alert icon and the words from here, and so does the announcement. */
const WARN_AT_PERCENT = STEPS.find((step) => step.level === "warning")?.from ?? 75;
/** What a cold cache means for the next message, said plainly (SPEC.md §10.8). */
const COLD_COST = "your next message re-reads the whole chat once";
export const CACHE_GONE_COLD = `The cache has gone cold: ${COLD_COST}.`;
/** The cache timer turns to a warning for this long before it goes cold. */
const SOON_SECONDS = 60;

export const COMPACT_HINT = "Run /compact to free up space.";

/** The look for this share of the window in use. */
export function contextLevel(percent: number): (typeof STEPS)[number]["level"] {
	return STEPS.find((step) => percent >= step.from)?.level ?? "low";
}

/** The announced step a share first reached (75 or 90); null below them. */
function stepReached(percent: number): number | null {
	const step = STEPS.find((one) => percent >= one.from && one.from >= WARN_AT_PERCENT);
	return step ? step.from : null;
}

/**
 * Tokens in short form: "640", "8.4k", "34.2k", "182k", "1M". One decimal
 * place below 100k, none from there, so exact counts are not shown.
 */
export function formatTokens(tokens: number): string {
	const count = Math.max(0, Math.round(tokens));
	if (count < 1000) return String(count);
	if (count < 99_950) return `${(Math.round(count / 100) / 10).toFixed(1)}k`;
	if (count < 999_500) return `${Math.round(count / 1000)}k`;
	const millions = Math.round(count / 100_000) / 10;
	return `${Number.isInteger(millions) ? millions : millions.toFixed(1)}M`;
}

/** The same figure for a screen reader, which reads "34.2k" badly: "34 thousand". */
export function spokenTokens(tokens: number): string {
	const count = Math.max(0, Math.round(tokens));
	if (count < 1000) return String(count);
	if (count < 999_500) return `${Math.round(count / 1000)} thousand`;
	const millions = Math.round(count / 100_000) / 10;
	return `${Number.isInteger(millions) ? millions : millions.toFixed(1)} million`;
}

/** Whole percent of the window in use, never past 100. */
export function contextPercent(usedTokens: number, windowTokens: number): number {
	return Math.min(100, Math.round((usedTokens / windowTokens) * 100));
}

/** Seconds as m:ss; a one-hour cache starts at 60:00. */
export function formatClock(seconds: number): string {
	const total = Math.max(0, seconds);
	return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, "0")}`;
}

/** The browser clock, ticking each second until `until` (epoch milliseconds), then still. */
function useNow(until: number): number {
	const [now, setNow] = useState(() => Date.now());
	useEffect(() => {
		setNow(Date.now());
		if (Date.now() >= until) return;
		const timer = setInterval(() => {
			const next = Date.now();
			setNow(next);
			if (next >= until) clearInterval(timer);
		}, 1000);
		return () => clearInterval(timer);
	}, [until]);
	return now;
}

function useAnnounceSteps(percent: number, onAnnounce: (text: string) => void) {
	// The first figure seen is a starting point, not news, so it is never announced.
	const before = useRef(percent);
	useEffect(() => {
		const reached = stepReached(percent);
		if (reached !== null && reached > (stepReached(before.current) ?? 0)) {
			onAnnounce(`Context is now ${percent}% full. ${COMPACT_HINT}`);
		}
		before.current = percent;
	}, [percent, onAnnounce]);
}

function ContextUse({
	usedTokens,
	windowTokens,
	onAnnounce,
}: {
	usedTokens: number;
	windowTokens: number;
	onAnnounce: (text: string) => void;
}) {
	const percent = contextPercent(usedTokens, windowTokens);
	useAnnounceSteps(percent, onAnnounce);
	const level = contextLevel(percent);
	const alarm = level === "warning" || level === "full";
	return (
		<span
			className="pk-ctx pk-ctx-meter"
			data-level={level}
			title={COMPACT_HINT}
			data-testid="composer-context"
		>
			{/* The meter is named Context too, so the visible word is not read twice. */}
			<span className="pk-meter-label" aria-hidden={true}>
				Context
			</span>{" "}
			<Meter
				label="Context"
				value={percent}
				max={100}
				level={alarm ? level : undefined}
				// The Meter warns strictly past `high`, so this warns from the top step itself.
				high={WARN_AT_PERCENT - 1}
				valueText={`about ${spokenTokens(usedTokens)} of ${spokenTokens(windowTokens)} tokens`}
				shortText={`${formatTokens(usedTokens)} / ${formatTokens(windowTokens)}`}
				className="pk-meter-line--slim"
			/>
			<span className="sr-only">. {COMPACT_HINT}</span>
		</span>
	);
}

/** The used count alone, when the agent has not yet said how large the window is. */
function ContextCount({ usedTokens }: { usedTokens: number }) {
	return (
		<span
			className="pk-ctx pk-ctx-meter"
			data-level="unknown"
			title={COMPACT_HINT}
			data-testid="composer-context"
		>
			<span className="pk-meter-label" aria-hidden={true}>
				Context
			</span>{" "}
			<span aria-hidden={true}>{formatTokens(usedTokens)} tokens</span>
			<span className="sr-only">
				Context: about {spokenTokens(usedTokens)} tokens. {COMPACT_HINT}
			</span>
		</span>
	);
}

function CacheClock({
	coldAt,
	onAnnounce,
}: {
	/** When the cache goes cold, on the browser clock. */
	coldAt: number;
	onAnnounce: (text: string) => void;
}) {
	const now = useNow(coldAt);
	const cold = now >= coldAt;
	const seconds = Math.ceil((coldAt - now) / 1000);
	const soon = !cold && seconds <= SOON_SECONDS;
	const when = stopTime(coldAt);

	// Told once as it goes cold, never when the tab opens already cold.
	const wasCold = useRef(cold);
	useEffect(() => {
		if (!wasCold.current && cold) {
			onAnnounce(
				`The prompt cache went cold at ${when}. Your next message takes longer and uses more of your limit.`,
			);
		}
		wasCold.current = cold;
	}, [cold, when, onAnnounce]);

	return (
		<span
			className={`pk-ctx${soon ? " is-warning" : ""}${cold ? " is-cold" : ""}`}
			data-state={cold ? "cold" : soon ? "soon" : "warm"}
			data-testid="composer-cache"
		>
			<span className="pk-ctx-sight" aria-hidden={true}>
				{soon ? <Icon name="alert" size="sm" /> : null}
				<span>
					{cold
						? `Cache cold: ${COLD_COST}`
						: soon
							? `Cache expires soon, ${formatClock(seconds)}`
							: `Cache expires in ${formatClock(seconds)}`}
				</span>
			</span>
			{/* Stable until the cache goes cold; the digits above are not read. */}
			<span className="sr-only">
				{cold
					? `Prompt cache: cold. ${CACHE_GONE_COLD}`
					: `Prompt cache: warm, goes cold at ${when}`}
			</span>
		</span>
	);
}

export const RESTART_EXPLAINED =
	"An estimate from API prices, assuming your plan's usage tracks them, based on how this chat has grown so far.";
export const RESTART_NOW = "A fresh chat would now save usage";
export const CACHE_EXPIRED = "The cache has expired.";
export const HANDOFF_BUTTON = "Start fresh with a handoff";

/** The visible words for this many messages left. */
export function restartText(messagesLeft: number): string {
	if (messagesLeft === 0) return RESTART_NOW;
	const noun = messagesLeft === 1 ? "message" : "messages";
	return `About ${messagesLeft} more ${noun} before a fresh chat saves usage`;
}

/** Messages left before a fresh chat saves usage; null until there is enough to say. */
function selectMessagesLeft(state: ChatState, cold: boolean): number | null {
	const { context, growth, settings, models } = state;
	if (!context || context.windowTokens === null || !settings) return null;
	// An older host sends no counts, so there is nothing to estimate from.
	if (!growth || growth.startTokens === 0) return null;
	const estimate = estimateRestart({
		usedTokens: context.usedTokens,
		windowTokens: context.windowTokens,
		firstUsedTokens: growth.startTokens,
		messagesSent: growth.messages,
		contextEvents: growth.requests,
		usedAfterFirstMessage: growth.firstMessageTokens || null,
		firstMessageEvents: growth.firstMessageRequests ?? 0,
		messagesDone: growth.doneMessages ?? 0,
		usedAtLastDone: growth.doneTokens ?? 0,
		eventsAtLastDone: growth.doneRequests ?? 0,
		cold,
		prices: priceRatios(
			settings.agent,
			pricingModel(context.model, settings.model, models),
			context.cache?.ttlSeconds ?? null,
		),
	});
	return estimate ? estimate.messagesLeft : null;
}

/** Mounted afresh for each conversation, so it announces at most once in one. */
function RestartHint({
	messagesLeft,
	cold,
	onAnnounce,
	onHandoff,
}: {
	messagesLeft: number;
	/** The cache has gone cold, so the next message here re-writes it. */
	cold: boolean;
	onAnnounce: (text: string) => void;
	onHandoff: () => void;
}) {
	const now = messagesLeft === 0;
	// A chat that opens already past the point is not news.
	const told = useRef(now);
	useEffect(() => {
		if (now && !told.current) {
			told.current = true;
			onAnnounce(`${RESTART_NOW}. ${RESTART_EXPLAINED}`);
		}
	}, [now, onAnnounce]);
	return (
		<>
			<span
				className={`pk-ctx pk-ctx-restart${now ? " is-warning" : ""}`}
				data-state={now ? "now" : "later"}
				title={cold ? `${RESTART_EXPLAINED} ${CACHE_EXPIRED}` : RESTART_EXPLAINED}
				data-testid="composer-restart"
			>
				<span className="pk-ctx-sight" aria-hidden={true}>
					{now ? <Icon name="alert" size="sm" /> : null}
					<span>{restartText(messagesLeft)}</span>
				</span>
				{/* The count changes with each message, so it is left out; the sentence is stable. */}
				<span className="sr-only">
					{now ? `${RESTART_NOW}. ` : "Fresh chat estimate. "}
					{RESTART_EXPLAINED}
					{cold ? ` ${CACHE_EXPIRED}` : null}
				</span>
			</span>
			{now ? (
				<Button
					size="sm"
					variant="secondary"
					data-testid="composer-handoff"
					onClick={onHandoff}
				>
					{HANDOFF_BUTTON}
				</Button>
			) : null}
		</>
	);
}

interface Props {
	store: ChatStore;
	/** A sentence for the composer's status region. */
	onAnnounce: (text: string) => void;
}

export function ContextMeter({ store, onAnnounce }: Props) {
	// Read the site's prices before the first estimate, and estimate again once they arrive.
	const [, setPricesRead] = useState(false);
	useEffect(() => {
		void loadPriceTable().then(() => setPricesRead(true));
	}, []);
	const context = useStore(store, (state) => state.context);
	const coldAt = useStore(store, selectCacheColdAt);
	const cold = useCacheCold(store);
	const messagesLeft = useStore(store, (state) => selectMessagesLeft(state, cold));
	// Always rendered, so its place is a line of the composer's bar only while it holds something.
	return (
		<div className="pk-ctx-row" data-testid="composer-meters">
			{context ? (
				<>
					{context.windowTokens === null ? (
						<ContextCount usedTokens={context.usedTokens} />
					) : (
						<ContextUse
							usedTokens={context.usedTokens}
							windowTokens={context.windowTokens}
							onAnnounce={onAnnounce}
						/>
					)}
					{context.cache && coldAt !== null ? (
						<CacheClock
							// A new cache write restarts the clock with its own state.
							key={context.cache.at}
							coldAt={coldAt}
							onAnnounce={onAnnounce}
						/>
					) : null}
					{messagesLeft === null ? null : (
						<RestartHint
							messagesLeft={messagesLeft}
							cold={cold}
							onAnnounce={onAnnounce}
							onHandoff={() => store.getState().startHandoff()}
						/>
					)}
				</>
			) : null}
		</div>
	);
}
