import { writeFile } from "node:fs/promises";
import { expect, test } from "@playwright/test";
import { MOCK_USERS } from "../packages/auth/dist/testing/mock-oidc.js";
import type { SiteView } from "../packages/contracts/dist/site.js";
import { expectNoViolations, expectReflowAt320, loginAs, query } from "./helpers";
import { resetSiteStore, SITE_VIEW_FILE } from "./site-jobs";

// A person holding an invitation whose ID an account of the site's earlier
// sign-in provider already has is told why, signed in as no one, and the
// binding stays (SPEC.md section 24.13).
test.describe.configure({ mode: "serial" });

const EARLIER_ISSUER = "oidc:https://old-login.example.edu";
const OIDC_VIEW: SiteView = {
	version: 1,
	apt: true,
	host: "portikus.example.edu",
	port: 443,
	previewSuffix: "preview.portikus.example.edu",
	previewSuffixSetByHand: false,
	provider: "oidc",
	entraTenantId: null,
	googleDomains: [],
	oidcIssuer: "https://login.example.edu",
	clientId: "portikus-dex",
	clientSecretSet: true,
	groupsClaim: "groups",
	groups: {
		student: "portikus-students",
		instructor: "portikus-instructors",
		admin: "portikus-administrators",
	},
	certificateSource: "internal",
};
const INVITEE_EMAIL = MOCK_USERS.olga?.email ?? "";

test.beforeEach(async () => {
	await resetSiteStore();
	await writeFile(SITE_VIEW_FILE, JSON.stringify(OIDC_VIEW));
	await query(
		`INSERT INTO users (oidc_issuer, oidc_subject, email, display_name, role, granted_role, upstream_issuer)
		 VALUES ('urn:portikus:dex', $1, 'olga@example.edu', 'Olga Upstream', 'instructor', 'instructor', $2)
		 ON CONFLICT (oidc_issuer, oidc_subject) DO UPDATE SET upstream_issuer = $2`,
		[MOCK_USERS.olga?.sub, EARLIER_ISSUER],
	);
	await query("DELETE FROM account_invitations WHERE email = $1", [INVITEE_EMAIL]);
	await query(
		"INSERT INTO account_invitations (email, display_name, role) VALUES ($1, 'Olga Invited', 'student')",
		[INVITEE_EMAIL],
	);
});

test.afterEach(async () => {
	await query("DELETE FROM account_invitations WHERE email = $1", [INVITEE_EMAIL]);
	await resetSiteStore();
});

for (const colorScheme of ["light", "dark"] as const) {
	test(`an invitation holder at an earlier provider's ID is told why they cannot sign in (${colorScheme})`, async ({
		page,
	}) => {
		await page.emulateMedia({ colorScheme });
		await loginAs(page, "olga");
		await expect(page).toHaveURL(/\/account-conflict$/);
		await expect(page.getByTestId("page-account-conflict")).toBeVisible();
		const heading = page.getByRole("heading", {
			name: "An older account uses this sign-in",
		});
		await expect(heading).toBeFocused();
		await expect(page.getByText("You are not signed in.")).toBeVisible();
		await expect(page.getByText("they have been told")).toBeVisible();
		await expect(
			page.getByText("If you have an invitation, it will work once"),
		).toBeVisible();
		await expectNoViolations(page);
		await expectReflowAt320(page);

		// No session, the invitation still waits, and the older account is untouched.
		expect((await page.request.get("/auth/me")).status()).toBe(401);
		const invitation = await query<{ claimed_at: string | null }>(
			"SELECT claimed_at FROM account_invitations WHERE email = $1",
			[INVITEE_EMAIL],
		);
		expect(invitation).toEqual([{ claimed_at: null }]);
		const account = await query<{ role: string; upstream_issuer: string }>(
			"SELECT role, upstream_issuer FROM users WHERE oidc_subject = $1",
			[MOCK_USERS.olga?.sub],
		);
		expect(account).toEqual([{ role: "instructor", upstream_issuer: EARLIER_ISSUER }]);

		// The administrators have been told.
		const notices = await query(
			"SELECT 1 FROM notifications WHERE site_alert AND title LIKE 'A sign-in was refused%'",
		);
		expect(notices.length).toBeGreaterThan(0);

		await page.getByRole("link", { name: "Back to sign in" }).click();
		await expect(page.getByTestId("signin")).toBeVisible();
	});
}
