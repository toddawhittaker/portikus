import type { HelpPart } from "./part.js";

/** The administrator topic on sign-in, LDAP carry-over and removing accounts (SPEC.md 5.1, 20.1, 24.13). */
export const SIGNIN_TOPIC: HelpPart["topics"][number] = {
	id: "admin-signin",
	title: "Sign-in and learning systems",
	body: (
		<>
			<p>
				<strong>Single sign-on</strong> chooses Local accounts only, Microsoft Entra ID,
				Google Workspace, or Another OpenID Connect provider. A server that uses LDAP or
				Active Directory shows that choice read-only. A change is a trial. Choose{" "}
				<strong>Apply as a trial</strong>, then <strong>Test sign-in</strong>, then{" "}
				<strong>Keep</strong> once the test passes. A trial that is not kept is put back
				after 30 minutes. While a bad trial is open, students may not be able to sign
				in; the local administrator's Dex password always works. A saved client secret
				is never shown: leave the box empty to keep it, and type a new one if you change
				the tenant, issuer or client ID. LDAP is changed with{" "}
				<code>sudo dpkg-reconfigure portikus</code>. Once people have signed in, setup
				refuses to change the provider, issuer, tenant or LDAP server itself, because
				their accounts would not be carried over; switch provider on this tab instead.
			</p>
			<p>
				<strong>Moving to a new directory?</strong> appears under{" "}
				<strong>Single sign-on</strong> while LDAP is the provider and no trial is open.
				For a new LDAP server or user base DN, enter them, tick{" "}
				<strong>These are the same people</strong>, and choose{" "}
				<strong>Carry accounts over</strong>; it asks for your second-factor code. Then
				run <code>sudo portikus setup</code> with the new values right away: LDAP
				sign-in is refused until you do, though the local administrator's password
				always works. A carry-over to the wrong directory can be carried back. If the
				new directory holds different people, remove the old accounts on{" "}
				<strong>Users</strong> instead.
			</p>
			<p>
				<strong>A sign-in was refused</strong> is a notice that someone signed in with
				an ID that an account made under the earlier provider already has. They are not
				signed in, even with an invitation, and they see a page called "An older account
				uses this sign-in". Nothing about the old account changes. If they are the same
				people, change the sign-in settings again and tick{" "}
				<strong>These are the same people</strong>. If the earlier account belongs to
				someone else, it has to be removed before the invitation can be used: choose{" "}
				<strong>Remove user…</strong> in its menu on <strong>Users</strong>, which
				single sign-on and LDAP accounts have too. A removed account's sign-in ID can
				never come back.
			</p>
			<p>
				In your own <strong>Settings</strong>, under <strong>Two-factor sign-in</strong>
				, adding, renaming or removing a sign-in method asks for a code from one of your
				existing methods first, unless you confirmed one in the last 30 minutes. You
				cannot remove your last method. This applies to accounts with a Portikus
				password.
			</p>
			<p>
				<strong>Learning management systems</strong> registers the platforms that may
				open Portikus through LTI: name, issuer, client ID, login, keyset and optional
				token addresses (all HTTPS on the default port) and deployment IDs. Saving
				restarts the API, which ends root shells and reconnects sockets. You can add up
				to 20; the operator's own platforms show read-only.
			</p>
			<p>
				<strong>Courses</strong> lists every course that has opened Portikus through LTI
				and the interface its students get. <strong>Agentic</strong> is the whole
				interface. <strong>Traditional</strong> hides the Claude Code and Codex
				launchers, the Docker controls and the system ports in the Running pane. It only
				hides controls and never blocks anything. The course's instructor can set the
				same choice from the Course page, and you can change any course here. Each
				change is written to the audit log. Students see it the next time they load the
				page or return to the window.
			</p>
			<p>
				Each course's row also has <strong>Close</strong>, or <strong>Reopen</strong>{" "}
				once it is closed. Both ask you to confirm, with <strong>Close course</strong>{" "}
				or <strong>Reopen course</strong>. Closing ends the course's live help, stops
				new shares and live help for it and stops its daily roster sync. Instructors
				keep the roster, history and existing shares. A student whose every course is
				closed gets the <strong>Your course has ended</strong> page, which only
				downloads their projects; one who is also in an open course keeps normal access.
				Reopening restores everything. Both are written to the audit log. The course's
				instructor can do the same from the Course page.
			</p>
		</>
	),
};
