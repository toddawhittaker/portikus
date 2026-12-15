import type { HelpPart } from "./part.js";

type Topic = HelpPart["topics"][number];

/** The administrator topic on removing accounts and ending sessions (SPEC.md 5.3, 20.1, 24.13). */
export const REMOVE_TOPIC: Topic = {
	id: "admin-removing",
	title: "Removing accounts and ending sessions",
	body: (
		<>
			<p>
				<strong>Remove user…</strong> is last in a person's menu on{" "}
				<strong>Users</strong>. It works for Portikus password accounts and for single
				sign-on and LDAP accounts, not for course accounts. Type the person's name to
				confirm. The account is disabled for good: its sessions and previews end, its
				API keys are revoked, and it can never be enabled again. The workspace stays;
				archive it when it is no longer needed. You cannot remove yourself, the last
				administrator or the install administrator. A removed single sign-on or LDAP
				account's sign-in ID can never come back, even from a new directory.
			</p>
			<p>
				<strong>End every session…</strong>, in the <strong>Users</strong> toolbar,
				signs everyone out at once except you and closes every preview. Open terminals
				close within seconds. If you sign in with a Portikus password, it asks for your
				second-factor code every time; single sign-on accounts are not asked by
				Portikus. Accounts, workspaces and API keys are kept; revoke keys on the{" "}
				<strong>API keys</strong> tab. A single sign-on provider may sign people
				straight back in, so pair it with staff only (under <strong>Settings</strong>)
				or disable the accounts.
			</p>
		</>
	),
};

/** The administrator topic on a workspace's processes (SPEC.md 20.1, 23.5, ADR 0087). */
export const PROCESSES_TOPIC: Topic = {
	id: "admin-processes",
	title: "Processes in a workspace",
	body: (
		<>
			<p>
				A running workspace's panel lists its processes on the <strong>Activity</strong>{" "}
				tab, under <strong>Processes</strong>; <strong>Refresh</strong> reads them.{" "}
				<strong>Stop</strong> asks a process to finish. If it does not, the dialog
				offers <strong>Force stop</strong>, which ends it at once with no chance to
				clean up. The student is told that an administrator stopped a process.
			</p>
			<p>
				Portikus decides what is protected, and whether a process has exited, from what
				the host sees, never from what the workspace says about itself. System processes
				and Portikus's own cannot be stopped here; the row says{" "}
				<strong>Protected</strong>, and <strong>Stop</strong> for the whole workspace is
				the way. A stop may take up to about 19 seconds to be answered. A stop that
				could not be carried out is audited too.
			</p>
		</>
	),
};

/** The administrator topic on the emergency controls (SPEC.md 5.3, 20.1, 24.11, 24.13). */
export const INCIDENT_TOPIC: Topic = {
	id: "admin-incident",
	title: "Incident controls",
	body: (
		<>
			<p>
				Two switches at the end of <strong>Settings</strong>, under{" "}
				<strong>Incident controls</strong>. Each is confirmed and saved on its own, not
				by a Save button, and asks for your second-factor code every time, even if you
				proved one a minute ago. Neither is offered to an API key, the MCP server or the
				assistant, and both are audited.
			</p>
			<ul>
				<li>
					<strong>Keep audit records past 365 days</strong> pauses the daily deletion of
					old audit records while it is on. Nothing already deleted comes back, and
					turning it off lets the next daily run delete every record then past that age.
				</li>
				<li>
					<strong>Open Portikus to staff only</strong> turns students away. They stay
					signed in but see a message and <strong>Sign out</strong>, and nothing else;
					their open terminals and previews close and new ones are refused. Their work
					is kept, and their workspaces keep running. Administrators and instructors
					work as usual.
				</li>
			</ul>
			<p>
				<strong>Download</strong>, in the Audit heading, saves every event that matches
				the filters now applied as a JSON Lines file, and also asks for your second
				factor. <strong>End every session…</strong> is on <strong>Users</strong>. On the
				server, <code className="pk-mono-body">sudo portikus rotate-secrets</code> with
				no names lists the generated secrets it can replace and what each costs; the
				incident steps are in the operations runbook.
			</p>
		</>
	),
};
