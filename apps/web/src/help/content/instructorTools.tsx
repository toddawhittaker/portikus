import type { HelpPart } from "./part.js";

/** Starter projects and checks for a course (SPEC.md section 7.2). */
export const STARTERS_TOPIC: HelpPart["topics"][number] = {
	id: "instructor-starters",
	title: "Starter projects and checks",
	body: (
		<>
			<p>
				You can add a Portikus link to your course that drops each student into a
				starter project. Your learning system must have Portikus registered with its
				Deep Linking placement turned on. In the learning system, add an external tool
				link and choose Portikus. It opens a picker, for instructors only: choose a
				project template, or type a public{" "}
				<code className="pk-mono-body">https://</code> repository address, name the
				project and press <strong>Return to your course</strong>. Private repositories
				and <code className="pk-mono-body">ssh</code> addresses are not offered.
			</p>
			<ul>
				<li>
					A student who opens the link gets the project in their workspace the first
					time. Later launches open the same project. A project of the same name is
					opened, never overwritten, and if it is archived the student is told so.
				</li>
				<li>
					A <strong>check</strong> is a command that tells a student whether their
					project works, such as <code className="pk-mono-body">npm test</code>. Checks
					live in <code className="pk-mono-body">.portikus/checks.json</code> in the
					project: a list, each with an <code className="pk-mono-body">id</code>, a{" "}
					<code className="pk-mono-body">name</code> and one{" "}
					<code className="pk-mono-body">command</code> that passes when it exits with
					code 0. Every new project holds a{" "}
					<code className="pk-mono-body">.portikus/README.md</code> that explains the
					format.
				</li>
				<li>
					You can ask Claude Code or Codex in your own workspace to draft the starter
					files and the checks from your assignment. Read what it wrote, look for checks
					that always pass or leak the answer, and run each one on the untouched starter
					and on your own solution, from the <strong>Checks</strong> tab, before you
					publish the starter to a public Git repository. Nothing the agent writes
					reaches a student until you publish it.
				</li>
			</ul>
		</>
	),
};

/** The Course page's "Who is stuck?" list and the built-in assistant (SPEC.md section 20.5). */
export const ASSISTANT_TOPIC: HelpPart["topics"][number] = {
	id: "instructor-assistant",
	title: "Who is stuck? and the assistant",
	body: (
		<>
			<p>
				<strong>Who is stuck?</strong> on the Course page lists the students who may
				need you, most likely first, with the reason and their last activity. A student
				appears with three or more failed checks in a row (counted only on projects they
				have shared with you), a live help request open now or in the last 7 days, or no
				activity in the last 7 days.
			</p>
			<p>
				If your administrator has turned it on, the Course page has an{" "}
				<strong>Assistant</strong> button. It opens a panel where you ask in plain
				words, such as "who is stuck?" or "how do I share a starter project?". If the
				site has not turned it on, the panel says why.
			</p>
			<ul>
				<li>
					It acts as you. It can only do what you can do in your own courses, with the
					same checks.
				</li>
				<li>
					It looks things up on its own, but anything that changes something stops at a
					card showing exactly what it will do. Choose <strong>Approve</strong> or{" "}
					<strong>Deny</strong>. For a destructive change the card asks you to type the
					operation's name first. Read the card, not the assistant's description of it.
					A card nobody answers expires after 30 minutes.
				</li>
				<li>
					Asked who is stuck, it adds each student's coding-agent use over the last 7
					days, counted across all their work. These are counts and times only; use them
					to start a conversation, never to grade.
				</li>
				<li>
					Your conversations are kept for 30 days after you last used them, then
					deleted, and only you can see them. To answer, Portikus sends your messages
					and what the assistant looked up to the site's AI provider, which includes
					real names and course activity. It never sends file contents, terminal output,
					students' chat prompts or secrets.
				</li>
			</ul>
		</>
	),
};

/** Instructors' own API keys and the MCP server (SPEC.md sections 20.4 and 24.13). */
export const API_KEYS_TOPIC: HelpPart["topics"][number] = {
	id: "instructor-api-keys",
	title: "API keys and the MCP server",
	body: (
		<>
			<p>
				An API key lets a program such as Claude Code or Codex act as you, through
				Portikus's MCP server. A key runs the same checks you do, so it reaches only
				your own courses: never another instructor's course, a student's files or
				terminals, or anything only an administrator may do. Students cannot hold keys,
				and a key can never make or renew keys; that is done in your browser.
			</p>
			<ul>
				<li>
					In <strong>Settings</strong>, <strong>API keys</strong>, choose{" "}
					<strong>Create an API key</strong>, name it, and pick its access:{" "}
					<strong>Read</strong> (the default) looks things up and changes nothing,{" "}
					<strong>Write</strong> also does what you could undo, such as syncing a roster
					or setting a course's interface, and <strong>Destructive</strong> is for what
					cannot be undone.
				</li>
				<li>
					A key from a course or single sign-on session lasts 30 days. With a Portikus
					password you choose 7, 30 or 90 days, or never; a Destructive key lasts 7 or
					30 days at most. You then enter a code in{" "}
					<strong>Two-step sign-in code</strong> or use a passkey.
				</li>
				<li>
					The secret starts with <code className="pk-mono-body">portikus_</code> and is
					shown only once. Keep the screen open and choose <strong>Copy command</strong>
					. Run it in a terminal to add Portikus as an MCP server; the terminal then
					looks idle, because it is waiting for the key. Press{" "}
					<strong>Copy secret</strong>, paste the key and press Enter. The command does
					not hold the key, so it stays out of your shell history.
				</li>
				<li>
					<strong>Renew</strong> restarts a key's time and keeps its secret. With a
					Portikus password, <strong>Confirm it's you</strong> first asks for a code or
					a passkey unless you gave one in the last 30 minutes. An expired key can be
					renewed at any time while you are signed in and Portikus has you as an
					instructor. <strong>Renew with a new secret…</strong> also changes the secret,
					for a key that may have leaked. <strong>Revoke…</strong> ends a key for good.
				</li>
				<li>
					The MCP address is your site's name followed by{" "}
					<code className="pk-mono-body">/mcp</code>. The instructor guide shows the
					commands that connect Claude Code and Codex with a key. Your program may list
					a prompt named <code className="pk-mono-body">who_is_stuck</code>, which reads
					the same list the Course page shows. Keep a key as private as a password.
				</li>
			</ul>
		</>
	),
};
