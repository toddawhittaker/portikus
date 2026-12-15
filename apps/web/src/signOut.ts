import { clearLocalLayouts } from "./layout/local.js";

/**
 * Every Sign out button goes through here. The clear also drops the layout
 * owner, so no tab writes a layout back afterwards (SPEC.md §24.2).
 */
export function signOut(form: HTMLFormElement | null): void {
	clearLocalLayouts();
	form?.requestSubmit();
}
