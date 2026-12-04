import type { StepUpNeed } from "@portikus/contracts";

/**
 * Who asks the person for a step-up proof (SPEC.md section 5.3). The app's
 * root registers the dialog; this module imports nothing of the app, so
 * `request` can use it without an import cycle. The prompt resolves true
 * once a proof is made, false when the person cancels.
 */
type Prompt = (need: StepUpNeed) => Promise<boolean>;

let prompt: Prompt | null = null;

export function setStepUpPrompt(next: Prompt | null): void {
	prompt = next;
}

/** Ask for a proof; null when nothing is registered to ask, as in a unit test. */
export function promptStepUp(need: StepUpNeed): Promise<boolean> | null {
	return prompt ? prompt(need) : null;
}
