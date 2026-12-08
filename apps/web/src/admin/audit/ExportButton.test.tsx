import type { StepUpNeed } from "@portikus/contracts";
import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { setStepUpPrompt } from "../../api/stepUpPrompt.js";
import { json, renderWithQuery, stubFetch } from "../../test-utils.js";
import { EXPORT_INCOMPLETE } from "../incident/queries.js";
import { ExportButton } from "./ExportButton.js";

/**
 * The Download button on the Audit tab (SPEC.md sections 5.3, 20.1 and 24.11):
 * confirmed, then proved every time, then the filter's rows are saved as a
 * JSON Lines file.
 */

const NONE = { workspace: "", user: "", action: "" };
const WORKSPACE_ID = "22222222-2222-4222-8222-222222222222";
const ND_JSON = '{"id":2}\n{"id":1}\n';

let owed: boolean;
let needs: StepUpNeed[];
let proof: "proved" | "cancelled";
let exported: { url: string; method: string; body: unknown }[];
let answer: () => Response;
let clicked: HTMLAnchorElement[];

beforeEach(() => {
	owed = true;
	needs = [];
	exported = [];
	clicked = [];
	proof = "proved";
	answer = () =>
		new Response(ND_JSON, {
			status: 200,
			headers: {
				"content-type": "application/x-ndjson",
				"content-disposition": 'attachment; filename="portikus-audit-2026-12-08.jsonl"',
			},
		});
	setStepUpPrompt(async (need) => {
		needs.push(need);
		return proof === "proved";
	});
	stubFetch((url, init) => {
		if (url === "/me/step-up") {
			return json(200, { needed: owed, windowExpiresAt: null, passkey: false });
		}
		exported.push({
			url,
			method: init?.method ?? "GET",
			body: init?.body ? JSON.parse(String(init.body)) : null,
		});
		return answer();
	});
	vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (
		this: HTMLAnchorElement,
	) {
		clicked.push(this);
	});
	URL.createObjectURL = vi.fn(() => "blob:audit");
	URL.revokeObjectURL = vi.fn();
});

afterEach(() => {
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
	setStepUpPrompt(null);
});

async function openDialog() {
	fireEvent.click(screen.getByTestId("audit-export"));
	return await screen.findByTestId("audit-export-dialog");
}

test("the button is named for what it saves and says nothing is sent until confirmed", async () => {
	renderWithQuery(<ExportButton filters={NONE} />);
	expect(screen.getByRole("button", { name: /^Download/ }).textContent).toContain(
		"audit events as a file",
	);
	const dialog = await openDialog();
	expect(screen.getByRole("alertdialog", { name: "Download the audit trail?" })).toBe(
		dialog,
	);
	expect(dialog.textContent).toContain("every audit event, newest first");
	expect(dialog.textContent).toContain("Portikus records that you made it");
	expect(exported).toEqual([]);
	expect(needs).toEqual([]);
});

test("with a filter applied the dialog says the file is that part of the trail", async () => {
	renderWithQuery(<ExportButton filters={{ ...NONE, action: "user." }} />);
	const dialog = await openDialog();
	expect(dialog.textContent).toContain("matches the filters now applied");
});

test("confirming asks for the audit_export proof, then saves the file", async () => {
	renderWithQuery(
		<ExportButton
			filters={{ workspace: WORKSPACE_ID, user: "", action: "workspace." }}
		/>,
	);
	const dialog = await openDialog();
	fireEvent.click(within(dialog).getByTestId("dialog-confirm"));
	await waitFor(() => expect(clicked).toHaveLength(1));
	expect(needs).toEqual([{ kind: "every_time", purpose: "audit_export" }]);
	expect(exported).toEqual([
		{
			url: "/admin/audit/export",
			method: "POST",
			// The filter as applied, and no paging.
			body: { workspace: WORKSPACE_ID, action: "workspace." },
		},
	]);
	expect(clicked[0]?.download).toBe("portikus-audit-2026-12-08.jsonl");
	expect(clicked[0]?.href).toBe("blob:audit");
	expect(await screen.findByText("Audit trail downloaded")).toBeTruthy();
	expect(
		screen.getByText("Your browser saved portikus-audit-2026-12-08.jsonl."),
	).toBeTruthy();
	await waitFor(() => expect(screen.queryByTestId("audit-export-dialog")).toBeNull());
});

test("a session that owes no proof goes straight to the file", async () => {
	owed = false;
	renderWithQuery(<ExportButton filters={NONE} />);
	const dialog = await openDialog();
	fireEvent.click(within(dialog).getByTestId("dialog-confirm"));
	await waitFor(() => expect(clicked).toHaveLength(1));
	expect(needs).toEqual([]);
});

test("cancelling the proof saves nothing and leaves the dialog to try again", async () => {
	proof = "cancelled";
	renderWithQuery(<ExportButton filters={NONE} />);
	const dialog = await openDialog();
	fireEvent.click(within(dialog).getByTestId("dialog-confirm"));
	await waitFor(() => expect(needs).toHaveLength(1));
	expect(exported).toEqual([]);
	expect(clicked).toEqual([]);
	expect(screen.getByTestId("audit-export-dialog")).toBe(dialog);
	expect(within(dialog).queryByRole("alert")).toBeNull();
	// Trying again asks again: the proof is every time.
	proof = "proved";
	fireEvent.click(within(dialog).getByTestId("dialog-confirm"));
	await waitFor(() => expect(clicked).toHaveLength(1));
	expect(needs).toHaveLength(2);
});

test("a refusal is read in the dialog and saves nothing", async () => {
	answer = () =>
		json(503, { code: "INTERNAL", message: "The audit trail could not be read." });
	renderWithQuery(<ExportButton filters={NONE} />);
	const dialog = await openDialog();
	fireEvent.click(within(dialog).getByTestId("dialog-confirm"));
	const alert = await within(dialog).findByRole("alert");
	expect(alert.textContent).toBe("The audit trail could not be read.");
	expect(clicked).toEqual([]);
});

test("Cancel closes the dialog and sends nothing", async () => {
	renderWithQuery(<ExportButton filters={NONE} />);
	const dialog = await openDialog();
	fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
	await waitFor(() => expect(screen.queryByTestId("audit-export-dialog")).toBeNull());
	expect(exported).toEqual([]);
	expect(needs).toEqual([]);
});

test("a connection that drops before the answer saves nothing and says so", async () => {
	renderWithQuery(<ExportButton filters={NONE} />);
	const dialog = await openDialog();
	stubFetch((url) => {
		if (url === "/me/step-up") {
			return json(200, { needed: false, windowExpiresAt: null, passkey: false });
		}
		throw new TypeError("network error");
	});
	fireEvent.click(within(dialog).getByTestId("dialog-confirm"));
	const alert = await within(dialog).findByRole("alert");
	expect(alert.textContent).toBe(EXPORT_INCOMPLETE);
	expect(clicked).toEqual([]);
});

test("a stream that fails part way saves no partial file and says the export did not complete", async () => {
	answer = () => {
		const body = new ReadableStream({
			start(controller) {
				controller.enqueue(new TextEncoder().encode('{"id":2}\n'));
				controller.error(new TypeError("network error"));
			},
		});
		return new Response(body, {
			status: 200,
			headers: {
				"content-type": "application/x-ndjson",
				"content-disposition": 'attachment; filename="portikus-audit-2026-12-08.jsonl"',
			},
		});
	};
	renderWithQuery(<ExportButton filters={NONE} />);
	const dialog = await openDialog();
	fireEvent.click(within(dialog).getByTestId("dialog-confirm"));
	const alert = await within(dialog).findByRole("alert");
	expect(alert.textContent).toBe(EXPORT_INCOMPLETE);
	expect(clicked).toEqual([]);
	expect(URL.createObjectURL).not.toHaveBeenCalled();
	expect(screen.queryByText("Audit trail downloaded")).toBeNull();
	// The dialog stays, so it can be tried again.
	expect(screen.getByTestId("audit-export-dialog")).toBe(dialog);
});
