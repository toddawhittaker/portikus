import { clearLocalLayouts, markSigningOut } from "./layout/local.js";

/**
 * Every Sign out button goes through here. The marker comes first so no tab
 * writes a layout back after the clear; it ends when the sign-in page loads
 * (SPEC.md §24.2).
 */
export function signOut(form: HTMLFormElement | null): void {
	markSigningOut();
	clearLocalLayouts();
	form?.requestSubmit();
}
