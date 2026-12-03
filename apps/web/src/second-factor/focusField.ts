/**
 * Move focus to a field, given by id or as an element, after its error has
 * rendered, so a screen reader reads the label with the new error. Blurring
 * first makes an already-focused field announce again.
 */
export function focusField(target: string | HTMLElement | null | undefined): void {
	const input = typeof target === "string" ? document.getElementById(target) : target;
	input?.blur();
	input?.focus();
}
