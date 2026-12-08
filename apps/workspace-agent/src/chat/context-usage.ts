/**
 * How full a chat's context is and when its prompt cache goes cold
 * (SPEC.md §10.8), worked out from the usage figures on Claude's
 * main-thread assistant messages.
 */

export interface ContextFigures {
	usedTokens: number;
	windowTokens: number | null;
	cache: { at: number; ttlSeconds: 300 | 1800 | 3600 } | null;
	/** The model id the agent reported on its last request; absent until one has. */
	model?: string;
}

/** The parts of an Anthropic Messages API `usage` object read here. */
interface RequestUsage {
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
	cacheWrite1h: number;
}

function count(value: unknown): number {
	return typeof value === "number" && Number.isFinite(value) && value > 0
		? Math.floor(value)
		: 0;
}

/**
 * The usage of a main-thread assistant message, or null for a subagent's
 * message, a message without usage, or a synthetic one that sent nothing.
 */
export function mainThreadUsage(message: {
	type: string;
	parent_tool_use_id?: string | null;
	message?: unknown;
}): RequestUsage | null {
	if (message.type !== "assistant" || message.parent_tool_use_id) return null;
	const body = message.message as { usage?: Record<string, unknown> } | undefined;
	const usage = body?.usage;
	if (!usage || typeof usage !== "object") return null;
	const creation = usage.cache_creation as Record<string, unknown> | null | undefined;
	const figures: RequestUsage = {
		input: count(usage.input_tokens),
		output: count(usage.output_tokens),
		cacheRead: count(usage.cache_read_input_tokens),
		cacheWrite: count(usage.cache_creation_input_tokens),
		cacheWrite1h: count(creation?.ephemeral_1h_input_tokens),
	};
	if (figures.input + figures.cacheRead + figures.cacheWrite === 0) return null;
	return figures;
}

/**
 * The figures after one main-thread request made at `at`. The context in
 * use for the next request is everything this one sent plus what it wrote
 * back. Reading a cache entry refreshes its lifetime, so any request that
 * read or wrote the cache restarts the clock. A request that only read
 * keeps the lifetime the entry was written with, when that is known.
 */
export function afterRequest(
	previous: ContextFigures | null,
	usage: RequestUsage,
	at: number | null,
	windowTokens: number | null,
	model?: string,
): ContextFigures {
	return {
		usedTokens: usage.input + usage.cacheRead + usage.cacheWrite + usage.output,
		windowTokens,
		cache: nextCache(previous?.cache ?? null, usage, at),
		...(model ? { model } : {}),
	};
}

function nextCache(
	previous: ContextFigures["cache"],
	usage: RequestUsage,
	at: number | null,
): ContextFigures["cache"] {
	if (usage.cacheRead === 0 && usage.cacheWrite === 0) return previous;
	if (at === null) return null;
	if (usage.cacheWrite1h > 0) return { at, ttlSeconds: 3600 };
	if (usage.cacheWrite > 0) return { at, ttlSeconds: 300 };
	return { at, ttlSeconds: previous?.ttlSeconds ?? 300 };
}

/**
 * The figures from a transcript, for an attach before this host has seen
 * a request. The transcript carries no times, so the cache is unknown.
 */
export function fromTranscript(
	messages: readonly {
		type: string;
		parent_tool_use_id?: string | null;
		message?: unknown;
	}[],
	windowTokens: number | null,
): ContextFigures | null {
	for (let index = messages.length - 1; index >= 0; index -= 1) {
		const message = messages[index];
		const usage = message ? mainThreadUsage(message) : null;
		if (usage) {
			const model = (message?.message as { model?: unknown } | undefined)?.model;
			return afterRequest(
				null,
				usage,
				null,
				windowTokens,
				typeof model === "string" ? model : undefined,
			);
		}
	}
	return null;
}

/** The context window from a result's `modelUsage`, for the model named or the only one. */
export function windowFromModelUsage(
	modelUsage: Record<string, { contextWindow?: number }> | undefined,
	model: string | null,
): number | null {
	if (!modelUsage) return null;
	const entries = Object.entries(modelUsage);
	const entry =
		(model ? modelUsage[model] : undefined) ??
		(entries.length === 1 ? entries[0]?.[1] : undefined);
	const window = count(entry?.contextWindow);
	return window > 0 ? window : null;
}

/**
 * One chat's context figures as requests come in. The SDK sends one
 * assistant message per content block of a response, each with the same
 * usage, so a response is counted once, by its message id.
 */
export class ContextTracker {
	/** How full the context is and when the cache goes cold; null until known. */
	figures: ContextFigures | null = null;
	/** The model's context window, once the SDK has reported it. */
	windowTokens: number | null = null;
	/** The model of the last main-thread request, to read its window. */
	lastModel: string | null = null;
	private counted: string | undefined;

	/** Start from figures an earlier host saved, so a resumed chat shows them before any request. */
	seed(saved: ContextFigures): void {
		this.figures = saved;
		this.windowTokens = saved.windowTokens;
		this.lastModel = saved.model ?? null;
	}

	/** The new figures after this message, or null when nothing changed. */
	request(
		message: Parameters<typeof mainThreadUsage>[0] & {
			message?: { id?: string; model?: string };
		},
		at: number,
	): ContextFigures | null {
		const usage = mainThreadUsage(message);
		if (!usage) return null;
		const id = message.message?.id;
		if (id && id === this.counted) return null;
		this.counted = id;
		this.lastModel = message.message?.model || this.lastModel;
		return this.set(
			afterRequest(
				this.figures,
				usage,
				at,
				this.windowTokens,
				this.lastModel ?? undefined,
			),
		);
	}

	/**
	 * The figures to show: the last request's, or, before any request, an
	 * empty context in the window once that is known.
	 */
	current(): ContextFigures | null {
		if (this.figures) return this.figures;
		return this.windowTokens === null
			? null
			: { usedTokens: 0, windowTokens: this.windowTokens, cache: null };
	}

	/** The new figures with this window, or null when nothing changed. */
	window(window: number): ContextFigures | null {
		const before = JSON.stringify(this.current());
		this.windowTokens = window;
		if (this.figures) this.figures = { ...this.figures, windowTokens: window };
		const next = this.current();
		return JSON.stringify(next) === before ? null : next;
	}

	private set(next: ContextFigures): ContextFigures | null {
		if (JSON.stringify(next) === JSON.stringify(this.figures)) return null;
		this.figures = next;
		return next;
	}
}
