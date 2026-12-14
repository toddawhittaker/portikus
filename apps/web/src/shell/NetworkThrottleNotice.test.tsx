import type { NetworkThrottle } from "@portikus/contracts";
import { fireEvent, render, screen } from "@testing-library/react";
import { useRef } from "react";
import { expect, test, vi } from "vitest";
import { NetworkThrottleSlot } from "./NetworkThrottleNotice.js";

const UP: NetworkThrottle = {
	at: "2026-09-26T12:00:00.000Z",
	windowMinutes: 15,
	up: { averageMbit: 7.4, thresholdMbit: 5, rateMbit: 2 },
	down: null,
};

function Page({
	throttle,
	onShowMonitor = () => {},
}: {
	throttle: NetworkThrottle | null;
	onShowMonitor?: () => void;
}) {
	const work = useRef<HTMLElement>(null);
	return (
		<>
			<main ref={work} tabIndex={-1} data-testid="work" />
			<NetworkThrottleSlot
				throttle={throttle}
				onShowMonitor={onShowMonitor}
				fallbackFocus={work}
			/>
		</>
	);
}

test("says why the upload was slowed, what is untouched, and how it ends", () => {
	render(<Page throttle={UP} />);
	const notice = screen.getByTestId("network-throttle-notice");
	expect(notice.textContent).toContain("Your workspace's network has been slowed down");
	expect(notice.textContent).toContain(
		"Slowed to 2 Mbit/s up because it uploaded over 5 Mbit/s for 15 minutes.",
	);
	expect(notice.textContent).toContain("Downloads are not affected.");
	expect(notice.textContent).toContain(
		"returns to full speed on its own once the workspace has been quiet for a while, when it stops, or when an administrator lifts it",
	);
	// The same words reach the always-mounted status region.
	expect(screen.getByTestId("network-throttle-announce").textContent).toContain(
		"Slowed to 2 Mbit/s up",
	);
});

test("both directions are in one sentence, with nothing said to be untouched", () => {
	render(
		<Page
			throttle={{
				...UP,
				down: { averageMbit: 140, thresholdMbit: 100, rateMbit: 10 },
			}}
		/>,
	);
	const text = screen.getByTestId("network-throttle-notice").textContent;
	expect(text).toContain(
		"Slowed to 2 Mbit/s up because it uploaded over 5 Mbit/s for 15 minutes, and to 10 Mbit/s down because it downloaded over 100 Mbit/s for 15 minutes.",
	);
	expect(text).not.toContain("not affected");
});

test("a download alone leaves uploads untouched", () => {
	render(
		<Page
			throttle={{
				...UP,
				up: null,
				down: { averageMbit: 140, thresholdMbit: 100, rateMbit: 10 },
			}}
		/>,
	);
	expect(screen.getByTestId("network-throttle-notice").textContent).toContain(
		"Uploads are not affected.",
	);
});

test("Open Monitor and Dismiss work; dismissing moves focus to the work area and lasts for that slowdown only", () => {
	const onShowMonitor = vi.fn();
	const view = render(<Page throttle={UP} onShowMonitor={onShowMonitor} />);
	fireEvent.click(screen.getByRole("button", { name: "Open Monitor" }));
	expect(onShowMonitor).toHaveBeenCalledTimes(1);

	fireEvent.click(
		screen.getByRole("button", { name: "Dismiss the network slowed-down notice" }),
	);
	expect(screen.queryByTestId("network-throttle-notice")).toBeNull();
	expect(document.activeElement).toBe(screen.getByTestId("work"));
	// The status region empties too, so the dismissed message does not linger.
	expect(screen.getByTestId("network-throttle-announce").textContent).toBe("");

	// The same slowdown arriving again stays dismissed; a new one shows.
	view.rerender(<Page throttle={{ ...UP }} />);
	expect(screen.queryByTestId("network-throttle-notice")).toBeNull();
	view.rerender(<Page throttle={{ ...UP, at: "2026-09-26T15:00:00.000Z" }} />);
	expect(screen.getByTestId("network-throttle-notice")).toBeDefined();
	expect(screen.getByTestId("network-throttle-announce").textContent).not.toBe("");
});

test("nothing shows without a throttle, and the status region stays mounted and empty", () => {
	render(<Page throttle={null} />);
	expect(screen.queryByTestId("network-throttle-notice")).toBeNull();
	expect(screen.getByTestId("network-throttle-announce").textContent).toBe("");
});

test("focus goes to the work area when the notice goes away on its own while focused", () => {
	const view = render(<Page throttle={UP} />);
	screen.getByRole("button", { name: "Open Monitor" }).focus();
	view.rerender(<Page throttle={null} />);
	expect(document.activeElement).toBe(screen.getByTestId("work"));
});
