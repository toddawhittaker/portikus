import { fireEvent, screen, waitFor } from "@testing-library/react";
import { createRef } from "react";
import { afterEach, expect, test, vi } from "vitest";
import { createLayoutStore, LayoutStoreContext } from "../layout/store.js";
import { takeTerminalInput } from "../terminal/pendingInput.js";
import { json, renderWithQuery, stubFetch } from "../test-utils.js";
import {
	missingRefetchInterval,
	REINSTALL_LEAD,
	ReinstallNotice,
	reinstallAnnouncement,
	useReinstallNote,
} from "./ReinstallNotice.js";

afterEach(() => vi.unstubAllGlobals());

const ID = "11111111-1111-4111-8111-111111111111";
const PROJECT = "22222222-2222-4222-8222-222222222222";

test("the title is one sentence ending with each package in code style", async () => {
	stubFetch(() => json(200, { packages: ["python3-venv", "htop", "jq"] }));
	renderWithQuery(<ReinstallNotice workspaceId={ID} projectId={PROJECT} running />);
	const title = await screen.findByTestId("reinstall-title");
	expect(title.textContent).toBe(`${REINSTALL_LEAD}: python3-venv, htop, jq.`);
	expect([...title.querySelectorAll("code")].map((c) => c.textContent)).toEqual([
		"python3-venv",
		"htop",
		"jq",
	]);
	expect(screen.getByTestId("reinstall-command").textContent).toBe(
		"sudo apt install python3-venv htop jq",
	);
});

test("one package reads as a sentence with no comma", async () => {
	stubFetch(() => json(200, { packages: ["htop"] }));
	renderWithQuery(<ReinstallNotice workspaceId={ID} projectId={PROJECT} running />);
	const title = await screen.findByTestId("reinstall-title");
	expect(title.textContent).toBe(`${REINSTALL_LEAD}: htop.`);
	expect(title.querySelectorAll("code")).toHaveLength(1);
});

test("the visible title and the status announcement say the same words", async () => {
	const packages = ["file", "htop"];
	stubFetch(() => json(200, { packages }));
	renderWithQuery(<ReinstallNotice workspaceId={ID} projectId={PROJECT} running />);
	const title = await screen.findByTestId("reinstall-title");
	expect(title.textContent).toBe(reinstallAnnouncement(packages));
});

test("nothing shows when nothing was removed", async () => {
	const fetch = stubFetch(() => json(200, { packages: [] }));
	renderWithQuery(<ReinstallNotice workspaceId={ID} projectId={PROJECT} running />);
	await waitFor(() => expect(fetch).toHaveBeenCalled());
	expect(screen.queryByTestId("reinstall-notice")).toBeNull();
});

test("a first 503 while the agent starts is retried, and the notice shows", async () => {
	let calls = 0;
	stubFetch(() => {
		calls += 1;
		return calls === 1
			? json(503, { error: { code: "AGENT_UNAVAILABLE", message: "Starting." } })
			: json(200, { packages: ["htop"] });
	});
	renderWithQuery(<ReinstallNotice workspaceId={ID} projectId={PROJECT} running />);
	expect(
		await screen.findByTestId("reinstall-title", {}, { timeout: 4000 }),
	).toBeTruthy();
	expect(calls).toBe(2);
});

test("the announcement names the removed packages, and nothing when none", () => {
	expect(reinstallAnnouncement(["htop", "jq"])).toBe(`${REINSTALL_LEAD}: htop, jq.`);
	expect(reinstallAnnouncement([])).toBe("");
});

test("a stopped workspace is not asked", () => {
	const fetch = stubFetch(() => json(200, { packages: ["htop"] }));
	renderWithQuery(
		<ReinstallNotice workspaceId={ID} projectId={PROJECT} running={false} />,
	);
	expect(fetch).not.toHaveBeenCalled();
	expect(screen.queryByTestId("reinstall-notice")).toBeNull();
});

test("the copy icon button has a name, is a native button, and copies the line", async () => {
	stubFetch(() => json(200, { packages: ["htop"] }));
	const writeText = vi.fn(async () => {});
	vi.stubGlobal("navigator", { ...navigator, clipboard: { writeText } });
	renderWithQuery(<ReinstallNotice workspaceId={ID} projectId={PROJECT} running />);
	const copy = await screen.findByRole("button", { name: "Copy command" });
	expect(copy.tagName).toBe("BUTTON");
	// No separate text button remains beside the icon.
	expect(screen.getAllByRole("button", { name: "Copy command" })).toHaveLength(1);
	copy.focus();
	expect(document.activeElement).toBe(copy);
	fireEvent.click(copy);
	await waitFor(() => expect(writeText).toHaveBeenCalledWith("sudo apt install htop"));
	expect(await screen.findByText("Command copied")).toBeTruthy();
});

test("a refused clipboard says to select the command instead", async () => {
	stubFetch(() => json(200, { packages: ["htop"] }));
	const writeText = vi.fn(async () => {
		throw new Error("denied");
	});
	vi.stubGlobal("navigator", { ...navigator, clipboard: { writeText } });
	renderWithQuery(<ReinstallNotice workspaceId={ID} projectId={PROJECT} running />);
	fireEvent.click(await screen.findByRole("button", { name: "Copy command" }));
	expect(
		await screen.findByText("Could not copy. Select the command instead."),
	).toBeTruthy();
});

test("dismiss asks the workspace, hides the notice and moves focus", async () => {
	const fetch = stubFetch((_url, init) => {
		if (init?.method === "POST") return new Response(null, { status: 204 });
		return json(200, { packages: ["htop"] });
	});
	const main = document.createElement("main");
	main.tabIndex = -1;
	document.body.appendChild(main);
	const ref = createRef<HTMLElement>();
	(ref as { current: HTMLElement }).current = main;
	renderWithQuery(
		<ReinstallNotice
			workspaceId={ID}
			projectId={PROJECT}
			running
			fallbackFocus={ref}
		/>,
	);

	fireEvent.click(
		await screen.findByRole("button", { name: "Dismiss the reinstall notice" }),
	);

	await waitFor(() => expect(screen.queryByTestId("reinstall-notice")).toBeNull());
	expect(fetch).toHaveBeenCalledWith(
		`/workspaces/${ID}/reinstall-note/dismiss`,
		expect.objectContaining({ method: "POST" }),
	);
	expect(document.activeElement).toBe(main);
	main.remove();
});

test("the copy icon is always shown on any touch pointer, and on hover or focus otherwise", async () => {
	stubFetch(() => json(200, { packages: ["htop"] }));
	renderWithQuery(<ReinstallNotice workspaceId={ID} projectId={PROJECT} running />);
	const wrap = await screen.findByTestId("reinstall-copy-wrap");
	const classes = wrap.className.split(/\s+/);
	expect(classes).toContain("opacity-0");
	expect(classes).toContain("group-hover:opacity-100");
	expect(classes).toContain("group-focus-within:opacity-100");
	// A touchscreen laptop's primary pointer is the trackpad, so (hover: none) alone misses it.
	expect(classes).toContain("[@media(hover:none),(any-pointer:coarse)]:opacity-100");
});

const NEW_TERMINAL = {
	id: "33333333-3333-4333-8333-333333333333",
	workspaceId: ID,
	name: "Reinstall packages",
	cwd: "/home/student/projects/demo",
	position: 0,
	projectId: PROJECT,
	createdAt: "2026-01-01T00:00:00.000Z",
	endedAt: null,
	theme: "dark",
	kind: "terminal",
};

/** The notice inside a project's layout store, as the workspace page mounts it. */
function renderInProject(packages: string[], withStore = true) {
	const store = createLayoutStore(PROJECT);
	const created: unknown[] = [];
	const fetch = stubFetch((url, init) => {
		if (url === `/workspaces/${ID}/terminals` && init?.method === "POST") {
			created.push(JSON.parse(String(init.body)));
			return json(201, NEW_TERMINAL);
		}
		return json(200, { packages, missing: packages });
	});
	renderWithQuery(
		<LayoutStoreContext.Provider value={withStore ? store : null}>
			<ReinstallNotice workspaceId={ID} projectId={PROJECT} running />
		</LayoutStoreContext.Provider>,
	);
	return { store, created, fetch };
}

test("Run now opens a terminal in the project, focuses it and queues the -y line", async () => {
	const { store, created } = renderInProject(["python3-venv", "g++"]);
	fireEvent.click(await screen.findByRole("button", { name: "Run now" }));
	await waitFor(() => expect(store.getState().focusedPaneId).toBe(NEW_TERMINAL.id));
	// An ordinary new terminal: a name and a project, and no command (SPEC.md §10.2).
	expect(created).toEqual([{ projectId: PROJECT, name: "Reinstall packages" }]);
	expect(JSON.stringify(created)).not.toContain("apt");
	expect(store.getState().layout.tabs).toHaveLength(1);
	// The browser types what the notice showed, with -y and Enter.
	expect(takeTerminalInput(NEW_TERMINAL.id)).toBe(
		"sudo apt install -y python3-venv g++\r",
	);
});

test("Run now cannot be pressed twice while its terminal is being made", async () => {
	let release: (response: Response) => void = () => {};
	const store = createLayoutStore(PROJECT);
	let posts = 0;
	stubFetch((url, init) => {
		if (url === `/workspaces/${ID}/terminals` && init?.method === "POST") {
			posts += 1;
			return new Promise<Response>((resolve) => {
				release = resolve;
			}) as unknown as Response;
		}
		return json(200, { packages: ["htop"], missing: ["htop"] });
	});
	renderWithQuery(
		<LayoutStoreContext.Provider value={store}>
			<ReinstallNotice workspaceId={ID} projectId={PROJECT} running />
		</LayoutStoreContext.Provider>,
	);
	const run = await screen.findByRole("button", { name: "Run now" });
	fireEvent.click(run);
	await waitFor(() => expect(run.getAttribute("aria-disabled")).toBe("true"));
	// Not natively disabled: focus would drop to the body.
	expect((run as HTMLButtonElement).disabled).toBe(false);
	run.focus();
	expect(document.activeElement).toBe(run);
	fireEvent.click(run);
	release(json(201, NEW_TERMINAL));
	await waitFor(() => expect(store.getState().focusedPaneId).toBe(NEW_TERMINAL.id));
	expect(posts).toBe(1);
	expect(takeTerminalInput(NEW_TERMINAL.id)).toBe("sudo apt install -y htop\r");
});

test("with no project open Run now is not offered, and the command still is", async () => {
	stubFetch(() => json(200, { packages: ["htop"], missing: ["htop"] }));
	renderWithQuery(<ReinstallNotice workspaceId={ID} projectId={undefined} running />);
	expect(await screen.findByTestId("reinstall-command")).toBeTruthy();
	expect(screen.queryByRole("button", { name: "Run now" })).toBeNull();
});

test("a failed create leaves the layout alone and queues nothing", async () => {
	const store = createLayoutStore(PROJECT);
	stubFetch((url, init) => {
		if (url === `/workspaces/${ID}/terminals` && init?.method === "POST")
			return json(500, { error: { code: "INTERNAL", message: "no" } });
		return json(200, { packages: ["htop"], missing: ["htop"] });
	});
	renderWithQuery(
		<LayoutStoreContext.Provider value={store}>
			<ReinstallNotice workspaceId={ID} projectId={PROJECT} running />
		</LayoutStoreContext.Provider>,
	);
	const run = await screen.findByRole("button", { name: "Run now" });
	fireEvent.click(run);
	expect(
		await screen.findByText(
			"Something went wrong with the terminal. Please try again.",
		),
	).toBeTruthy();
	await waitFor(() => expect(run.getAttribute("aria-disabled")).toBeNull());
	// The student stays where they were: the button kept focus the whole time.
	run.focus();
	expect(document.activeElement).toBe(run);
	expect(store.getState().layout.tabs).toHaveLength(0);
	expect(takeTerminalInput(NEW_TERMINAL.id)).toBeUndefined();
});

test("Run now is not offered when the agent sends a name that is not a package name", async () => {
	// The contract refuses the answer, so no notice and no button exist at all.
	const fetch = stubFetch(() =>
		json(200, { packages: ["htop"], missing: ["htop", "x; reboot"] }),
	);
	renderWithQuery(<ReinstallNotice workspaceId={ID} projectId={PROJECT} running />);
	await waitFor(() => expect(fetch).toHaveBeenCalled());
	await new Promise((resolve) => setTimeout(resolve, 20));
	expect(screen.queryByRole("button", { name: "Run now" })).toBeNull();
});

test("the list is asked again every 15 s while packages are missing, and not once none are", () => {
	expect(missingRefetchInterval(undefined)).toBe(false);
	expect(missingRefetchInterval({ packages: [], missing: [] })).toBe(false);
	expect(missingRefetchInterval({ packages: [], missing: ["htop"] })).toBe(15_000);
});

/** Shows what the hook hands every component that reads the note. */
function Probe() {
	const note = useReinstallNote(ID, true);
	return <p data-testid="probe">{`${note.packages.join()}|${note.missing.join()}`}</p>;
}

test("dismissing the notice keeps the list the dialog shows", async () => {
	let reads = 0;
	stubFetch((_url, init) => {
		if (init?.method === "POST") return new Response(null, { status: 204 });
		reads += 1;
		return json(200, { packages: ["htop"], missing: ["htop"] });
	});
	renderWithQuery(
		<>
			<ReinstallNotice workspaceId={ID} projectId={PROJECT} running />
			<Probe />
		</>,
	);
	expect((await screen.findByTestId("probe")).textContent).toBe("|");
	await waitFor(() =>
		expect(screen.getByTestId("probe").textContent).toBe("htop|htop"),
	);
	fireEvent.click(
		await screen.findByRole("button", { name: "Dismiss the reinstall notice" }),
	);
	await waitFor(() => expect(screen.getByTestId("probe").textContent).toBe("|htop"));
	expect(reads).toBe(1);
});
