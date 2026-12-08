import type { Locator, Page, Route } from "@playwright/test";
import {
	addAuthenticatorApp,
	createLocalPasswordAdmin,
	gotoAdmin,
	stepUpDialog,
	type TestAuthenticator,
} from "./helpers";

/**
 * Shared by the incident specs (SPEC.md sections 5.3 and 20.1): every action
 * asks for a second-factor proof each time, so each test signs in a Dex
 * local-password administrator of its own and gives it an authenticator app.
 */

/** Where screenshots go when E2E_SHOTS_DIR is set, so they can be read in dark mode first. */
const SHOTS = process.env.E2E_SHOTS_DIR;

export async function shot(target: Page | Locator, name: string): Promise<void> {
	if (SHOTS) await target.screenshot({ path: `${SHOTS}/${name}.png` });
}

export async function localAdmin(
	page: Page,
	prefix: string,
): Promise<{ userId: string; app: TestAuthenticator }> {
	const userId = await createLocalPasswordAdmin(page.context(), {
		prefix,
		displayName: "Incident Admin",
		mustChange: false,
	});
	await gotoAdmin(page);
	const app = await addAuthenticatorApp(page);
	return { userId, app };
}

/** The step-up dialog's code field. */
export function codeField(page: Page): Locator {
	return stepUpDialog(page).getByLabel("Two-step sign-in code");
}

/**
 * A stand-in for the two site-wide incident switches, in one browser. Staff
 * only turns every student away and End every session signs out every account
 * but the caller's, so a real flip would break whatever runs beside this test
 * (every spec shares one site and its accounts). The page's own calls are
 * answered here instead, the way the API answers them (SPEC.md section 5.3):
 * refused with STEP_UP_REQUIRED until a proof for that purpose has been made
 * through the real step-up route, then done once. The API's side of this is
 * tested in apps/api; the audit export and the retention hold, which touch
 * nothing else, run against the real API in incident-audit.spec.ts.
 */
export interface IncidentStandIn {
	staffOnly: boolean;
	/** Each PUT that was let through after a proof, in order. */
	puts: boolean[];
	/** How many times a call was refused for want of a proof. */
	refusals: number;
	/** How many calls to End every session were let through. */
	ended: number;
}

type Purpose = "staff_only" | "end_sessions";

export async function standInForIncident(
	page: Page,
	counts: { sessions: number; previewSessions: number } = {
		sessions: 12,
		previewSessions: 3,
	},
): Promise<IncidentStandIn> {
	const stand: IncidentStandIn = { staffOnly: false, puts: [], refusals: 0, ended: 0 };
	const proved = new Set<Purpose>();

	// A proof made through the real route is remembered for the call that follows it.
	await page.route("**/me/step-up", async (route) => {
		const response = await route.fetch();
		const body = route.request().postDataJSON() as { purpose?: Purpose } | null;
		if (response.ok() && body?.purpose) proved.add(body.purpose);
		await route.fulfill({ response });
	});

	const guarded = async (
		route: Route,
		purpose: Purpose,
		done: () => { status: number; json?: unknown },
	) => {
		if (!proved.delete(purpose)) {
			stand.refusals += 1;
			await route.fulfill({
				status: 403,
				json: {
					code: "STEP_UP_REQUIRED",
					message: "Confirm it's you first.",
					stepUp: { kind: "every_time", purpose },
				},
			});
			return;
		}
		const answer = done();
		await route.fulfill(answer.json === undefined ? { status: answer.status } : answer);
	};

	await page.route("**/admin/incident", async (route) => {
		const response = await route.fetch();
		const real = (await response.json()) as Record<string, unknown>;
		await route.fulfill({ response, json: { ...real, staffOnly: stand.staffOnly } });
	});
	await page.route("**/admin/incident/staff-only", (route) =>
		guarded(route, "staff_only", () => {
			const { on } = route.request().postDataJSON() as { on: boolean };
			stand.staffOnly = on;
			stand.puts.push(on);
			return { status: 204 };
		}),
	);
	await page.route("**/admin/incident/end-sessions", (route) =>
		guarded(route, "end_sessions", () => {
			stand.ended += 1;
			return { status: 200, json: counts };
		}),
	);
	return stand;
}

/**
 * Make this page's `/auth/me` say what the API says of a student while staff
 * only is on: `staffOnly` follows `stand.staffOnly`, read at each call.
 */
export async function followStaffOnly(
	page: Page,
	stand: IncidentStandIn,
): Promise<void> {
	await page.route("**/auth/me", async (route) => {
		const response = await route.fetch();
		if (!response.ok()) {
			await route.fulfill({ response });
			return;
		}
		const me = (await response.json()) as Record<string, unknown>;
		await route.fulfill({ response, json: { ...me, staffOnly: stand.staffOnly } });
	});
}
