import { ADMIN_TAB_LABEL } from "../tabs.js";
import type { AdminIndexEntry } from "./adminIndex.js";

/** The most results the list shows; more would be a page to scroll, not a shortcut. */
export const MAX_RESULTS = 8;

/**
 * Lower case, accents dropped, anything that is not a letter or digit turned
 * into one space: "Pré-change   DB?" and "pre change db" compare equal.
 */
export function fold(text: string): string {
	return text
		.normalize("NFD")
		.replace(/\p{M}/gu, "")
		.toLowerCase()
		.replace(/[^\p{L}\p{N}]+/gu, " ")
		.trim();
}

/**
 * How well one typed word fits a folded phrase: 0 is the best. A word at the
 * start of a phrase beats a word that starts a later word, which beats one
 * found inside a word. A single character only matches where a word starts,
 * or every entry would match.
 */
function fit(token: string, phrase: string): number | null {
	if (phrase === token) return 0;
	if (phrase.startsWith(token)) return 1;
	if (phrase.includes(` ${token}`)) return 2;
	if (token.length >= 2 && phrase.includes(token)) return 3;
	return null;
}

/** Where a typed word was found; the lower, the better the result ranks. */
const IN_LABEL = 0;
const IN_KEYWORD = 4;
const IN_TAB = 8;

function bestFit(
	token: string,
	label: string,
	keywords: readonly string[],
	tab: string,
): number | null {
	let best: number | null = null;
	const consider = (phrase: string, base: number) => {
		const found = fit(token, phrase);
		if (found !== null && (best === null || base + found < best)) best = base + found;
	};
	consider(label, IN_LABEL);
	for (const keyword of keywords) consider(keyword, IN_KEYWORD);
	consider(tab, IN_TAB);
	return best;
}

/**
 * The entries every typed word fits, best first (SPEC.md section 20.1): by
 * how well the worst-fitting word fits, then by the words' total, then in
 * the index's own order, so a tab comes before the sections inside it. An
 * empty query matches nothing.
 */
export function matchAdmin(
	query: string,
	entries: readonly AdminIndexEntry[],
): AdminIndexEntry[] {
	const tokens = fold(query).split(" ").filter(Boolean);
	if (tokens.length === 0) return [];
	const ranked: { entry: AdminIndexEntry; worst: number; total: number; at: number }[] =
		[];
	entries.forEach((entry, at) => {
		const label = fold(entry.label);
		const keywords = entry.keywords.map(fold);
		const tab = fold(ADMIN_TAB_LABEL[entry.tab]);
		let worst = 0;
		let total = 0;
		for (const token of tokens) {
			const found = bestFit(token, label, keywords, tab);
			if (found === null) return;
			worst = Math.max(worst, found);
			total += found;
		}
		ranked.push({ entry, worst, total, at });
	});
	ranked.sort((a, b) => a.worst - b.worst || a.total - b.total || a.at - b.at);
	return ranked.slice(0, MAX_RESULTS).map((one) => one.entry);
}
