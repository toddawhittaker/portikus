import { fireEvent, render, screen } from "@testing-library/react";
import { expect, test } from "vitest";
import {
	incusMemoryMiB,
	LimitsDialog,
	limitDrafts,
	limitsRequest,
	memoryText,
	type SiteLimits,
	siteLimits,
} from "./LimitsDialog.js";

const NONE = { cpu: null, memoryMiB: null, processes: null };
const BLANK = {
	cpu: "",
	memoryMiB: "",
	processes: "",
	networkUpMbit: "",
	networkDownMbit: "",
};
const RANGE = "Enter a whole number from 1 to 10000, or leave it blank.";

test("a blank field sends null, so the workspace uses the site's value", () => {
	const drafts = limitDrafts({ cpu: 2 });
	expect(drafts).toEqual({ ...BLANK, cpu: "2" });
	expect(limitsRequest(drafts)).toEqual({
		body: {
			cpu: 2,
			memoryMiB: null,
			processes: null,
			networkUpMbit: null,
			networkDownMbit: null,
		},
	});
	expect(limitDrafts(null)).toEqual(BLANK);
	// Stored caps come back into their fields, and blanking one clears only that cap.
	const capped = limitDrafts({ networkUpMbit: 5, networkDownMbit: 20 });
	expect([capped.networkUpMbit, capped.networkDownMbit]).toEqual(["5", "20"]);
	expect(limitsRequest(capped)).toEqual({
		body: { ...NONE, networkUpMbit: 5, networkDownMbit: 20 },
	});
	expect(limitsRequest({ ...capped, networkUpMbit: "  " })).toEqual({
		body: { ...NONE, networkUpMbit: null, networkDownMbit: 20 },
	});
});

test("each limit keeps to the bounds the controller takes", () => {
	const ok = {
		cpu: "64",
		memoryMiB: "262144",
		processes: "32768",
		networkUpMbit: "10000",
		networkDownMbit: "1",
	};
	expect(limitsRequest(ok)).toEqual({
		body: {
			cpu: 64,
			memoryMiB: 262144,
			processes: 32768,
			networkUpMbit: 10000,
			networkDownMbit: 1,
		},
	});
	expect(
		limitsRequest({
			cpu: "0",
			memoryMiB: "511",
			processes: "32769",
			networkUpMbit: "0",
			networkDownMbit: "10001",
		}),
	).toEqual({
		errors: {
			cpu: "Enter a whole number from 1 to 64, or leave it blank.",
			memoryMiB: "Enter a whole number from 512 to 262144, or leave it blank.",
			processes: "Enter a whole number from 500 to 32768, or leave it blank.",
			networkUpMbit: RANGE,
			networkDownMbit: RANGE,
		},
	});
	for (const bad of ["10001", "1.5", "-5", "fast", "1e3", "20 Mbit"]) {
		expect(limitsRequest({ ...ok, networkDownMbit: bad })).toEqual({
			errors: { networkDownMbit: RANGE },
		});
	}
	expect(limitsRequest({ ...ok, cpu: "1.5" })).toEqual({
		errors: { cpu: "Enter a whole number from 1 to 64, or leave it blank." },
	});
	expect(limitsRequest({ ...ok, cpu: " 4 " })).toMatchObject({ body: { cpu: 4 } });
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
	// A sample written before any cap existed has no network key.
	expect(siteLimits(host)).toEqual({
		cpu: 4,
		memoryMiB: 4096,
		processes: 2000,
		networkUpMbit: null,
		networkDownMbit: null,
	});
	// Upload is the profile's egress and download its ingress.
	expect(
		siteLimits({
			...host,
			profileLimits: {
				...host.profileLimits,
				networkUp: "10Mbit",
				networkDown: "1Gbit",
			},
		}),
	).toMatchObject({ networkUpMbit: 10, networkDownMbit: 1000 });
	// A sample from before the split has one value for both.
	expect(
		siteLimits({
			...host,
			profileLimits: { ...host.profileLimits, network: "200Mbit" },
		}),
	).toMatchObject({ networkUpMbit: 200, networkDownMbit: 200 });
	expect(
		siteLimits({ ...host, profileLimits: { ...host.profileLimits, networkUp: "fast" } })
			?.networkUpMbit,
	).toBeNull();
	expect(
		siteLimits({ ...host, profileLimits: { cpu: null, memory: null, processes: "x" } }),
	).toEqual({
		cpu: null,
		memoryMiB: null,
		processes: null,
		networkUpMbit: null,
		networkDownMbit: null,
	});
	expect(siteLimits(null)).toBeNull();
});

const SITE: SiteLimits = {
	cpu: 2,
	memoryMiB: 4096,
	processes: 2000,
	networkUpMbit: 10,
	networkDownMbit: 200,
};

test("a blank field says what it falls back to, and the dialog names the workspace", () => {
	render(
		<LimitsDialog
			open
			onOpenChange={() => undefined}
			current={null}
			ownerName="Alice Example"
			site={SITE}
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

function networkFields(site: SiteLimits | null = null) {
	render(
		<LimitsDialog
			open
			onOpenChange={() => undefined}
			current={null}
			ownerName="Alice Example"
			site={site}
			pending={false}
			serverError={null}
			onSave={() => undefined}
		/>,
	);
	const field = (label: string) => {
		const input = screen.getByLabelText(label);
		return {
			input,
			hint: document.getElementById(`${input.id}-hint`)?.textContent,
			unit: document.getElementById(`${input.id}-unit`)?.textContent,
		};
	};
	return { upload: field("Upload"), download: field("Download") };
}

// SPEC.md 19.4: upload and download are separate caps, each falling back to the site's.
test("the upload and download fields are in Mbit/s and show each site value", () => {
	const { upload, download } = networkFields(SITE);
	expect([upload.unit, download.unit]).toEqual(["Mbit/s", "Mbit/s"]);
	expect(upload.input.getAttribute("aria-describedby")).toBe(
		"limits-networkUpMbit-unit limits-networkUpMbit-hint",
	);
	expect(upload.hint).toBe(
		"Site value: 10 Mbit/s. Previews the student shares count too.",
	);
	expect(download.hint).toBe("Site value: 200 Mbit/s. Cached Docker pulls count too.");
});

test("without a site value, each network hint is its sentence alone", () => {
	const { upload, download } = networkFields();
	expect(upload.hint).toBe("Previews the student shares count too.");
	expect(download.hint).toBe("Cached Docker pulls count too.");
	expect(screen.queryByLabelText("Network")).toBeNull();
});

test("typed caps are sent, and a blanked one is sent as null", () => {
	const saved: unknown[] = [];
	render(
		<LimitsDialog
			open
			onOpenChange={() => undefined}
			current={{ networkUpMbit: 5, networkDownMbit: 20 }}
			ownerName="Alice Example"
			site={null}
			pending={false}
			serverError={null}
			onSave={(body) => saved.push(body)}
		/>,
	);
	const upload = screen.getByLabelText("Upload") as HTMLInputElement;
	const download = screen.getByLabelText("Download") as HTMLInputElement;
	expect([upload.value, download.value]).toEqual(["5", "20"]);
	fireEvent.change(download, { target: { value: "50" } });
	fireEvent.click(screen.getByTestId("limits-save"));
	fireEvent.change(upload, { target: { value: "" } });
	fireEvent.click(screen.getByTestId("limits-save"));
	fireEvent.change(upload, { target: { value: "20000" } });
	fireEvent.click(screen.getByTestId("limits-save"));
	expect(saved).toEqual([
		{ ...NONE, networkUpMbit: 5, networkDownMbit: 50 },
		{ ...NONE, networkUpMbit: null, networkDownMbit: 50 },
	]);
	expect(screen.getByRole("alert").textContent).toBe(RANGE);
});
