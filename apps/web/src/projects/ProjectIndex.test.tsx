import { act, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import {
	FakeWebSocket,
	json,
	project,
	renderApp,
	stubFetch,
	USER,
	WORKSPACE,
} from "../test-utils.js";
import { projectToOpen, rememberProject } from "./ProjectIndex.js";

const FIRST = project({ id: "44444444-4444-4444-8444-444444444444", name: "alpha" });
const SECOND = project({ id: "55555555-5555-4555-8555-555555555555", name: "bravo" });
const KEY = `portikus.lastProject.${WORKSPACE.id}`;

beforeEach(() => {
	localStorage.clear();
	FakeWebSocket.reset();
});
afterEach(() => vi.unstubAllGlobals());

test("with nothing remembered, the first project opens", () => {
	expect(projectToOpen(WORKSPACE.id, [FIRST, SECOND])).toBe(FIRST);
});

test("the remembered project opens when it is still in the active list", () => {
	rememberProject(WORKSPACE.id, SECOND.id);
	expect(localStorage.getItem(KEY)).toBe(SECOND.id);
	expect(projectToOpen(WORKSPACE.id, [FIRST, SECOND])).toBe(SECOND);
});

test("a remembered project that has since been removed falls back to the first", () => {
	rememberProject(WORKSPACE.id, "99999999-9999-4999-8999-999999999999");
	expect(projectToOpen(WORKSPACE.id, [FIRST, SECOND])).toBe(FIRST);
});

test("another workspace's remembered project is not used", () => {
	rememberProject("33333333-3333-4333-8333-333333333333", SECOND.id);
	expect(projectToOpen(WORKSPACE.id, [FIRST, SECOND])).toBe(FIRST);
});

test("blocked storage falls back to the first project and never throws", () => {
	const blocked = () => {
		throw new DOMException("blocked", "SecurityError");
	};
	vi.stubGlobal("localStorage", { getItem: blocked, setItem: blocked });
	expect(() => rememberProject(WORKSPACE.id, SECOND.id)).not.toThrow();
	expect(projectToOpen(WORKSPACE.id, [FIRST, SECOND])).toBe(FIRST);
});

test("an empty list opens nothing", () => {
	rememberProject(WORKSPACE.id, SECOND.id);
	expect(projectToOpen(WORKSPACE.id, [])).toBeUndefined();
});

function stubProjects() {
	stubFetch((url) => {
		if (url === "/auth/me") return json(200, USER);
		if (url.endsWith("/templates")) return json(200, { templates: [] });
		if (url.includes("/projects")) return json(200, { projects: [FIRST, SECOND] });
		throw new Error(`unexpected request: ${url}`);
	});
	vi.stubGlobal("WebSocket", FakeWebSocket);
}

/** The centre pane shows its route once the server has said the workspace is running. */
async function workspaceRunning() {
	FakeWebSocket.reset();
	await waitFor(() => expect(FakeWebSocket.last).not.toBeNull());
	act(() =>
		FakeWebSocket.last?.onmessage?.({
			data: JSON.stringify({ type: "workspace", workspace: WORKSPACE }),
		}),
	);
}

test("opening a project remembers it, and the workspace address then opens it", async () => {
	stubProjects();
	const { unmount } = renderApp(`/workspaces/${WORKSPACE.id}/projects/${SECOND.id}`);
	await workspaceRunning();
	await waitFor(() => expect(localStorage.getItem(KEY)).toBe(SECOND.id));
	unmount();

	const second = renderApp(`/workspaces/${WORKSPACE.id}`);
	await workspaceRunning();
	await waitFor(() =>
		expect(second.router.state.location.pathname).toBe(
			`/workspaces/${WORKSPACE.id}/projects/${SECOND.id}`,
		),
	);
});

test("the workspace address opens the first project when none was remembered", async () => {
	stubProjects();
	const { router } = renderApp(`/workspaces/${WORKSPACE.id}`);
	await workspaceRunning();
	await waitFor(() =>
		expect(router.state.location.pathname).toBe(
			`/workspaces/${WORKSPACE.id}/projects/${FIRST.id}`,
		),
	);
});
