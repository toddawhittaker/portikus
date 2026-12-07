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

test("the Backups topic names the off-site copy's states and the restore notice", () => {
	const text = topicText("admin-backups");
	expect(text).toContain("Off-site copy");
	expect(text).toContain("Not set up");
	expect(text).toContain("last copy succeeded");
	expect(text).toContain("last copy failed");
	expect(text).toContain("sudo journalctl -u portikus-backup-offsite");
	expect(text).toContain("You cannot change the off-site copy from this page.");
	expect(text).toContain("a notice at the top of every administration tab");
	expect(text).toContain("restore.notice");
	expect(text).toContain("Server restored from a backup");
	expect(text).toContain("the dismissal is written to the audit log");
});

test("the Settings topic states the retention schedule and what never deletes anyone", () => {
	const text = topicText("admin-settings");
	expect(text).toContain("six sections");
	expect(text).toContain("voice input stays hidden, because the browser cannot know");
	expect(text).toContain("1 to 120, 24 unless you change it");
	expect(text).toContain("about 30 days before deleting them");
	expect(text).toContain(
		"It deletes them only if the mail server accepted that email, at least 30 days have passed and they are still past due",
	);
	expect(text).toContain(
		"Students in an open course, instructors, administrators, accounts with no course and accounts with a hold are never deleted",
	);
	expect(text).toContain("A longer period voids a warning already sent");
	expect(text).toContain("A shorter one never deletes at once either");
	expect(text).toContain("cannot be warned");
	expect(text).toContain("Whole-server backups follow the operator's own retention");
});

test("the Users topic explains the retention hold", () => {
	const text = topicText("admin-users");
	expect(text).toContain("Hold student data");
	expect(text).toContain("Data held");
	expect(text).toContain("Release data hold");
	expect(text).toContain("a fresh 30-day email");
});
