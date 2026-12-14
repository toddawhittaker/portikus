import type { NetworkThrottle } from "@portikus/contracts";
import { fireEvent, render, screen } from "@testing-library/react";
import { useRef } from "react";
import { expect, test, vi } from "vitest";
import { shortTime } from "../text.js";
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
		`Slowed to 2 Mbit/s up since ${shortTime(UP.at)} because it uploaded over 5 Mbit/s for 15 minutes.`,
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
				down: {
					at: "2026-09-26T12:30:00.000Z",
					averageMbit: 140,
					thresholdMbit: 100,
					rateMbit: 10,
				},
			}}
		/>,
	);
	const text = screen.getByTestId("network-throttle-notice").textContent;
	expect(text).toContain(
		`Slowed to 2 Mbit/s up since ${shortTime(UP.at)} because it uploaded over 5 Mbit/s for 15 minutes, and to 10 Mbit/s down since ${shortTime("2026-09-26T12:30:00.000Z")} because it downloaded over 100 Mbit/s for 15 minutes.`,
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

test("a direction slowed after the notice was dismissed shows it again; one lifting does not", () => {
	const view = render(<Page throttle={UP} />);
	fireEvent.click(
		screen.getByRole("button", { name: "Dismiss the network slowed-down notice" }),
	);
	const both: NetworkThrottle = {
		...UP,
		down: {
			at: "2026-09-26T12:30:00.000Z",
			averageMbit: 140,
			thresholdMbit: 100,
			rateMbit: 10,
		},
	};
	view.rerender(<Page throttle={both} />);
	expect(screen.getByTestId("network-throttle-notice").textContent).toContain(
		"10 Mbit/s down",
	);
	fireEvent.click(
		screen.getByRole("button", { name: "Dismiss the network slowed-down notice" }),
	);
	// The upload lifts and the download stays: still dismissed.
	view.rerender(<Page throttle={{ ...both, up: null }} />);
	expect(screen.queryByTestId("network-throttle-notice")).toBeNull();
	// The upload trips again, a new time: shown.
	view.rerender(
		<Page
			throttle={{
				...both,
				up: { ...UP.up, at: "2026-09-26T13:00:00.000Z" } as NonNullable<
					NetworkThrottle["up"]
				>,
			}}
		/>,
	);
	expect(screen.getByTestId("network-throttle-notice")).toBeDefined();
});

test("a download that trips after an upload-only dismissal shows the notice, even with no time of its own", () => {
	const view = render(<Page throttle={UP} />);
	fireEvent.click(
		screen.getByRole("button", { name: "Dismiss the network slowed-down notice" }),
	);
	expect(screen.queryByTestId("network-throttle-notice")).toBeNull();
	// An older row: the download has no `at`, so it reads the throttle's, which the upload also has.
	view.rerender(
		<Page
			throttle={{
				...UP,
				down: { averageMbit: 140, thresholdMbit: 100, rateMbit: 10 },
			}}
		/>,
	);
	expect(screen.getByTestId("network-throttle-notice").textContent).toContain(
		"to 10 Mbit/s down",
	);
	expect(screen.getByTestId("network-throttle-announce").textContent).toContain(
		"to 10 Mbit/s down",
	);
});

test("the status region speaks for a new direction only; a direction lifting leaves it as it was", () => {
	const both: NetworkThrottle = {
		...UP,
		down: {
			at: "2026-09-26T12:30:00.000Z",
			averageMbit: 140,
			thresholdMbit: 100,
			rateMbit: 10,
		},
	};
	const view = render(<Page throttle={UP} />);
	const region = () => screen.getByTestId("network-throttle-announce").textContent;
	const first = region();
	expect(first).toContain("to 2 Mbit/s up");
	expect(first).not.toContain("Mbit/s down");
	// A download trips: the region says both, once.
	view.rerender(<Page throttle={both} />);
	const second = region();
	expect(second).toContain("to 10 Mbit/s down");
	// The upload lifts: the notice shrinks, but the region is not rewritten.
	view.rerender(<Page throttle={{ ...both, up: null }} />);
	expect(region()).toBe(second);
	expect(screen.getByTestId("network-throttle-notice").textContent).not.toContain(
		"up since",
	);
	// A poll with the same throttle changes nothing either.
	view.rerender(<Page throttle={{ ...both, up: null }} />);
	expect(region()).toBe(second);
	// Gone altogether: it empties.
	view.rerender(<Page throttle={null} />);
	expect(region()).toBe("");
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
