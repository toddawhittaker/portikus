import type { Project, ProjectOperation } from "@portikus/contracts";
import { ToastProvider } from "@portikus/ui";
import { type QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
	createMemoryHistory,
	createRouter,
	RouterProvider,
} from "@tanstack/react-router";
import { render } from "@testing-library/react";
import type * as React from "react";
import { createQueryClient } from "./api/queryClient.js";
import { setSessionEndedHandler } from "./api/sessionEnded.js";
import { routeTree } from "./router.js";

export { json, stubFetch } from "./test-fetch.js";
export { FakeWebSocket } from "./test-socket.js";

export const USER = {
	id: "11111111-1111-4111-8111-111111111111",
	email: "alice@example.invalid",
	displayName: "Alice Example",
	role: "student" as const,
	mustChangePassword: false,
	mustAcceptUse: false,
	localPassword: false,
	postCourse: false,
	staffOnly: false,
	secondFactor: null,
};

export const WORKSPACE = {
	id: "22222222-2222-4222-8222-222222222222",
	ownerUserId: USER.id,
	label: "tw7",
	state: "running" as const,
	desiredState: "running" as const,
	incusInstanceName: "ws-alice",
	imageVersion: "2026.09.3",
	quotaConfig: { homeGiB: 10, dockerGiB: 10 },
	pendingOperation: null,
	errorCode: null,
	errorMessage: null,
	activeConnections: 1,
	lastActiveConnectionAt: null,
	shutdownDeadline: null,
	archivedAt: null,
	cpuThrottle: null,
	memoryFlag: null,
	idleStopAt: null,
	lastActivityAt: null,
	keepRunningUntil: null,
	keepRunningMaxHours: 12,
	voiceInputEnabled: true,
	stateVerified: true,
	networkThrottle: null,
	networkUpMbit: 10,
	networkDownMbit: 200,
	createdAt: "2026-01-01T00:00:00.000Z",
	updatedAt: "2026-01-01T00:00:00.000Z",
};

export function project(overrides: Partial<Project> = {}) {
	return {
		id: "44444444-4444-4444-8444-444444444444",
		workspaceId: WORKSPACE.id,
		slug: "todo-api",
		name: "todo-api",
		path: "/home/student/projects/todo-api",
		state: "active" as const,
		source: "new" as const,
		isGitRepo: true,
		missing: false,
		createdAt: "2026-01-01T00:00:00.000Z",
		archivedAt: null,
		...overrides,
	};
}

/** A slow project request's operation, as the API reports it. */
export function operation(overrides: Partial<ProjectOperation> = {}) {
	return {
		id: "66666666-6666-4666-8666-666666666666",
		kind: "create" as const,
		state: "running" as const,
		projectId: null,
		pointId: null,
		startedAt: "2026-01-01T00:00:00.000Z",
		finishedAt: null,
		project: null,
		error: null,
		...overrides,
	};
}

/** Renders the real route tree at `path` with a memory history. */
export function renderApp(path: string) {
	const router = createRouter({
		routeTree,
		history: createMemoryHistory({ initialEntries: [path] }),
	});
	setSessionEndedHandler(() => {
		void router.navigate({ to: "/session-ended" });
	});
	const queryClient = createQueryClient();
	const { unmount } = render(
		<QueryClientProvider client={queryClient}>
			<ToastProvider>
				{/* biome-ignore lint/suspicious/noExplicitAny: the test router is not the registered one */}
				<RouterProvider router={router as any} />
			</ToastProvider>
		</QueryClientProvider>,
	);
	return { router, unmount };
}

/**
 * Renders one component with a QueryClient, for the dialogs. The client is
 * returned so a test can refetch the way the project events socket does.
 */
export function renderWithQuery(ui: React.ReactElement): QueryClient {
	// A handler left by an earlier renderApp must not navigate a dead router.
	setSessionEndedHandler(() => {});
	const queryClient = createQueryClient();
	render(
		<QueryClientProvider client={queryClient}>
			<ToastProvider>{ui}</ToastProvider>
		</QueryClientProvider>,
	);
	return queryClient;
}

/** The open toggletip's visible panel, which is hidden from assistive technology by design. */
export function openToggletip(): HTMLElement {
	const tip = document.querySelector<HTMLElement>(
		".pk-toggletip-content[data-state='open']",
	);
	if (!tip) throw new Error("No toggletip is open");
	return tip;
}
