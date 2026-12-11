import { API_KEYS_TOPIC, ASSISTANT_TOPIC, STARTERS_TOPIC } from "./instructorTools.js";
import type { HelpPart } from "./part.js";

/** For instructors, and for administrators, who can teach too. */
export const INSTRUCTOR_HELP: HelpPart = {
	id: "instructor",
	title: "For instructors",
	topics: [
		{
			id: "instructor-course",
			title: "The Course page",
			body: (
				<>
					<p>
						Once you open Portikus from a course you teach in your learning system, a{" "}
						<strong>Course</strong> link appears in the header of your workspace. It
						opens the course's page in a new tab. At the top, <strong>Class now</strong>{" "}
						sums up your students in a sentence and a row of dots, one per student:
						amber waiting for help, red a workspace error, green running, blue starting
						or stopping, a hollow ring stopped and a dashed ring with no workspace yet.
						A student waiting for help shows amber whatever their workspace is doing.{" "}
						<strong>Live help</strong> sits beside it. Below, <strong>Members</strong>{" "}
						lists the course's people with their role, last launch and workspace state.
					</p>
					<ul>
						<li>
							The list comes from your learning system's roster. People on the roster
							who have never opened Portikus show as <strong>Not started</strong>.
						</li>
						<li>
							Portikus refreshes the roster when you open the page, at most once an
							hour. <strong>Sync roster</strong> refreshes it at once. Someone who has
							left the course in your learning system leaves the page too; their
							account, workspace and files stay.
						</li>
						<li>
							If your learning system is not set up for roster sync, the page says so
							and lists only the people who have opened Portikus from the course.
						</li>
						<li>
							<strong>Remove from course</strong>, in the menu at the end of a student's
							row, takes them out of the course. Their account, workspace and files
							stay. They stay removed, even if they open Portikus from the course again
							or link their course account to their single sign-on account, until you
							choose <strong>Lift removal</strong> in the same menu. Only students can
							be removed; instructors are changed in your learning system.
						</li>
						<li>
							<strong>Close course</strong>, at the top of the page, ends the course at
							the end of term. Students whose courses are all closed get a page that
							only downloads their projects; the daily roster sync, live help and new
							shares stop. You keep the page, the roster and existing shares.{" "}
							<strong>Reopen course</strong> undoes it.
						</li>
					</ul>
				</>
			),
		},
		{
			id: "instructor-profile",
			title: "Choosing your students' interface",
			body: (
				<>
					<p>
						Under <strong>Student interface</strong> on the Course page you choose what
						your students see. The choice saves as soon as you make it.
					</p>
					<ul>
						<li>
							<strong>Agentic</strong> is the whole interface. It is the default.
						</li>
						<li>
							<strong>Traditional</strong> hides the Claude Code and Codex launchers,
							the Docker controls and the system ports in the Running pane. Code help in
							the editor stays on.
						</li>
						<li>
							Traditional only hides controls. It never blocks anything: a student can
							still run any command in a terminal, and the workspace is the same.
						</li>
						<li>
							Students see a change the next time they load the page or return to the
							window. A student in several courses gets the fullest interface among
							them, so one Agentic course is enough to show everything. You and other
							instructors always see the whole interface.
						</li>
					</ul>
				</>
			),
		},
		{
			id: "instructor-agent-usage",
			title: "Coding-agent use in your course",
			body: (
				<p>
					The Course page shows how much each person in the course used Claude Code and
					Codex over the last 7, 30 or 90 days: sessions, tokens, the estimated cost and
					lines added and removed. The counts cover each person's use across all their
					work, including work outside this course. These are counts only. You never see
					anyone's prompts, the agents' answers or their code. Students are told that
					instructors see these counts.
				</p>
			),
		},
		{
			id: "instructor-shares",
			title: "Projects students share with you",
			body: (
				<>
					<p>
						You see a student's project only when the student shares it with you. You
						cannot open it on your own. A shared project is listed on the Course page,
						and opening it shows its files, Git status and changes, and the latest check
						results.
					</p>
					<ul>
						<li>
							The view is read-only. You cannot change files, run anything, or see the
							student's terminals, previews or secret files such as <code>.env</code>.
						</li>
						<li>
							The share ends after 24 hours or when the student stops it. The student
							sees who looked, and gets a notification the first time you open it.
						</li>
						<li>
							If the student's workspace is stopped, the view says so. Opening it never
							starts the workspace.
						</li>
					</ul>
				</>
			),
		},
		{
			id: "instructor-live-help",
			title: "Live help in a student's terminal",
			body: (
				<>
					<p>
						A student can ask you for live help in one of their projects. Only the
						student can start it, and only for an instructor of one of their courses.
						You get a notification, and the session is listed under{" "}
						<strong>Live help</strong> at the top of the Course page. It opens in a
						terminal frame like the student's own workspace.
					</p>
					<ul>
						<li>
							Opening a session shows the student's terminals in that project as they
							are now, and what happens in them from then on. You do not see what
							scrolled past before you opened it.
						</li>
						<li>
							The page always says which mode you are in. <strong>Viewing only</strong>{" "}
							means nothing you type is sent. <strong>Typing allowed</strong> means what
							you type runs in the student's shell, as the student. Only the student can
							switch between the two, and the terminal reconnects when they do.
						</li>
						<li>
							The terminal keeps the size of the student's window and scrolls if yours
							is smaller. Press Alt+Shift+Q to move the keyboard out of it. While you
							can only view, Tab moves out of it too.
						</li>
						<li>
							<strong>Previews</strong> lists what the student's workspace is serving.
							Each opens in a new tab. It is the student's code running in your browser,
							so open only what you need. Close a student's preview tabs before you help
							the next student.
						</li>
						<li>
							If you are also an administrator and the site has no separate preview
							domain, help students from a separate account that is only an instructor.
							A preview then runs the student's code in your browser on the same site as
							Portikus, so keep that code away from an administrator's sign-in.
						</li>
						<li>
							If the student closes their workspace in every browser, or it stops, the
							page says the student is away and reconnects when they return.
						</li>
						<li>
							A session ends when the student ends it, when you press{" "}
							<strong>Leave session</strong>, when the project is archived, or after an
							hour. Your view closes at once.
						</li>
					</ul>
				</>
			),
		},
		STARTERS_TOPIC,
		ASSISTANT_TOPIC,
		API_KEYS_TOPIC,
	],
};
