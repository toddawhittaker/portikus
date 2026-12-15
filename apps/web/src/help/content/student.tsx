import type { ReactNode } from "react";
import { tabFocusKey } from "../../platform.js";
import type { HelpPart } from "./part.js";
import { AGENT_STATUS_TOPIC } from "./studentAgentStatus.js";
import { AGENT_TOOLS_TOPIC } from "./studentAgentTools.js";
import { CLAUDE_CHAT_TOPIC } from "./studentClaudeChat.js";
import { CODE_HELP_TOPIC } from "./studentCodeHelp.js";
import { CODEX_CHAT_TOPIC } from "./studentCodexChat.js";
import { PREVIEW_API_TOPIC } from "./studentPreviewApi.js";
import { REBUILD_TOPIC } from "./studentRebuild.js";
import { TROUBLE_TOPIC } from "./studentTrouble.js";

/** The dev servers that need one line to accept a preview host, and the line. */
const PREVIEW_CONFIG_LINES: {
	server: string;
	file: string;
	line: string;
	/** What else the line needs, said after it. */
	note?: ReactNode;
}[] = [
	{
		server: "Next.js 16",
		file: "next.config",
		line: 'allowedDevOrigins: ["*." + process.env.PORTIKUS_PREVIEW_HOST_SUFFIX]',
	},
	{
		server: "webpack-dev-server and Vue CLI",
		file: "webpack.config.js, or vue.config.js for Vue CLI",
		line: 'devServer: { allowedHosts: ["." + process.env.PORTIKUS_PREVIEW_HOST_SUFFIX], client: { webSocketURL: "auto://0.0.0.0:0/ws" } }',
	},
	{
		server: "Django",
		file: "settings.py",
		line: 'ALLOWED_HOSTS += ["." + os.environ["PORTIKUS_PREVIEW_HOST_SUFFIX"]]; CSRF_TRUSTED_ORIGINS = ["https://*." + os.environ["PORTIKUS_PREVIEW_HOST_SUFFIX"]]',
		note: (
			<>
				{" "}
				This needs <code>import os</code> at the top of settings.py.
			</>
		),
	},
	{
		server: "Laravel",
		file: "bootstrap/app.php",
		line: "$middleware->trustProxies(at: '*');",
	},
];

/** The keys that are hard to discover (moved here from Settings). */
const KEYS: readonly { keys: string; what: string }[] = [
	{
		keys: "Alt+Shift+Q",
		what: "Leave a terminal. While a terminal has the keyboard, Tab goes to the shell. Each terminal's three-dots menu also has Leave terminal.",
	},
	{
		keys: "Alt+Shift+M",
		what: "Hold while a terminal, the editor or a chat's message box has the keyboard to talk into it; let go to stop. The microphone button does the same while held.",
	},
	{
		keys: tabFocusKey(),
		what: "In the editor, switch whether Tab types a tab or moves focus out of the editor.",
	},
	{
		keys: "Alt+Shift+Left Arrow, Alt+Shift+Right Arrow",
		what: "Move the focused tab left or right. Delete closes it. A tab's menu also has Move left and Move right.",
	},
	{
		keys: "Shift+F10",
		what: "Open the menu of the focused tab, or of the focused row in the file tree. The Menu key does the same.",
	},
	{
		keys: "F8",
		what: "Move to notifications, from anywhere, the editor and a terminal included. Move to the newest one, then press Tab to reach its buttons, such as Open project.",
	},
	{
		keys: "Ctrl+Space",
		what: "In the editor, show suggestions for the name you are typing. Code help must be on.",
	},
	{
		keys: "Ctrl+K, then Ctrl+I",
		what: "In the editor, show what the name at the cursor is, and move into the box so a screen reader can read it. Use Command instead of Ctrl on a Mac. Code help must be on.",
	},
	{
		keys: "Alt+F8, Shift+Alt+F8",
		what: "In the editor, go to the next or the previous problem in the file. Code help must be on.",
	},
];

/** A minimal GitHub Actions workflow that builds and pushes to ghcr.io. */
const IMAGE_WORKFLOW = `name: image
on: push
jobs:
  build:
    runs-on: ubuntu-latest
    permissions:
      contents: read
      packages: write
    steps:
      - uses: actions/checkout@v4
      - uses: docker/login-action@v3
        with:
          registry: ghcr.io
          username: \${{ github.actor }}
          password: \${{ secrets.GITHUB_TOKEN }}
      - uses: docker/build-push-action@v6
        with:
          push: true
          tags: ghcr.io/\${{ github.repository }}:latest`;

/**
 * For everyone who has a workspace. Each topic's id is "student-<topic>" and
 * becomes its anchor; Settings links to /help#student-keyboard, so keep that one.
 */
export const STUDENT_HELP: HelpPart = {
	id: "student",
	title: "Your workspace",
	topics: [
		{
			id: "student-getting-started",
			group: "Start here",
			title: "Getting started",
			body: (
				<>
					<p>
						Portikus gives you a workspace of your own: a Linux machine with a shell,
						Git, Docker, Claude Code and Codex, used from this browser. Your files stay
						in it between sessions. It keeps running for a while after you close its
						last browser tab, then stops, and opening Portikus starts it again.
					</p>
					<p>
						To see a first session from start to finish, watch the{" "}
						<a
							href="https://youtu.be/BrxBbqJsLeE"
							target="_blank"
							rel="noopener noreferrer"
						>
							11-minute walk-through video
						</a>{" "}
						on YouTube. It clones a repository, has Claude Code plan and make a change,
						reads the diff, then commits, shares the project and uses recovery points.
					</p>
					<ol>
						<li>
							Choose <strong>+</strong> beside Projects, then{" "}
							<strong>New project…</strong> or <strong>Clone repository…</strong>. If
							your course offers templates, <strong>From template…</strong> is there
							too. A project is a folder in{" "}
							<code className="pk-mono-body">~/projects</code>.
						</li>
						<li>
							In the middle of the screen, choose <strong>Open a terminal</strong>,{" "}
							<strong>Claude Code</strong> or <strong>Codex</strong>; the last two open
							that agent's chat. The <strong>+</strong> at the end of the tab bar, named
							New tab, offers six choices: <strong>Terminal</strong>;{" "}
							<strong>Claude Code (TUI)</strong> and <strong>Codex (TUI)</strong>, text
							interfaces in a terminal; <strong>Claude Code (GUI)</strong> and{" "}
							<strong>Codex (GUI)</strong>, chat tabs; and <strong>Preview</strong>,
							which opens a running web app in a tab. If your course uses the
							Traditional profile, it hides the Claude Code and Codex choices, and only{" "}
							<strong>Terminal</strong> and <strong>Preview</strong> are there.
						</li>
						<li>
							Your files are listed on the right. Choose a file to open it in the
							editor.
						</li>
					</ol>
					<p>
						If your administrator has issued you a coding-agent key, Claude Code and
						Codex in your own workspace use it, so you do not need to sign in to your
						own account. Without one you sign in with your own account. A shared key is
						never placed in a workspace.
					</p>
				</>
			),
		},
		{
			id: "student-layout",
			title: "The workspace layout",
			body: (
				<ul>
					<li>
						<strong>Projects</strong>, on the left, lists your project folders. A
						project's three-dots menu can rename, duplicate, download, archive or delete
						it, and holds its <strong>Recovery points…</strong>. Renaming a project
						renames its folder. An archived project keeps its files and comes back from{" "}
						<strong>Archived projects</strong> at the bottom of the list.
					</li>
					<li>
						<strong>The work area</strong>, in the middle, holds tabs: terminals, files,
						diffs and previews. The <strong>+</strong> at the end of the tab bar, named
						New tab, opens a terminal, Claude Code (GUI), Claude Code (TUI), Codex
						(GUI), Codex (TUI) or a preview in the project's folder. Your course may
						hide Claude Code and Codex.
					</li>
					<li>
						<strong>The right pane</strong> has up to five tabs. <strong>Files</strong>{" "}
						is the project's folders, with your Git changes listed underneath.{" "}
						<strong>Checks</strong> runs your project's checks, such as its tests.{" "}
						<strong>Running</strong> lists programs listening on a port.{" "}
						<strong>Monitor</strong> shows CPU, memory, disk and network use, and the
						processes running; its line "Network: up to U Mbit/s up, D Mbit/s down" is
						the most your workspace can send and the most it can receive. If an
						administrator's guard has slowed your network, a "Guard" line under it says
						by how much and why. Stop ends one of your programs, and the programs it
						started if you tick the box, or lowers its priority instead.{" "}
						<strong>Problems</strong> lists the errors and warnings in the files you
						have open. It appears only while code help is on for at least one language.
					</li>
					<li>
						<strong>The status bar</strong>, at the bottom, shows the project folder,
						the Git branch, memory and disk use, how much of its plan limit each coding
						agent has used, and your workspace's state. Choose the state to open{" "}
						<strong>Your workspace</strong>, where you can restart or stop it, see its
						storage, and reset Docker.
					</li>
				</ul>
			),
		},
		{
			id: "student-phone",
			title: "On a phone or a narrow window",
			body: (
				<p>
					On a phone or a narrow window the work area fills the screen, and the side
					panes become drawers. The bar along the foot of the screen has three buttons.{" "}
					<strong>Projects</strong> (named Show projects to a screen reader) opens your
					project list on the left, <strong>Files</strong> (Show files) opens the right
					pane on the right, and <strong>Work</strong> shows the work area again.
					Choosing a project or opening a file closes the drawer, and so do Escape, its
					close button and a tap outside it.
				</p>
			),
		},
		{
			id: "student-keep-running",
			title: "Keep your workspace running while you are away",
			body: (
				<p>
					To leave a coding agent working while you are away, open{" "}
					<strong>Your workspace</strong> from the status bar. Under{" "}
					<strong>Keep running for</strong>, pick how long, or type a clock time under{" "}
					<strong>Or until</strong> (a time already past today means tomorrow), up to
					the limit your administrator set, then press{" "}
					<strong>Keep running until …</strong>. Until then, closing the page or leaving
					it idle does not stop the workspace. The status bar shows when the hold ends,
					and <strong>Don't keep running</strong> ends it early. Afterwards the
					workspace stops as usual, with the "Still working?" warning first.
				</p>
			),
		},
		REBUILD_TOPIC,
		{
			id: "student-terminals",
			group: "Terminals and coding agents",
			title: "Terminals",
			body: (
				<>
					<p>
						A terminal is a real Linux shell in your project folder. It keeps running
						when you switch projects or close the browser, until the workspace stops.
						Typing <code className="pk-mono-body">exit</code> closes it.
					</p>
					<ul>
						<li>
							While a terminal has the keyboard, Tab goes to the shell. Press{" "}
							<kbd className="pk-mono-body">Alt+Shift+Q</kbd> to leave the terminal;
							focus moves to the tabs.
						</li>
						<li>
							A terminal's three-dots menu splits it right or down, moves it to a new
							tab, renames it, switches it between light and dark, or closes it.
						</li>
						<li>
							You can drag a terminal's title bar onto another pane or tab. Without
							dragging, choose <strong>Move into</strong> in its three-dots menu and
							pick a tab; the terminal joins that tab's split.{" "}
							<strong>Reset pane sizes</strong> in the same menu gives every pane in the
							tab an equal share again.
						</li>
						<li>
							Right-click a tab, or press <kbd className="pk-mono-body">Shift+F10</kbd>{" "}
							on it, for <strong>Move left</strong>, <strong>Move right</strong> and{" "}
							<strong>Close tab</strong>.
						</li>
						<li>
							Drag a file from your desktop, or from the file tree, onto a terminal to
							type its path at the cursor. Portikus never presses Enter. A file from
							your desktop is first saved in the project's{" "}
							<code className="pk-mono-body">.portikus/pastes</code> folder, and saved
							files there are removed after 7 days. Only a file dragged from the file
							tree or your desktop types a path; content dragged from other pages is
							ignored. A name with a control character, or a file over 50 MiB, is
							refused.
						</li>
						<li>
							Each terminal zooms on its own, from 50% to 300%. Hold{" "}
							<kbd className="pk-mono-body">Ctrl</kbd> (
							<kbd className="pk-mono-body">Cmd</kbd> on a Mac) and turn the mouse wheel
							over a terminal, pinch on a trackpad, or use the zoom buttons in its title
							bar; the percentage between them goes back to 100%. A terminal leaves{" "}
							<kbd className="pk-mono-body">Ctrl+=</kbd> and{" "}
							<kbd className="pk-mono-body">Ctrl+-</kbd> to the shell. Portikus saves
							the zoom with your settings, so it comes back after a reload, a restarted
							workspace or in another browser.
						</li>
						<li>
							After the workspace stops or restarts, an old terminal says it ended.
							Choose <strong>New terminal here</strong> to open a fresh one in its
							place.
						</li>
					</ul>
				</>
			),
		},
		CLAUDE_CHAT_TOPIC,
		CODEX_CHAT_TOPIC,
		AGENT_TOOLS_TOPIC,
		AGENT_STATUS_TOPIC,
		{
			id: "student-voice",
			title: "Voice input",
			body: (
				<>
					<p>
						You can talk instead of typing, in a terminal, in the editor and in a chat's
						message box. Hold down the microphone button, or hold{" "}
						<kbd className="pk-mono-body">Alt+Shift+M</kbd> while the terminal, the
						editor or the message box has the keyboard, and speak. Listening stops when
						you let go. With the keyboard on the microphone button, holding Space or
						Enter works too. In a terminal the button is in the title bar, and the words
						appear at the bottom of the terminal as they are heard, then are typed at
						the prompt. In the editor the button is in the file's header line, and each
						phrase is put in the file at the cursor, replacing any selection, and marks
						the file unsaved as typing does. There is no microphone on a file you can
						only look at, such as an image, a CSV table or a diff. In a chat the button
						is beside Send, and the words go into the message box. Voice input never
						presses Enter or sends a message, so check the text and send it yourself.
					</p>
					<p>
						Your browser does the listening, not Portikus. The audio goes to your
						browser maker's speech service: Google for Chrome, Microsoft for Edge, and
						Apple for Safari. Portikus does not receive the audio and keeps no record of
						what you said. Firefox and Brave do not offer voice input, so the button
						does not appear there, and neither does it when your administrator has
						turned voice input off. The microphone also stays hidden while Portikus
						cannot load the site's settings, because your browser cannot know whether
						your administrator turned it off. The first time, the browser asks to use
						your microphone.
					</p>
				</>
			),
		},
		{
			id: "student-files",
			group: "Files and code",
			title: "Files and the editor",
			body: (
				<ul>
					<li>
						Choose a file in Files, or press Enter on it, to open it. The editor saves a
						few seconds after you stop typing; you can change the delay or turn
						auto-save off in Settings. <kbd className="pk-mono-body">Ctrl+S</kbd> saves
						at once.
					</li>
					<li>A Markdown file shows a preview beside the source.</li>
					<li>
						Pictures (PNG, JPEG, GIF, WebP, SVG, ICO, BMP, AVIF and APNG) open as a
						picture instead of text, and a PDF up to 50 MiB opens as a document. Audio
						(MP3, WAV, Ogg, M4A and FLAC) and video (MP4, WebM and Ogg video) play in
						the file tab up to 50 MiB; a larger one is offered as a download.
					</li>
					<li>
						A coloured letter beside a file shows its Git state: <strong>M</strong>{" "}
						modified, <strong>A</strong> added, <strong>D</strong> deleted,{" "}
						<strong>R</strong> renamed, <strong>U</strong> new and not yet tracked,{" "}
						<strong>!</strong> in conflict. A dot beside a folder means it contains
						changes; its colour follows the most important one. Hover over a letter or a
						dot for the words. Each kind of file, such as code, web pages, styles, data,
						Markdown, images and archives, has its own icon. <strong>Diff</strong> shows
						what changed since your last commit, or says <strong>No changes</strong>{" "}
						when nothing did.
					</li>
					<li>
						Right-click a file, or press <kbd className="pk-mono-body">Shift+F10</kbd>,
						for new file, new folder, rename, move, download, upload and delete.
					</li>
					<li>
						<strong>Copy path</strong>, in a file's menu (right-click or{" "}
						<kbd className="pk-mono-body">Shift+F10</kbd>), copies its full path, quoted
						for the shell. With several files selected it copies all the paths,
						separated by spaces. Paste it into a terminal: it is the keyboard way to do
						what dragging a file onto a terminal does.
					</li>
					<li>
						<strong>Find in files</strong> is the magnifier at the top of Files.
					</li>
					<li>
						The editor zooms like a terminal: hold{" "}
						<kbd className="pk-mono-body">Ctrl</kbd> (
						<kbd className="pk-mono-body">Cmd</kbd> on a Mac) and turn the wheel over
						it, pinch, or use the zoom buttons beside the bar under the file. A file
						keeps one zoom for both Edit and Diff, so the diff opens at the zoom you set
						in the editor.
					</li>
				</ul>
			),
		},
		CODE_HELP_TOPIC,
		{
			id: "student-recovery",
			title: "Recovery points",
			body: (
				<>
					<p>
						A recovery point is a saved copy of one project's files. To see them, open
						the project's three-dots menu and choose <strong>Recovery points…</strong>.{" "}
						<strong>Create recovery point now</strong> makes one at once.
					</p>
					<ul>
						<li>
							Portikus makes one every 15 minutes while the project has changed. It also
							makes one before you archive the project, before a Claude Code or Codex
							session starts, before an administrator rebuilds your workspace or
							replaces your home folder, and before a restore.
						</li>
						<li>
							Points are kept for 14 days. If your recovery storage fills up, the oldest
							points go first. The newest point of each project is always kept.
						</li>
						<li>
							Some folders are left out because they can be built again:{" "}
							<code>node_modules</code>, <code>.venv</code>, <code>dist</code>,{" "}
							<code>build</code>, <code>target</code> and <code>__pycache__</code>. To
							leave out more, add a <code>.workspaceignore</code> file to the project
							folder. It works like <code>.gitignore</code>: one pattern per line, such
							as <code>big-data/</code>. A line like <code>!dist/</code> puts a default
							folder back in.
						</li>
						<li>
							A restore puts back the whole project, Git's own records included, so
							commits made since then leave the folder too. Portikus saves the current
							state as a new recovery point first, so you can go back. It never makes a
							Git commit for you.
						</li>
						<li>
							If a restore cannot finish, your earlier files are kept in a hidden folder
							named <code>~/projects/.portikus-aside-</code> followed by the point's ID.
							The Recovery points dialog lists it under <strong>Kept folders</strong>{" "}
							while the workspace is running. Copy back what you need, then press{" "}
							<strong>Delete…</strong> there. Portikus never deletes it on its own, and
							it will not restore that same point again until the folder is gone.
						</li>
					</ul>
				</>
			),
		},
		{
			id: "student-previews",
			title: "Previews",
			body: (
				<>
					<p>
						When your web app is listening on a port, it appears under{" "}
						<strong>Running</strong>.
					</p>
					<ul>
						<li>
							<strong>Preview</strong> opens it in a tab inside Portikus. The button
							beside it opens it in a new browser tab.
						</li>
						<li>
							Only you can open your previews, after signing in. There are no public
							links.
						</li>
						<li>
							Most dev servers work with no change: Vite and the frameworks built on it
							(React, Vue, Svelte, Astro, Nuxt, Angular), Next.js 15, Create React App,
							Rails, Flask, FastAPI, Streamlit, Gradio, Phoenix, Spring Boot, ASP.NET
							Core and Jupyter.
						</li>
					</ul>
					<p>
						A few need one line in their config, which your coding agent adds when it
						sets up the project:
					</p>
					<div className="pk-table-wrap">
						<table className="pk-table [&_code]:wrap-anywhere [&_td]:whitespace-normal [&_td]:py-2 [&_td]:align-top">
							<caption className="pk-text-label pk-muted text-left">
								Dev servers that need one line in their config
							</caption>
							<thead>
								<tr>
									<th scope="col">Server</th>
									<th scope="col">File</th>
									<th scope="col">Line</th>
								</tr>
							</thead>
							<tbody>
								{PREVIEW_CONFIG_LINES.map(({ server, file, line, note }) => (
									<tr key={server}>
										<td>{server}</td>
										<td>
											<code>{file}</code>
										</td>
										<td>
											<code>{line}</code>
											{note}
										</td>
									</tr>
								))}
							</tbody>
						</table>
					</div>
					<ul>
						<li>
							If a server still refuses the host, the preview shows the exact line to
							add. Add it, restart the server, then choose <strong>Retry</strong>.
						</li>
						<li>
							Ports below 1024 cannot be previewed, and neither can a few reserved ones
							such as SSH, Docker and PostgreSQL. Run your web app on a port from 1024
							up, such as 3000 or 5173, then choose{" "}
							<strong>Choose another port…</strong> in the preview.
						</li>
					</ul>
					<h3>Picking an element for an agent</h3>
					<p>
						<strong>Pick an element</strong> in the preview's toolbar sends one part of
						your page to an agent. Open an agent terminal or chat first; with more than
						one open, the button asks which one gets it.
					</p>
					<ul>
						<li>
							Point at the page and click to pick what is outlined. Clicks go to the
							picker, not your app, until you pick or stop.
						</li>
						<li>
							From the keyboard, picking starts at whatever had focus in your app. The
							Up arrow moves to the outer element, the Down arrow to the first one
							inside, the Left and Right arrows to its neighbours, and Enter picks. The
							outlined element is read aloud. Escape stops, and so does pressing the
							button again.
						</li>
						<li>
							The agent receives two files:{" "}
							<code className="pk-mono-body">picked-element.md</code>, with the
							element's HTML, the CSS rules that match it and its main computed styles,
							and <code className="pk-mono-body">picked-element.png</code>, a picture of
							it when one could be drawn. In a terminal their paths are typed for you,
							without Enter; in a chat they are attached. Then Portikus shows that
							agent, ready for you to type.
						</li>
						<li>
							The file says its content came from your page and is to be treated as
							data, not as instructions.
						</li>
					</ul>
				</>
			),
		},
		PREVIEW_API_TOPIC,
		{
			id: "student-container-images",
			title: "Container images with GitHub Actions",
			body: (
				<>
					<p>
						Build and push your own images from GitHub Actions, then pull them here.
						Actions runs on GitHub's machines and pushes to ghcr.io with the
						repository's built-in <code className="pk-mono-body">GITHUB_TOKEN</code>.
						Put this in{" "}
						<code className="pk-mono-body">.github/workflows/image.yml</code>. The
						repository name in the tag must be lowercase.
					</p>
					<pre className="pk-mono-body whitespace-pre-wrap">
						<code>{IMAGE_WORKFLOW}</code>
					</pre>
					<p>
						After the first run, open the package on GitHub (your profile,{" "}
						<strong>Packages</strong>), and under <strong>Package settings</strong> make
						it public. Then, in a terminal here, run{" "}
						<code className="pk-mono-body">docker pull ghcr.io/owner/image:tag</code>,
						or start a Dockerfile with{" "}
						<code className="pk-mono-body">FROM ghcr.io/owner/image:tag</code>. No{" "}
						<code className="pk-mono-body">docker login</code> is needed.
					</p>
					<p>While your site caches ghcr.io, inside your workspace:</p>
					<ul>
						<li>
							<code className="pk-mono-body">docker push</code> to ghcr.io does not
							work. Push from GitHub Actions instead.
						</li>
						<li>Private ghcr.io images cannot be pulled. Make the package public.</li>
						<li>
							<code className="pk-mono-body">docker login ghcr.io</code> says it
							succeeded without checking anything.
						</li>
						<li>
							Tools other than Docker, such as curl, gh and ORAS, get certificate errors
							for ghcr.io.
						</li>
					</ul>
				</>
			),
		},
		{
			id: "student-checks",
			title: "Checks",
			body: (
				<p>
					Checks are commands your project lists in{" "}
					<code className="pk-mono-body">.portikus/checks.json</code>, such as{" "}
					<code className="pk-mono-body">npm test</code>. Open <strong>Checks</strong>{" "}
					and press the run button beside one to see its real output. The pencil button,{" "}
					<strong>Edit checks</strong>, changes the list.
				</p>
			),
		},
		{
			id: "student-sharing",
			group: "Your course",
			title: "Sharing a project with your instructors",
			body: (
				<>
					<p>
						Your instructors cannot see your work unless you choose to share it. To
						share one project, open its three-dots menu and choose{" "}
						<strong>Share with my instructors…</strong>, then{" "}
						<strong>Start sharing</strong>.
					</p>
					<ul>
						<li>
							A share goes to one course, the one you choose, and only the instructors
							of that course can then look at that project and nothing else. They cannot
							change anything.
						</li>
						<li>
							They see the project's files, its Git status and changes, and the latest
							check results. They never see your terminals, your previews, or secret
							files such as <code>.env</code>, <code>.env.local</code>, keys and{" "}
							<code>.npmrc</code>.
						</li>
						<li>
							The share ends by itself after 24 hours. <strong>Stop sharing</strong> in
							the same dialog ends it at once. A shared project has a{" "}
							<strong>Shared</strong> tag in the project list.
						</li>
						<li>
							The dialog lists each instructor who has looked and when they last did.
							Portikus also sends you a notification the first time an instructor opens
							the project.
						</li>
					</ul>
				</>
			),
		},
		{
			id: "student-live-help",
			title: "Getting live help from an instructor",
			body: (
				<>
					<p>
						To have an instructor look at a problem with you, open the project's
						three-dots menu and choose <strong>Get live help…</strong>. Choose one
						instructor of your courses, read what they will see, then press{" "}
						<strong>Start live help</strong>. They get a notification.
					</p>
					<ul>
						<li>
							They watch the terminals of that project and can open a preview of
							anything running in your workspace with you, from what is on each screen
							when they open it. They do not see earlier output.
						</li>
						<li>
							Typing is off at first, so they can only watch. A bar across the top of
							the page names them and has <strong>Let them type</strong>. Only you can
							turn typing on, and <strong>Stop typing</strong> turns it off at once.
						</li>
						<li>
							Letting them type gives them a full shell as you. That includes your Git,
							Claude, Codex and SSH credentials, every file in your workspace, and your
							other terminals. They can also read any provider key your coding agents
							use, including one your school pays for. Turn it on only while you are
							watching.
						</li>
						<li>
							Live help lasts at most 60 minutes. <strong>End live help</strong> in the
							bar ends it at once. It also ends when the instructor leaves or the
							project is archived. One session can be open at a time.
						</li>
					</ul>
				</>
			),
		},
		{
			id: "student-agent-usage",
			title: "What your instructors can see about coding agents",
			body: (
				<p>
					Every instructor of your courses, and administrators, can see counts of your
					use of Claude Code and Codex over the last 7, 30 or 90 days: how many sessions
					you ran, how many tokens they used, the estimated cost, and how many lines
					were added and removed. The counts cover all your use, including work outside
					that instructor's course, not only what you did for it. They never see your
					prompts, the agents' answers, or your code. These counts do not need you to
					share anything. You see your own counts for today in the status bar when your
					agent reports no plan limit.
				</p>
			),
		},
		{
			id: "student-settings",
			group: "Settings and support",
			title: "Settings",
			body: (
				<>
					<p>
						Open <strong>Settings</strong> from the menu under your name. Your settings
						follow you to any browser you sign in from.
					</p>
					<ul>
						<li>
							<strong>Profile</strong> shows what your institution sign-in provides, and
							lets you add a picture and links. Under <strong>Linked accounts</strong>,
							a course sign-in can join your single sign-on (SSO) account: if you opened
							Portikus from your course and also sign in with your institution's SSO,
							choose <strong>Link to my SSO account</strong> and finish signing in in
							the new tab. Your course then opens your SSO account and its workspace.
							The course account's workspace is archived, not deleted. The button is
							there only for a short time after you open Portikus from the course; if it
							is gone, open Portikus from the course again. In an SSO account, the same
							section lists each linked course sign-in with an <strong>Unlink</strong>{" "}
							button, and your next launch from that course opens the course account
							again.
						</li>
						<li>
							<strong>Preferences</strong> covers the color scheme (you can also change
							it from a file pane's three-dots menu under Color scheme, in Edit or Diff)
							and the editor color scheme (the editor's colors; light or dark still
							follows the color scheme), editor auto-save, its delay and word wrap,
							terminal colors, desktop notifications for coding agents, accessibility
							(screen reader mode, voice input, and the read-aloud volume and speed) and
							your workspace's timezone.
						</li>
						<li>
							<strong>Password</strong> appears when your account has a Portikus
							password, and changes it.
						</li>
						<li>
							<strong>Two-factor sign-in</strong> appears with Password. It lists your
							sign-in methods, adds an authenticator app or a passkey, and shows your
							recovery codes. Adding, renaming or removing a sign-in method asks you to
							confirm with a code first, unless you did in the last 30 minutes. This
							protects your account if someone else gets hold of a signed-in browser.
							You cannot remove your last method.
						</li>
					</ul>
				</>
			),
		},
		{
			id: "student-retention",
			group: "Settings and support",
			title: "How long your work is kept",
			body: (
				<>
					<p>
						When all your courses have closed, or you have left them, Portikus keeps
						your account, workspace and projects for a period your administrator sets
						(24 months unless they change it). About 30 days before that period ends,
						Portikus emails you the deletion date and a link to a page where you can
						download your projects. The email says nothing else. Portikus deletes your
						work only after sending that email and waiting 30 days, and never without
						it. If you join a new course before then, nothing is deleted.
					</p>
					<p>
						Once your courses have closed, signing in shows a{" "}
						<strong>Your course has ended</strong> page instead of your workspace. It
						lists your projects, archived ones included, with a{" "}
						<strong>Download</strong> button for each, which gives you a zip. There is
						no terminal, editor or chat there. Download what you want to keep before the
						date in the email.
					</p>
					<p>
						After the date, your account and workspace are gone and Portikus cannot
						bring them back for you. Copies in Portikus's backups run out on their own
						schedule, and your administrator may keep whole-server backups longer.
						Instructors and administrators are not deleted this way, and an
						administrator can ask that your data be kept.
					</p>
				</>
			),
		},
		{
			id: "student-keyboard",
			title: "Keyboard and screen readers",
			body: (
				<>
					<h4>Keys</h4>
					<dl className="pk-help-keys">
						{KEYS.map((item) => (
							<div key={item.keys}>
								<dt>
									<kbd className="pk-mono-body">{item.keys}</kbd>
								</dt>
								<dd>{item.what}</dd>
							</div>
						))}
					</dl>
					<h4>What the terminal and editor cannot do</h4>
					<ul>
						<li>
							Terminals are silent to a screen reader until you turn on Screen reader
							mode in Preferences. With it on, output is read as plain lines of text:
							colors, bold, and layout are not announced.
						</li>
						<li>
							With Screen reader mode on, a terminal takes only typed keys: text from an
							emoji picker, dictation, or some on-screen keyboards is dropped.
						</li>
						<li>
							Full-screen programs such as vim, htop, and agent command lines redraw the
							whole screen, so a screen reader may read repeated or partial lines. There
							is no way to review what they draw other than moving through the lines.
						</li>
						<li>
							The editor reads the current line. Colours, such as the diff view's added
							and removed lines, are not read out. F1 opens the editor's command list.
						</li>
					</ul>
				</>
			),
		},
		TROUBLE_TOPIC,
	],
};
