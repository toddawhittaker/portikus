import type { StepUpNeed } from "@portikus/contracts";
import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { setStepUpPrompt } from "../../api/stepUpPrompt.js";
import { json, renderWithQuery, stubFetch } from "../../test-utils.js";
import { IncidentSection } from "./IncidentSection.js";

/**
 * The incident controls (SPEC.md sections 5.3, 20.1 and 24.11): each switch is
 * confirmed, refused until a proof made for it is given, then saved on its own.
 */

type Which = "audit-hold" | "staff-only";

let state: { auditRetentionHold: boolean; staffOnly: boolean };
let puts: { url: string; body: unknown }[];
let needs: StepUpNeed[];
let proof: boolean;
/** Whether the next PUT is refused for want of a proof, once. */
let refuse: boolean;
let failure: Response | null;
let readFails: boolean;

const NEED: Record<Which, StepUpNeed> = {
	"audit-hold": { kind: "every_time", purpose: "audit_hold" },
	"staff-only": { kind: "every_time", purpose: "staff_only" },
};

beforeEach(() => {
	state = { auditRetentionHold: false, staffOnly: false };
	puts = [];
	needs = [];
	proof = true;
	refuse = true;
	failure = null;
	readFails = false;
	setStepUpPrompt(async (need) => {
		needs.push(need);
		if (proof) refuse = false;
		return proof;
	});
	stubFetch((url, init) => {
		if (url === "/admin/incident") {
			return readFails
				? json(500, { code: "INTERNAL", message: "The server did not answer." })
				: json(200, state);
		}
		const which = url.endsWith("/audit-hold") ? "audit-hold" : "staff-only";
		const body = JSON.parse(String(init?.body ?? "{}")) as { on: boolean };
		if (refuse) {
			return json(403, {
				code: "STEP_UP_REQUIRED",
				message: "Confirm it's you first.",
				stepUp: NEED[which],
			});
		}
		puts.push({ url, body });
		if (failure) return failure;
		if (which === "audit-hold") state.auditRetentionHold = body.on;
		else state.staffOnly = body.on;
		return json(204, null);
	});
});

afterEach(() => {
	vi.unstubAllGlobals();
	setStepUpPrompt(null);
});

const row = (which: Which) => screen.findByTestId(`incident-${which}`);
/** By test id, since a switch behind an open dialog is hidden from the role queries. */
const sw = (which: Which) => screen.getByTestId(`incident-${which}-switch`);
const flip = async (which: Which) => {
	const found = await row(which);
	fireEvent.click(within(found).getByRole("switch"));
	return await screen.findByTestId(`incident-${which}-dialog`);
};

test("the section lists both switches with what each does, off by default", async () => {
	renderWithQuery(<IncidentSection />);
	expect(
		await screen.findByRole("heading", { name: "Incident controls" }),
	).toBeTruthy();
	const hold = within(await row("audit-hold")).getByRole("switch", {
		name: "Keep audit records past 365 days",
	});
	const staff = within(await row("staff-only")).getByRole("switch", {
		name: "Open Portikus to staff only",
	});
	expect(hold.getAttribute("aria-checked")).toBe("false");
	expect(staff.getAttribute("aria-checked")).toBe("false");
	expect(hold.getAttribute("aria-describedby")).toBeTruthy();
	expect(screen.queryByTestId("incident-staff-only-active")).toBeNull();
});

test("a switch that is on is read as on, with the state said in words", async () => {
	state = { auditRetentionHold: true, staffOnly: true };
	renderWithQuery(<IncidentSection />);
	const staff = within(await row("staff-only")).getByRole("switch");
	expect(staff.getAttribute("aria-checked")).toBe("true");
	expect(
		(await screen.findByTestId("incident-staff-only-active")).textContent,
	).toContain("students see a message and Sign out");
	expect(
		(await screen.findByTestId("incident-audit-hold-active")).textContent,
	).toContain("no audit record is being deleted");
});

test("flipping a switch only asks; nothing is sent and the switch has not moved", async () => {
	renderWithQuery(<IncidentSection />);
	const dialog = await flip("staff-only");
	expect(
		screen.getByRole("alertdialog", { name: "Open Portikus to staff only?" }),
	).toBe(dialog);
	expect(dialog.textContent).toContain(
		"Workspaces keep running and nothing is deleted",
	);
	expect(sw("staff-only").getAttribute("aria-checked")).toBe("false");
	expect(puts).toEqual([]);
	expect(needs).toEqual([]);
});

test("confirming staff only asks for its proof, then saves and moves the switch", async () => {
	renderWithQuery(<IncidentSection />);
	const dialog = await flip("staff-only");
	fireEvent.click(within(dialog).getByTestId("dialog-confirm"));
	await waitFor(() => expect(puts).toHaveLength(1));
	expect(needs).toEqual([NEED["staff-only"]]);
	expect(puts).toEqual([{ url: "/admin/incident/staff-only", body: { on: true } }]);
	expect(await screen.findByText("Staff only is on")).toBeTruthy();
	await waitFor(() =>
		expect(screen.queryByTestId("incident-staff-only-dialog")).toBeNull(),
	);
	await waitFor(() =>
		expect(sw("staff-only").getAttribute("aria-checked")).toBe("true"),
	);
});

test("the hold saves on its own and leaves the other switch alone", async () => {
	renderWithQuery(<IncidentSection />);
	const dialog = await flip("audit-hold");
	expect(dialog.textContent).toContain("older than 365 days");
	fireEvent.click(within(dialog).getByTestId("dialog-confirm"));
	await waitFor(() => expect(puts).toHaveLength(1));
	expect(needs).toEqual([NEED["audit-hold"]]);
	expect(puts).toEqual([{ url: "/admin/incident/audit-hold", body: { on: true } }]);
	expect(await screen.findByText("Audit retention hold is on")).toBeTruthy();
	expect(state.staffOnly).toBe(false);
});

test("turning a switch off is confirmed and proved the same way", async () => {
	state = { auditRetentionHold: false, staffOnly: true };
	renderWithQuery(<IncidentSection />);
	const dialog = await flip("staff-only");
	expect(screen.getByRole("alertdialog", { name: "Let students back in?" })).toBe(
		dialog,
	);
	fireEvent.click(within(dialog).getByTestId("dialog-confirm"));
	await waitFor(() => expect(puts).toHaveLength(1));
	expect(puts[0]?.body).toEqual({ on: false });
	expect(needs).toEqual([NEED["staff-only"]]);
	expect(await screen.findByText("Staff only is off")).toBeTruthy();
});

test("cancelling the dialog changes nothing and asks for no proof", async () => {
	renderWithQuery(<IncidentSection />);
	const dialog = await flip("audit-hold");
	fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
	await waitFor(() =>
		expect(screen.queryByTestId("incident-audit-hold-dialog")).toBeNull(),
	);
	expect(puts).toEqual([]);
	expect(needs).toEqual([]);
	expect(sw("audit-hold").getAttribute("aria-checked")).toBe("false");
});

test("cancelling the proof saves nothing, leaves the dialog, and asks again next time", async () => {
	proof = false;
	renderWithQuery(<IncidentSection />);
	const dialog = await flip("staff-only");
	fireEvent.click(within(dialog).getByTestId("dialog-confirm"));
	await waitFor(() => expect(needs).toHaveLength(1));
	expect(puts).toEqual([]);
	expect(screen.getByTestId("incident-staff-only-dialog")).toBe(dialog);
	proof = true;
	fireEvent.click(within(dialog).getByTestId("dialog-confirm"));
	await waitFor(() => expect(puts).toHaveLength(1));
	expect(needs).toHaveLength(2);
});

test("a refusal is read in the dialog and the switch stays where it was", async () => {
	refuse = false;
	failure = json(404, { code: "NOT_FOUND", message: "Settings are not ready yet." });
	renderWithQuery(<IncidentSection />);
	const dialog = await flip("audit-hold");
	fireEvent.click(within(dialog).getByTestId("dialog-confirm"));
	expect((await within(dialog).findByRole("alert")).textContent).toBe(
		"Settings are not ready yet.",
	);
	expect(sw("audit-hold").getAttribute("aria-checked")).toBe("false");
});

test("a section that cannot be read says so and offers to try again", async () => {
	readFails = true;
	renderWithQuery(<IncidentSection />);
	expect(await screen.findByText(/These settings could not be loaded/)).toBeTruthy();
	readFails = false;
	fireEvent.click(screen.getByRole("button", { name: "Load again" }));
	expect(await row("audit-hold")).toBeTruthy();
});
