import { expect, test } from "vitest";
import { exportBody, exportFileName } from "./queries.js";

test("the export asks for only the filters that are set, and never a page", () => {
	expect(exportBody({ workspace: "", user: "", action: "" })).toEqual({});
	expect(
		exportBody({
			workspace: "22222222-2222-4222-8222-222222222222",
			user: "",
			action: "workspace.",
		}),
	).toEqual({
		workspace: "22222222-2222-4222-8222-222222222222",
		action: "workspace.",
	});
	expect(
		exportBody({
			workspace: "",
			user: "11111111-1111-4111-8111-111111111111",
			action: "",
		}),
	).toEqual({ user: "11111111-1111-4111-8111-111111111111" });
});

test("the file is saved under the name the API gave it", () => {
	const named = new Response("", {
		headers: {
			"content-disposition": 'attachment; filename="portikus-audit-2026-12-08.jsonl"',
		},
	});
	expect(exportFileName(named)).toBe("portikus-audit-2026-12-08.jsonl");
});

test("a missing or odd name falls back to a plain one, never a path", () => {
	expect(exportFileName(new Response(""))).toBe("portikus-audit.jsonl");
	const path = new Response("", {
		headers: { "content-disposition": 'attachment; filename="../../etc/passwd"' },
	});
	expect(exportFileName(path)).toBe("portikus-audit.jsonl");
});
