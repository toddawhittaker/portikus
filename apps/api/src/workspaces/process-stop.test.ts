/**
 * The API's wait for an administrator's stop (ADR 0087; SPEC.md 20.1). A stop
 * the host carried out must come back with its audit row, never as a 502.
 */
import { PROCESS_SIGNAL_BUDGET_MS, PROCESS_STOP_WAIT_MS } from "@portikus/contracts";
import { expect, test } from "vitest";
import { STOP_POLL_MS, STOP_WAIT_MARGIN_MS, STOP_WAIT_MS } from "./process-stop.js";

test("the API waits longer than the worker's start window, the controller's budget and a poll tick", () => {
	// The worker starts a request within this long of its being made.
	const workerStartWindowMs = PROCESS_STOP_WAIT_MS - PROCESS_SIGNAL_BUDGET_MS;
	const lastAnswerMs = workerStartWindowMs + PROCESS_SIGNAL_BUDGET_MS + STOP_POLL_MS;
	expect(STOP_WAIT_MARGIN_MS).toBeGreaterThanOrEqual(1000);
	expect(lastAnswerMs + STOP_WAIT_MARGIN_MS).toBeLessThanOrEqual(STOP_WAIT_MS);
	expect(STOP_WAIT_MS).toBeGreaterThan(lastAnswerMs);
});
