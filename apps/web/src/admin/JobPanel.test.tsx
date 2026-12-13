import { render, screen } from "@testing-library/react";
import { expect, test } from "vitest";
import { isActive, JOB_STATE_LABEL, JobPanel, type JobStateName } from "./JobPanel.js";

const base = {
	prefix: "x",
	message: null,
	messageLabel: "Reason",
	times: [] as [string, string | null][],
};

test("only a queued or running job is active", () => {
	expect(["queued", "running"].every(isActive)).toBe(true);
	expect(["succeeded", "failed", "refused", undefined].some(isActive)).toBe(false);
});

test("each state reads the same on every tab", () => {
	expect(JOB_STATE_LABEL).toEqual({
		queued: "Waiting to start",
		running: "Running",
		succeeded: "Finished",
		failed: "Failed",
		refused: "Refused",
	});
});

test("a failed or refused job is an error badge, a succeeded one quiet text, the rest the starting badge", () => {
	const tag = (state: JobStateName) => {
		const { unmount } = render(<JobPanel {...base} state={state} />);
		const label = screen.getByText(JOB_STATE_LABEL[state]);
		const seen = [label.dataset.tone, label.className] as const;
		unmount();
		return seen;
	};
	expect(tag("failed")[0]).toBe("danger");
	expect(tag("refused")[0]).toBe("danger");
	expect(tag("succeeded")).toEqual([undefined, "pk-quiet-ok font-medium"]);
	expect(tag("running")[0]).toBe("info");
});

test("the state is a live region only when asked, and a finished job's message is read out", () => {
	const { rerender } = render(
		<JobPanel {...base} state="failed" message="Out of space" statusRegion />,
	);
	const state = screen.getByTestId("x-job-state");
	expect(state.getAttribute("role")).toBe("status");
	expect(state.textContent).toContain(". Out of space");
	rerender(<JobPanel {...base} state="running" message="Out of space" statusRegion />);
	expect(screen.getByTestId("x-job-state").textContent).toBe("Running");
	rerender(<JobPanel {...base} state="failed" message="Out of space" />);
	expect(screen.getByTestId("x-job-state").getAttribute("role")).toBeNull();
});

test("the Job row, the log and the dated rows show only when given", () => {
	const { rerender } = render(<JobPanel {...base} state="running" />);
	expect(screen.queryByTestId("x-job-kind")).toBeNull();
	expect(screen.queryByTestId("x-job-log")).toBeNull();
	expect(screen.queryByText("Started")).toBeNull();
	rerender(
		<JobPanel
			{...base}
			state="running"
			kind="Build"
			log={["a"]}
			times={[
				["Started", "2026-12-01T10:00:00Z"],
				["Finished", null],
			]}
		/>,
	);
	expect(screen.getByTestId("x-job-kind").textContent).toBe("Build");
	expect(screen.getByTestId("x-job-log").textContent).toBe("a");
	expect(screen.getByText("Started")).toBeTruthy();
	expect(screen.queryByText("Finished")).toBeNull();
});
