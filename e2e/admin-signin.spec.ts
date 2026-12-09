import { mkdir, readdir, readFile, stat, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { type Browser, expect, type Page, test } from "@playwright/test";
import { dexSubject } from "../packages/auth/dist/dex-subject.js";
import { MOCK_USERS } from "../packages/auth/dist/testing/mock-oidc.js";
import type { SiteView } from "../packages/contracts/dist/site.js";
import {
	expectNoViolations,
	expectReflowAt320,
	loginAs,
	MOCK_ISSUER,
	openAdmin,
	query,
} from "./helpers";
import {
	playSiteJob,
	putInstallAnswers,
	readInstallAnswers,
	readSiteStatus,
	resetSiteStore,
	SITE_JOBS_DIR,
	SITE_VIEW_FILE,
} from "./site-jobs";

// The Sign-in tab's single sign-on group (SPEC.md 20.1, ADR 0059): a provider
// change is a trial the real root site job opens, a test sign-in checks it
// without signing anyone in, and Keep ends it.
test.describe.configure({ mode: "serial" });

const SECRET = "fake-e2e-client-secret-0123456789";
// An apt install's answers on Dex passwords only, as postinst writes them.
const ANSWERS =
	"portikus_admin_email: admin@example.edu\nportikus_dex_upstream: none\n" +
	"portikus_public_host: portikus.example.edu\nportikus_storage: file\n" +
	"portikus_storage_size: 100\nportikus_tls: internal\n";

const DEX_VIEW: SiteView = {
	version: 1,
	apt: true,
	host: "portikus.example.edu",
	port: 443,
	previewSuffix: "preview.portikus.example.edu",
	previewSuffixSetByHand: false,
	provider: "dex",
	entraTenantId: null,
	googleDomains: [],
	oidcIssuer: null,
	clientId: null,
	clientSecretSet: false,
	groupsClaim: null,
	groups: {
		student: "portikus-students",
		instructor: "portikus-instructors",
		admin: "portikus-administrators",
	},
	certificateSource: "internal",
};

/** Setup writes the view; nothing does in e2e, so the spec writes what setup would. */
async function putView(view: SiteView): Promise<void> {
	await writeFile(SITE_VIEW_FILE, JSON.stringify(view));
}

test.beforeEach(async () => {
	await resetSiteStore();
});

test("off an apt install the group says single sign-on is unavailable", async ({
	page,
}) => {
	await openAdmin(page);
	await page.goto("/admin/signin");
	await expect(page.getByTestId("sso-unavailable")).toContainText("installed with apt");
	await expect(page.getByTestId("sso-apply")).toHaveCount(0);
});

test("a trial of a new provider is tested without signing anyone in, then kept", async ({
	page,
}) => {
	await putInstallAnswers(ANSWERS);
	await putView(DEX_VIEW);
	await openAdmin(page);
	await page.goto("/admin/signin");
	const sso = page.getByTestId("admin-signin-sso");
	await expect(sso.getByTestId("sso-current")).toContainText("Local accounts only");

	await sso.getByTestId("sso-provider-oidc").check();
	await sso.getByLabel("Issuer URL").fill("https://login.example.edu");
	await sso.getByLabel("Client ID").fill("portikus-dex");
	await sso.getByLabel("Client secret").fill(SECRET);
	await sso.getByTestId("sso-apply").click();
	const dialog = page.getByTestId("sso-apply-confirm");
	await expect(dialog).toContainText("students cannot sign in");
	await expect(dialog).toContainText("local administrator's password always works");
	await expectNoViolations(page);
	await dialog.getByRole("button", { name: "Apply as a trial" }).click();

	// The real root job takes the request; its secret travels only in the 0600 request.
	const played = await playSiteJob();
	expect(played).toMatchObject({ kind: "signin", mode: 0o600 });
	expect(played.request).toMatchObject({ provider: "oidc", clientSecret: SECRET });
	expect(await readSiteStatus(played.id)).toMatchObject({ state: "trial" });
	await putView({
		...DEX_VIEW,
		provider: "oidc",
		oidcIssuer: "https://login.example.edu",
		clientId: "portikus-dex",
		clientSecretSet: true,
		groupsClaim: "groups",
	});
	await page.reload();

	const trial = page.getByTestId("sso-trial");
	await expect(trial).toBeVisible({ timeout: 15_000 });
	await expect(trial.getByTestId("sso-trial-left")).toHaveText(/^\d+:\d\d$/);
	await expect(trial.getByTestId("sso-keep")).toHaveAttribute("aria-disabled", "true");
	await expectNoViolations(page);

	// The test sign-in goes to the provider and back; the person is never signed in.
	await trial.getByTestId("sso-test").click();
	await page.waitForURL(`${MOCK_ISSUER}/authorize**`);
	await page.click("[data-testid=mock-user-olga]");
	await page.waitForURL("**/admin/signin");
	await expect(page.getByTestId("sso-test-result")).toContainText("passed");
	await expect(page.getByTestId("sso-test-result")).toContainText("as a student");
	await expect(page.getByTestId("sso-test-result")).toBeFocused();
	const olga = await query("SELECT id FROM users WHERE oidc_subject = $1", [
		MOCK_USERS.olga?.sub,
	]);
	expect(olga).toEqual([]);
	const rows = await query(
		"SELECT metadata FROM audit_events WHERE action = 'settings.signin_tested' AND target = $1",
		[played.id],
	);
	expect(rows).toHaveLength(1);
	expect(JSON.stringify(rows[0])).not.toContain("olga@example.edu");
	await expectNoViolations(page);

	const keep = page.getByTestId("sso-keep");
	await expect(keep).not.toHaveAttribute("aria-disabled", "true");
	await keep.click();
	const kept = await playSiteJob();
	expect(kept.request).toMatchObject({ kind: "keep", trialId: played.id });
	expect(await readSiteStatus(played.id)).toMatchObject({ state: "kept" });
	await expect(page.getByTestId("sso-job")).toContainText("kept", { timeout: 15_000 });
	await expect(page.getByTestId("sso-trial")).toHaveCount(0);
});

// Google group checks (SPEC.md 5.1, 24.8): the service account's key goes to
// the root job once, in the 0600 request, and lands only where Dex reads it.
test("Google group checks send the key once, and the page only says it is set", async ({
	page,
}) => {
	const privateLine = "MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIB-not-a-real-key";
	const key = JSON.stringify({
		type: "service_account",
		project_id: "portikus-test",
		private_key_id: "fake-e2e-key-id",
		private_key: `-----BEGIN FAKE TEST KEY-----\n${privateLine}\n-----END FAKE TEST KEY-----\n`,
		client_email: "groups@portikus-test.iam.gserviceaccount.com",
	});
	const dexDir = join(dirname(SITE_VIEW_FILE), "..", "portikus-dex");
	await mkdir(dexDir, { recursive: true });
	await putInstallAnswers(ANSWERS);
	await putView(DEX_VIEW);
	await openAdmin(page);
	await page.goto("/admin/signin");
	const sso = page.getByTestId("admin-signin-sso");
	await sso.getByTestId("sso-provider-google").check();
	await sso.getByLabel("Domains").fill("example.edu");
	await sso.getByLabel("Client ID").fill("123.apps.googleusercontent.com");
	await sso.getByLabel("Client secret").fill(SECRET);
	await expect(sso.getByLabel("Service account key")).toHaveCount(0);
	await sso
		.getByLabel("Administrator to read groups as")
		.fill("groups-reader@example.edu");
	await expect(sso.getByTestId("sso-groups-note")).toContainText("cannot join");
	await expect(
		sso.getByRole("group", { name: "Roles from groups" }),
	).toHaveAccessibleDescription(/cannot join/);

	// No key yet, and none stored: the page stops it.
	await sso.getByLabel("Students' group").fill("students@example.edu");
	await sso.getByLabel("Instructors' group").fill("staff@example.edu");
	await sso.getByLabel("Administrators' group").fill("it-admins@example.edu");
	await sso.getByTestId("sso-apply").click();
	await expect(sso.getByLabel("Service account key")).toHaveAttribute(
		"aria-invalid",
		"true",
	);
	await expect(page.getByTestId("sso-apply-confirm")).toHaveCount(0);
	await expectNoViolations(page);

	await sso.getByLabel("Service account key").fill(key);
	await sso.getByTestId("sso-apply").click();
	await page
		.getByTestId("sso-apply-confirm")
		.getByRole("button", { name: "Apply as a trial" })
		.click();
	const played = await playSiteJob();
	expect(played).toMatchObject({ kind: "signin", mode: 0o600 });
	expect(played.request).toMatchObject({
		provider: "google",
		googleAdminEmail: "groups-reader@example.edu",
		googleServiceAccountKey: key,
	});
	expect(await readSiteStatus(played.id)).toMatchObject({ state: "trial" });
	const keyFile = join(dexDir, "google-service-account.json");
	expect(await readFile(keyFile, "utf8")).toBe(key);
	expect((await stat(keyFile)).mode & 0o777).toBe(0o640);
	const answers = await readInstallAnswers();
	expect(answers).toContain("portikus_google_admin_email: groups-reader@example.edu");
	expect(answers).toContain("portikus_oidc_admin_group: it-admins@example.edu");
	for (const name of await readdir(join(SITE_JOBS_DIR, "status"))) {
		const text = await readFile(join(SITE_JOBS_DIR, "status", name), "utf8");
		expect(text).not.toContain(privateLine);
	}

	await putView({
		...DEX_VIEW,
		provider: "google",
		googleDomains: ["example.edu"],
		clientId: "123.apps.googleusercontent.com",
		clientSecretSet: true,
		groups: {
			student: "students@example.edu",
			instructor: "staff@example.edu",
			admin: "it-admins@example.edu",
		},
		googleAdminEmail: "groups-reader@example.edu",
		googleKeySet: true,
	});
	await page.reload();
	// While the trial is open there is no form, so the full current settings show.
	await expect(page.getByTestId("sso-current")).toContainText(
		"groups-reader@example.edu",
	);
	await expect(page.getByTestId("sso-current")).toContainText("Service account keySet");
	expect(await page.content()).not.toContain(privateLine);
});

// An upstream issuer change (SPEC.md 5.1, 24.13): Dex keeps the connector's
// ID, so an account carries over to the new issuer only when the
// administrator ticks "These are the same people" at Keep.
const EARLIER_ISSUER = "oidc:https://old-login.example.edu";
const OIDC_VIEW: SiteView = {
	...DEX_VIEW,
	provider: "oidc",
	oidcIssuer: "https://login.example.edu",
	clientId: "portikus-dex",
	clientSecretSet: true,
	groupsClaim: "groups",
};

/**
 * Olga's account from an earlier issuer, with an instructor grant. Kept
 * once made: signing in gave her a workspace the row cannot outlive.
 */
async function olgaFromEarlierIssuer(): Promise<void> {
	await query(
		`INSERT INTO users (oidc_issuer, oidc_subject, email, display_name, role, granted_role, upstream_issuer)
		 VALUES ('urn:portikus:dex', $1, 'olga@example.edu', 'Olga Upstream', 'instructor', 'instructor', $2)
		 ON CONFLICT (oidc_issuer, oidc_subject) DO UPDATE SET upstream_issuer = $2`,
		[MOCK_USERS.olga?.sub, EARLIER_ISSUER],
	);
}

async function olgaIssuer(): Promise<unknown> {
	const rows = await query<{ upstream_issuer: string | null }>(
		"SELECT upstream_issuer FROM users WHERE oidc_subject = $1",
		[MOCK_USERS.olga?.sub],
	);
	return rows[0]?.upstream_issuer;
}

/** Apply a new issuer as a trial, let the real job open it, and pass a test sign-in. */
async function passedIssuerTrial(page: Page) {
	await putInstallAnswers(ANSWERS);
	await putView(DEX_VIEW);
	await openAdmin(page);
	await page.goto("/admin/signin");
	const sso = page.getByTestId("admin-signin-sso");
	await sso.getByTestId("sso-provider-oidc").check();
	await sso.getByLabel("Issuer URL").fill("https://login.example.edu");
	await sso.getByLabel("Client ID").fill("portikus-dex");
	await sso.getByLabel("Client secret").fill(SECRET);
	await sso.getByTestId("sso-apply").click();
	await page
		.getByTestId("sso-apply-confirm")
		.getByRole("button", { name: "Apply as a trial" })
		.click();
	const played = await playSiteJob();
	await putView(OIDC_VIEW);
	await page.reload();
	const trial = page.getByTestId("sso-trial");
	await expect(trial).toBeVisible({ timeout: 15_000 });
	await trial.getByTestId("sso-test").click();
	await page.waitForURL(`${MOCK_ISSUER}/authorize**`);
	await page.click("[data-testid=mock-user-olga]");
	await page.waitForURL("**/admin/signin");
	await expect(page.getByTestId("sso-test-result")).toContainText("passed");
	return played;
}

/** Olga signs in from a fresh browser; returns the page she lands on. */
async function olgaSignsIn(browser: Browser) {
	const context = await browser.newContext();
	const page = await context.newPage();
	await loginAs(page, "olga");
	return { context, page };
}

test("Keep with the same-people box carries accounts over to the new issuer", async ({
	page,
	browser,
}) => {
	await olgaFromEarlierIssuer();
	const played = await passedIssuerTrial(page);
	const box = page.getByRole("checkbox", { name: "These are the same people" });
	await expect(box).not.toBeChecked();
	await expect(page.getByTestId("sso-same-people")).toContainText(
		"new people need an invitation",
	);
	await box.check();
	await expect(page.getByTestId("sso-same-people")).toContainText(
		"Keep moves every account",
	);
	await expectNoViolations(page);
	await page.getByTestId("sso-keep").click();
	const kept = await playSiteJob();
	expect(kept.request).toMatchObject({ kind: "keep", trialId: played.id });
	expect(kept.request).not.toHaveProperty("samePeople");
	await expect(page.getByTestId("sso-job")).toContainText("kept", { timeout: 15_000 });
	expect(await olgaIssuer()).toBe("oidc:https://login.example.edu");

	const olga = await olgaSignsIn(browser);
	await expect(olga.page.getByTestId("signin")).toHaveCount(0);
	const rows = await query<{ role: string }>(
		"SELECT role FROM users WHERE oidc_subject = $1",
		[MOCK_USERS.olga?.sub],
	);
	expect(rows).toEqual([{ role: "instructor" }]);
	await olga.context.close();
});

test("Keep without the box leaves accounts with the earlier issuer, and refuses its subjects", async ({
	page,
	browser,
}) => {
	await olgaFromEarlierIssuer();
	await passedIssuerTrial(page);
	await page.getByTestId("sso-keep").click();
	await playSiteJob();
	await expect(page.getByTestId("sso-job")).toContainText("kept", { timeout: 15_000 });
	expect(await olgaIssuer()).toBe(EARLIER_ISSUER);

	const before = new Date().toISOString();
	const olga = await olgaSignsIn(browser);
	await expect(olga.page).toHaveURL(/\/account-conflict$/);
	await expect(olga.page.getByTestId("page-account-conflict")).toContainText(
		"An older account uses this sign-in",
	);
	const sessions = await query(
		"SELECT s.id FROM sessions s JOIN users u ON u.id = s.user_id WHERE u.oidc_subject = $1 AND s.created_at >= $2",
		[MOCK_USERS.olga?.sub, before],
	);
	expect(sessions).toEqual([]);
	await olga.context.close();
});

// Carrying LDAP accounts over to a new directory server or user base DN
// (SPEC.md sections 20.1, 24.13): the form shows only while LDAP is in force,
// and setup's guard then passes for exactly that directory.
const LDAP_ANSWERS =
	"portikus_admin_email: admin@example.edu\nportikus_dex_upstream: ldap\n" +
	"portikus_ldap_host: ad.example.edu\nportikus_ldap_user_base_dn: ou=People,dc=example,dc=edu\n" +
	"portikus_public_host: portikus.example.edu\nportikus_storage: file\n" +
	"portikus_storage_size: 100\nportikus_tls: internal\n";
const LDAP_VIEW: SiteView = {
	...DEX_VIEW,
	provider: "ldap",
	ldapHost: "ad.example.edu",
	ldapUserBaseDn: "ou=People,dc=example,dc=edu",
};
const OLD_DIRECTORY = "ldap:ad.example.edu:636/ou=people,dc=example,dc=edu";
const NEW_DIRECTORY = "ldap:ad2.example.edu:3269/ou=people,dc=example,dc=edu";
const SHOTS = process.env.E2E_SHOTS_DIR;

/** An LDAP account bound to the directory in force; returns its id. */
async function ldapAccount(name: string): Promise<string> {
	const subject = dexSubject(`uid=${name},ou=People,dc=example,dc=edu`, "ldap");
	const [row] = await query<{ id: string }>(
		`INSERT INTO users (oidc_issuer, oidc_subject, display_name, role, upstream_issuer)
		 VALUES ('urn:portikus:dex', $1, $2, 'student', $3)
		 ON CONFLICT (oidc_issuer, oidc_subject) DO UPDATE SET upstream_issuer = $3
		 RETURNING id`,
		[subject, name, OLD_DIRECTORY],
	);
	if (!row) throw new Error("no account");
	return row.id;
}

async function namespaceOf(id: string): Promise<string | null> {
	const [row] = await query<{ upstream_issuer: string | null }>(
		"SELECT upstream_issuer FROM users WHERE id = $1",
		[id],
	);
	return row?.upstream_issuer ?? null;
}

test("LDAP accounts carry over to a new directory, checked in dark mode first", async ({
	page,
}) => {
	await putInstallAnswers(LDAP_ANSWERS);
	await putView(LDAP_VIEW);
	const ann = await ldapAccount(`ann-${Date.now()}`);
	const bob = await ldapAccount(`bob-${Date.now()}`);
	await page.emulateMedia({ colorScheme: "dark" });
	await openAdmin(page);
	await page.goto("/admin/signin");
	const group = page.getByTestId("admin-signin-ldap");
	await expect(
		group.getByRole("heading", { name: "Moving to a new directory?" }),
	).toBeVisible();
	await expect(group).toContainText("In use now: ad.example.edu");
	await expect(group).toContainText("Users tab");
	if (SHOTS) await group.screenshot({ path: `${SHOTS}/ldap-carry-dark.png` });
	await expectNoViolations(page, "[data-testid=admin-signin-ldap]");

	// Nothing filled: the host is first to fix, and takes the keyboard.
	await group.getByTestId("ldap-carry-submit").click();
	await expect(group.getByLabel("New directory server")).toBeFocused();
	await expect(group.getByLabel("New directory server")).toHaveAttribute(
		"aria-invalid",
		"true",
	);
	await expect(group).toContainText("Give the user base DN");
	// The same-people box is the confirmation; without it nothing is asked.
	await group.getByLabel("New directory server").fill("ad2.example.edu:3269");
	await group.getByLabel("New user base DN").fill("ou=People,dc=example,dc=edu");
	await group.getByTestId("ldap-carry-submit").click();
	const box = group.getByRole("checkbox", { name: "These are the same people" });
	await expect(box).toBeFocused();
	const sameError = group.getByRole("alert");
	await expect(sameError).toContainText("remove the old accounts");
	// The error is the box's own: read when focus lands on it.
	await expect(box).toHaveAttribute("aria-invalid", "true");
	await expect(box).toHaveAccessibleDescription(/remove the old accounts/);
	// The group is the one landmark; its form takes no second name.
	await expect(
		page.getByRole("region", { name: "Moving to a new directory?" }),
	).toHaveCount(1);
	await expect(group.locator("form")).not.toHaveAttribute("aria-labelledby");
	if (SHOTS) await group.screenshot({ path: `${SHOTS}/ldap-carry-errors-dark.png` });
	await expectNoViolations(page, "[data-testid=admin-signin-ldap]");
	await page.emulateMedia({ colorScheme: "light" });
	await expectNoViolations(page, "[data-testid=admin-signin-ldap]");
	await page.emulateMedia({ colorScheme: "dark" });

	// By keyboard: tick the box, then submit.
	await page.keyboard.press("Space");
	await expect(box).toBeChecked();
	await group.getByTestId("ldap-carry-submit").press("Enter");
	const dialog = page.getByTestId("ldap-carry-confirm");
	await expect(dialog).toContainText(
		"Carry LDAP accounts over to ad2.example.edu:3269?",
	);
	await expect(dialog).toContainText("LDAP sign-in is refused until you do");
	if (SHOTS) await dialog.screenshot({ path: `${SHOTS}/ldap-carry-confirm-dark.png` });
	await expectNoViolations(page, "[data-testid=ldap-carry-confirm]");
	// Cancelled, nothing moves.
	await page.keyboard.press("Escape");
	await expect(dialog).toHaveCount(0);
	expect(await namespaceOf(ann)).toBe(OLD_DIRECTORY);

	await group.getByTestId("ldap-carry-submit").click();
	// By keyboard, so the result's focus ring is the keyboard one.
	await dialog.getByRole("button", { name: "Carry accounts over" }).focus();
	await page.keyboard.press("Enter");
	const done = group.getByTestId("ldap-carry-done");
	await expect(done).toContainText(
		/\d+ LDAP accounts? now belong to ad2\.example\.edu:3269/,
	);
	await expect(done).toContainText("sudo portikus setup");
	await expect(done).toBeFocused();
	await expect(done).toHaveAttribute("role", "status");
	await expect(done).toHaveCSS("outline-style", "solid");
	await expect(group.getByLabel("New directory server")).toHaveValue("");
	if (SHOTS) await group.screenshot({ path: `${SHOTS}/ldap-carry-done-dark.png` });
	await expectNoViolations(page, "[data-testid=admin-signin-ldap]");
	await page.emulateMedia({ colorScheme: "light" });
	if (SHOTS) await group.screenshot({ path: `${SHOTS}/ldap-carry-done-light.png` });
	await expectNoViolations(page, "[data-testid=admin-signin-ldap]");

	expect(await namespaceOf(ann)).toBe(NEW_DIRECTORY);
	expect(await namespaceOf(bob)).toBe(NEW_DIRECTORY);
	const [audit] = await query<{ target: string; metadata: Record<string, unknown> }>(
		"SELECT target, metadata FROM audit_events WHERE action = 'settings.signin_accounts_carried' ORDER BY id DESC LIMIT 1",
	);
	expect(audit).toMatchObject({
		target: "ldap",
		metadata: { connector: "ldap", upstreamIssuer: NEW_DIRECTORY },
	});
	// The API asks no root job for it: setup applies the directory.
	expect(await readdir(SITE_JOBS_DIR)).not.toContainEqual(
		expect.stringMatching(/^request-/),
	);
});

test("the directory in force is refused, and the form fits a phone", async ({
	page,
}) => {
	await putInstallAnswers(LDAP_ANSWERS);
	await putView(LDAP_VIEW);
	// Accounts an earlier test carried away would move back, so none is off the directory in force.
	await query("UPDATE users SET upstream_issuer = $1 WHERE upstream_issuer = $2", [
		OLD_DIRECTORY,
		NEW_DIRECTORY,
	]);
	await page.emulateMedia({ colorScheme: "dark" });
	await openAdmin(page);
	await page.goto("/admin/signin");
	const group = page.getByTestId("admin-signin-ldap");
	await group.getByLabel("New directory server").fill("AD.Example.EDU:636");
	await group.getByLabel("New user base DN").fill("OU=People, DC=example,dc=edu");
	await group.getByRole("checkbox", { name: "These are the same people" }).check();
	await group.getByTestId("ldap-carry-submit").click();
	await page
		.getByTestId("ldap-carry-confirm")
		.getByRole("button", { name: "Carry accounts over" })
		.click();
	await expect(group.getByTestId("ldap-carry-error")).toContainText(
		"directory in force",
	);
	await expect(group.getByTestId("ldap-carry-done")).toHaveCount(0);
	await expectReflowAt320(page);
	await expectNoViolations(page, "[data-testid=admin-signin-ldap]");
});

test("the carry-over form is not offered off LDAP", async ({ page }) => {
	await putInstallAnswers(ANSWERS);
	await putView(DEX_VIEW);
	await openAdmin(page);
	await page.goto("/admin/signin");
	await expect(page.getByTestId("admin-signin-sso")).toBeVisible();
	await expect(page.getByTestId("sso-current")).toContainText("Local accounts only");
	await expect(page.getByTestId("admin-signin-ldap")).toHaveCount(0);
});
