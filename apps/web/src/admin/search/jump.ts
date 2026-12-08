/** How long a tab is given to draw the section: its data may still be loading. */
const WAIT_MS = 4000;

/** How long after landing a section that is drawn again takes focus back. */
const SETTLE_MS = 2000;

const HEADING = "[data-admin-heading]";

/**
 * Has a box on the page: the element is there and neither it nor a parent is
 * display:none, as the Users table's Network column is at a narrow width.
 * focus() on an element with no box does nothing. jsdom has no layout, so a
 * test says so by giving the element a `checkVisibility`.
 */
function drawn(element: HTMLElement): boolean {
	return element.checkVisibility?.() !== false;
}

/** Moves focus to the element, which need not be focusable by itself. */
function land(element: HTMLElement): void {
	if (!element.matches("a[href], button, input, select, textarea, [tabindex]")) {
		element.tabIndex = -1;
	}
	element.focus();
	element.scrollIntoView({ block: "start" });
}

/** The jump in progress; a new one ends it, so two never fight over focus. */
let stopCurrent: () => void = () => {};

/**
 * Put focus on the section `id` names, or on the tab's own heading when `id`
 * is null, and scroll it into view. The tab may have just opened and still be
 * loading, so it looks again on each frame until the section is drawn or
 * WAIT_MS has passed, when a section that is not drawn on this site (not on
 * the page, or on it with no box at this width) lands on the tab's heading
 * instead. Focus a person has moved elsewhere in the meantime is never taken:
 * it is taken only from where the jump began (the search box, or nothing) or
 * from a tab's heading, which the page itself focuses on a change of tab. A
 * section that is drawn first as a placeholder and then again with its data
 * loses focus when the placeholder goes; for SETTLE_MS after landing, focus
 * left on nothing goes to the section again. `opening` says the tab is not
 * the one shown now, so the heading on the page at this moment is the old
 * tab's and does not count. A new jump ends the one before it. Returns a
 * function that stops this one.
 */
export function jumpToSection(id: string | null, opening: boolean): () => void {
	stopCurrent();
	const started = performance.now();
	const origin = document.activeElement;
	const old = opening ? document.querySelector(HEADING) : null;
	let landed: number | null = null;
	let frame = 0;
	const find = () => {
		const element =
			id === null
				? document.querySelector<HTMLElement>(HEADING)
				: document.getElementById(id);
		return element && drawn(element) ? element : null;
	};
	// Still where the jump left it, or on a heading the page itself focused.
	const unmoved = () => {
		const focus = document.activeElement;
		return (
			focus === null ||
			focus === document.body ||
			focus === origin ||
			(focus instanceof HTMLElement && focus.matches(HEADING))
		);
	};
	const look = () => {
		const now = performance.now();
		const target = find();
		if (landed === null) {
			if (target && target !== old) {
				if (unmoved()) land(target);
				landed = now;
			} else if (now - started >= WAIT_MS) {
				// The section is not drawn in this state of the site: the tab itself will do.
				const heading = document.querySelector<HTMLElement>(HEADING);
				if (id !== null && heading && heading !== old && unmoved()) land(heading);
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
	const stop = () => cancelAnimationFrame(frame);
	stopCurrent = stop;
	return stop;
}
