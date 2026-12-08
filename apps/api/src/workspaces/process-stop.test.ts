/**
 * The API's wait for an administrator's stop (ADR 0087; SPEC.md 20.1). A stop
 * the host carried out must come back with its audit row, never as a 502.
 */
import {
	PROCESS_SIGNAL_BUDGET_MS,
	PROCESS_SIGNAL_REPLY_GRACE_MS,
	PROCESS_STOP_WAIT_MS,
} from "@portikus/contracts";
import { expect, test } from "vitest";
import { STOP_POLL_MS, STOP_WAIT_MARGIN_MS, STOP_WAIT_MS } from "./process-stop.js";

test("the API waits longer than the worker's start window, its call to the controller and a poll tick", () => {
	// The worker starts a request within this long of its being made.
	const workerStartWindowMs =
		PROCESS_STOP_WAIT_MS - PROCESS_SIGNAL_BUDGET_MS - PROCESS_SIGNAL_REPLY_GRACE_MS;
	expect(workerStartWindowMs).toBeGreaterThanOrEqual(2000);
	// The worker then waits the controller's budget and the reply grace.
	const lastAnswerMs =
		workerStartWindowMs +
		PROCESS_SIGNAL_BUDGET_MS +
		PROCESS_SIGNAL_REPLY_GRACE_MS +
		STOP_POLL_MS;
	expect(lastAnswerMs).toBe(PROCESS_STOP_WAIT_MS + STOP_POLL_MS);
	expect(STOP_WAIT_MARGIN_MS).toBeGreaterThanOrEqual(1000);
	expect(lastAnswerMs + STOP_WAIT_MARGIN_MS).toBeLessThanOrEqual(STOP_WAIT_MS);
});

test("the controller's deadline is shorter than the worker's wait for it", () => {
	expect(PROCESS_SIGNAL_REPLY_GRACE_MS).toBeGreaterThanOrEqual(1000);
});
