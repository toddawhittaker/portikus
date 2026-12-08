import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { expect, test } from "vitest";
import {
	incusMemoryMiB,
	LimitsDialog,
	limitDrafts,
	limitsRequest,
	memoryText,
	NETWORK_APPLIES_AT_NEXT_START,
	type SiteLimits,
	siteLimits,
} from "./LimitsDialog.js";

test("a blank field sends null, so the workspace uses the profile's value", () => {
	const drafts = limitDrafts({ cpu: 2 });
	expect(drafts).toEqual({ cpu: "2", memoryMiB: "", processes: "", networkMbit: "" });
	expect(limitsRequest(drafts)).toEqual({
		body: { cpu: 2, memoryMiB: null, processes: null, networkMbit: null },
	});
	expect(limitDrafts(null)).toEqual({
		cpu: "",
		memoryMiB: "",
		processes: "",
		networkMbit: "",
	});
	// A stored cap comes back into its field, and blanking it clears the cap.
	const capped = limitDrafts({ networkMbit: 20 });
	expect(capped.networkMbit).toBe("20");
	expect(limitsRequest(capped)).toEqual({
		body: { cpu: null, memoryMiB: null, processes: null, networkMbit: 20 },
	});
	expect(limitsRequest({ ...capped, networkMbit: "  " })).toEqual({
		body: { cpu: null, memoryMiB: null, processes: null, networkMbit: null },
	});
});

test("each limit keeps to the bounds the controller takes", () => {
	const ok = {
		cpu: "64",
		memoryMiB: "262144",
		processes: "32768",
		networkMbit: "10000",
	};
	expect(limitsRequest(ok)).toEqual({
		body: { cpu: 64, memoryMiB: 262144, processes: 32768, networkMbit: 10000 },
	});
	expect(
		limitsRequest({ cpu: "1", memoryMiB: "512", processes: "500", networkMbit: "1" }),
	).toEqual({
		body: { cpu: 1, memoryMiB: 512, processes: 500, networkMbit: 1 },
	});
	expect(
		limitsRequest({ cpu: "0", memoryMiB: "511", processes: "32769", networkMbit: "0" }),
	).toEqual({
		errors: {
			cpu: "Enter a whole number from 1 to 64, or leave it blank.",
			memoryMiB: "Enter a whole number from 512 to 262144, or leave it blank.",
			processes: "Enter a whole number from 500 to 32768, or leave it blank.",
			networkMbit: "Enter a whole number from 1 to 10000, or leave it blank.",
		},
	});
	for (const bad of ["10001", "1.5", "-5", "fast", "1e3", "20 Mbit"]) {
		expect(limitsRequest({ ...ok, networkMbit: bad })).toEqual({
			errors: {
				networkMbit: "Enter a whole number from 1 to 10000, or leave it blank.",
			},
		});
	}
	expect(limitsRequest({ ...ok, cpu: "1.5" })).toEqual({
		errors: { cpu: "Enter a whole number from 1 to 64, or leave it blank." },
	});
	expect(limitsRequest({ ...ok, cpu: " 4 " })).toEqual({
		body: { cpu: 4, memoryMiB: 262144, processes: 32768, networkMbit: 10000 },
	});
});

test("the dialog warns about lowering memory and the terminals' own process limit", () => {
	render(
		<LimitsDialog
			open
			onOpenChange={() => undefined}
			current={null}
			ownerName="Alice Example"
			site={null}
			pending={false}
			serverError={null}
			onSave={() => undefined}
		/>,
	);
	const memory = screen.getByLabelText("Memory");
	expect(memory.getAttribute("aria-describedby")).toBe(
		"limits-memoryMiB-unit limits-memoryMiB-hint",
	);
	expect(document.getElementById("limits-memoryMiB-unit")?.textContent).toBe("MiB");
	expect(document.getElementById("limits-memoryMiB-hint")?.textContent).toBe(
		"Below what the workspace uses now, the kernel stops its largest process.",
	);
	const processes = screen.getByLabelText("Processes");
	expect(
		document.getElementById(processes.getAttribute("aria-describedby") ?? "")
			?.textContent,
	).toBe("Above 1,700, terminals keep their own limit of 1,700.");
	expect(screen.getByLabelText("CPUs")).toBeDefined();
});

test("a server refusal shows in the dialog", () => {
	render(
		<LimitsDialog
			open
			onOpenChange={() => undefined}
			current={{ cpu: 2 }}
			ownerName="Alice Example"
			site={null}
			pending={false}
			serverError="This host has only 4 CPUs."
			onSave={() => undefined}
		/>,
	);
	expect(screen.getByRole("alert").textContent).toBe("This host has only 4 CPUs.");
	expect((screen.getByLabelText("CPUs") as HTMLInputElement).value).toBe("2");
});

test("the site values come from Incus's own spelling of the profile's limits", () => {
	expect(incusMemoryMiB("4GiB")).toBe(4096);
	expect(incusMemoryMiB("4096MiB")).toBe(4096);
	// Incus reads GB as powers of ten.
	expect(incusMemoryMiB("4GB")).toBe(3815);
	expect(incusMemoryMiB("512MB")).toBe(488);
	expect(incusMemoryMiB("50%")).toBeNull();
	expect(incusMemoryMiB(null)).toBeNull();
	expect(incusMemoryMiB("lots")).toBeNull();
	expect(memoryText(4096)).toBe("4,096 MiB (4 GiB)");
	expect(memoryText(3815)).toBe("3,815 MiB (3.7 GiB)");
	expect(memoryText(512)).toBe("512 MiB");
	const host = {
		loadAverage: [0, 0, 0] as [number, number, number],
		cpuCount: 8,
		memory: { usedBytes: 0, totalBytes: 1 },
		pool: { usedBytes: 0, totalBytes: 1, metadataPercent: null },
		profileLimits: { cpu: "0-3", memory: "4GiB", processes: "2000" },
		image: { fingerprint: null, serial: null },
	};
	// A sample written before the cap existed has no network key.
	expect(siteLimits(host)).toEqual({
		cpu: 4,
		memoryMiB: 4096,
		processes: 2000,
		networkMbit: null,
	});
	expect(
		siteLimits({
			...host,
			profileLimits: { ...host.profileLimits, network: "200Mbit" },
		})?.networkMbit,
	).toBe(200);
	expect(
		siteLimits({ ...host, profileLimits: { ...host.profileLimits, network: "1Gbit" } })
			?.networkMbit,
	).toBe(1000);
	expect(
		siteLimits({ ...host, profileLimits: { ...host.profileLimits, network: "fast" } })
			?.networkMbit,
	).toBeNull();
	expect(
		siteLimits({ ...host, profileLimits: { cpu: null, memory: null, processes: "x" } }),
	).toEqual({ cpu: null, memoryMiB: null, processes: null, networkMbit: null });
	expect(siteLimits(null)).toBeNull();
});

test("a blank field says what it falls back to, and the dialog names the workspace", () => {
	render(
		<LimitsDialog
			open
			onOpenChange={() => undefined}
			current={null}
			ownerName="Alice Example"
			site={{ cpu: 2, memoryMiB: 4096, processes: 2000, networkMbit: 200 }}
			pending={false}
			serverError={null}
			onSave={() => undefined}
		/>,
	);
	expect(
		screen.getByRole("dialog", { name: "Limits for Alice Example's workspace" }),
	).toBeDefined();
	const processes = screen.getByLabelText("Processes");
	expect(
		document.getElementById(processes.getAttribute("aria-describedby") ?? "")
			?.textContent,
	).toBe("Site value: 2,000. Above 1,700, terminals keep their own limit of 1,700.");
});

function networkHint(
	props: { networkNextStart?: boolean; site?: SiteLimits | null } = {},
) {
	render(
		<LimitsDialog
			open
			onOpenChange={() => undefined}
			current={null}
			ownerName="Alice Example"
			site={props.site ?? null}
			pending={false}
			serverError={null}
			onSave={() => undefined}
			networkNextStart={props.networkNextStart}
		/>,
	);
	const network = screen.getByLabelText("Network");
	return {
		network,
		hint: document.getElementById(`${network.id}-hint`)?.textContent,
		unit: document.getElementById(`${network.id}-unit`)?.textContent,
	};
}

test("the network field is in Mbit/s, says it covers both directions and shows the site value", () => {
	const { hint, unit, network } = networkHint({
		site: { cpu: 2, memoryMiB: 4096, processes: 2000, networkMbit: 200 },
	});
	expect(unit).toBe("Mbit/s");
	expect(network.getAttribute("aria-describedby")).toBe(
		"limits-networkMbit-unit limits-networkMbit-hint",
	);
	expect(hint).toBe(
		"Site value: 200 Mbit/s. Both directions. Cached Docker pulls count too.",
	);
});

test("without a site value, the network hint is the two sentences alone", () => {
	expect(networkHint().hint).toBe("Both directions. Cached Docker pulls count too.");
});

test("the next-start note is off by default and one switch adds it", () => {
	expect(NETWORK_APPLIES_AT_NEXT_START).toBe(false);
	cleanup();
	expect(networkHint().hint).not.toContain("next start");
	cleanup();
	expect(networkHint({ networkNextStart: true }).hint).toBe(
		"Both directions. Cached Docker pulls count too. Applies at the next start.",
	);
});

test("a typed cap is sent, and a blanked one is sent as null", () => {
	const saved: unknown[] = [];
	render(
		<LimitsDialog
			open
			onOpenChange={() => undefined}
			current={{ networkMbit: 20 }}
			ownerName="Alice Example"
			site={null}
			pending={false}
			serverError={null}
			onSave={(body) => saved.push(body)}
		/>,
	);
	const network = screen.getByLabelText("Network") as HTMLInputElement;
	expect(network.value).toBe("20");
	fireEvent.change(network, { target: { value: "50" } });
	fireEvent.click(screen.getByTestId("limits-save"));
	fireEvent.change(network, { target: { value: "" } });
	fireEvent.click(screen.getByTestId("limits-save"));
	fireEvent.change(network, { target: { value: "20000" } });
	fireEvent.click(screen.getByTestId("limits-save"));
	expect(saved).toEqual([
		{ cpu: null, memoryMiB: null, processes: null, networkMbit: 50 },
		{ cpu: null, memoryMiB: null, processes: null, networkMbit: null },
	]);
	expect(screen.getByRole("alert").textContent).toBe(
		"Enter a whole number from 1 to 10000, or leave it blank.",
	);
});
