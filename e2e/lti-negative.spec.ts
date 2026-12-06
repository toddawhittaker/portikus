/**
 * Every launch that is wrong in one way is refused, gets a page saying so,
 * and leaves no session (ADR 0025).
 */
import { expect, type Page, type Response, test } from "@playwright/test";
import { query, WEB_ORIGIN } from "./helpers";
import {
	type Defect,
	launchAs,
	MOCK_LMS_ORIGIN,
	signedIn,
	startDeepLinking,
	startLaunch,
} from "./lti-helpers";

/** The reason code the API must record for each mock defect. */
const REASONS: Record<Defect, string> = {
	bad_signature: "bad_signature",
	wrong_aud: "wrong_audience",
	expired: "expired",
	replayed_nonce: "nonce_mismatch",
	unknown_deployment: "unknown_deployment",
	wrong_message_type: "wrong_message_type",
	wrong_version: "wrong_version",
	alg_none: "alg_not_allowed",
	wrong_target: "wrong_target",
	extra_aud: "wrong_audience",
	wrong_azp: "wrong_audience",
	no_kid: "missing_key_id",
	not_yet_valid: "not_yet_valid",
	bad_exp: "expired",
	no_roles: "bad_roles",
	target_mismatch: "target_mismatch",
	deployment_mismatch: "deployment_mismatch",
};

async function failedLaunchReasons(since: Date): Promise<string[]> {
	const rows = await query<{ reason: string }>(
		`select metadata->>'reason' as reason from audit_events
		 where action = 'auth.login' and result = 'failed'
		   and metadata->>'method' = 'lti' and at >= $1`,
		[since],
	);
	return rows.map((r) => r.reason);
}

// Token failures answer 401, state problems 400.
async function expectRefused(page: Page, launched: Promise<Response>, status: number) {
	const response = await launched;
	expect(response.status()).toBe(status);
	// A server-rendered page that says so, not the app and not a blank error.
	await expect(page.getByRole("heading").first()).toBeVisible();
	await expect(page.getByTestId("app-header")).toHaveCount(0);
	expect(await signedIn(page)).toBe(false);
	const cookies = await page.context().cookies(WEB_ORIGIN);
	expect(cookies.map((c) => c.name)).not.toContain("portikus_session");
}

function launchResponse(page: Page) {
	return page.waitForResponse(
		(r) => r.url() === `${WEB_ORIGIN}/lti/launch` && r.request().method() === "POST",
	);
}

for (const defect of Object.keys(REASONS) as Defect[]) {
	test(`a launch with ${defect} is refused with no session`, async ({
		page,
		browser,
	}) => {
		if (defect === "replayed_nonce") {
			// The mock replays its previous token, so a good launch goes first.
			const other = await browser.newContext({ baseURL: WEB_ORIGIN });
			await launchAs(await other.newPage(), { person: "lee" });
			await other.close();
		}
		const since = new Date(Date.now() - 1000);
		const launched = launchResponse(page);
		await startLaunch(page, { person: "lee", defect });
		await expectRefused(page, launched, 401);
		await expect.poll(() => failedLaunchReasons(since)).toContain(REASONS[defect]);
	});
}

test("a Deep Linking request without presentation targets is refused with no picker", async ({
	page,
}) => {
	const since = new Date(Date.now() - 1000);
	const launched = launchResponse(page);
	await startDeepLinking(page, { person: "ivy", noPresentationTargets: true });
	await expectRefused(page, launched, 401);
	await expect(page.getByRole("button", { name: "Add the link" })).toHaveCount(0);
	await expect
		.poll(() => failedLaunchReasons(since))
		.toContain("bad_deep_link_settings");
});

test("a launch without Sec-Fetch-Dest gets no session; the same launch as a page signs in", async ({
	page,
}) => {
	// Browsers always send the header, so catch the browser's own launch
	// post and replay it without the header, as a client without Fetch
	// Metadata would. The request shares the page's cookies, state cookie included.
	let fields: Record<string, string> | undefined;
	await page.route(`${WEB_ORIGIN}/lti/launch`, async (route) => {
		fields = Object.fromEntries(new URLSearchParams(route.request().postData() ?? ""));
		await route.fulfill({ status: 204 });
	});
	await startLaunch(page, { person: "lee" });
	await expect.poll(() => fields?.id_token).toBeTruthy();
	const since = new Date(Date.now() - 1000);

	const headerless = await page.request.post(`${WEB_ORIGIN}/lti/launch`, {
		form: fields ?? {},
		maxRedirects: 0,
	});
	expect(headerless.status()).toBe(400);
	expect(await headerless.text()).toContain("Portikus could not finish opening here.");
	const setCookies = headerless
		.headersArray()
		.filter((h) => h.name.toLowerCase() === "set-cookie");
	expect(setCookies).toEqual([]);
	expect(await signedIn(page)).toBe(false);
	// Anyone can send it, so it is not audited.
	expect(await failedLaunchReasons(since)).not.toContain("not_top_level");

	// The state was left alone: the same post as a document signs in.
	const top = await page.request.post(`${WEB_ORIGIN}/lti/launch`, {
		form: fields ?? {},
		headers: { "sec-fetch-dest": "document" },
		maxRedirects: 0,
	});
	expect(top.status()).toBe(303);
	expect(await signedIn(page)).toBe(true);
});

test("a launch that arrives without the state cookie is refused with the reopen page", async ({
	page,
}) => {
	const since = new Date(Date.now() - 1000);
	// A cross-site form post of a made-up token, as a login-CSRF attempt would be.
	await page.setContent(
		`<form method="post" action="${WEB_ORIGIN}/lti/launch">
		   <input type="hidden" name="id_token" value="not.a.token">
		   <input type="hidden" name="state" value="made-up-state">
		   <button type="submit">Post</button>
		 </form>`,
	);
	const launched = launchResponse(page);
	await page.getByRole("button", { name: "Post" }).click();
	await expectRefused(page, launched, 400);
	await expect(page.getByText("Portikus could not finish opening here.")).toBeVisible();
	// Anyone can post this, so it is logged but not audited.
	expect(await failedLaunchReasons(since)).not.toContain("state_missing");
});

test("an image-style request to the login sets no state cookie", async ({ page }) => {
	// Any page could fire these to pile up state cookies.
	const url = `${WEB_ORIGIN}/lti/login?${new URLSearchParams({
		iss: MOCK_LMS_ORIGIN,
		login_hint: "anyone",
		target_link_uri: `${WEB_ORIGIN}/`,
		client_id: "portikus-mock",
	})}`;
	const setsStateCookie = (headers: { name: string; value: string }[]) =>
		headers.some(
			(h) =>
				h.name.toLowerCase() === "set-cookie" &&
				h.value.startsWith("__Host-portikus_lti_state_"),
		);
	const image = await page.request.get(url, {
		headers: { "sec-fetch-dest": "image" },
		maxRedirects: 0,
	});
	expect(image.status()).toBe(400);
	expect(setsStateCookie(image.headersArray())).toBe(false);

	// The same request as a navigation does start the login.
	const navigation = await page.request.get(url, {
		headers: { "sec-fetch-dest": "document" },
		maxRedirects: 0,
	});
	expect(navigation.status()).toBe(302);
	expect(setsStateCookie(navigation.headersArray())).toBe(true);
});
