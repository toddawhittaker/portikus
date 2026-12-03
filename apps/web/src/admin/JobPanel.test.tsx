import { render, screen } from "@testing-library/react";
import { expect, test } from "vitest";
import { isActive, JobPanel } from "./JobPanel.js";

const base = {
	prefix: "x",
	stateLabel: "Label",
	message: null,
	messageLabel: "Reason",
	times: [] as [string, string | null][],
};

test("only a queued or running job is active", () => {
	expect(["queued", "running"].every(isActive)).toBe(true);
	expect(["succeeded", "failed", "refused", undefined].some(isActive)).toBe(false);
});

test("a failed or refused job is an error tag, a succeeded one quiet text, the rest the starting tag", () => {
	const cls = (state: string) => {
		const { unmount } = render(<JobPanel {...base} state={state} />);
		const tag = screen.getByText("Label").className;
		unmount();
		return tag;
	};
	expect(cls("failed")).toBe("pk-tag pk-tag--error");
	expect(cls("refused")).toBe("pk-tag pk-tag--error");
	expect(cls("succeeded")).toBe("pk-quiet-ok font-medium");
	expect(cls("running")).toContain("bg-status-starting-soft");
});

test("okMark shows a succeeded job as a filled tag, and leaves other states alone", () => {
	const { rerender } = render(<JobPanel {...base} state="succeeded" okMark />);
	expect(screen.getByText("Label").className).toContain("bg-status-running-soft");
	rerender(<JobPanel {...base} state="failed" okMark />);
	expect(screen.getByText("Label").className).toBe("pk-tag pk-tag--error");
});

test("the state is a live region only when asked, and a finished job's message is read out", () => {
	const { rerender } = render(
		<JobPanel {...base} state="failed" message="Out of space" statusRegion />,
	);
	const state = screen.getByTestId("x-job-state");
	expect(state.getAttribute("role")).toBe("status");
	expect(state.textContent).toContain(". Out of space");
	rerender(<JobPanel {...base} state="running" message="Out of space" statusRegion />);
	expect(screen.getByTestId("x-job-state").textContent).toBe("Label");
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
