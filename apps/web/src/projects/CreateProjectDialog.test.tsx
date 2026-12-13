import { act, fireEvent, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, test, vi } from "vitest";
import { json, project, renderWithQuery, stubFetch, WORKSPACE } from "../test-utils.js";
import { CreateProjectDialog } from "./CreateProjectDialog.js";

afterEach(() => vi.unstubAllGlobals());

/** Templates and both project lists, so no query in the dialog goes unanswered. */
function stubLists(projects: ReturnType<typeof project>[] = []) {
	stubFetch((url) => {
		if (url.endsWith("/templates")) return json(200, { templates: [] });
		if (url.includes("state=archived")) return json(200, { projects: [] });
		return json(200, { projects });
	});
}

function open(mode: "new" | "clone" = "new", onCreated = vi.fn()) {
	return renderWithQuery(
		<CreateProjectDialog
			workspaceId={WORKSPACE.id}
			mode={mode}
			onClose={vi.fn()}
			onCreated={onCreated}
		/>,
	);
}

test("previews the folder the project will get", async () => {
	stubLists();
	open();

	expect(screen.getByTestId("slug-preview").textContent).toBe("~/projects/…");
	fireEvent.change(screen.getByTestId("field-name"), {
		target: { value: "My Todo API" },
	});
	expect(screen.getByTestId("slug-preview").textContent).toBe("~/projects/my-todo-api");
});

test("the new mode offers Git, and clone asks for a URL instead", async () => {
	stubLists();
	open();

	expect(screen.getByTestId("field-git-init")).toBeDefined();
	expect(screen.queryByTestId("field-url")).toBeNull();

	fireEvent.click(screen.getByRole("button", { name: "Clone repository" }));

	expect(screen.getByTestId("field-url")).toBeDefined();
	expect(screen.queryByTestId("field-git-init")).toBeNull();
});

test("the template option only appears when templates are configured", async () => {
	stubFetch(() =>
		json(200, { templates: [{ name: "Starter", url: "https://x/y.git" }] }),
	);
	open();

	await screen.findByRole("button", { name: "From template" });
});

test("an API error is shown in the dialog, user sentence first", async () => {
	stubFetch((url, init) => {
		if (url.endsWith("/templates")) return json(200, { templates: [] });
		if (init?.method === undefined || init.method === "GET")
			return json(200, { projects: [] });
		if (init?.method === "POST") {
			return json(409, {
				code: "PROJECT_EXISTS",
				message: "A project called todo-api already exists.",
			});
		}
		throw new Error(`unexpected ${url}`);
	});
	open();

	fireEvent.change(screen.getByTestId("field-name"), { target: { value: "todo-api" } });
	fireEvent.click(screen.getByRole("button", { name: "Create project" }));

	const error = await screen.findByTestId("dialog-error");
	expect(error.textContent).toContain("A project called todo-api already exists.");
	expect(error.textContent).toContain("PROJECT_EXISTS");
});

test("a clone says an untouched name is replaced by the repository's own (SPEC 7.2)", async () => {
	stubLists();
	open("clone");
	const name = screen.getByTestId("field-name");
	const hint = document.getElementById(
		(name.getAttribute("aria-describedby") ?? "")
			.split(" ")
			.find((id) => id.endsWith("-hint")) ?? "",
	);
	expect(hint?.textContent).toContain(
		"Leave it as is to use the name the repository gives itself.",
	);
});

test("a new project has no clone name hint", async () => {
	stubLists();
	open("new");
	expect(screen.queryByTestId("clone-name-hint")).toBeNull();
});

test("pasting a clone URL fills the name and slug, and editing the name wins", async () => {
	stubLists();
	open("clone");

	fireEvent.change(screen.getByTestId("field-url"), {
		target: { value: "https://github.com/user/todo-api.git" },
	});
	expect((screen.getByTestId("field-name") as HTMLInputElement).value).toBe("Todo Api");
	expect(screen.getByTestId("slug-preview").textContent).toBe("~/projects/todo-api");

	fireEvent.change(screen.getByTestId("field-name"), { target: { value: "My Work" } });
	fireEvent.change(screen.getByTestId("field-url"), {
		target: { value: "https://github.com/user/other.git" },
	});
	expect((screen.getByTestId("field-name") as HTMLInputElement).value).toBe("My Work");
});

test("a GitHub URL without .git is sent with the suffix", async () => {
	const sent: string[] = [];
	stubFetch((url, init) => {
		if (url.endsWith("/templates")) return json(200, { templates: [] });
		if (init?.method === undefined || init.method === "GET")
			return json(200, { projects: [] });
		if (init?.method === "POST") {
			sent.push(JSON.parse(String(init.body)).url);
			return json(201, {});
		}
		throw new Error(`unexpected ${url}`);
	});
	open("clone");

	fireEvent.change(screen.getByTestId("field-url"), {
		target: { value: "https://github.com/user/todo-api" },
	});
	const form = screen.getByTestId("field-url").closest("form") as HTMLFormElement;
	fireEvent.submit(form);

	await waitFor(() => expect(sent).toEqual(["https://github.com/user/todo-api.git"]));
});

test("a clone asks for the repository's own name only until the student types one", async () => {
	const sent: unknown[] = [];
	stubFetch((url, init) => {
		if (url.endsWith("/templates")) return json(200, { templates: [] });
		if (init?.method === undefined || init.method === "GET")
			return json(200, { projects: [] });
		if (init?.method === "POST") {
			sent.push(JSON.parse(String(init.body)).nameFromRepository);
			return json(201, {});
		}
		throw new Error(`unexpected ${url}`);
	});
	open("clone");

	fireEvent.change(screen.getByTestId("field-url"), {
		target: { value: "https://example.com/repo.git" },
	});
	const form = screen.getByTestId("field-url").closest("form") as HTMLFormElement;
	fireEvent.submit(form);
	await waitFor(() => expect(sent).toEqual([true]));

	fireEvent.change(screen.getByTestId("field-name"), { target: { value: "Mine" } });
	fireEvent.submit(form);
	await waitFor(() => expect(sent).toEqual([true, false]));
});

test("cloning reports progress on the button and hands back the project", async () => {
	const created = {
		id: "44444444-4444-4444-8444-444444444444",
		workspaceId: WORKSPACE.id,
		slug: "repo",
		name: "repo",
		path: "/home/student/projects/repo",
		state: "active",
		source: "clone",
		isGitRepo: true,
		missing: false,
		createdAt: "2026-01-01T00:00:00.000Z",
		archivedAt: null,
	};
	stubFetch((url, init) => {
		if (url.endsWith("/templates")) return json(200, { templates: [] });
		if (init?.method !== "POST") return json(200, { projects: [] });
		if (init?.method === "POST") return json(201, created);
		throw new Error(`unexpected ${url}`);
	});
	const onCreated = vi.fn();
	open("clone", onCreated);

	fireEvent.change(screen.getByTestId("field-name"), { target: { value: "repo" } });
	fireEvent.change(screen.getByTestId("field-url"), {
		target: { value: "https://example.invalid/repo.git" },
	});
	// Submitting the form is what Enter in the name field does.
	const form = screen.getByTestId("field-name").closest("form") as HTMLFormElement;
	fireEvent.submit(form);

	await waitFor(() => expect(onCreated).toHaveBeenCalled());
	expect(onCreated.mock.calls[0]?.[0]).toEqual(created);
});

test("warns while the typed name would clash with an existing project", async () => {
	stubLists([project({ slug: "todo-api", name: "todo-api" })]);
	open();

	fireEvent.change(screen.getByTestId("field-name"), { target: { value: "Todo API" } });

	const warning = await screen.findByTestId("name-clash");
	expect(warning.textContent).toBe("A project called todo-api already exists");
	expect(screen.getByTestId("dialog-confirm").getAttribute("aria-disabled")).toBe(
		"true",
	);

	fireEvent.change(screen.getByTestId("field-name"), {
		target: { value: "Todo API 2" },
	});

	await waitFor(() => expect(screen.queryByTestId("name-clash")).toBeNull());
	expect(screen.getByTestId("dialog-confirm").getAttribute("aria-disabled")).toBeNull();
});

test("an archived project still holds its folder, so its slug clashes", async () => {
	stubFetch((url) => {
		if (url.endsWith("/templates")) return json(200, { templates: [] });
		if (url.includes("state=archived"))
			return json(200, {
				projects: [project({ slug: "old-lab", name: "old-lab", state: "archived" })],
			});
		return json(200, { projects: [] });
	});
	open();

	fireEvent.change(screen.getByTestId("field-name"), { target: { value: "Old Lab" } });

	expect((await screen.findByTestId("name-clash")).textContent).toBe(
		"A project called old-lab already exists",
	);
});

test("a name filled from a clone URL warns about a clash too", async () => {
	stubLists([project({ slug: "todo-api", name: "todo-api" })]);
	open("clone");

	fireEvent.change(screen.getByTestId("field-url"), {
		target: { value: "https://github.com/user/todo-api.git" },
	});

	await screen.findByTestId("name-clash");
	expect(screen.getByTestId("dialog-confirm").getAttribute("aria-disabled")).toBe(
		"true",
	);
});

/** One segmented control, exactly one option pressed. */
test("What to create is a segmented control with one pressed option", async () => {
	stubLists();
	open();

	const group = screen.getByRole("group", { name: "What to create" });
	expect(group.classList.contains("pk-segmented")).toBe(true);
	const pressed = () =>
		Array.from(group.querySelectorAll("button")).filter(
			(button) => button.getAttribute("aria-pressed") === "true",
		);
	expect(pressed().map((button) => button.textContent)).toEqual(["New project"]);

	fireEvent.click(screen.getByRole("button", { name: "Clone repository" }));
	expect(pressed().map((button) => button.textContent)).toEqual(["Clone repository"]);
});

test("a second submit while the first is still running sends no second request", async () => {
	const created = project({ slug: "lab", name: "lab" });
	let posts = 0;
	let answer: (response: Response) => void = () => {};
	stubFetch((url, init) => {
		if (url.endsWith("/templates")) return json(200, { templates: [] });
		if (init?.method !== "POST") return json(200, { projects: [] });
		posts += 1;
		return new Promise<Response>((resolve) => {
			answer = resolve;
		});
	});
	const onCreated = vi.fn();
	open("new", onCreated);

	fireEvent.change(screen.getByTestId("field-name"), { target: { value: "lab" } });
	const form = screen.getByTestId("field-name").closest("form") as HTMLFormElement;
	// Two Enter presses can land before React renders the pending state.
	act(() => {
		fireEvent.submit(form);
		fireEvent.submit(form);
	});
	await waitFor(() => expect(posts).toBe(1));
	fireEvent.submit(form);
	expect(posts).toBe(1);

	answer(json(201, created));
	await waitFor(() => expect(onCreated).toHaveBeenCalledTimes(1));
	expect(posts).toBe(1);
});

test("Enter does not create while Create is off", async () => {
	let posts = 0;
	stubFetch((url, init) => {
		if (url.endsWith("/templates")) return json(200, { templates: [] });
		if (init?.method === "POST") posts += 1;
		if (url.includes("state=archived")) return json(200, { projects: [] });
		return json(200, { projects: [project({ slug: "lab", name: "lab" })] });
	});
	open();
	const name = screen.getByTestId("field-name");
	const form = name.closest("form") as HTMLFormElement;

	// An empty name, then a name that clashes: Create is off for both.
	fireEvent.submit(form);
	fireEvent.change(name, { target: { value: "lab" } });
	await screen.findByTestId("name-clash");
	fireEvent.submit(form);
	await new Promise((resolve) => setTimeout(resolve, 20));
	expect(posts).toBe(0);
});

/** The text an input is described by, through aria-describedby. */
function describedBy(input: HTMLElement): string {
	return (input.getAttribute("aria-describedby") ?? "")
		.split(" ")
		.map((id) => document.getElementById(id)?.textContent ?? "")
		.join(" ");
}

test("Create pressed with no name says why, announced and tied to the name field", async () => {
	let posts = 0;
	stubFetch((url, init) => {
		if (init?.method === "POST") posts += 1;
		if (url.endsWith("/templates")) return json(200, { templates: [] });
		return json(200, { projects: [] });
	});
	open();
	const name = screen.getByTestId("field-name");
	expect(screen.queryByRole("alert")).toBeNull();

	const button = screen.getByTestId("dialog-confirm");
	// Not natively disabled, so the press reaches the dialog.
	expect((button as HTMLButtonElement).disabled).toBe(false);
	fireEvent.click(button);

	expect((await screen.findByRole("alert")).textContent).toBe("Enter a project name.");
	expect(name.getAttribute("aria-invalid")).toBe("true");
	expect(describedBy(name)).toContain("Enter a project name.");
	expect(document.activeElement).toBe(name);
	expect(posts).toBe(0);

	fireEvent.change(name, { target: { value: "Lab" } });
	expect(screen.queryByRole("alert")).toBeNull();
});

test("Enter with no name says why too", async () => {
	stubLists();
	open();
	fireEvent.submit(screen.getByTestId("field-name").closest("form") as HTMLFormElement);
	expect((await screen.findByRole("alert")).textContent).toBe("Enter a project name.");
});

test("a name with no letters or numbers says what to add", async () => {
	stubLists();
	open();
	fireEvent.change(screen.getByTestId("field-name"), { target: { value: "!!!" } });
	fireEvent.click(screen.getByTestId("dialog-confirm"));
	expect((await screen.findByRole("alert")).textContent).toBe(
		"Use at least one letter or number in the name.",
	);
});

test("a clone with no URL points at the URL, not the name", async () => {
	stubLists();
	open("clone");
	fireEvent.click(screen.getByTestId("dialog-confirm"));

	const alerts = await screen.findAllByRole("alert");
	expect(alerts.map((alert) => alert.textContent)).toEqual([
		"Enter the repository URL.",
	]);
	const url = screen.getByTestId("field-url");
	expect(describedBy(url)).toContain("Enter the repository URL.");
	expect(document.activeElement).toBe(url);
});

test("a template project with nothing chosen says to choose one", async () => {
	stubFetch((url) => {
		if (url.endsWith("/templates")) {
			return json(200, { templates: [{ name: "Starter", url: "https://x/y.git" }] });
		}
		return json(200, { projects: [] });
	});
	open();
	fireEvent.click(await screen.findByRole("button", { name: "From template" }));
	fireEvent.change(screen.getByTestId("field-name"), { target: { value: "Lab" } });
	fireEvent.click(screen.getByTestId("dialog-confirm"));

	expect((await screen.findByRole("alert")).textContent).toBe("Choose a template.");
	const trigger = screen.getByRole("combobox", { name: "Template" });
	expect(trigger.getAttribute("aria-invalid")).toBe("true");
	expect(describedBy(trigger)).toContain("Choose a template.");
});
