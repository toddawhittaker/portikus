import { act, render, screen, waitFor } from "@testing-library/react";
import { type ReactNode, Suspense } from "react";
import { afterEach, expect, test, vi } from "vitest";
import { lazyPage } from "./router.js";
import {
	FakeWebSocket,
	json,
	project,
	renderApp,
	stubFetch,
	USER,
	WORKSPACE,
} from "./test-utils.js";

afterEach(() => {
	vi.unstubAllGlobals();
	FakeWebSocket.reset();
});

test("signed out, the front page offers the institution sign-in", async () => {
	stubFetch((url) => {
		if (url === "/auth/me") return json(401, { code: "UNAUTHORIZED", message: "no" });
		throw new Error(`unexpected request: ${url}`);
	});

	renderApp("/");

	const link = await screen.findByTestId("signin");
	expect(link.getAttribute("href")).toBe("/auth/login");
	// Each page names the browser tab.
	expect(document.title).toBe("Sign in, Portikus");
});

test("signed in, the front page goes to the student's workspace", async () => {
	stubFetch((url, init) => {
		if (url === "/auth/me") return json(200, USER);
		if (url === "/workspaces" && init?.method === "POST") return json(201, WORKSPACE);
		if (url.endsWith("/templates")) return json(200, { templates: [] });
		if (url.includes("/projects")) return json(200, { projects: [project()] });
		throw new Error(`unexpected request: ${url}`);
	});
	vi.stubGlobal("WebSocket", FakeWebSocket);

	const { router } = renderApp("/");

	await waitFor(() =>
		expect(router.state.location.pathname).toBe(`/workspaces/${WORKSPACE.id}`),
	);
});

test("an administrator goes to the administration page and gets no workspace", async () => {
	const fetch = stubFetch((url, init) => {
		if (url === "/auth/me") return json(200, { ...USER, role: "administrator" });
		if (url === "/workspaces" && init?.method === "POST") return json(201, WORKSPACE);
		return json(200, {});
	});

	const { router } = renderApp("/");

	await waitFor(() => expect(router.state.location.pathname).toBe("/admin"));
	await screen.findByTestId("open-my-workspace-status");
	const posted = fetch.mock.calls.some(
		([url, init]) => url === "/workspaces" && init?.method === "POST",
	);
	expect(posted).toBe(false);
});

test("an instructor still goes to their workspace", async () => {
	stubFetch((url, init) => {
		if (url === "/auth/me") return json(200, { ...USER, role: "instructor" });
		if (url === "/workspaces" && init?.method === "POST") return json(201, WORKSPACE);
		if (url.endsWith("/templates")) return json(200, { templates: [] });
		if (url.includes("/projects")) return json(200, { projects: [project()] });
		return json(200, {});
	});
	vi.stubGlobal("WebSocket", FakeWebSocket);

	const { router } = renderApp("/");

	await waitFor(() =>
		expect(router.state.location.pathname).toBe(`/workspaces/${WORKSPACE.id}`),
	);
});

test("an account without access lands on the not-authorized page", async () => {
	stubFetch((url) => {
		if (url === "/auth/me") {
			return json(403, {
				code: "FORBIDDEN",
				message: "Your account is not authorized to use Portikus",
			});
		}
		throw new Error(`unexpected request: ${url}`);
	});

	const { router } = renderApp("/");

	await waitFor(() => expect(router.state.location.pathname).toBe("/not-authorized"));
	expect(screen.getByTestId("page-not-authorized")).toBeDefined();
	expect(document.title).toBe("Not authorized, Portikus");
});

for (const role of ["student", "instructor"] as const) {
	test(`a signed-in ${role} opening /admin is told it is for administrators`, async () => {
		stubFetch((url) => {
			if (url === "/auth/me") return json(200, { ...USER, role });
			throw new Error(`unexpected request: ${url}`);
		});

		const { router } = renderApp("/admin/users");

		await waitFor(() =>
			expect(router.state.location.pathname).toBe("/for-administrators"),
		);
		const page = screen.getByTestId("page-administrators-only");
		expect(screen.getByRole("heading", { level: 1 }).textContent).toBe(
			"This page is for administrators",
		);
		expect(
			screen.getByRole("link", { name: "Open my workspace" }).getAttribute("href"),
		).toBe("/");
		// The account has access, so nothing here is about groups or signing out.
		expect(screen.queryByRole("button", { name: "Sign out" })).toBeNull();
		expect(page.textContent).not.toContain("groups");
		expect(document.title).toBe("For administrators, Portikus");
	});
}

test("an account without access opening /admin still lands on the not-authorized page", async () => {
	stubFetch((url) => {
		if (url === "/auth/me") return json(403, { code: "FORBIDDEN", message: "no" });
		throw new Error(`unexpected request: ${url}`);
	});

	const { router } = renderApp("/admin");

	await waitFor(() => expect(router.state.location.pathname).toBe("/not-authorized"));
});

test("a 401 from a data request ends the session", async () => {
	stubFetch((url) => {
		if (url === "/auth/me") return json(200, USER);
		if (url.endsWith("/templates")) return json(200, { templates: [] });
		if (url.includes("/projects")) {
			return json(401, { code: "UNAUTHORIZED", message: "no session" });
		}
		throw new Error(`unexpected request: ${url}`);
	});
	vi.stubGlobal("WebSocket", FakeWebSocket);

	const { router } = renderApp(`/workspaces/${WORKSPACE.id}`);

	await waitFor(() => expect(router.state.location.pathname).toBe("/session-ended"));
	expect(screen.getByTestId("page-session-ended")).toBeDefined();
	expect(document.title).toBe("Session ended, Portikus");
});

test("the files route hands over to the project screen with the file to open", async () => {
	// SPEC.md §14.9: a `path:line` link from a terminal lands in the editor.
	stubFetch((url) => {
		if (url === "/auth/me") return json(200, USER);
		if (url.endsWith("/templates")) return json(200, { templates: [] });
		if (url.includes("/projects")) return json(200, { projects: [project()] });
		throw new Error(`unexpected request: ${url}`);
	});
	vi.stubGlobal("WebSocket", FakeWebSocket);

	const { router } = renderApp(
		`/workspaces/${WORKSPACE.id}/projects/${project().id}/files?path=src/app.ts&line=3`,
	);

	await waitFor(() =>
		expect(router.state.location.pathname).toBe(
			`/workspaces/${WORKSPACE.id}/projects/${project().id}`,
		),
	);
	expect(router.state.location.search).toEqual({ open: "src/app.ts", line: 3 });
});

test("the project screen names the tab after the project", async () => {
	stubProject();

	renderApp(`/workspaces/${WORKSPACE.id}/projects/${project().id}`);

	await waitFor(() => expect(document.title).toBe("todo-api, Portikus"));
});

/** The stubs every link test needs: the user, the templates and the project. */
function stubProject() {
	stubFetch((url) => {
		if (url === "/auth/me") return json(200, USER);
		if (url.endsWith("/templates")) return json(200, { templates: [] });
		if (url.includes("/projects")) return json(200, { projects: [project()] });
		throw new Error(`unexpected request: ${url}`);
	});
	vi.stubGlobal("WebSocket", FakeWebSocket);
}

test("an open link that leaves the project opens nothing", async () => {
	// SPEC.md §14.9, §24.6: `?open=` is a project path or it is nothing.
	stubProject();

	const { router } = renderApp(
		`/workspaces/${WORKSPACE.id}/projects/${project().id}?open=../x`,
	);

	await waitFor(() => expect(router.state.matches.length).toBeGreaterThan(0));
	expect(router.state.matches.at(-1)?.search).toEqual({
		open: undefined,
		line: undefined,
	});
});

test("a line that is not a whole line number is ignored", async () => {
	stubProject();

	const { router } = renderApp(
		`/workspaces/${WORKSPACE.id}/projects/${project().id}?open=src/app.ts&line=3.7`,
	);

	await waitFor(() => expect(router.state.matches.length).toBeGreaterThan(0));
	expect(router.state.matches.at(-1)?.search).toEqual({
		open: "src/app.ts",
		line: undefined,
	});
});

test("the files route drops an unsafe path and a fractional line", async () => {
	stubProject();

	const { router } = renderApp(
		`/workspaces/${WORKSPACE.id}/projects/${project().id}/files?path=../etc/passwd&line=3.7`,
	);

	await waitFor(() =>
		expect(router.state.location.pathname).toBe(
			`/workspaces/${WORKSPACE.id}/projects/${project().id}`,
		),
	);
	expect(router.state.matches.at(-1)?.search).toEqual({
		open: undefined,
		line: undefined,
	});
});

test("the Logs tab's filters come from the URL, and unknown values are dropped (SPEC.md section 24.11)", async () => {
	const requested: string[] = [];
	stubFetch((url) => {
		if (url === "/auth/me") return json(200, { ...USER, role: "administrator" });
		if (url.startsWith("/admin/logs")) {
			requested.push(url);
			return json(200, {
				lines: [],
				nextCursor: null,
				scanComplete: true,
				skippedLines: 0,
			});
		}
		return json(200, {});
	});
	const user = "11111111-2222-4333-8444-555555555555";

	const { router } = renderApp(
		`/admin/logs?level=info,bogus,debug&service=worker&since=yesterday&until=2026-09-26T10:00:00.000Z&q=boom&user=${user}&workspace=not-a-uuid`,
	);

	await waitFor(() => expect(requested.length).toBeGreaterThan(0));
	expect(router.state.location.search).toMatchObject({
		level: "info,debug",
		service: "worker",
		until: "2026-09-26T10:00:00.000Z",
		q: "boom",
		user,
	});
	expect(router.state.location.search).not.toHaveProperty("since", "yesterday");
	const params = new URLSearchParams(requested[0]?.split("?")[1]);
	expect(params.get("level")).toBe("info,debug");
	expect(params.get("service")).toBe("worker");
	expect(params.get("q")).toBe("boom");
	expect(params.get("user")).toBe(user);
	expect(params.has("workspace")).toBe(false);
});

test("a shared project has its own course page path", async () => {
	stubFetch((url) => {
		if (url === "/auth/me") return json(200, { ...USER, role: "instructor" });
		throw new Error(`unexpected request: ${url}`);
	});
	const courseId = "55555555-5555-4555-8555-555555555555";
	const projectId = "66666666-6666-4666-8666-666666666666";

	renderApp(`/course/${courseId}/shares/${projectId}`);

	expect(await screen.findByTestId("page-shared-project")).toBeTruthy();
	expect(document.title).toBe("Shared project, Portikus");
});

test("a lazy page whose chunk resolves undefined keeps loading instead of failing", async () => {
	const Page = lazyPage<{ Page: () => ReactNode }>(
		() => Promise.resolve(undefined),
		(module) => module.Page,
	);
	render(
		<Suspense fallback={<p>loading</p>}>
			<Page />
		</Suspense>,
	);
	await new Promise((resolve) => setTimeout(resolve, 20));
	expect(screen.getByText("loading")).toBeTruthy();
});

function ThePage() {
	return <p>the page</p>;
}

test("a lazy page renders the component picked from its module", async () => {
	const Page = lazyPage(
		() => Promise.resolve({ Page: ThePage }),
		(module) => module.Page,
	);
	render(
		<Suspense fallback={<p>loading</p>}>
			<Page />
		</Suspense>,
	);
	expect(await screen.findByText("the page")).toBeTruthy();
});

/** A workspace whose upgrade the server refuses, and whose record it answers 404 for. */
function stubMissingWorkspace(role: "student" | "administrator" = "student") {
	stubFetch((url) => {
		if (url === "/auth/me") return json(200, { ...USER, role });
		if (url === `/workspaces/${WORKSPACE.id}`) {
			return json(404, { code: "WORKSPACE_NOT_FOUND", message: "Workspace not found" });
		}
		if (url.endsWith("/templates")) return json(200, { templates: [] });
		if (url.includes("/projects")) {
			return json(404, { code: "WORKSPACE_NOT_FOUND", message: "Workspace not found" });
		}
		throw new Error(`unexpected request: ${url}`);
	});
	FakeWebSocket.reset();
	vi.stubGlobal("WebSocket", FakeWebSocket);
}

test("a workspace the server refuses and cannot find shows the not-found page", async () => {
	stubMissingWorkspace();
	renderApp(`/workspaces/${WORKSPACE.id}`);

	await waitFor(() => expect(FakeWebSocket.last).not.toBeNull());
	act(() => FakeWebSocket.last?.onclose?.({ code: 1006 }));

	await screen.findByTestId("page-workspace-not-found");
	expect(screen.getByRole("heading", { level: 1 }).textContent).toBe(
		"Workspace not found",
	);
	expect(
		screen.getByText("This workspace doesn't exist or isn't available to you."),
	).toBeDefined();
	expect(
		screen.getByRole("link", { name: "Open my workspace" }).getAttribute("href"),
	).toBe("/");
	expect(document.title).toBe("Workspace not found, Portikus");
});

test("an administrator on the not-found page is sent to Administration, not a workspace", async () => {
	stubMissingWorkspace("administrator");
	renderApp(`/workspaces/${WORKSPACE.id}`);

	await waitFor(() => expect(FakeWebSocket.last).not.toBeNull());
	act(() => FakeWebSocket.last?.onclose?.({ code: 1006 }));

	const link = await screen.findByRole("link", { name: "Go to Administration" });
	expect(link.getAttribute("href")).toBe("/admin");
});
