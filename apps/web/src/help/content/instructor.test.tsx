import { cleanup, render } from "@testing-library/react";
import { afterEach, expect, test } from "vitest";
import { INSTRUCTOR_HELP } from "./instructor.js";

afterEach(cleanup);

function topicText(id: string): string {
	const topic = INSTRUCTOR_HELP.topics.find((item) => item.id === id);
	if (!topic) throw new Error(`no topic ${id}`);
	return (render(<div>{topic.body}</div>).container.textContent ?? "").replace(
		/\s+/g,
		" ",
	);
}

test("topic ids stay unique, because each is a link target", () => {
	const ids = INSTRUCTOR_HELP.topics.map((topic) => topic.id);
	expect(new Set(ids).size).toBe(ids.length);
});

test("the Course page topic names all six kinds of dot", () => {
	const text = topicText("instructor-course");
	for (const kind of [
		"amber waiting for help",
		"red a workspace error",
		"green running",
		"blue starting or stopping",
		"a hollow ring stopped",
		"a dashed ring with no workspace yet",
	]) {
		expect(text).toContain(kind);
	}
});

test("the usage counts cover a person's use outside the course", () => {
	expect(topicText("instructor-agent-usage")).toContain(
		"including work outside this course",
	);
});

test("starter projects and checks say how to publish and where checks live", () => {
	const text = topicText("instructor-starters");
	expect(text).toContain("Return to your course");
	expect(text).toContain(".portikus/checks.json");
	expect(text).toContain(
		"Nothing the agent writes reaches a student until you publish it",
	);
});

test("the assistant topic gives Who is stuck? its three reasons and the 30-minute card", () => {
	const text = topicText("instructor-assistant");
	expect(text).toContain("three or more failed checks in a row");
	expect(text).toContain("no activity in the last 7 days");
	expect(text).toContain("Approve");
	expect(text).toContain("expires after 30 minutes");
});

test("the API keys topic gives the periods, the Destructive limit and the Renew step", () => {
	const text = topicText("instructor-api-keys");
	expect(text).toContain("7, 30 or 90 days, or never");
	expect(text).toContain("a Destructive key lasts 7 or 30 days at most");
	expect(text).toContain("Confirm it's you");
	expect(text).toContain("/mcp");
});
