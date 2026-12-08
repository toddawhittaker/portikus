/** How long a tab is given to draw the section: its data may still be loading. */
const WAIT_MS = 4000;

/** How long after landing a section that is drawn again takes focus back. */
const SETTLE_MS = 2000;

const HEADING = "[data-admin-heading]";

/** Moves focus to the element, which need not be focusable by itself. */
function land(element: HTMLElement): void {
	if (!element.matches("a[href], button, input, select, textarea, [tabindex]")) {
		element.tabIndex = -1;
	}
	element.focus();
	element.scrollIntoView({ block: "start" });
}

/**
 * Put focus on the section `id` names, or on the tab's own heading when `id`
 * is null, and scroll it into view. The tab may have just opened and still be
 * loading, so it looks again on each frame until the section is drawn or
 * WAIT_MS has passed, when a section that is not drawn on this site lands on
 * the tab's heading instead. A section that is drawn first as a placeholder and then
 * again with its data loses focus when the placeholder goes; for SETTLE_MS
 * after landing, focus left on nothing goes to the section again, while focus
 * a person has moved elsewhere is left alone. `opening` says the tab is not
 * the one shown now, so the heading on the page at this moment is the old
 * tab's and does not count. Returns a function that stops the search.
 */
export function jumpToSection(id: string | null, opening: boolean): () => void {
	const started = performance.now();
	const old = opening ? document.querySelector(HEADING) : null;
	let landed: number | null = null;
	let frame = 0;
	const find = () =>
		id === null
			? document.querySelector<HTMLElement>(HEADING)
			: document.getElementById(id);
	const look = () => {
		const now = performance.now();
		const target = find();
		if (landed === null) {
			if (target && target !== old) {
				land(target);
				landed = now;
			} else if (now - started >= WAIT_MS) {
				// The section is not drawn in this state of the site: the tab itself will do.
				const heading = document.querySelector<HTMLElement>(HEADING);
				if (id !== null && heading && heading !== old) land(heading);
				return;
			}
		} else {
			if (now - landed >= SETTLE_MS) return;
			const focus = document.activeElement;
			// Focus is on nothing: the section went when its data came, and a new one is here.
			if (target && (focus === null || focus === document.body)) land(target);
			else if (focus !== target) return;
		}
		frame = requestAnimationFrame(look);
	};
	look();
	return () => cancelAnimationFrame(frame);
}
