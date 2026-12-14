import { useEffect, useRef, useState } from "react";
import { type SortDirection, type SortState, sortText } from "./sort.js";

/** What a screen reader hears after a header is pressed, such as "Sorted by Workspace, descending". */
export function sortAnnouncement(label: string, direction: SortDirection): string {
	const text = sortText(label, direction);
	return text.charAt(0).toUpperCase() + text.slice(1);
}

/**
 * A table's sort and the words to announce when it changes (SPEC.md section
 * 25.8): `aria-sort` alone is not read out when it changes under focus. Every
 * press changes the sort, so the words always differ from the last ones and
 * a repeat press is still spoken.
 */
export function useAnnouncedSort<C extends string>(
	initial: SortState<C>,
	labels: Record<C, string>,
) {
	const [sort, setSortState] = useState(initial);
	const [announcement, setAnnouncement] = useState("");
	function setSort(next: SortState<C>) {
		setSortState(next);
		setAnnouncement(sortAnnouncement(labels[next.column], next.direction));
	}
	return { sort, setSort, announcement };
}

/** Row ids never hold this, so it joins them into one comparable string. */
const ID_SEPARATOR = "\u0000";

/** What the rows are called in the announcement, such as `{ one: "account", other: "accounts" }`. */
export interface RowNoun {
	one: string;
	other: string;
}

/**
 * The words for a table that refreshes on its own and gained rows (SPEC.md
 * section 25.8), such as "2 new accounts". `ids` is every row now shown, or
 * undefined while the table has no settled answer. The first answer for a
 * `scope` (the filters, sort and page in view) only sets the baseline, and a
 * refresh that adds none leaves the words as they were, so nothing is spoken.
 * New rows are only called out on the first page: on a later page a row
 * pushed over from the page before is not new to the table. Two refreshes in
 * a row that add the same count still change the text, with an invisible
 * trailing space, so each one is spoken.
 */
export function useNewRowsAnnouncement(
	ids: readonly (string | number)[] | undefined,
	scope: string,
	noun: RowNoun,
	onFirstPage: boolean,
): string {
	const key = ids?.join(ID_SEPARATOR);
	const seen = useRef<{ scope: string; ids: ReadonlySet<string> } | null>(null);
	const flip = useRef(false);
	const [text, setText] = useState("");
	useEffect(() => {
		if (key === undefined) return;
		const now = new Set(key === "" ? [] : key.split(ID_SEPARATOR));
		const before = seen.current;
		seen.current = { scope, ids: now };
		if (!onFirstPage || before?.scope !== scope) return;
		let added = 0;
		for (const id of now) if (!before.ids.has(id)) added += 1;
		if (added === 0) return;
		flip.current = !flip.current;
		const words = `${added} new ${added === 1 ? noun.one : noun.other}`;
		setText(flip.current ? words : `${words}\u00a0`);
	}, [key, scope, noun.one, noun.other, onFirstPage]);
	return text;
}

/** The polite region a table's sort and new rows are announced in; mounted with the tab so it never misses one. */
export function TableAnnouncement({ text, testId }: { text: string; testId: string }) {
	return (
		<span className="sr-only" role="status" aria-live="polite" data-testid={testId}>
			{text}
		</span>
	);
}
