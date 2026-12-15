import { ACCOUNT_IMPORT_MAX_ROWS } from "@portikus/contracts";
import { INCIDENT_TOPIC, PROCESSES_TOPIC, REMOVE_TOPIC } from "./adminActions.js";
import { BACKUPS_TOPIC } from "./adminBackups.js";
import { SIGNIN_TOPIC } from "./adminSignin.js";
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
		REMOVE_TOPIC,
		{
			id: "admin-search",
			title: "Find a setting",
			body: (
				<p>
					The <strong>Search settings</strong> box in the header finds a tab or a
					section by its name, or by what it does: type <em>smtp</em> or <em>mail</em>{" "}
					for <strong>Email and alerts</strong>, <em>idle</em> for{" "}
					<strong>When workspaces stop</strong>, or <em>incident</em> for{" "}
					<strong>Incident controls</strong>. Press <kbd>/</kbd> to go to the box while
					the keyboard is on the page or its list of tabs, outside a text field, a
					dialog or a menu; the arrow keys to move through the results, and Enter to
					open one: the tab opens and the keyboard lands on the section. Escape clears
					the box, and the next Escape takes you back to where you were. It searches the
					names of the administration pages only, never people, logs or anything else on
					the site.
				</p>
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
						If it is <strong>Throttled</strong>, it used a lot of CPU for a long time,
						and if it is <strong>Throttled (network)</strong>, it kept its upload or
						download busy for a long time. <strong>Lift throttle</strong> gives full
						speed back; a workspace slowed both ways has{" "}
						<strong>Lift CPU throttle</strong> and{" "}
						<strong>Lift network throttle</strong>.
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
			id: "admin-usage",
			title: "What each workspace is using",
			body: (
				<p>
					Three columns show what each workspace is using. <strong>CPU</strong> is the
					percent of the workspace's CPU limit, and <strong>Network</strong> is the
					download and upload in Mbit/s, averaged over the <strong>Usage window</strong>{" "}
					you choose: the last 1, 5 or 15 minutes (5 to start). Hover over a figure to
					see all three windows and, for Network, the caps in force. A figure marked
					"Shorter window" covers less than the window because the workspace started or
					restarted inside it, and a dash means it is not running or not measured yet.{" "}
					<strong>Storage</strong> is the disk the student's volumes hold in the storage
					pool, with the Docker share in brackets. It counts pool blocks, not file
					sizes, so it can differ a little from Monitor; it includes stopped workspaces;
					and part of it is shared with the workspace image and with recovery snapshots,
					so the totals can add up to more than the pool really uses. Each of the three
					columns sorts, and Network sorts by download plus upload.
				</p>
			),
		},
		{
			id: "admin-storage",
			title: "Storage and limits",
			body: (
				<p>
					<strong>Edit quotas</strong> grows the home or Docker allocation. Sizes can
					only grow. <strong>Edit limits</strong> sets the most CPU, memory, processes
					and network speed one workspace may use; a blank field uses the site value,
					which is set under <strong>Workspace limits</strong> on{" "}
					<strong>Settings</strong>. <strong>Upload</strong> and{" "}
					<strong>Download</strong> are separate, in megabits a second: upload is what
					the workspace sends, download is what it receives. Cached Docker pulls count,
					and so does a preview the student shares, against upload. The{" "}
					<strong>Network</strong> column of the Users tab shows the caps in force on
					hover, and a student's Monitor shows them as "Network: up to U Mbit/s up, D
					Mbit/s down". A change takes effect within a few seconds. An old single value
					became that value for both directions. CPUs and memory above what the server
					has are refused.
				</p>
			),
		},
		{
			id: "admin-guard",
			title: "The resource guard",
			body: (
				<>
					<p>
						Portikus slows a workspace that keeps its CPUs busy for a long time, and
						flags one that uses a lot of memory. A memory flag slows nothing. Set the
						thresholds on <strong>Settings</strong>, and change them for one workspace
						with <strong>Guard settings</strong> in its panel. Throttled and flagged
						workspaces are listed on <strong>Health</strong>.
					</p>
					<p>
						Use is averaged over the <strong>Measuring period</strong> (30 minutes
						unless you change it), so a short burst such as a build barely counts.{" "}
						<strong>Heavy CPU use</strong> (80%) is the average that slows a workspace,
						and <strong>Speed while slowed</strong> (25%) is the share of its CPUs a
						slowed workspace keeps. <strong>High memory</strong> (90%) is the average
						that flags one. Setting Heavy CPU use or High memory to 100 turns slowing or
						flagging off. Under <strong>Advanced rules</strong>,{" "}
						<strong>Quiet time</strong> (5 minutes) and{" "}
						<strong>Quiet means under</strong> (10% CPU; 0 turns the automatic return
						off) decide when a slowed workspace gets full speed back, and{" "}
						<strong>Slowdowns before a hold</strong> (3; 0 turns holds off) within the{" "}
						<strong>Hold period</strong> (24 hours) keep a repeat case slowed even
						through a restart. Save with <strong>Save resource guard</strong>.
					</p>
				</>
			),
		},
		{
			id: "admin-network-guard",
			title: "The network guard",
			body: (
				<>
					<p>
						Portikus also slows a workspace that keeps its network busy for a long time,
						such as one seeding a torrent. Each direction is judged on its own: upload
						and download are each averaged over the <strong>Averaging period</strong>{" "}
						(15 minutes), and only a direction that stays above its limit is slowed, so
						a heavy download does not slow <code>git push</code>.{" "}
						<strong>Heavy upload</strong> (5 Mbit/s) and <strong>Heavy download</strong>{" "}
						(100 Mbit/s) are the limits; <strong>Upload while slowed</strong> (2 Mbit/s)
						and <strong>Download while slowed</strong> (10 Mbit/s) are the speeds a
						slowed workspace is held to, and must be lower. The tick box{" "}
						<strong>Slow workspaces that use the network heavily</strong> turns the
						guard off for the site. Save with <strong>Save network guard</strong>.
					</p>
					<p>
						A slowed direction gets full speed back on its own after the{" "}
						<strong>Quiet period</strong> (15 minutes below half its slowed speed), when
						the workspace stops, when you turn the guard off, or when you choose{" "}
						<strong>Lift throttle</strong> in the workspace's panel, which lifts both
						directions. Nothing is held across a restart, and there is no setting for
						one workspace. Your own cap for the workspace is kept while it is slowed.
						Everything crossing the workspace's network counts, Docker pulls through the
						pull cache included, because the server cannot tell where traffic came from;
						a 15-minute average at 100 Mbit/s does not trip on ordinary pulls.
					</p>
					<p>
						The student sees a notice and a "Guard" line in Monitor. The owner and every
						administrator are notified once per slowdown; the administrators' message
						does not name the student. <strong>Health</strong> lists the workspace as
						"Slowed (network)".
					</p>
				</>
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
		SIGNIN_TOPIC,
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
					<p>
						<strong>Alert explanations</strong> can add a short explanation to a new
						warning or error alert, under the label "Explanation written by AI. It can
						be wrong." It is off until you turn on <strong>Explain alerts</strong>, and
						it is the one time Portikus calls the model when nobody asked, so read the
						privacy notice first. It writes only while the assistant is on and its
						notice is accepted. <strong>Most explanations a day</strong> (0 to 100,
						default 5, counted by UTC day) caps it, and it writes at most one for each
						alert title an hour.{" "}
						<strong>Add explanations to email and Pushover alerts</strong> is off by
						default; those two wait up to a minute for the explanation, and webhook,
						ntfy and Teams alerts never carry it. Email and Pushover leave your site, so
						turn that on only if your recipients may see text drawn from your logs.
					</p>
					<p>
						<strong>Coding agent keys</strong>, at the end of the page, pay for
						students' Claude Code and Codex. At the provider, give each student a key of
						their own with a hard spending limit. Make a CSV file with the columns{" "}
						<code className="pk-mono-body">login,key</code>, choose the provider and the
						file, and choose <strong>Upload keys</strong>; each row's result is listed.
						A key is sealed, shown only by its last four characters, and sent only into
						coding agents its owner starts. <strong>Revoke…</strong> removes it from
						Portikus; an agent already running keeps it until you revoke it at the
						provider too. A student who lets a live-help helper type gives that helper
						the key. Upload and revoke ask for your second-factor code, unless you
						confirmed one in the last 30 minutes.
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
						the request can still be priced by hand. A source must be an{" "}
						<code className="pk-mono-body">https://</code> address on port 443 and may
						carry a query string; a refused address says what is wrong with it. A check
						skips models the page marks as deprecated or legacy.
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
		PROCESSES_TOPIC,
		BACKUPS_TOPIC,
		{
			id: "admin-health",
			title: "Health",
			body: (
				<>
					<p>
						<strong>Health</strong> shows the host and the platform now and over time.
						Read it first when many students report trouble.
					</p>
					<p>
						Slowed workspaces are listed as "Throttled" (CPU) and "Slowed (network)". On
						a server with traffic shaping on, the Platform card also shows "Workspace
						uploads: X of Y Mbit/s" and "Tunnel: X of Y Mbit/s", the last minute's use
						against the shared upload budget and the tunnel's rate. "off" means that
						limit is blank, and a dash means two readings could not be compared.
					</p>
				</>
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
					records are kept for 365 days, then deleted, unless the audit retention hold
					under <strong>Settings</strong> is on. <strong>Download</strong> saves every
					event that matches the filters now applied, not only the page shown, as a JSON
					Lines file named for the date. The file names people, so keep it private. It
					asks for your second-factor code every time and is audited.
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
						Institution-paid coding-agent access uses a key issued to each student,
						uploaded under <strong>Coding agent keys</strong> on the AI tab. A student
						without a key signs in with their own account, and a shared key is never
						placed in a workspace.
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
						private repositories. The cache checks the account when you save it and
						again once a day, and removes one that can now read a private repository.
						Saving or removing it empties the cache.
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
						<strong>Settings</strong> holds the site-wide rules in nine sections: when
						workspaces stop, the resource guard, the network guard, workspace limits,
						student tools, the acceptable-use statement, student data, email and alerts,
						and incident controls. Each section but the last has its own Save button,
						and nothing is saved until you press it. A changed field says it is not
						saved and what it was; <strong>Discard changes</strong> puts the saved
						values back. If you leave the tab with unsaved changes, Portikus asks first.
						Most rules can be changed for one workspace from its panel on{" "}
						<strong>Users</strong>.
					</p>
					<p>
						<strong>Workspace limits</strong> holds what every workspace gets unless its
						own panel overrides it: <strong>CPUs</strong> (2), <strong>Memory</strong>{" "}
						(4,096 MiB), <strong>Processes</strong> (2,000), <strong>Upload</strong> (10
						Mbit/s), <strong>Download</strong> (200 Mbit/s), <strong>Home size</strong>{" "}
						(25 GiB) and <strong>Docker size</strong> (20 GiB). Change them here, never
						in the server's Ansible files, which only set the starting values. The first
						five reach running workspaces within a minute, without a restart. Home size
						and Docker size apply to workspaces created after you save; existing ones
						keep theirs and can grow from <strong>Edit quotas</strong>. CPUs and Memory
						above what the server has are refused, and a change to either is refused
						while the server has not yet reported its size. Save with{" "}
						<strong>Save workspace limits</strong>.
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
						browser. <strong>Allow voice input</strong>, below the languages, turns the
						microphone on or off for every student, in terminals, files and chats.
						Course interfaces do not change this, and each change is written to the
						audit log. If a student's browser cannot read the settings, voice input
						stays hidden, because the browser cannot know whether you left it on.
					</p>
					<p>
						<strong>Student data</strong> sets how many months a student's account,
						workspace and projects are kept after their last course closes or they leave
						it: 1 to 120, 24 unless you change it. Saving asks for your second-factor
						code, unless you confirmed one in the last 30 minutes. Once a day, Portikus
						emails each student who is past the period, about 30 days before deleting
						them, with the date and a link to the <strong>Your course has ended</strong>{" "}
						page where they download their projects. It deletes them only if the mail
						server accepted that email, at least 30 days have passed and they are still
						past due. With account email off, no mail server, no address, or a refused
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
		INCIDENT_TOPIC,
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
						<strong>A staff change was made with an API key</strong> is sent at once
						when a key grants the administrator or instructor role, invites staff, turns
						a staff account back on, or changes sign-in, learning system or account-link
						trust. Besides these channels, it always goes to the channels the operator
						set at install, which nothing here can change, and a failed send is tried
						again every 30 seconds, up to 20 times. Revoking or expiring the key offers
						to undo the change.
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
						panes you can split and drag like workspace terminals. Every shell you open
						asks for your second factor first, even if you confirmed one a moment ago.
						This is for accounts with a Portikus password; if you sign in through single
						sign-on, Portikus does not ask, and your provider's sign-in and multi-factor
						policy is what protects the shell. Nothing you type or see is recorded;
						opening and closing each shell is audited. Closing a pane, reloading the
						page or leaving the admin area ends its shell. Signing out, losing the
						administrator role or a disabled account ends every shell at once, including
						programs it left running.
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
