import * as crypto from "node:crypto";
import { expect, type Locator, type Page } from "@playwright/test";
import { FAKE_AGENT_URL } from "../ports";
import { query } from "./database";

/**
 * Answer a workspace's pending administrator stop as the worker would, with
 * the outcome the host saw (ADR 0087); the worker does not run here. Returns
 * the signal that was asked for.
 */
export async function answerProcessStop(
	workspaceId: string,
	outcome: "not_found" | "changed" | "protected" | "exited" | "running" | "failed",
): Promise<string> {
	let id = "";
	let signal = "";
	await expect
		.poll(async () => {
			const rows = await query<{ id: string; signal: string }>(
				"select id, signal from workspace_process_stops where workspace_id = $1 and done_at is null",
				[workspaceId],
			);
			id = rows[0]?.id ?? "";
			signal = rows[0]?.signal ?? "";
			return id;
		})
		.not.toBe("");
	await query(
		"update workspace_process_stops set outcome = $2, done_at = now() where id = $1",
		[id, outcome],
	);
	return signal;
}

export async function setWorkspaceState(
	workspaceId: string,
	state: string,
): Promise<void> {
	await query("update workspaces set state = $2, updated_at = now() where id = $1", [
		workspaceId,
		state,
	]);
}

/**
 * Wait until the saved layout holds a leaf for this terminal. The browser
 * writes the layout at most once a second (SPEC.md §7.5), and an ended
 * terminal with no saved pane is listing history rather than a tab
 * (SPEC.md §9.7), so a test that ends a terminal and then expects its tab
 * or pane back has to wait for the write first.
 */
export async function waitForSavedLeaf(
	projectId: string,
	terminalId: string,
): Promise<void> {
	await expect
		.poll(
			async () => {
				const rows = await query<{ layout: unknown }>(
					"select layout from projects where id = $1",
					[projectId],
				);
				return JSON.stringify(rows[0]?.layout ?? null).includes(terminalId);
			},
			{ timeout: 15_000 },
		)
		.toBe(true);
}

/** Mark a terminal ended, the way stopping a workspace does. */
export async function endTerminal(terminalId: string): Promise<void> {
	await query("update terminals set ended_at = now() where id = $1", [terminalId]);
}

export type AgentState = "working" | "needs-input" | "finished";

/** Replace the coding-agent states the fake agent reports; each post is the whole list. */
export async function setAgents(
	workspaceId: string,
	terminals: { terminalId: string; agent: "claude" | "codex"; state: AgentState }[],
): Promise<void> {
	const response = await fetch(`${FAKE_AGENT_URL}/__test/coding-agents`, {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ key: workspaceId, terminals }),
	});
	if (!response.ok)
		throw new Error(`the fake agent refused the states: ${response.status}`);
}

/**
 * Resolves when the page's workspace socket brings a coding-agents list with
 * an agent working. The connection's first list is its baseline, so a later
 * change is news (SPEC.md §8.5). Call it before the page opens the socket.
 */
export function agentsSeenWorking(page: Page): Promise<void> {
	return new Promise((resolve) => {
		page.on("websocket", (socket) => {
			if (!/\/workspaces\/[^/]+\/ws$/.test(socket.url())) return;
			socket.on("framereceived", ({ payload }) => {
				const text = String(payload);
				if (text.includes('"coding-agents"') && text.includes('"working"')) resolve();
			});
		});
	});
}

export async function terminalIds(
	workspaceId: string,
	projectId?: string,
): Promise<string[]> {
	const rows = projectId
		? await query<{ id: string }>(
				`select id from terminals where workspace_id = $1 and project_id = $2
				 order by position`,
				[workspaceId, projectId],
			)
		: await query<{ id: string }>(
				"select id from terminals where workspace_id = $1 order by position",
				[workspaceId],
			);
	return rows.map((row) => row.id);
}

/** The web route of a workspace, and of one project inside it. */
export function workspacePath(workspaceId: string, projectId?: string): string {
	return projectId
		? `/workspaces/${workspaceId}/projects/${projectId}`
		: `/workspaces/${workspaceId}`;
}

/** The work area's tab strip. */
export function workTabs(page: Page): Locator {
	return page.getByTestId("work-tabs");
}

/** Open a new terminal from the launcher menu. */
export async function newTerminal(page: Page): Promise<void> {
	await page.getByTestId("launcher").click();
	await page.getByRole("menuitem", { name: "Terminal", exact: true }).click();
}

/** Wait for a pane's terminal WebSocket to be open. */
export async function expectConnected(page: Page, terminalId: string): Promise<void> {
	await expect(
		page.locator(`[data-testid=terminal-pane-${terminalId}]`),
	).toHaveAttribute("data-connected", "true", { timeout: 15_000 });
}

/**
 * Push one events frame to every browser watching this project, the way a
 * change on disk would (SPEC.md §11.4). Returns how many sockets got it.
 */
export async function pushEvent(
	workspaceId: string,
	slug: string,
	frame: unknown,
): Promise<number> {
	const response = await fetch(`${FAKE_AGENT_URL}/__test/events`, {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ key: workspaceId, slug, frame }),
	});
	if (!response.ok) {
		throw new Error(`the fake agent refused the event: ${response.status}`);
	}
	return ((await response.json()) as { sent: number }).sent;
}

type StorageFigure = { usedBytes: number; totalBytes: number } | null;

/**
 * Set the storage figures the fake agent reports in `/usage` for one
 * workspace (SPEC.md §19.2). A class left out reports null.
 */
export async function seedStorage(
	workspaceId: string,
	figures: { home?: StorageFigure; docker?: StorageFigure; recovery?: StorageFigure },
): Promise<void> {
	const response = await fetch(`${FAKE_AGENT_URL}/__test/storage`, {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ key: workspaceId, ...figures }),
	});
	if (!response.ok) {
		throw new Error(`the fake agent refused the storage seed: ${response.status}`);
	}
}

/** Make this workspace's next recovery points fail as full, or stop doing so. */
export async function setRecoveryFull(
	workspaceId: string,
	full: boolean,
): Promise<void> {
	const response = await fetch(`${FAKE_AGENT_URL}/__test/recovery`, {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ key: workspaceId, storageFull: full }),
	});
	if (!response.ok) {
		throw new Error(`the fake agent refused the recovery seed: ${response.status}`);
	}
}

/** Make this workspace's restores fail as partly done (RESTORE_INCOMPLETE). */
export async function setRestoreIncomplete(workspaceId: string): Promise<void> {
	const response = await fetch(`${FAKE_AGENT_URL}/__test/recovery`, {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ key: workspaceId, restoreIncomplete: true }),
	});
	if (!response.ok) {
		throw new Error(`the fake agent refused the recovery seed: ${response.status}`);
	}
}

/**
 * Wait until a terminal has echoed a marker typed now. Input frames reach the
 * agent in order, so anything an earlier action typed shows before the marker
 * does; an assertion that something was not typed is safe after this returns.
 */
export async function waitForTerminalEcho(
	page: Page,
	terminalId: string,
): Promise<void> {
	const marker = `settled-${crypto.randomUUID().slice(0, 8)}`;
	const pane = page.locator(`[data-testid=terminal-pane-${terminalId}]`);
	await pane.locator(".xterm-screen").click();
	await page.keyboard.insertText(marker);
	await expect(pane.locator(".xterm-rows")).toContainText(marker);
}

/** Put lines on a fake-agent terminal's screen without typing for them. */
export async function printLines(terminalId: string, lines: string[]): Promise<void> {
	const response = await fetch(
		`${FAKE_AGENT_URL}/__test/terminals/${terminalId}/output`,
		{
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ lines }),
		},
	);
	if (!response.ok) throw new Error(`could not print lines: ${response.status}`);
}
