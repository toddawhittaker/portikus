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

function topicText(id: string): string {
	const topic = ADMIN_HELP.topics.find((item) => item.id === id);
	if (!topic) throw new Error(`no topic ${id}`);
	return (render(<div>{topic.body}</div>).container.textContent ?? "").replace(
		/\s+/g,
		" ",
	);
}

test("the Sign-in topic explains the claim-conflict notice and the step-up for your own factors", () => {
	const text = topicText("admin-signin");
	expect(text).toContain("A sign-in was refused");
	expect(text).toContain("An older account uses this sign-in");
	expect(text).toContain("These are the same people");
	expect(text).toContain(
		"setup refuses to change the provider, issuer, tenant or LDAP server",
	);
	expect(text).toContain(
		"adding, renaming or removing a sign-in method asks for a code from one of your existing methods first",
	);
});

test("the Backups topic says what a whole-server restore revokes and how the backup key behaves", () => {
	const text = topicText("admin-backups");
	expect(text).toContain("revokes every API key");
	expect(text).toContain("cancels every pending invitation");
	expect(text).toContain("after a rollback from a hypervisor backup");
	expect(text).toContain("an upload waits while a backup is running");
	expect(text).toContain("never deletes it");
});

test("the Alerts topic says changing a destination asks for a code, and explains the Incus alert", () => {
	const text = topicText("admin-notifications");
	expect(text).toContain(
		"Changing or turning off any destination asks for your second-factor code first",
	);
	expect(text).toContain("A newer Incus release is available");
	expect(text).toContain("Upgrading Incus");
});
