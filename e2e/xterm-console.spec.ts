import { randomInt, randomUUID } from "node:crypto";
import {
	type BrowserContext,
	type ConsoleMessage,
	expect,
	type Page,
	test,
} from "@playwright/test";
import {
	createProject,
	createSignedInUser,
	createStudent,
	expectConnected,
	newTerminal,
	query,
	seedFile,
	terminalIds,
	WEB_ORIGIN,
	workspacePath,
} from "./helpers";
import { FAKE_AGENT_URL } from "./ports";

/**
 * Terminal and check output stay out of the browser's diagnostics (STACK.md
 * §15, SPEC.md §24.11). xterm.js logs a malformed sequence's position, code
 * point and parameters to the console unless its logging is off, so each
 * surface that shows untrusted output (a terminal, the instructor's live help
 * view, a check's output) is fed a sequence the parser rejects and every
 * console event of every type is read afterwards.
 */

const ESC = "\u001b";

interface Fixture {
	/** Appears in the output; built at run time so nothing can match it by luck. */
	marker: string;
	/** The malformed sequence's parameters, which xterm.js would log. */
	params: string[];
	/** A CSI whose parameter list holds a character the parser has no rule for. */
	bytes: string;
}

function makeFixture(): Fixture {
	const marker = `xc-${randomUUID().replaceAll("-", "").slice(0, 12)}`;
	const params = [
		String(randomInt(1_000_000, 9_999_999)),
		String(randomInt(1_000_000, 9_999_999)),
	];
	// U+00E9 inside the parameters is the character the parser rejects.
	return { marker, params, bytes: `${ESC}[${params.join(";")}é${marker}` };
}

/** Every console event the page emits, as text with each argument spelled out. */
function recordConsole(page: Page): () => Promise<string[]> {
	const pending: Promise<string>[] = [];
	async function spell(message: ConsoleMessage): Promise<string> {
		const args = await Promise.all(
			message.args().map((arg) =>
				arg
					.jsonValue()
					.then((value) => JSON.stringify(value))
					.catch(() => ""),
			),
		);
		return [message.type(), message.text(), ...args].join(" ");
	}
	page.on("console", (message) => pending.push(spell(message)));
	page.on("pageerror", (error) =>
		pending.push(Promise.resolve(`pageerror ${error.message} ${error.stack ?? ""}`)),
	);
	return () => Promise.all(pending);
}

function expectClean(messages: string[], fixture: Fixture): void {
	const joined = messages.join("\n");
	expect(joined).not.toContain(fixture.marker);
	for (const param of fixture.params) expect(joined).not.toContain(param);
}

async function waitForAttachments(terminalId: string, count: number): Promise<void> {
	await expect
		.poll(async () => {
			const response = await fetch(
				`${FAKE_AGENT_URL}/__test/terminals/${terminalId}/attachments`,
			);
			return ((await response.json()) as { attachments: number }).attachments;
		})
		.toBeGreaterThanOrEqual(count);
}

async function printLines(terminalId: string, lines: string[]): Promise<void> {
	const response = await fetch(
		`${FAKE_AGENT_URL}/__test/terminals/${terminalId}/output`,
		{
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ lines }),
		},
	);
	if (!response.ok) throw new Error(`could not print lines: ${response.status}`);
}

async function startLiveHelp(
	page: Page,
	context: BrowserContext,
	student: { userId: string; workspaceId: string },
	projectId: string,
): Promise<{ instructor: Page; instructorContext: BrowserContext; courseId: string }> {
	const instructorContext = await context
		.browser()
		?.newContext({ baseURL: WEB_ORIGIN });
	if (!instructorContext) throw new Error("no browser to open the instructor in");
	const instructorUser = await createSignedInUser(instructorContext, "student");
	const tag = instructorUser.userId.slice(0, 8);
	const [course] = await query<{ id: string }>(
		`insert into lti_contexts (platform_issuer, context_id, title, platform_name)
		 values ('e2e-xterm-console', $1, $2, 'E2E LMS') returning id`,
		[`xc-${tag}`, `Console ${tag}`],
	);
	if (!course) throw new Error("could not create the course");
	await query(
		`insert into lti_memberships (context_id, user_id, role, last_launch_at)
		 values ($1, $2, 'instructor', now()), ($1, $3, 'student', now())`,
		[course.id, instructorUser.userId, student.userId],
	);
	const started = await page.request.post(
		`/workspaces/${student.workspaceId}/projects/${projectId}/live-help`,
		{
			headers: { origin: WEB_ORIGIN },
			data: { helperUserId: instructorUser.userId, courseId: course.id },
		},
	);
	expect(started.status()).toBe(200);
	const instructor = await instructorContext.newPage();
	return { instructor, instructorContext, courseId: course.id };
}

test("a rejected sequence in a terminal or the live help view logs nothing from the output", async ({
	page,
	context,
}) => {
	const fixture = makeFixture();
	const readStudent = recordConsole(page);

	const student = await createStudent(context);
	const project = await createProject(student.workspaceId, {
		name: "Console Terminal",
	});
	await page.goto(workspacePath(student.workspaceId, project.id));
	await newTerminal(page);
	await expect(page.getByRole("tab", { name: "Terminal 1" })).toBeVisible();
	const [terminalId] = await terminalIds(student.workspaceId);
	if (!terminalId) throw new Error("the terminal row was not created");
	await expectConnected(page, terminalId);

	const { instructor, instructorContext, courseId } = await startLiveHelp(
		page,
		context,
		student,
		project.id,
	);
	try {
		const readInstructor = recordConsole(instructor);
		await instructor.goto(`/course/${courseId}`);
		await instructor.getByTestId("course-live-help").click();
		await instructor
			.getByRole("link", { name: /^Open live help with/ })
			.first()
			.click();
		const helper = instructor.getByTestId("helper-terminal");
		await expect(helper).toHaveAttribute("data-connected", "true", { timeout: 15_000 });

		// The student's terminal and the instructor's view are both attached.
		await waitForAttachments(terminalId, 2);
		const done = `done-${fixture.marker}`;
		await printLines(terminalId, [fixture.bytes, fixture.bytes, done]);

		await expect(
			page.locator(`[data-testid=terminal-pane-${terminalId}] .xterm-rows`),
		).toContainText(done, { timeout: 15_000 });
		await expect(helper.locator(".xterm-rows")).toContainText(done, {
			timeout: 15_000,
		});

		expectClean(await readStudent(), fixture);
		expectClean(await readInstructor(), fixture);
	} finally {
		await instructorContext.close();
	}
});

test("a rejected sequence in a check's output logs nothing from the output", async ({
	page,
	context,
}) => {
	const fixture = makeFixture();
	const readConsole = recordConsole(page);

	const student = await createStudent(context);
	const project = await createProject(student.workspaceId, { name: "Console Check" });
	// The fake agent prints the command first, so the sequence is part of the output.
	await seedFile(
		student.workspaceId,
		project.slug,
		".portikus/checks.json",
		JSON.stringify({
			checks: [{ id: "tests", name: "Tests", command: `echo ${fixture.bytes}` }],
		}),
	);
	await page.goto(workspacePath(student.workspaceId, project.id));
	await page.getByTestId("right-pane-tab-checks").click();
	await page.getByTestId("check-run-tests").click();

	await expect(page.getByTestId("check-state-tests")).toContainText("Passed", {
		timeout: 15_000,
	});
	await expect(page.getByTestId("check-output-tests")).toContainText(
		"all tests passed",
		{ timeout: 15_000 },
	);

	expectClean(await readConsole(), fixture);
});
