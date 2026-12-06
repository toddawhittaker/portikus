import crypto from "node:crypto";
import { type APIResponse, expect, type Page, test } from "@playwright/test";
import {
	apiLoginAs,
	createProject,
	createSignedInUser,
	createStudent,
	expectConnected,
	loginAs,
	newTerminal,
	query,
	startPreviewApp,
	terminalIds,
	WEB_ORIGIN,
	workspacePath,
} from "./helpers";
import { launchAs, ltiUsers } from "./lti-helpers";
import { previewGateway } from "./preview-gateway";

/**
 * Staff authority follows the current role (SPEC.md sections 5.2, 5.3, 20.4
 * and 24.13): an invited helper promoted to administrator loses the share,
 * the terminal and the preview; disabling a linked course account ends the
 * sessions launched through it while the holder still signs in through SSO;
 * an LMS instructor's launch session older than twelve hours must sign in
 * again before renewing a key. The server clock cannot be moved from the
 * browser, so sessions are made older in the database.
 */

const PREVIEW_SUFFIX = ".preview.localhost";

function post(page: Page, path: string, data?: unknown): Promise<APIResponse> {
	return page.request.post(path, { headers: { origin: WEB_ORIGIN }, data });
}

function sessionId(token: string): string {
	return crypto.createHash("sha256").update(token).digest("hex");
}

/** A course with one instructor and the student, for this test alone. */
async function courseWith(studentId: string, instructorId: string): Promise<string> {
	const tag = instructorId.slice(0, 8);
	const [course] = await query<{ id: string }>(
		`insert into lti_contexts (platform_issuer, context_id, title, platform_name)
		 values ('e2e-staff-authority', $1, $2, 'E2E LMS') returning id`,
		[`staff-${tag}`, `Staff ${tag}`],
	);
	if (!course) throw new Error("could not create the course");
	await query(
		`insert into lti_memberships (context_id, user_id, role, last_launch_at)
		 values ($1, $2, 'instructor', now()), ($1, $3, 'student', now())`,
		[course.id, instructorId, studentId],
	);
	return course.id;
}

test("an invited helper promoted to administrator loses the share, the terminal and the preview", async ({
	page,
	context,
	browser,
}) => {
	test.setTimeout(120_000);
	const student = await createStudent(context);
	const project = await createProject(student.workspaceId, { name: "Helped Work" });
	await page.goto(workspacePath(student.workspaceId, project.id));
	await newTerminal(page);
	await expect(page.getByRole("tab", { name: "Terminal 1" })).toBeVisible();
	const [terminalId] = await terminalIds(student.workspaceId);
	if (!terminalId) throw new Error("the terminal row was not created");
	await expectConnected(page, terminalId);

	const helperContext = await browser.newContext({ baseURL: WEB_ORIGIN });
	try {
		const helper = await createSignedInUser(helperContext, "student");
		const courseId = await courseWith(student.userId, helper.userId);
		const shared = await post(
			page,
			`/workspaces/${student.workspaceId}/projects/${project.id}/share`,
			{},
		);
		expect(shared.status(), await shared.text()).toBeLessThan(300);
		const started = await post(
			page,
			`/workspaces/${student.workspaceId}/projects/${project.id}/live-help`,
			{ helperUserId: helper.userId, courseId },
		);
		expect(started.status()).toBe(200);
		const sid = (await started.json()).session.id as string;
		const port = await startPreviewApp(student.workspaceId, "Helped app");
		await previewGateway(helperContext);

		const instructor = await helperContext.newPage();
		await instructor.goto(`/course/${courseId}/live/${sid}`);
		await expect(instructor.getByTestId("helper-terminal")).toHaveAttribute(
			"data-connected",
			"true",
			{ timeout: 15_000 },
		);
		const previews = instructor.getByTestId("live-previews");
		await expect(previews).toContainText(`Port ${port}`, { timeout: 20_000 });
		const [tab] = await Promise.all([
			helperContext.waitForEvent("page"),
			previews.getByRole("button", { name: `Open in new tab, port ${port}` }).click(),
		]);
		await expect(tab.locator("h1")).toHaveText("Helped app", { timeout: 20_000 });
		expect(new URL(tab.url()).hostname.endsWith(PREVIEW_SUFFIX)).toBe(true);
		const tree = `/courses/${courseId}/shares/${project.id}/tree`;
		expect((await helperContext.request.get(tree)).status()).toBe(200);

		await query(
			"update users set role = 'administrator', granted_role = 'administrator' where id = $1",
			[helper.userId],
		);

		// The open terminal closes within the socket re-check.
		await expect(instructor.getByTestId("helper-terminal")).toHaveCount(0, {
			timeout: 5_000,
		});
		expect((await helperContext.request.get(tree)).status()).toBe(404);
		expect(
			(
				await helperContext.request.get(`/courses/${courseId}/live-help/${sid}`)
			).status(),
		).toBe(404);
		expect(
			(await helperContext.request.get(`/courses/${courseId}/live-help`)).status(),
		).toBe(404);
		// The preview gateway re-checks within two seconds.
		await expect
			.poll(
				async () => {
					await tab.reload().catch(() => undefined);
					return (
						(await tab
							.locator("h1")
							.textContent()
							.catch(() => null)) ?? ""
					);
				},
				{ timeout: 10_000 },
			)
			.not.toBe("Helped app");
		await instructor.goto(`/course/${courseId}/shares/${project.id}`);
		await expect(instructor.getByText("Helped Work")).toHaveCount(0);
	} finally {
		await helperContext.close();
	}
});

test("disabling a linked course account ends its launch session, and SSO sign-in still works", async ({
	browser,
}) => {
	const holder = await browser.newContext({ baseURL: WEB_ORIGIN });
	const launch = await browser.newContext({ baseURL: WEB_ORIGIN });
	const admin = await browser.newContext({ baseURL: WEB_ORIGIN });
	let courseUserId: string | undefined;
	try {
		await apiLoginAs(holder.request, "alice");
		const holderMe = await holder.request.get("/auth/me");
		expect(holderMe.status(), await holderMe.text()).toBe(200);
		const holderId = ((await holderMe.json()) as { id: string }).id;
		const [course] = await query<{ id: string }>(
			`insert into users (oidc_issuer, oidc_subject, email, display_name, role)
			 values ('lti:e2e-staff-authority', $1, null, 'Alice Course', 'student') returning id`,
			[`alice-${crypto.randomUUID()}`],
		);
		if (!course) throw new Error("could not create the course account");
		courseUserId = course.id;
		await query(
			`insert into account_links (course_user_id, user_id, platform_issuer)
			 values ($1, $2, 'e2e-staff-authority')`,
			[course.id, holderId],
		);
		const token = crypto.randomBytes(32).toString("base64url");
		await query(
			`insert into sessions (id, user_id, expires_at, method, course_user_id)
			 values ($1, $2, now() + interval '1 hour', 'lti', $3)`,
			[sessionId(token), holderId, course.id],
		);
		await launch.addCookies([
			{ name: "portikus_session", value: token, url: WEB_ORIGIN },
		]);
		expect((await launch.request.get("/auth/me")).status()).toBe(200);

		await createSignedInUser(admin, "administrator");
		const disabled = await admin.request.post(`/admin/users/${course.id}/disable`, {
			headers: { origin: WEB_ORIGIN },
		});
		expect(disabled.status(), await disabled.text()).toBe(200);

		expect((await launch.request.get("/auth/me")).status()).toBe(401);
		expect(
			await query("select id from sessions where id = $1", [sessionId(token)]),
		).toHaveLength(0);
		// The holder's own SSO session stays, and a new SSO sign-in works.
		expect((await holder.request.get("/auth/me")).status()).toBe(200);
		const fresh = await browser.newContext({ baseURL: WEB_ORIGIN });
		try {
			const page = await fresh.newPage();
			await loginAs(page, "alice");
			const me = await fresh.request.get("/auth/me");
			expect(me.status()).toBe(200);
			expect(((await me.json()) as { id: string }).id).toBe(holderId);
		} finally {
			await fresh.close();
		}
	} finally {
		if (courseUserId) {
			await query("delete from account_links where course_user_id = $1", [
				courseUserId,
			]);
			await query("delete from users where id = $1", [courseUserId]);
		}
		await holder.close();
		await launch.close();
		await admin.close();
	}
});

test("an LMS instructor's launch session older than twelve hours signs in again before renewing a key", async ({
	browser,
}) => {
	test.setTimeout(90_000);
	const context = await browser.newContext({ baseURL: WEB_ORIGIN });
	let keyId: string | undefined;
	try {
		const page = await context.newPage();
		await launchAs(page, { person: "ivy" });
		const [ivy] = await ltiUsers("ivy");
		if (!ivy) throw new Error("Ivy has not launched");
		const made = await post(page, "/me/api-keys", {
			name: `staff-authority-${crypto.randomUUID().slice(0, 8)}`,
			scope: "read",
			periodDays: 30,
		});
		expect(made.status(), await made.text()).toBe(201);
		keyId = (await made.json()).key.id as string;

		// Within twelve hours the launch session still renews.
		const cookie = (await context.cookies()).find(
			(one) => one.name === "portikus_session",
		);
		if (!cookie) throw new Error("no session cookie");
		const age = async (minutes: number) =>
			query(
				`update sessions set created_at = now() - make_interval(mins => $2),
				   expires_at = now() - make_interval(mins => $2) + interval '24 hours'
				 where id = $1`,
				[sessionId(cookie.value), minutes],
			);
		await age(12 * 60 - 5);
		expect((await post(page, `/me/api-keys/${keyId}/renew`)).status()).toBe(200);

		// Past twelve hours, under a 24-hour lifetime, it must sign in again.
		await age(12 * 60 + 5);
		expect((await post(page, `/me/api-keys/${keyId}/renew`)).status()).toBe(401);
		await page.goto("/");
		await expect(page.locator("[data-testid=signin]")).toBeVisible();

		await launchAs(page, { person: "ivy" });
		expect((await post(page, `/me/api-keys/${keyId}/renew`)).status()).toBe(200);
	} finally {
		if (keyId) {
			await query("update api_keys set revoked_at = now() where id = $1", [keyId]);
		}
		await context.close();
	}
});
