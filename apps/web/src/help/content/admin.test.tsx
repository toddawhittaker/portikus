import { cleanup, render } from "@testing-library/react";
import { afterEach, expect, test } from "vitest";
import { ADMIN_HELP } from "./admin.js";

afterEach(cleanup);

test("the Agent usage topic says institution-paid coding-agent access uses a key issued to each student", () => {
	const topic = ADMIN_HELP.topics.find((item) => item.id === "admin-agents");
	if (!topic) throw new Error("no topic admin-agents");
	const text = render(<div>{topic.body}</div>).container.textContent ?? "";
	expect(text.replace(/\s+/g, " ")).toContain(
		"Institution-paid coding-agent access uses a key issued to each student, uploaded under Coding agent keys on the AI tab. A student without a key signs in with their own account, and a shared key is never placed in a workspace.",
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
	expect(text).toContain("nine sections");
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

test("the removal topic says what Remove does for single sign-on and LDAP accounts, and what End every session leaves", () => {
	const text = topicText("admin-removing");
	expect(text).toContain("single sign-on and LDAP accounts, not for course accounts");
	expect(text).toContain("it can never be enabled again");
	expect(text).toContain("sign-in ID can never come back, even from a new directory");
	expect(text).toContain("signs everyone out at once except you");
	expect(text).toContain("asks for your second-factor code every time");
	expect(text).toContain("single sign-on accounts are not asked by Portikus");
	expect(text).toContain("Accounts, workspaces and API keys are kept");
	expect(text).toContain("may sign people straight back in");
});

test("the Sign-in topic explains the LDAP carry-over, carrying back, and removal", () => {
	const text = topicText("admin-signin");
	expect(text).toContain("Moving to a new directory?");
	expect(text).toContain("Carry accounts over");
	expect(text).toContain("sudo portikus setup");
	expect(text).toContain("LDAP sign-in is refused until you do");
	expect(text).toContain("can be carried back");
	expect(text).toContain("Remove user…");
	expect(text).not.toContain("no remove button");
});

test("the Incident controls topic says both switches, the second factor and that no key or assistant reaches them", () => {
	const text = topicText("admin-incident");
	expect(text).toContain("Keep audit records past 365 days");
	expect(text).toContain("Open Portikus to staff only");
	expect(text).toContain("their workspaces keep running");
	expect(text).toContain("asks for your second-factor code every time");
	expect(text).toContain(
		"Neither is offered to an API key, the MCP server or the assistant",
	);
	expect(text).toContain("sudo portikus rotate-secrets");
});

test("the Audit topic describes Download and the retention hold", () => {
	const text = topicText("admin-audit");
	expect(text).toContain("unless the audit retention hold");
	expect(text).toContain(
		"every event that matches the filters now applied, not only the page shown",
	);
	expect(text).toContain("JSON Lines");
	expect(text).toContain("asks for your second-factor code every time");
});

test("the Processes topic says the host decides, and how long a stop may take", () => {
	const text = topicText("admin-processes");
	expect(text).toContain("from what the host sees");
	expect(text).toContain("Force stop");
	expect(text).toContain("Protected");
	expect(text).toContain("up to about 19 seconds");
});

test("the Storage topic describes the separate upload and download caps", () => {
	const text = topicText("admin-storage");
	expect(text).toContain("processes and network speed");
	expect(text).toContain("Upload and Download are separate");
	expect(text).toContain("Cached Docker pulls count");
	expect(text).toContain("Network: up to U Mbit/s up, D Mbit/s down");
	expect(text).toContain("takes effect within a few seconds");
});

test("the usage topic explains the columns, the window and what Storage counts", () => {
	const text = topicText("admin-usage");
	expect(text).toContain("Usage window");
	expect(text).toContain("the last 1, 5 or 15 minutes (5 to start)");
	expect(text).toContain("Shorter window");
	expect(text).toContain("pool blocks, not file sizes");
	expect(text).toContain("shared with the workspace image and with recovery snapshots");
	expect(text).toContain("can add up to more than the pool really uses");
});

test("the network guard topic gives each field, the defaults and every way a slowdown ends", () => {
	const text = topicText("admin-network-guard");
	for (const field of [
		"Averaging period",
		"Heavy upload",
		"Heavy download",
		"Upload while slowed",
		"Download while slowed",
		"Quiet period",
		"Save network guard",
	]) {
		expect(text).toContain(field);
	}
	expect(text).toContain("Each direction is judged on its own");
	expect(text).toContain("5 Mbit/s");
	expect(text).toContain("100 Mbit/s");
	expect(text).toContain("when the workspace stops, when you turn the guard off");
	expect(text).toContain("Docker pulls through the pull cache included");
	expect(text).toContain("does not name the student");
});

test("the Settings topic describes Workspace limits, tuned there and never in Ansible", () => {
	const text = topicText("admin-settings");
	expect(text).toContain("nine sections");
	expect(text).toContain("never in the server's Ansible files");
	expect(text).toContain("Home size");
	expect(text).toContain("apply to workspaces created after you save");
	expect(text).toContain("Save workspace limits");
	expect(text).toContain("above what the server has are refused");
});

test("the Health topic reads the traffic shaping lines", () => {
	const text = topicText("admin-health");
	expect(text).toContain("Workspace uploads: X of Y Mbit/s");
	expect(text).toContain("Tunnel: X of Y Mbit/s");
	expect(text).toContain("Slowed (network)");
});

test("the Backups topic says what Sets kept shows and what a run short of space does", () => {
	const text = topicText("admin-backups");
	expect(text).toContain("Sets kept");
	expect(text).toContain("sudo dpkg-reconfigure portikus");
	expect(text).toContain("incomplete ones first and then the oldest complete ones");
	expect(text).toContain("Back up now never removes anything");
});

test("the AI topic explains coding agent keys", () => {
	const text = topicText("admin-ai");
	expect(text).toContain("Coding agent keys");
	expect(text).toContain("login,key");
	expect(text).toContain("Upload keys");
	expect(text).toContain("keeps it until you revoke it at the provider too");
	expect(text).toContain(
		"A student who lets a live-help helper type gives that helper the key",
	);
});

test("the Root shell topic says every shell asks for the second factor", () => {
	expect(topicText("admin-shell")).toContain(
		"Every shell you open asks for your second factor first, even if you confirmed one a moment ago.",
	);
	expect(topicText("admin-shell")).toContain(
		"if you sign in through single sign-on, Portikus does not ask",
	);
});

test("the Resource guard topic names each field with its default", () => {
	const text = topicText("admin-guard");
	for (const field of [
		"Measuring period",
		"Heavy CPU use",
		"Speed while slowed",
		"High memory",
		"Quiet time",
		"Quiet means under",
		"Slowdowns before a hold",
		"Hold period",
		"Save resource guard",
	]) {
		expect(text).toContain(field);
	}
});

test("the Settings topic names the voice switch and the languages that always have code help", () => {
	const text = topicText("admin-settings");
	expect(text).toContain("Allow voice input");
	expect(text).toContain("HTML, CSS and JSON always have code help");
});

test("the AI topic covers Alert explanations and says the button is I have read this", () => {
	const text = topicText("admin-ai");
	expect(text).toContain("I have read this");
	expect(text).toContain("Explain alerts");
	expect(text).toContain("Most explanations a day");
	expect(text).toContain("Add explanations to email and Pushover alerts");
});

test("the Sign-in topic says how to close and reopen a course", () => {
	const text = topicText("admin-signin");
	expect(text).toContain("Close, or Reopen once it is closed");
	expect(text).toContain("Close course or Reopen course");
	expect(text).toContain("Your course has ended");
});
