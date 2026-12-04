import type { StepUpNeed } from "@portikus/contracts";

type Show = (need: StepUpNeed, settle: (proved: boolean) => void) => void;

/**
 * One dialog at a time. Requests refused together for the 30-minute window
 * share one dialog, since one proof unlocks them all; an every-time proof is
 * used up by one action, so each such request asks on its own, in turn.
 */
export function createStepUpQueue(show: Show): (need: StepUpNeed) => Promise<boolean> {
	let queue: Promise<unknown> = Promise.resolve();
	let openWindowAsk: Promise<boolean> | null = null;
	return (need) => {
		if (need.kind === "window" && openWindowAsk) return openWindowAsk;
		const asked = queue.then(
			() => new Promise<boolean>((resolve) => show(need, resolve)),
		);
		queue = asked;
		if (need.kind === "window") {
			openWindowAsk = asked;
			void asked.then(() => {
				if (openWindowAsk === asked) openWindowAsk = null;
			});
		}
		return asked;
	};
}
