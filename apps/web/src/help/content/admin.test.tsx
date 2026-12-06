import { cleanup, render } from "@testing-library/react";
import { afterEach, expect, test } from "vitest";
import { ADMIN_HELP } from "./admin.js";

afterEach(cleanup);

test("the Agent usage topic says institution-provided coding-agent access is off", () => {
	const topic = ADMIN_HELP.topics.find((item) => item.id === "admin-agents");
	if (!topic) throw new Error("no topic admin-agents");
	const text = render(<div>{topic.body}</div>).container.textContent ?? "";
	expect(text.replace(/\s+/g, " ")).toContain(
		"Institution-provided coding-agent access is off: Portikus does not yet issue a key to each student, and a shared key is never placed in a workspace. Students sign in with their own accounts.",
	);
});
