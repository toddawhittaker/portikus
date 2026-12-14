import { fireEvent, render, screen } from "@testing-library/react";
import { expect, test } from "vitest";
import {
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

function refused(serverError: string) {
	return (
		<LimitsDialog
			open
			onOpenChange={() => undefined}
			current={{ cpu: 2, memoryMiB: 99999 }}
			ownerName="Alice Example"
			site={null}
			pending={false}
			serverError={serverError}
			onSave={() => undefined}
		/>
	);
}

test("a host-size refusal is shown at its own field, and its box names it", () => {
	const view = render(refused("This host has only 8192 MiB of memory."));
	const memory = screen.getByLabelText("Memory");
	expect(memory.getAttribute("aria-invalid")).toBe("true");
	expect(memory.getAttribute("aria-describedby")).toContain("limits-memoryMiB-err");
	expect(document.getElementById("limits-memoryMiB-err")?.textContent).toContain(
		"This host has only 8192 MiB of memory.",
	);
	// At the field, not repeated as a second alert under the form.
	expect(screen.getAllByRole("alert")).toHaveLength(1);
	expect(screen.getByLabelText("CPUs").getAttribute("aria-invalid")).not.toBe("true");

	view.rerender(refused("This host has only 4 CPUs."));
	expect(screen.getByLabelText("CPUs").getAttribute("aria-invalid")).toBe("true");
	expect(screen.getByLabelText("Memory").getAttribute("aria-invalid")).not.toBe("true");
});

test("a refusal while the host's size is unknown marks the first of CPUs and Memory that was changed", () => {
	const unknown =
		"The host has not reported its CPUs and memory yet. Try again in a minute.";
	const view = render(
		<LimitsDialog
			open
			onOpenChange={() => undefined}
			current={{ cpu: 2 }}
			ownerName="Alice Example"
			site={null}
			pending={false}
			serverError={unknown}
			onSave={() => undefined}
		/>,
	);
	// Nothing changed yet: the message stays in the footer, on no field.
	expect(screen.getByRole("alert").textContent).toBe(unknown);
	expect(screen.getByLabelText("CPUs").getAttribute("aria-invalid")).not.toBe("true");
	view.unmount();

	const changed = render(
		<LimitsDialog
			open
			onOpenChange={() => undefined}
			current={{ cpu: 2 }}
			ownerName="Alice Example"
			site={null}
			pending={false}
			serverError={null}
			onSave={() => undefined}
		/>,
	);
	fireEvent.change(screen.getByLabelText("Memory"), { target: { value: "8192" } });
	changed.rerender(
		<LimitsDialog
			open
			onOpenChange={() => undefined}
			current={{ cpu: 2 }}
			ownerName="Alice Example"
			site={null}
			pending={false}
			serverError={unknown}
			onSave={() => undefined}
		/>,
	);
	const memory = screen.getByLabelText("Memory");
	expect(memory.getAttribute("aria-invalid")).toBe("true");
	expect(memory.getAttribute("aria-describedby")).toContain("limits-memoryMiB-err");
	expect(document.getElementById("limits-memoryMiB-err")?.textContent).toContain(
		"has not reported",
	);
	expect(screen.getByLabelText("CPUs").getAttribute("aria-invalid")).not.toBe("true");
	// CPUs also changed: it comes first.
	fireEvent.change(screen.getByLabelText("CPUs"), { target: { value: "3" } });
	changed.rerender(
		<LimitsDialog
			open
			onOpenChange={() => undefined}
			current={{ cpu: 2 }}
			ownerName="Alice Example"
			site={null}
			pending={false}
			serverError={`${unknown} `}
			onSave={() => undefined}
		/>,
	);
	expect(screen.getByLabelText("CPUs").getAttribute("aria-invalid")).toBe("true");
	expect(screen.getByLabelText("Memory").getAttribute("aria-invalid")).not.toBe("true");
});

test("an unknown-host refusal stays on its box through other edits and a revert, and clears only when that box is edited", () => {
	const unknown =
		"The host has not reported its CPUs and memory yet. Try again in a minute.";
	const dialog = (serverError: string | null) => (
		<LimitsDialog
			open
			onOpenChange={() => undefined}
			current={{ cpu: 2 }}
			ownerName="Alice Example"
			site={null}
			pending={false}
			serverError={serverError}
			onSave={() => undefined}
		/>
	);
	const view = render(dialog(null));
	fireEvent.change(screen.getByLabelText("CPUs"), { target: { value: "3" } });
	view.rerender(dialog(unknown));
	const cpus = screen.getByLabelText("CPUs");
	expect(cpus.getAttribute("aria-invalid")).toBe("true");
	// An edit to another box leaves the refusal where it is.
	fireEvent.change(screen.getByLabelText("Processes"), { target: { value: "800" } });
	expect(cpus.getAttribute("aria-invalid")).toBe("true");
	// Putting CPUs back to its opening value does not move the message to the footer.
	// The edit is to the refused box, so it is answered and nothing is announced again.
	fireEvent.change(cpus, { target: { value: "2" } });
	expect(cpus.getAttribute("aria-invalid")).not.toBe("true");
	expect(screen.queryByRole("alert")).toBeNull();
});

test("moving a refused box back never re-announces the message in the footer", () => {
	const unknown =
		"The host has not reported its CPUs and memory yet. Try again in a minute.";
	const view = render(
		<LimitsDialog
			open
			onOpenChange={() => undefined}
			current={{ cpu: 2 }}
			ownerName="Alice Example"
			site={null}
			pending={false}
			serverError={null}
			onSave={() => undefined}
		/>,
	);
	fireEvent.change(screen.getByLabelText("CPUs"), { target: { value: "3" } });
	view.rerender(
		<LimitsDialog
			open
			onOpenChange={() => undefined}
			current={{ cpu: 2 }}
			ownerName="Alice Example"
			site={null}
			pending={false}
			serverError={unknown}
			onSave={() => undefined}
		/>,
	);
	expect(screen.getAllByRole("alert")).toHaveLength(1);
	fireEvent.change(screen.getByLabelText("CPUs"), { target: { value: "2" } });
	expect(screen.queryByRole("alert")).toBeNull();
});

test("editing the refused box clears its refusal; another refusal stays in the footer", () => {
	const view = render(refused("This host has only 8192 MiB of memory."));
	fireEvent.change(screen.getByLabelText("Memory"), { target: { value: "4096" } });
	expect(screen.queryByRole("alert")).toBeNull();
	expect(screen.getByLabelText("Memory").getAttribute("aria-invalid")).not.toBe("true");

	view.rerender(refused("The worker is busy."));
	expect(screen.getByRole("alert").textContent).toBe("The worker is busy.");
});

test("the site values come from the Workspace limits settings, not the profile", () => {
	expect(memoryText(4096)).toBe("4,096 MiB (4 GiB)");
	expect(memoryText(3815)).toBe("3,815 MiB (3.7 GiB)");
	expect(memoryText(512)).toBe("512 MiB");
	expect(
		siteLimits({
			workspaceCpu: 2,
			workspaceMemoryMiB: 4096,
			workspaceProcesses: 2000,
			workspaceNetworkUpMbit: 10,
			workspaceNetworkDownMbit: 200,
		}),
	).toEqual({
		cpu: 2,
		memoryMiB: 4096,
		processes: 2000,
		networkUpMbit: 10,
		networkDownMbit: 200,
	});
	// Until the settings load there is nothing to show.
	expect(siteLimits(undefined)).toBeNull();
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

test("the same refusal shows again at its box after the box is edited, saved and refused again", () => {
	const msg = "This host has only 8192 MiB of memory.";
	let saves = 0;
	const dialog = (serverError: string | null, pending = false) => (
		<LimitsDialog
			open
			onOpenChange={() => undefined}
			current={{ cpu: 2, memoryMiB: 99999 }}
			ownerName="Alice Example"
			site={null}
			pending={pending}
			serverError={serverError}
			onSave={() => {
				saves += 1;
			}}
		/>
	);
	const view = render(dialog(msg));
	const memory = screen.getByLabelText("Memory");
	expect(memory.getAttribute("aria-invalid")).toBe("true");
	// Edit the refused box: the refusal is answered and goes away.
	fireEvent.change(memory, { target: { value: "9000" } });
	expect(memory.getAttribute("aria-invalid")).not.toBe("true");
	// Save: the request is pending with no error, then the server refuses with the same message.
	fireEvent.click(screen.getByTestId("limits-save"));
	expect(saves).toBe(1);
	view.rerender(dialog(null, true));
	view.rerender(dialog(msg));
	expect(screen.getByLabelText("Memory").getAttribute("aria-invalid")).toBe("true");
	expect(document.getElementById("limits-memoryMiB-err")?.textContent).toContain(msg);
	expect(screen.getAllByRole("alert")).toHaveLength(1);
});

test("a new refusal with the same message shows at its box even when the box was edited after the last one", () => {
	const msg = "This host has only 8192 MiB of memory.";
	const dialog = (serverError: string | null) => (
		<LimitsDialog
			open
			onOpenChange={() => undefined}
			current={{ cpu: 2, memoryMiB: 99999 }}
			ownerName="Alice Example"
			site={null}
			pending={false}
			serverError={serverError}
			onSave={() => undefined}
		/>
	);
	const view = render(dialog(msg));
	fireEvent.change(screen.getByLabelText("Memory"), { target: { value: "9000" } });
	expect(screen.getByLabelText("Memory").getAttribute("aria-invalid")).not.toBe("true");
	// The error clears and then arrives again, without this dialog's Save in between.
	view.rerender(dialog(null));
	view.rerender(dialog(msg));
	expect(screen.getByLabelText("Memory").getAttribute("aria-invalid")).toBe("true");
	expect(document.getElementById("limits-memoryMiB-err")?.textContent).toContain(msg);
	expect(screen.getAllByRole("alert")).toHaveLength(1);
});
