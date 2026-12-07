import { ACCOUNT_IMPORT_MAX_ROWS } from "@portikus/contracts";
import type { HelpPart } from "./part.js";

/**
 * Running the site, the administrator help. Each admin tab's intro links to one of these anchors
 * ("More in Help"), so keep the ids stable: admin-users, admin-health,
 * admin-logs, admin-audit, admin-agents, admin-network, admin-backups, admin-image,
 * admin-certificate, admin-docker, admin-settings, admin-notifications,
 * admin-shell, admin-signin, admin-address, admin-ai, admin-pricing, admin-api-keys.
 */
export const ADMIN_HELP: HelpPart = {
	id: "admin",
	title: "Running the site",
	topics: [
		{
			id: "admin-users",
			title: "Find a person and their workspace",
			body: (
				<>
					<p>
						You land on <strong>Administration</strong> when you sign in; from your own
						workspace, open it from the account menu. The pages are listed in the rail
						on the left. <strong>Users</strong> lists everyone who has signed in. Search
						by name, email, username or workspace label, and choose a name to open its
						panel beside the table. The panel has three tabs: <strong>Overview</strong>{" "}
						holds the workspace's state, storage, guard and image,{" "}
						<strong>Activity</strong> its processes, ports, agent log and recent events,
						and <strong>Account</strong> the account itself and the actions that remove
						or disable things. The list shows 50 people at a time; search and filters
						cover everyone, and <strong>Next</strong> and <strong>Previous</strong>{" "}
						change page.
					</p>
					<p>
						To keep one student's data whatever the retention period, open the row's
						menu and choose <strong>Hold student data</strong>. The row shows{" "}
						<strong>Data held</strong>, and the account is never deleted while it is on.
						Setting a hold drops a warning already sent.{" "}
						<strong>Release data hold</strong> lets retention apply again, starting with
						a fresh 30-day email.
					</p>
				</>
			),
		},
		{
			id: "admin-invitations",
			title: "Inviting people",
			body: (
				<>
					<p>
						Nobody can sign up on their own. On <strong>Users</strong>, choose{" "}
						<strong>Invite…</strong> (under <strong>More</strong> when{" "}
						<strong>Add user…</strong> is there) before someone's first sign-in; that
						sign-in creates their account with the role you chose. Until then they are
						listed at the end of the table as <strong>Invited</strong>, and{" "}
						<strong>Revoke…</strong> takes the invitation back.
					</p>
					<p>
						How the first sign-in is matched depends on the sign-in provider. Most
						providers must send a verified email that matches the invitation. Microsoft
						Entra does not verify email, so Portikus matches only the user principal
						name: put it in <strong>Sign-in name</strong>, or leave that empty to match
						the email. LDAP matches either the username or the email.
					</p>
					<p>
						To add many people at once, choose <strong>Import from CSV…</strong>, also
						under <strong>More</strong> when <strong>Add user…</strong> is there.{" "}
						<strong>Download a sample file</strong> shows the columns: name, email,
						username, role and kind, one row per person, at most{" "}
						{ACCOUNT_IMPORT_MAX_ROWS} rows. Kind <strong>invite</strong> invites the
						person; kind <strong>password</strong> adds an account with a Portikus
						password. Role is student or instructor; add administrators one at a time.
						Portikus checks the file and marks each row Ready, Invalid or Already
						exists, and adds nothing until you confirm. Then{" "}
						<strong>Download passwords</strong> gives the one-time passwords, once only.
						Give each person theirs privately.
					</p>
				</>
			),
		},
		{
			id: "admin-broken",
			title: "When a student says their workspace is broken",
			body: (
				<ol>
					<li>
						Open their panel. If it shows <strong>Error</strong>, read the message.{" "}
						<strong>Re-provision</strong> creates the workspace again and keeps their
						home folder.
					</li>
					<li>
						If it is <strong>Throttled</strong>, it used a lot of CPU for a long time.{" "}
						<strong>Lift throttle</strong> gives full speed back.
					</li>
					<li>
						If Docker is stuck or full, <strong>Reset Docker</strong> deletes every
						Docker image, container and volume in the workspace. Projects and home stay.
					</li>
					<li>
						<strong>Rebuild workspace</strong> recreates the workspace from the current
						image. Projects and home stay, and Docker data too unless you untick it.
						Packages installed with <code className="pk-mono-body">sudo apt</code> do
						not.
					</li>
				</ol>
			),
		},
		{
			id: "admin-storage",
			title: "Storage and limits",
			body: (
				<p>
					<strong>Edit quotas</strong> grows the home or Docker allocation. Sizes can
					only grow. <strong>Edit limits</strong> sets the most CPU, memory and
					processes one workspace may use; a blank field uses the site value.
				</p>
			),
		},
		{
			id: "admin-guard",
			title: "The resource guard",
			body: (
				<p>
					Portikus slows a workspace that keeps its CPUs busy for a long time, and flags
					one that uses a lot of memory. A memory flag slows nothing. Set the thresholds
					on <strong>Settings</strong>, and change them for one workspace with{" "}
					<strong>Guard settings</strong> in its panel. Throttled and flagged workspaces
					are listed on <strong>Health</strong>.
				</p>
			),
		},
		{
			id: "admin-stopping",
			title: "When workspaces stop",
			body: (
				<p>
					A workspace keeps running for the <strong>disconnect grace period</strong>{" "}
					after its last browser tab closes. With no input for the{" "}
					<strong>idle stop</strong> time, the student is asked "Still working?", and
					the workspace stops five minutes later unless they answer. Both are set on{" "}
					<strong>Settings</strong> and can be changed for one workspace from its panel.
					A student can choose <strong>Keep running</strong> to hold their workspace up
					while away; neither timer counts until the hold ends.{" "}
					<strong>Longest keep running</strong> caps the hold (default 12 hours; 0 turns
					it off), and <strong>Guard settings</strong> changes it for one workspace.
				</p>
			),
		},
		{
			id: "admin-network",
			title: "Internet access",
			body: (
				<p>
					<strong>Network</strong> chooses open mode, which allows every public site
					except the ones you block, or allow-list mode, which allows only the presets,
					hosts and ranges you list. Private networks are always blocked, so a range you
					add cannot overlap one. Use <strong>Test a host</strong> to see why a name
					would be allowed or refused. <strong>Refused names</strong> shows what
					workspaces tried and failed to reach over the last 7 days, for the whole site,
					never per student.
				</p>
			),
		},
		{
			id: "admin-proxy-hosts",
			title: "Allowed API hosts",
			body: (
				<p>
					On <strong>Network</strong>, <strong>Allowed API hosts</strong> lets the
					Portikus server itself reach one more host on the internet, such as an AI
					service or a sign-in provider. It does not open anything to workspaces. Type a
					host name only: no IP address, port or web address. Each host is allowed on
					port 443 for HTTPS only, and you can add up to 50. Hosts from the operator's
					own list show read-only.
				</p>
			),
		},
		{
			id: "admin-signin",
			title: "Sign-in and learning systems",
			body: (
				<>
					<p>
						<strong>Single sign-on</strong> chooses Local accounts only, Microsoft Entra
						ID, Google Workspace, or Another OpenID Connect provider. A server that uses
						LDAP or Active Directory shows that choice read-only. A change is a trial.
						Choose <strong>Apply as a trial</strong>, then <strong>Test sign-in</strong>
						, then <strong>Keep</strong> once the test passes. A trial that is not kept
						is put back after 30 minutes. While a bad trial is open, students may not be
						able to sign in; the local administrator's Dex password always works. A
						saved client secret is never shown: leave the box empty to keep it, and type
						a new one if you change the tenant, issuer or client ID. LDAP is changed
						with <code>sudo dpkg-reconfigure portikus</code>. Once people have signed
						in, setup refuses to change the provider, issuer, tenant or LDAP server
						itself, because their accounts would not be carried over; switch provider on
						this tab instead.
					</p>
					<p>
						<strong>A sign-in was refused</strong> is a notice that someone signed in
						with an ID that an account made under the earlier provider already has. They
						are not signed in, even with an invitation, and they see a page called "An
						older account uses this sign-in". Nothing about the old account changes. If
						they are the same people, change the sign-in settings again and tick{" "}
						<strong>These are the same people</strong>. If the earlier account belongs
						to someone else, it has to be removed before the invitation can be used;
						single sign-on accounts have no remove button yet.
					</p>
					<p>
						In your own <strong>Settings</strong>, under{" "}
						<strong>Two-factor sign-in</strong>, adding, renaming or removing a sign-in
						method asks for a code from one of your existing methods first, unless you
						confirmed one in the last 30 minutes. You cannot remove your last method.
						This applies to accounts with a Portikus password.
					</p>
					<p>
						<strong>Learning management systems</strong> registers the platforms that
						may open Portikus through LTI: name, issuer, client ID, login, keyset and
						optional token addresses (all HTTPS on the default port) and deployment IDs.
						Saving restarts the API, which ends root shells and reconnects sockets. You
						can add up to 20; the operator's own platforms show read-only.
					</p>
					<p>
						<strong>Courses</strong> lists every course that has opened Portikus through
						LTI and the interface its students get. <strong>Agentic</strong> is the
						whole interface. <strong>Traditional</strong> hides the Claude Code and
						Codex launchers, the Docker controls and the system ports in the Running
						pane. It only hides controls and never blocks anything. The course's
						instructor can set the same choice from the Course page, and you can change
						any course here. Each change is written to the audit log. Students see it
						the next time they load the page or return to the window.
					</p>
				</>
			),
		},
		{
			id: "admin-address",
			title: "Changing the site address",
			body: (
				<>
					<p>
						<strong>Site address</strong> moves Portikus to a new host name or port in
						steps. Enter the new name and port to see the plan: the preview names, the
						certificate and the workspaces that keep their old preview names until they
						next start. The page checks DNS and that the names point at this server.{" "}
						<strong>Apply as a trial</strong> moves the site. Open the new address, sign
						in there and choose <strong>Keep</strong>. Without Keep, the old address
						comes back after 15 minutes.
					</p>
					<p>
						If the new address stops working after Keep, run{" "}
						<code>sudo dpkg-reconfigure portikus</code> on the server. If the port
						changed, also edit <code>portikus_public_port</code> in{" "}
						<code>/etc/portikus/portikus.yaml</code>.
					</p>
				</>
			),
		},
		{
			id: "admin-ai",
			title: "The built-in AI assistant",
			body: (
				<>
					<p>
						<strong>AI</strong> connects the assistant to a hosted model. Read the
						privacy notice and choose <strong>I have read this</strong>. Then choose the
						provider kind, check the base address, give the model's name and the key,
						and choose <strong>Save provider</strong>. The key is never shown again; the
						page shows only its last four characters. <strong>Test</strong> asks the
						model to call one tool and shows which steps worked.
					</p>
					<p>
						The server reaches the provider only through its proxy. When the provider's
						host is not on the server proxy host list, saving offers to add it; that
						runs as a site change, so the page shows the host as not allowed until it
						finishes.
					</p>
					<p>
						The assistant sends tool results, which can include people's names, course
						names and log lines, to the provider. It never sends file contents, terminal
						output, students' chat prompts or secrets. Conversations are kept 30 days,
						only their owner can see them, and backups keep them until each backup
						expires. The monthly token cap stops the assistant for the rest of the month
						once it is reached.
					</p>
				</>
			),
		},
		{
			id: "admin-pricing",
			title: "Model prices",
			body: (
				<>
					<p>
						<strong>Model prices</strong> holds each model's API prices. The student
						chat uses them to say when a fresh chat would use less of a plan; a model
						with no row uses figures built into Portikus. Ratios are multiples of the
						input price, as the provider's pricing page gives them.
					</p>
					<p>
						<strong>Check prices now</strong> has the assistant read each page under{" "}
						<strong>Sources</strong> and propose rows. A check also runs once a week.
						Nothing changes until you choose <strong>Accept</strong> on a proposal;
						compare the changed figures and the quote with the source page first. You
						can also add, edit and delete rows by hand. A check needs the assistant
						turned on under <strong>AI</strong>, and counts against its monthly cap.
					</p>
					<p>
						The server fetches the source pages itself, through its proxy. When a page's
						host is not on the server proxy host list, saving the sources offers to add
						it; the host is allowed once that site change finishes. A page that refuses
						the request can still be priced by hand.
					</p>
				</>
			),
		},
		{
			id: "admin-linking",
			title: "Linking accounts for someone else",
			body: (
				<p>
					In a person's panel on <strong>Users</strong>,{" "}
					<strong>Linked course accounts</strong> lists the course accounts joined to
					their SSO account. Link a course account by searching for it and confirming,
					or unlink one. The usual refusals apply, unlinking works even when the SSO
					account is disabled, the audit log records you as the actor, and the account's
					holder gets a notification.
				</p>
			),
		},
		{
			id: "admin-agent-log",
			title: "The agent log",
			body: (
				<p>
					A running workspace's panel can show the <strong>Agent log</strong>, on its{" "}
					<strong>Activity</strong> tab: the workspace agent's recent warnings and
					errors, kept in memory only and cleared by a restart. The owner of a workspace
					can change what its agent reports, so treat the lines as hints, not proof.
				</p>
			),
		},
		{
			id: "admin-backups",
			title: "Backups and restores",
			body: (
				<>
					<p>
						Each night the platform database and every workspace's home and recovery
						points are copied and encrypted, either by the server itself (a server
						installed with apt) or by a separate backup host that runs the platform's
						virtual machine. Docker data is not backed up, because Reset Docker and
						Rebuild recreate it. Until backups report to this platform, the tab says
						backups are not connected.
					</p>
					<p>
						A restore needs the <strong>restore key</strong>, the private key that
						decrypts backups, installed on the server or the backup host. The status at
						the top of the tab says whether it is.
					</p>
					<p>
						On a server that backs itself up, the <strong>Backup key</strong> section
						lets you download that key. Do it once and keep the file off the server:
						copies of the backups kept elsewhere cannot be restored without it. To
						rebuild a lost server, install a new one, choose{" "}
						<strong>Upload backup key</strong>, copy the backups onto it, and restore
						them as the install guide describes. Replacing the key asks for your
						second-factor code first if you sign in with a Portikus password, and an
						upload waits while a backup is running. The server keeps the key it replaced
						and never deletes it, so older backups can still be restored.
					</p>
					<p>
						A whole-server restore is a step the operator takes on the server. It
						revokes every API key and cancels every pending invitation, password-reset
						and invitation email link, account-link request and assistant approval, and
						everyone signs in again. Make fresh API keys afterwards. Changes made after
						the backup are not in it: if the old server still exists, read its Audit tab
						from the backup's date and re-apply them. Review the API keys, invitations
						and staff roles after any restore, and after a rollback from a hypervisor
						backup.
					</p>
					<p>
						After a whole-server restore, a notice at the top of every administration
						tab names the backup's date and lists every staff account and every disabled
						account as they are now, behind two disclosures. Re-check them, re-apply
						anything the old server's audit log shows after that date, then choose{" "}
						<strong>Dismiss</strong>. It goes for every administrator, the dismissal is
						written to the audit log, and it stays until someone dismisses it. A later
						restore shows a new one, and sends every administrator one alert, "Server
						restored from a backup". An MCP client can read the same notice as{" "}
						<code>restore.notice</code>, using a fresh key.
					</p>
					<p>
						A server that backs itself up can also copy its newest set to another
						machine every hour; whoever runs the server sets that up (install guide,
						"Backups: copying them off the server"). Under{" "}
						<strong>Recovery readiness</strong>, <strong>Off-site copy</strong> reads{" "}
						<strong>Not set up</strong>, last copy succeeded (when, the target's host
						name and the newest set it holds), or last copy failed (when and the host
						name). Right after setup it reads "Set up; no copy sent yet". If the last
						copy failed, ask whoever runs the server to read{" "}
						<code>sudo journalctl -u portikus-backup-offsite</code>. The row turns back
						to succeeded after the next hourly run that works. You cannot change the
						off-site copy from this page.
					</p>
					<p>
						To restore someone's files, choose <strong>Restore from backup</strong> on
						the <strong>Overview</strong> tab of their panel, or{" "}
						<strong>Restore…</strong> beside a set on <strong>Backups</strong>. A set's{" "}
						<strong>Delete set…</strong> is in the menu at the end of its row. Their
						workspace must be running. The files arrive in a new folder in their home,
						next to their current files; nothing is overwritten. If they need their
						whole home back, choose <strong>Replace home</strong> beside that restored
						copy. It swaps their whole home folder for the one in the same backup set,
						and you confirm by typing their workspace label. The workspace stops during
						the swap and starts again afterwards. Their previous home is kept, and
						listed under <strong>Clean up</strong> until you delete it.
					</p>
					<p>
						<strong>Clean up</strong> also lists pre-change snapshots, which the
						operator takes by hand before a risky change such as a rebuild on a new
						image, and pre-change database dumps, which the operator saves on the backup
						host before each deploy. Nothing deletes them on its own; delete them once
						the change checks out.
					</p>
					<p>
						To delete several at once, tick their rows, in one list or across lists, or
						tick the box at the top of a list to select all of it, then choose{" "}
						<strong>Delete N selected</strong> beside any list with ticked rows. One
						confirmation covers them all. If some cannot be deleted, the confirmation
						says which and why, and they stay ticked. The server always keeps its newest
						complete nightly backup sets (three unless the operator set another number),
						so those cannot be ticked, and each says why. Sets taken with Back up now do
						not count toward them and can be deleted, except when no nightly set is
						complete: then the newest complete Back up now set is kept instead.
					</p>
				</>
			),
		},
		{
			id: "admin-health",
			title: "Health",
			body: (
				<p>
					<strong>Health</strong> shows the host and the platform now and over time.
					Read it first when many students report trouble.
				</p>
			),
		},
		{
			id: "admin-logs",
			title: "Logs",
			body: (
				<p>
					<strong>Logs</strong> shows the platform's own error, warning, info and debug
					lines. They never include students' files, commands or terminal output.
				</p>
			),
		},
		{
			id: "admin-audit",
			title: "Audit",
			body: (
				<p>
					<strong>Audit</strong> records every sign-in and every change to accounts,
					workspaces and settings, and who made it. Each action is named for its area
					and then the event, such as{" "}
					<code className="pk-mono-body">workspace.start_requested</code>. Type{" "}
					<code className="pk-mono-body">workspace.</code> in{" "}
					<strong>Action starts with</strong> to see every workspace action. Audit
					records are kept for 365 days, then deleted.
				</p>
			),
		},
		{
			id: "admin-agents",
			title: "Agent usage",
			body: (
				<>
					<p>
						<strong>Agent usage</strong> shows, for each person and coding agent, the
						sessions, the input, output and cache tokens, and the lines added and
						removed over the last 7, 30 or 90 days. Daily totals for everyone follow
						below. Usage counts never include prompts or code.
					</p>
					<p>
						<strong>Estimated API cost</strong> is Claude Code's own figure at API
						prices. It is not what a subscription pays, and Codex shows a dash. The
						agents report from inside each student's workspace, so a student could
						change the numbers: use them to see who is using the tools, not to enforce a
						limit.
					</p>
					<p>
						Institution-provided coding-agent access is off: Portikus does not yet issue
						a key to each student, and a shared key is never placed in a workspace.
						Students sign in with their own accounts.
					</p>
				</>
			),
		},
		{
			id: "admin-image",
			title: "The workspace image",
			body: (
				<>
					<p>
						Every new workspace starts from the default <strong>workspace image</strong>
						. <strong>Update to latest published</strong> downloads the newest image the
						project has published and checks its signature.{" "}
						<strong>Rebuild with latest packages</strong> builds a new image on this
						host with today's Debian packages, and lets you pick Node 24 or 26 and
						whether to add Python 3.14. A rebuild takes about 20 minutes. The page shows
						each step and the log while the job runs.
					</p>
					<p>
						Each new image gets a health check, and you see what changed against the
						default. Only an image that passed can be made the default. The old default
						becomes the previous image, and <strong>Roll back</strong> swaps them again.
						Existing workspaces keep the image they were made from until you rebuild
						each one; the list shows how many workspaces run each image.
					</p>
					<p>
						Claude Code and Codex are not part of the image. They run from a shared
						folder on this host that every workspace reads, so{" "}
						<strong>Coding agents</strong> updates them without a new image.{" "}
						<strong>Update coding agents</strong> downloads the newest version of each,
						checks its signature or checksum, and tries it in a throwaway workspace.
						Each tool that passes switches on its own, so one can update while the other
						stays as it is; the job says which and why. Students get the new version the
						next time they start the tool, and open sessions keep the version they
						started with. <strong>Roll back</strong> on a tool's row goes back to its
						previous version. A rollback holds only until the next{" "}
						<strong>Update coding agents</strong>, which moves forward again to the
						newest version.
					</p>
					<p>
						<strong>Delete</strong> removes an image you no longer need and frees its
						disk space. You cannot delete the default or the previous image. Workspaces
						made from a deleted image keep working. After each fetch or build the host
						keeps the default, the previous and the newest image on its own.{" "}
						<strong>Image size (compressed)</strong> and the{" "}
						<strong>Main disk space</strong> meter show what each image costs.
					</p>
					<p>
						<strong>Packages students add</strong> counts how many workspaces added each
						package with <code className="pk-mono-body">sudo apt install</code> on the
						latest day that surveyed at least 3 of them. A package added by at least 2
						workspaces and a third of those surveyed is marked a{" "}
						<strong>base-image candidate</strong>; putting it in the image saves each
						student the install. The counts are site-wide and never name a student.
					</p>
				</>
			),
		},
		{
			id: "admin-certificate",
			title: "The site certificate",
			body: (
				<>
					<p>
						The <strong>Certificate</strong> tab shows the certificate in use for the
						site and its preview names, who issued it and when it expires, and changes
						it. The <strong>internal authority</strong> works with no setup, but each
						computer must install its root certificate, which the tab offers for
						download. <strong>ACME</strong> gets a trusted certificate from Let's
						Encrypt, ZeroSSL or another authority and renews it on its own.{" "}
						<strong>Upload files</strong> uses your institution's certificate and key,
						which you replace before they expire.
					</p>
					<p>
						For ACME, <strong>DNS-01</strong> needs credentials for your DNS provider
						and gets a certificate for the site and one wildcard certificate for every
						preview name. <strong>HTTP-01</strong> needs port 80 open to the internet
						and gets a certificate for each preview name the first time it is opened.
						Tokens and keys are never shown again: each field says whether one is set,
						and leaving it blank keeps it.
					</p>
					<p>
						<strong>Test only</strong> checks that the names point at this server and
						gets a certificate without putting it in use: from Let's Encrypt staging, or
						a real one from ZeroSSL or another directory, which have no test service.{" "}
						<strong>Apply</strong> does the same, then switches the site once the new
						certificate exists. If it does not arrive, the previous settings are put
						back on their own. <strong>Roll back</strong> returns to the settings before
						the last change. Administrators get a notification 14 days before the
						certificate expires and when a renewal fails.
					</p>
				</>
			),
		},
		{
			id: "admin-docker",
			title: "Docker images and the pull cache",
			body: (
				<>
					<p>
						Workspaces pull Docker Hub images through a <strong>pull cache</strong> on
						this server, so an image one student pulled comes from here for the next,
						and the server stays under Docker Hub's limit on anonymous pulls. The{" "}
						<strong>Docker</strong> tab shows the space the cache uses on the{" "}
						<strong>Pull cache space</strong> meter, marked at 90 percent, where it
						empties itself. <strong>Clear cache</strong> empties it; images already in
						workspaces stay. If setup turned the cache off for lack of disk space, the
						tab says why; free space and run{" "}
						<code className="pk-mono-body">sudo dpkg-reconfigure portikus</code> to turn
						it back on. An optional <strong>Docker Hub account</strong>, given as a
						personal access token with the "Public Repo Read-only" scope, raises the
						limit. Every student can pull what that account can read, so use one with no
						private repositories. Saving or removing it empties the cache.
					</p>
					<p>
						The <strong>ghcr.io cache</strong> is on by default. Students build and push
						their images from GitHub Actions, which runs on GitHub's machines and pushes
						to the real ghcr.io with the repository's{" "}
						<code className="pk-mono-body">GITHUB_TOKEN</code>. In a workspace they only
						pull those images, through the cache, with no{" "}
						<code className="pk-mono-body">docker login</code>. While it is on, inside
						workspaces: <code className="pk-mono-body">docker push</code> to ghcr.io
						does not work, private ghcr.io images cannot be pulled (students make the
						package public), <code className="pk-mono-body">docker login ghcr.io</code>{" "}
						reports success without checking, and tools other than Docker, such as curl,
						gh and ORAS, get certificate errors for ghcr.io. Turn it off on the{" "}
						<strong>Docker</strong> tab; a change reaches each workspace when it next
						starts.
					</p>
					<p>
						For this, the server has its own certificate authority that may sign only
						ghcr.io. Only Docker inside workspaces trusts it; the workspace system,
						browsers and other tools do not, and its key never leaves the server.
					</p>
					<p>
						<strong>What saves disk and what saves bandwidth.</strong> The pull cache
						saves download bandwidth, pull time and the shared Docker Hub limit, not
						disk: every student who pulls an image still has a full unpacked copy in
						their own Docker storage. The cache is one fixed-size file on the server,
						sized at install (20 GiB by default) and reserved when created. The first
						fetch of an image downloads about twice its size; later pulls download
						almost nothing (measured: 88 MB, then 8 KB). The seed is what saves disk: a
						seed image is stored once and shared by every workspace made or reset from
						the seed, costing a student only what they change. For example, four images
						of 2.9 GB shared by 30 students instead of about 87 GB. Use{" "}
						<strong>Image use</strong> to move popular pulled images into the seed.
						Existing workspaces take a new seed only when the student uses Reset Docker;
						Docker storage is never swapped behind a student's back.
					</p>
					<p>
						The <strong>seed</strong> is a set of images that new workspaces, Reset
						Docker and a rebuild with Reset Docker start with. List the images and press{" "}
						<strong>Rebuild seed</strong>; the page shows each step. Existing Docker
						storage keeps what it has. <strong>Image use</strong> lists images
						workspaces used over the last 120 days that the seed does not hold, and seed
						images nobody used, so you can add or remove them. Seed image rows show
						their size <strong>on disk</strong> as the last rebuild measured it, else
						their <strong>download</strong> size from the cache, or a dash when neither
						is known; Image use rows show the download size. The seed meter shows the
						seed's size on disk against its limit.
					</p>
					<p>
						A new install's seed list starts with the slim Node and Python images that
						match the default workspace image. Portikus never changes a list you have
						set or emptied. After the default image changes, the seed card may say the
						image runs a different Node or Python;{" "}
						<strong>Update list and rebuild</strong> swaps the old node and python slim
						images for the new ones and rebuilds the seed, unless the download would
						pass the seed's limit.
					</p>
				</>
			),
		},
		{
			id: "admin-settings",
			title: "Site settings",
			body: (
				<>
					<p>
						<strong>Settings</strong> holds the site-wide rules in six sections: when
						workspaces stop, the resource guard, student tools, the acceptable-use
						statement, student data, and email and alerts. Each section has its own Save
						button, and nothing is saved until you press it. A changed field says it is
						not saved and what it was; <strong>Discard changes</strong> puts the saved
						values back. If you leave the tab with unsaved changes, Portikus asks first.
						Most rules can be changed for one workspace from its panel on{" "}
						<strong>Users</strong>.
					</p>
					<p>
						Saving a new acceptable-use statement asks everyone, you included, to accept
						it before they continue. <strong>Restore built-in text…</strong> saves at
						once, after it asks.
					</p>
					<p>
						Under <strong>Student tools</strong>, tick each language that gets code help
						in the editor: completion, hover, rename, format and error checking. Python
						and TypeScript with JavaScript are on by default. Each one runs a language
						server in every student's workspace, so it costs memory, and the estimate
						under the list shows how many students this server's memory holds with the
						languages ticked. It is a worst case and counts memory only. A language left
						unticked still opens in the editor, plainly, and no new server starts for
						it. Students see a change when they next load the page or return to the
						window. Languages marked <strong>Coming later</strong> cannot be ticked yet.
						HTML, CSS and JSON always have code help, because it runs in the student's
						browser. Course interfaces do not change this, and each change is written to
						the audit log. If a student's browser cannot read the settings, voice input
						stays hidden, because the browser cannot know whether you left it on.
					</p>
					<p>
						<strong>Student data</strong> sets how many months a student's account,
						workspace and projects are kept after their last course closes or they leave
						it: 1 to 120, 24 unless you change it. Saving asks for your second-factor
						code, unless you confirmed one in the last 30 minutes. Once a day, Portikus
						emails each student who is past the period, about 30 days before deleting
						them, with the date and a link to the <strong>Course closed</strong> page
						where they download their projects. It deletes them only if the mail server
						accepted that email, at least 30 days have passed and they are still past
						due. With account email off, no mail server, no address, or a refused
						message, nothing is recorded and the student is kept; it tries again the
						next day. Students in an open course, instructors, administrators, accounts
						with no course and accounts with a hold are never deleted. Joining an open
						course clears a warning.
					</p>
					<p>
						Changing the period never deletes anyone at once. A longer period voids a
						warning already sent, and a fresh one goes out about 30 days before the new
						date. A shorter one never deletes at once either: students not yet warned
						get their 30-day notice, and nobody is deleted less than 30 days after their
						warning. On an upgrade, nobody is deleted until 30 days after the first
						email. A run that warns anyone sends administrators one notice with the
						number warned and the earliest date, and no names. If students are due but
						cannot be warned, the section says how many and links to{" "}
						<strong>Email and alerts</strong>; turn on account email and set a mail
						server and they are warned the next day.
					</p>
					<p>
						Deleting removes the account, the workspace with its home folder, Docker
						data and recovery points, projects, shares, notifications and usage counts.
						One audit entry holds the account ID and nothing else. Portikus's own
						backups expire on their own schedule, so the files leave them as those sets
						are pruned. Whole-server backups follow the operator's own retention.
					</p>
				</>
			),
		},
		{
			id: "admin-notifications",
			title: "Alerts",
			body: (
				<>
					<p>
						The <strong>Email and alerts</strong> section of <strong>Settings</strong>{" "}
						sends warnings and failures that need a person, and a Portikus service
						stopping, to email, Pushover, ntfy, Microsoft Teams or a webhook. The
						webhook also works for Slack, Mattermost, Google Chat and Discord. Email
						alerts and account email both send through the mail server set at the top of
						the section, on port 587 or 465; email alerts also need a list of
						recipients. Every other address must be an{" "}
						<code className="pk-mono-body">https://</code> address on port 443.
					</p>
					<p>
						Passwords, tokens and secret addresses are never shown again: each field
						says whether one is set, and leaving it blank keeps it. Changing a host
						clears the secret that went with it. Every change is audited and every
						administrator gets a notice. After saving, use each channel's{" "}
						<strong>Send test</strong> button to check it.{" "}
						<strong>Alert when a root shell opens</strong> is off unless you turn it on.
					</p>
					<p>
						Changing or turning off any destination asks for your second-factor code
						first, unless you confirmed one in the last 30 minutes. Sending a test
						changes nothing and asks for none. Accounts that sign in through a provider
						are not asked.
					</p>
					<p>
						<strong>A newer Incus release is available</strong> is a warning, sent once,
						that apt offers a different Incus from the one installed. Incus is updated
						by hand, on a rehearsal VM first and after a hypervisor snapshot; the
						operator runbook, "Upgrading Incus", has the steps. The alert clears when
						the versions match.
					</p>
				</>
			),
		},
		{
			id: "admin-api-keys",
			title: "API keys",
			body: (
				<>
					<p>
						An API key lets a tool such as Claude Code or Codex use Portikus as the
						person who made it. Only administrators and instructors can make keys, in{" "}
						<strong>Settings</strong>. A key can do what its owner can do and no more,
						and its owner chooses how much when making it: <strong>Read</strong> looks
						things up and changes nothing, <strong>Write</strong> also makes everyday
						changes such as starting a workspace, and <strong>Destructive</strong> also
						takes actions that cannot be undone. The <strong>API keys</strong> tab lists
						every key on the site and who holds it. The key's secret is shown once, to
						its owner, and is never shown here.
					</p>
					<p>
						A key is <strong>Active</strong>, <strong>Expired</strong> or{" "}
						<strong>Revoked</strong>. An expired key has stopped working, but its owner
						can renew it in Settings and carry on. A revoked key is final: nobody can
						renew it, and its owner has to make a new one.
					</p>
					<p>
						<strong>Expire</strong> a key when you want it paused: its owner can renew
						it after signing in. <strong>Revoke</strong> a key that may have leaked, or
						that nobody should use again. You can act on one key, on all of one person's
						keys, or on every key on the site; each asks you to confirm and says how
						many keys it will change.
					</p>
					<p>
						If a key was used to give someone the administrator or instructor role, to
						invite staff, or to turn a staff account back on, the confirm lists each of
						those changes that still stands, with a box ticked to undo it. Untick the
						ones to keep. A destructive key lasts 7 or 30 days at most.
					</p>
					<p>
						When someone leaves, disable their account from the <strong>Users</strong>{" "}
						tab. That revokes all of their keys at once, and a key whose owner is
						disabled is refused if it is used. Resetting a person's password or two-step
						sign-in revokes their keys too. Revoke a key here yourself when only that
						key is the problem.
					</p>
				</>
			),
		},
		{
			id: "admin-shell",
			title: "Root shell",
			body: (
				<>
					<p>
						The <strong>Root shell</strong> tab opens a root shell on the server, in
						panes you can split and drag like workspace terminals. Nothing you type or
						see is recorded; opening and closing each shell is audited. Closing a pane,
						reloading the page or leaving the admin area ends its shell. Signing out,
						losing the administrator role or a disabled account ends every shell at
						once, including programs it left running.
					</p>
					<p>
						Restarting Portikus ends every root shell, so run{" "}
						<code className="pk-mono-body">apt upgrade</code> and other long jobs inside{" "}
						<code className="pk-mono-body">tmux</code>, which keeps running after the
						pane closes. The server's operator can turn root shells off; then this tab
						is hidden.
					</p>
				</>
			),
		},
		{
			id: "admin-roles",
			title: "Roles",
			body: (
				<p>
					Administrators and instructors come from your sign-in provider's groups, or
					are granted here with <strong>Promote</strong> and{" "}
					<strong>Make instructor</strong>. Only SSO accounts can be granted a role
					here; course accounts get theirs from the learning system. You can take away
					only a role that was granted here, and you cannot demote yourself. Instructors
					see a <strong>Course</strong> page for the courses they teach.
				</p>
			),
		},
		{
			id: "admin-privacy",
			title: "What administrators cannot see",
			body: (
				<p>
					You see a workspace's CPU, memory, disk, port numbers and short process names.
					You never see a student's files, terminals, commands or prompts, and Portikus
					does not record them.
				</p>
			),
		},
	],
};
