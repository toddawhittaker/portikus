import type { ChatGrowthCounts } from "@portikus/contracts";

/**
 * The fresh-chat growth counts, kept as the workspace agent's chat core keeps
 * them and sent with every context event (SPEC.md §10.8).
 */
export interface FakeGrowth {
	counts: ChatGrowthCounts;
	/** The last used-token figure, to see a compaction. */
	lastUsedTokens: number;
}

export function noGrowth(): FakeGrowth {
	return {
		counts: {
			startTokens: 0,
			messages: 0,
			requests: 0,
			firstMessageTokens: 0,
			firstMessageRequests: 0,
			doneMessages: 0,
			doneTokens: 0,
			doneRequests: 0,
		},
		lastUsedTokens: 0,
	};
}

/** A request's context figure arrived; a drop of more than half starts the counts over. */
export function countRequest(growth: FakeGrowth, usedTokens: number): void {
	if (usedTokens <= 0) return;
	const compacted = usedTokens < growth.lastUsedTokens / 2;
	growth.lastUsedTokens = usedTokens;
	if (compacted) {
		growth.counts = { ...noGrowth().counts, startTokens: usedTokens };
		return;
	}
	if (growth.counts.startTokens === 0) growth.counts.startTokens = usedTokens;
	growth.counts.requests += 1;
}

/** A test's counts replace the fake's, as a restarted host takes up its saved ones. */
export function takeCounts(
	growth: FakeGrowth,
	counts: ChatGrowthCounts,
	used: number,
): void {
	growth.counts = { ...noGrowth().counts, ...counts };
	if (used > 0) growth.lastUsedTokens = used;
}

/** A turn ended, so every message sent is done; the first one's end is its warm-up. */
export function countTurnEnd(growth: FakeGrowth): boolean {
	const counts = growth.counts;
	if (counts.messages === 0 || growth.lastUsedTokens === 0) return false;
	if (counts.messages === 1 && counts.firstMessageTokens === 0) {
		counts.firstMessageTokens = growth.lastUsedTokens;
		counts.firstMessageRequests = counts.requests;
	}
	counts.doneMessages = counts.messages;
	counts.doneTokens = growth.lastUsedTokens;
	counts.doneRequests = counts.requests;
	return true;
}
