import { render, screen } from "@testing-library/react";
import { expect, test } from "vitest";
import { nearlyFullAbove } from "../recovery/storage.js";
import { StorageMeters } from "./StorageMeters.js";

const GB = 1024 ** 3;
const at = (percent: number) => ({ usedBytes: percent * GB, totalBytes: 100 * GB });

/** The level class the Meter puts on its own line. */
const lineOf = (name: string) =>
	screen.getByRole("meter", { name }).closest(".pk-meter-line")?.className ?? "";

test("the Meter's level follows storageLevel's thresholds", () => {
	render(
		<StorageMeters storage={{ home: at(79), docker: at(80), recovery: at(95) }} />,
	);
	expect(lineOf("Projects and home")).not.toMatch(/pk-meter--/);
	expect(lineOf("Docker")).toContain("pk-meter--warning");
	expect(lineOf("Recovery")).toContain("pk-meter--full");
});

test("one meter per class, each named by its class with its figure in words", () => {
	render(<StorageMeters storage={{ home: at(10), docker: at(96), recovery: null }} />);

	expect(lineOf("Projects and home")).not.toMatch(/pk-meter--/);
	expect(screen.getByTestId("storage-home").textContent).toBe("10.0 GB of 100 GB");
	const homeMeter = screen.getByRole("meter", { name: "Projects and home" });
	expect(homeMeter.getAttribute("aria-valuetext")).toBe("10.0 GB of 100 GB");

	expect(lineOf("Docker")).toContain("pk-meter--full");
	expect(screen.getByTestId("storage-docker").textContent).toBe(
		"96.0 GB of 100 GB, nearly full",
	);
	expect(
		screen.getByRole("meter", { name: "Docker" }).getAttribute("aria-valuetext"),
	).toBe("96.0 GB of 100 GB, nearly full");

	expect(screen.getByTestId("storage-recovery").textContent).toBe("Not available");
	expect(screen.queryByRole("meter", { name: "Recovery" })).toBeNull();
});

test("a class at 80% gets the warning level", () => {
	render(<StorageMeters storage={{ home: at(80), docker: null, recovery: null }} />);
	expect(lineOf("Projects and home")).toContain("pk-meter--warning");
	// From exactly 80%, as the level, not only past it.
	expect(screen.getByTestId("storage-home").textContent).toBe(
		"80.0 GB of 100 GB, nearly full",
	);
});

test("a class with no size never says nearly full", () => {
	expect(nearlyFullAbove(0)).toBeUndefined();
	expect(nearlyFullAbove(-1)).toBeUndefined();
	render(
		<StorageMeters
			storage={{ home: { usedBytes: 0, totalBytes: 0 }, docker: null, recovery: null }}
		/>,
	);
	expect(screen.getByTestId("storage-home").textContent).toBe("0 B of 0 B");
	expect(screen.getByTestId("storage-meter-home").dataset.level).toBeUndefined();
});

test("without Reset Docker in the dialog, the Docker step does not name it", () => {
	render(
		<StorageMeters
			storage={{ home: at(10), docker: at(96), recovery: null }}
			resetDockerShown={false}
		/>,
	);
	expect(screen.getByTestId("storage-step-docker").textContent).toBe(
		"Run docker system prune.",
	);
});

test("at the critical level the next step is written under the meter", () => {
	render(<StorageMeters storage={{ home: at(90), docker: at(96), recovery: null }} />);
	expect(screen.queryByTestId("storage-step-home")).toBeNull();
	const step = screen.getByTestId("storage-step-docker");
	expect(step.textContent).toBe(
		"Use Reset Docker in the workspace dialog, or run docker system prune.",
	);
	// Read with the critical meter, so the step is heard where the state is.
	const docker = screen.getByRole("meter", { name: "Docker" });
	expect(docker.getAttribute("aria-describedby")).toBe(step.id);
	expect(
		screen
			.getByRole("meter", { name: "Projects and home" })
			.hasAttribute("aria-describedby"),
	).toBe(false);
});

test("each meter takes its name from its visible label, not a copy of it", () => {
	render(
		<StorageMeters storage={{ home: at(10), docker: at(10), recovery: at(10) }} />,
	);
	const recovery = screen.getByRole("meter", { name: "Recovery" });
	expect(recovery.hasAttribute("aria-label")).toBe(false);
	const label = document.getElementById(recovery.getAttribute("aria-labelledby") ?? "");
	expect(label?.textContent).toBe("Recovery");
	expect(label?.closest(".pk-meter-label")).not.toBeNull();
});

test("every meter puts its value under the bar, so no bar's length depends on its text", () => {
	render(
		<StorageMeters
			storage={{
				home: at(5),
				docker: at(96),
				recovery: { usedBytes: 512 * GB, totalBytes: 1000 * GB },
			}}
		/>,
	);
	const lines = screen.getAllByRole("meter").map((meter) => {
		const line = meter.closest(".pk-meter-line");
		expect(line?.querySelector(".pk-meter-text")).not.toBeNull();
		return line?.className ?? "";
	});
	expect(lines).toHaveLength(3);
	for (const line of lines) {
		expect(line).toContain("grid!");
		expect(line).toContain("grid-cols-1");
	}
});
