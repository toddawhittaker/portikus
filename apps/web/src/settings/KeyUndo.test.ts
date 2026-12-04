/** The words around undoing a key's staff changes (SPEC.md section 20.4). */
import type { KeyStaffChange } from "@portikus/contracts";
import { expect, test } from "vitest";
import { changeText, problemsOf, undoneText, withUndo } from "./KeyUndo.js";

const BASE: KeyStaffChange = {
	id: 1,
	keyId: "11111111-1111-4111-8111-111111111111",
	kind: "role_grant",
	role: "administrator",
	userId: null,
	invitationId: null,
	displayName: "Ada Lovelace",
	email: null,
	at: "2026-11-20T10:00:00.000Z",
};

test("each kind of change reads as one plain sentence", () => {
	expect(changeText(BASE)).toBe("Made Ada Lovelace an administrator");
	expect(changeText({ ...BASE, role: "instructor" })).toBe(
		"Made Ada Lovelace an instructor",
	);
	expect(changeText({ ...BASE, kind: "invitation", role: "instructor" })).toBe(
		"Invited Ada Lovelace as an instructor",
	);
	expect(changeText({ ...BASE, kind: "reenable" })).toBe(
		"Turned Ada Lovelace's administrator account back on",
	);
});

test("the confirm button names the undo only when something is ticked", () => {
	expect(withUndo("Revoke key", 0)).toBe("Revoke key");
	expect(withUndo("Revoke key", 1)).toBe("Revoke key and undo 1 change");
	expect(withUndo("Expire 3 keys", 2)).toBe("Expire 3 keys and undo 2 changes");
	expect(undoneText(0)).toBe("");
	expect(undoneText(2)).toBe(" Undid 2 changes.");
});

test("a refusal is paired with its change, and an unknown one still reads", () => {
	const left = problemsOf(
		{
			notUndone: [
				{ id: 1, message: "Last administrator." },
				{ id: 9, message: "Gone." },
			],
		},
		[BASE],
	);
	expect(left).toEqual([
		{
			id: 1,
			label: "Made Ada Lovelace an administrator",
			message: "Last administrator.",
		},
		{ id: 9, label: "A change", message: "Gone." },
	]);
});
