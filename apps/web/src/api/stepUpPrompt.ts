import type { StepUpNeed } from "@portikus/contracts";

/**
 * Who asks the person for a step-up proof (SPEC.md section 5.3). The app's
 * root registers the dialog; this module imports nothing of the app, so
 * `request` can use it without an import cycle. The prompt resolves true
 * once a proof is made, false when the person cancels.
 */
type Prompt = (need: StepUpNeed) => Promise<boolean>;

let prompt: Prompt | null = null;
const proofListeners = new Set<() => void>();

export function setStepUpPrompt(next: Prompt | null): void {
	prompt = next;
}

/**
 * Run `listener` after each proof made through the prompt, before the asker
 * goes on. A proof gives the session a new ID, which closes sockets opened
 * under the old one. Returns a function that stops it.
 */
export function onStepUpProof(listener: () => void): () => void {
	proofListeners.add(listener);
	return () => {
		proofListeners.delete(listener);
	};
}

/** Ask for a proof; null when nothing is registered to ask, as in a unit test. */
export function promptStepUp(need: StepUpNeed): Promise<boolean> | null {
	if (!prompt) return null;
	return prompt(need).then((proved) => {
		if (proved) for (const listener of proofListeners) listener();
		return proved;
	});
}
