/** One step-up dialog at a time (SPEC.md section 5.3). */
import type { StepUpNeed } from "@portikus/contracts";
import { expect, test } from "vitest";
import { createStepUpQueue } from "./stepUpQueue.js";

function recorder() {
	const shown: { need: StepUpNeed; settle: (proved: boolean) => void }[] = [];
	const ask = createStepUpQueue((need, settle) => shown.push({ need, settle }));
	return { shown, ask };
}

const flush = () => new Promise((resolve) => setTimeout(resolve));

test("requests refused together for the window share one dialog", async () => {
	const { shown, ask } = recorder();
	const first = ask({ kind: "window" });
	const second = ask({ kind: "window" });
	await flush();
	expect(shown).toHaveLength(1);
	shown[0]?.settle(true);
	await expect(first).resolves.toBe(true);
	await expect(second).resolves.toBe(true);
});

test("a later window refusal asks again once the first dialog is settled", async () => {
	const { shown, ask } = recorder();
	const first = ask({ kind: "window" });
	await flush();
	shown[0]?.settle(false);
	await expect(first).resolves.toBe(false);
	const again = ask({ kind: "window" });
	await flush();
	expect(shown).toHaveLength(2);
	shown[1]?.settle(true);
	await expect(again).resolves.toBe(true);
});

test("every-time proofs are asked for one at a time, each on its own", async () => {
	const { shown, ask } = recorder();
	const need: StepUpNeed = { kind: "every_time", purpose: "root_shell" };
	const first = ask(need);
	const second = ask(need);
	await flush();
	expect(shown).toHaveLength(1);
	shown[0]?.settle(true);
	await expect(first).resolves.toBe(true);
	await flush();
	expect(shown).toHaveLength(2);
	expect(shown[1]?.need).toEqual(need);
	shown[1]?.settle(false);
	await expect(second).resolves.toBe(false);
});
