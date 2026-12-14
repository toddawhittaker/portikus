import type { HelpPart } from "./part.js";

/** The student topic on what to do when something goes wrong. */
export const TROUBLE_TOPIC: HelpPart["topics"][number] = {
	id: "student-trouble",
	title: "When something goes wrong",
	body: (
		<ul>
			<li>
				<strong>Starting your workspace</strong> usually takes a few seconds. Your files
				are already saved.
			</li>
			<li>
				<strong>Waiting for room for your workspace</strong> means the server has no
				room for a new workspace yet, and administrators have been told. Leave the page
				open or come back later.
			</li>
			<li>
				<strong>Your workspace could not be started</strong>: read the sentence under
				the heading, which says why. If Docker's storage is full,{" "}
				<strong>Reset Docker…</strong> frees it and keeps your projects and home folder.
			</li>
			<li>
				<strong>You're disconnected from your workspace</strong>: Portikus is trying to
				reconnect. If no window reconnects before the time shown, the workspace stops.
				Your files are saved, but running terminals and previews end. Choose{" "}
				<strong>Reconnect now</strong> to try at once.
			</li>
			<li>
				<strong>Still working?</strong> You have not typed or clicked in Portikus for a
				while, so the workspace will stop soon. Programs running on their own do not
				count. Choose <strong>Keep working</strong>, or press any key, to keep it
				running.
			</li>
			<li>
				<strong>Your workspace has been slowed down</strong>: it kept its CPUs busy for
				a long time. The notice says how it gets back to full speed. Stop a program you
				do not need from Monitor.
			</li>
			<li>
				<strong>Your workspace's network has been slowed down</strong>: for a long time
				it uploaded or downloaded a lot, such as seeding a torrent or pulling a large
				download over and over. The notice says which direction was slowed, to what
				speed, since when, and over how many minutes. Only that direction is slowed: a
				slowed upload leaves downloads alone, and the other way round. It returns to
				full speed on its own once the workspace has been quiet for a while, when it
				stops, or when an administrator lifts it. <strong>Open Monitor</strong> shows
				the same under Network, on a "Guard" line. Docker image pulls count toward your
				download.
			</li>
			<li>
				<strong>Your workspace has been near its memory limit</strong>: if it runs out,
				the biggest program is stopped. Stop a program you do not need from Monitor.
			</li>
			<li>
				<strong>You deleted or broke something</strong>: open the project's three-dots
				menu and choose <strong>Recovery points…</strong>. Restoring one puts back every
				file in the folder, Git's own records included, so commits made since then leave
				the folder too. Portikus saves the current state as a new recovery point first,
				so you can go back. It never makes a Git commit for you.
			</li>
			<li>
				<strong>Portikus is open to staff only right now</strong>: an administrator has
				turned students away for a while, usually to deal with a problem. You stay
				signed in but see only this message and <strong>Sign out</strong>, and your
				terminals and previews close. Your work is kept, and your workspace and projects
				have not changed. Try again later. The page checks again when you return to the
				window, and lets you back in once the switch is off.
			</li>
			<li>
				<strong>Your session ended</strong>: sign in again. Your projects are where you
				left them.
			</li>
			<li>
				<strong>You forgot your password</strong>: this works only when your account has
				a Portikus password and your site sends account email. If you sign in through
				your school's own sign-in page, your school handles forgotten passwords. On the
				sign-in page, choose <strong>Forgot your password?</strong>, enter the email
				address you sign in with and choose <strong>Email me a link</strong>. The page
				gives the same answer whatever address you type. The link works once and lasts
				30 minutes, and asking again sends a new link and stops the older one. Choose a
				new password of at least 15 characters, type it twice and save it. Saving signs
				out every session of your account, on every device, and an email tells you the
				password was changed. If you use two-factor sign-in, you still need your code or
				passkey. If no email arrives, ask your administrator.
			</li>
			<li>
				<strong>An older account uses this sign-in</strong>: your site changed its
				sign-in provider, and an account made under the old one has the same ID as you.
				You are not signed in. Ask your administrator, who has been told. If you have an
				invitation, it works once this is sorted out.
			</li>
			<li>
				<strong>Something else</strong>: every message that pops up is kept in{" "}
				<strong>Notifications</strong>, in the menu under your name. Read it again
				there, then tell your instructor what it said.
			</li>
		</ul>
	),
};
