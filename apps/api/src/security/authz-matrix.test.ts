import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createApiKey } from "@portikus/auth";
import {
	CookieJar,
	loginAs,
	type MockOidcProvider,
	startMockOidcProvider,
} from "@portikus/auth/testing";
import type { ApiKeyScope } from "@portikus/contracts";
import { recordNotification } from "@portikus/db";
import {
	createTestDb,
	dbDescribe,
	dbTest,
	hasTestDb,
	insertTestLtiMembership,
	type TestDb,
} from "@portikus/db/testing";
import type { FastifyInstance, LightMyRequestResponse } from "fastify";
import { afterAll, beforeAll, expect, test } from "vitest";
import { operationByKey, type Risk } from "../catalog/index.js";
import { type AccessClass, ROUTE_POLICY, splitKey } from "../route-policy.js";
import { type FakeAgent, startFakeAgent } from "../testing/fake-agent/index.js";
import {
	type FakeBackupKey,
	fakeKey,
	startFakeBackupKey,
} from "../testing/fake-backup-key.js";
import { PAYLOADS, QUERIES } from "../testing/matrix-samples.js";
import {
	buildMatrixWorld,
	buildTestServer,
	MATRIX_MOCK_USERS,
	type MatrixWorld,
	PUBLIC_URL,
} from "../testing/test-support.js";

/**
 * The authorization matrix (SPEC.md sections 5.2,
 * 5.3, 20.2, 24.3, 24.6). Every route the API registers has an access class
 * in route-policy.ts, and every kind of caller gets that class's answer.
 */

const skip = !hasTestDb();
if (skip && process.env.CI) {
	throw new Error("the authorization matrix must run in CI: set TEST_DATABASE_URL");
}

const AGENT_TOKEN = "matrix-agent-token";
const UNSAFE = new Set(["POST", "PUT", "PATCH", "DELETE"]);
const PUBLIC_ORIGIN = new URL(PUBLIC_URL).origin;

/**
 * Allowed-caller checks that fail today, with the issue that tracks each.
 * The refusal checks of these routes still run normally.
 */
const KNOWN_VULN: Record<string, string> = {};

/**
 * Routes whose allowed callers still get this refusal in the matrix world,
 * because the route needs state the world has none of: a recent course
 * session, a pending or existing link, a granted administrator or
 * instructor, or Dex's gRPC API. The gate let them through; the route's own
 * tests cover the success.
 */
const REFUSED_BY_STATE: Record<string, number> = {
	"POST /me/links/start": 400,
	// The built-in AI is off in the matrix world, and it holds no price rows.
	"POST /admin/pricing/refresh": 409,
	"POST /admin/pricing/proposals/:id/decision": 400,
	"POST /admin/pricing/rows": 400,
	"PUT /admin/pricing/rows/:id": 400,
	"DELETE /admin/pricing/rows/:id": 404,
	// The matrix world holds no student provider keys.
	"DELETE /admin/agent-keys/:userId/:provider": 404,
	// The matrix sends no If-Match; a 412 still means the owner passed the gate.
	"PUT /workspaces/:id/projects/:pid/layout": 412,
	// No course launch has left a starter in the matrix world.
	"POST /workspaces/:id/projects/starter": 404,
	"GET /me/links/pending": 404,
	"HEAD /me/links/pending": 404,
	"POST /me/links/passkey/start": 404,
	"POST /me/links/confirm": 404,
	"POST /me/links/:courseUserId/unlink": 404,
	"POST /admin/users/:id/demote": 400,
	"POST /admin/users/:id/remove-instructor": 400,
	"POST /admin/users/:id/links": 400,
	"DELETE /admin/users/:id/links/:courseUserId": 404,
	"POST /admin/dex-users": 404,
	"POST /admin/dex-users/:id/reset-password": 404,
	"POST /admin/dex-users/:id/reset-second-factor": 404,
	"POST /admin/dex-users/:id/remove": 404,
	// The matrix accounts sign in through no single sign-on or LDAP connector.
	"POST /admin/users/:id/remove": 400,
	"POST /admin/dex-users/:id/send-reset-link": 404,
	"PATCH /admin/dex-users/:id": 404,
	// The built-in AI is off in the matrix world.
	"POST /assistant/conversations": 409,
	// The matrix world has no waiting invitation.
	"POST /admin/invitations/:id/revoke": 404,
	"POST /admin/invitations/:id/send": 404,
	// The matrix workspace is neither throttled nor flagged.
	"POST /admin/workspaces/:id/lift-throttle": 409,
	"POST /admin/workspaces/:id/clear-memory-flag": 409,
	// The matrix workspace is not in error.
	"POST /admin/workspaces/:id/reprovision": 409,
	// The matrix world lists no egress entries.
	"PUT /admin/egress/entries/:id": 404,
	"DELETE /admin/egress/entries/:id": 404,
	"PUT /admin/egress/blocked-sites/:id": 404,
	"DELETE /admin/egress/blocked-sites/:id": 404,
	"POST /me/password": 404,
	// The matrix accounts are not Dex local passwords and hold no factor.
	"GET /me/second-factor": 400,
	"HEAD /me/second-factor": 400,
	"POST /me/second-factor/totp/start": 400,
	"POST /me/second-factor/totp": 400,
	"POST /me/second-factor/webauthn/start": 400,
	"POST /me/second-factor/webauthn": 400,
	"POST /me/second-factor/webauthn/verify/start": 400,
	"POST /me/second-factor/recovery-codes": 400,
	"PATCH /me/second-factor/:id": 400,
	"DELETE /me/second-factor/:id": 404,
	// SSO matrix accounts owe no step-up; the body sample is empty.
	"POST /me/step-up": 400,
	"POST /me/step-up/passkey/start": 400,
	// Tests have no journal (test-support.ts points JOURNALCTL_PATH nowhere).
	"GET /admin/logs": 503,
	"HEAD /admin/logs": 503,
	"GET /admin/logs/counts": 503,
	"HEAD /admin/logs/counts": 503,
	// The matrix host never reported, so there is nothing to back up, delete or restore.
	"POST /admin/backups/run": 409,
	"DELETE /admin/backups/sets/:stamp": 400,
	"DELETE /admin/backups/dumps/:file": 400,
	"POST /admin/backups/restores": 404,
	"POST /admin/backups/restores/:id/replace-home": 404,
	"DELETE /admin/backups/snapshots/:volume/:snapshot": 400,
	"DELETE /admin/backups/kept-homes/:volume": 400,
	// Tests set no IMAGE_JOBS_DIR, so the Workspace image section is off.
	"GET /admin/image": 404,
	"HEAD /admin/image": 404,
	"GET /admin/image/diff": 404,
	"HEAD /admin/image/diff": 404,
	"POST /admin/image/jobs": 404,
	"GET /admin/image/jobs/:id": 404,
	"HEAD /admin/image/jobs/:id": 404,
	// Tests set no CERTIFICATE_JOBS_DIR, so the Certificate section is off.
	"GET /admin/certificate": 404,
	"HEAD /admin/certificate": 404,
	"GET /admin/certificate/jobs/:id": 404,
	"HEAD /admin/certificate/jobs/:id": 404,
	"POST /admin/certificate/jobs": 404,
	"POST /admin/certificate/preflight": 404,
	"GET /admin/certificate/root.crt": 404,
	"HEAD /admin/certificate/root.crt": 404,
	// Tests set no SITE_JOBS_DIR, so the Site address section is off.
	"GET /admin/address": 404,
	"HEAD /admin/address": 404,
	"POST /admin/address/plan": 404,
	"POST /admin/address/preflight": 404,
	"POST /admin/address/apply": 404,
	"POST /admin/address/keep": 404,
	"POST /admin/address/rollback": 404,
	// Tests set no ALERTS_JOBS_DIR, so the Notifications section is off.
	"GET /admin/proxy-hosts": 404,
	"HEAD /admin/proxy-hosts": 404,
	"PUT /admin/proxy-hosts": 404,
	"GET /admin/lms": 404,
	"HEAD /admin/lms": 404,
	"PUT /admin/lms": 404,
	"GET /admin/notifications": 404,
	"HEAD /admin/notifications": 404,
	"PUT /admin/notifications": 404,
	// Tests set no REGISTRY_JOBS_DIR, so the Docker section is off.
	"GET /admin/docker": 404,
	"HEAD /admin/docker": 404,
	"PUT /admin/docker/settings": 404,
	"PUT /admin/docker/hub-credential": 404,
	"DELETE /admin/docker/hub-credential": 404,
	"POST /admin/docker/cache/clear": 404,
	"PUT /admin/docker/seed/images": 404,
	"POST /admin/docker/seed/jobs": 404,
	"POST /admin/docker/seed/match": 404,
	"GET /admin/docker/seed/jobs": 404,
	"HEAD /admin/docker/seed/jobs": 404,
	"GET /admin/docker/usage": 404,
	"HEAD /admin/docker/usage": 404,
	// Tests set no SITE_JOBS_DIR, so the Sign-in tab's provider routes are off.
	"GET /admin/signin": 404,
	"HEAD /admin/signin": 404,
	"POST /admin/signin": 404,
	"POST /admin/signin/keep": 404,
	"POST /admin/signin/rollback": 404,
	"POST /admin/signin/test": 404,
	"POST /admin/signin/ldap-carry-over": 404,
	// The sample names a key id that is nobody's; the staff-owned key routes use real keys below.
	"POST /admin/api-keys/:id/expire": 404,
	"POST /admin/api-keys/:id/revoke": 404,
	"GET /me/api-keys/:id/staff-changes": 404,
	"HEAD /me/api-keys/:id/staff-changes": 404,
	// The matrix staff sign in through SSO, which owes no passkey to make a key.
	"POST /me/api-keys/passkey/start": 400,
	// The MCP server serves each request on its own, so it has no stream to resume.
	"GET /mcp": 405,
	// The sample names nobody who teaches A; live-help.test.ts covers a start.
	"POST /workspaces/:id/projects/:pid/live-help": 400,
};

// The smallest PNG: one transparent pixel.
const PIXEL_PNG = Buffer.from(
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==",
	"base64",
);

let testDb: TestDb;
let mock: MockOidcProvider;
let agent: FakeAgent;
/** The root backup key helper of an apt-installed server (ADR 0044). */
let keyHelper: FakeBackupKey;
let keyDir: string;
const MATRIX_KEY = fakeKey("matrix server");
/** A recovery point of A's project, made fresh with each world. */
let pointId: string;
/** A's one kept run of the "lint" check, made fresh with each world. */
let checkRunId: string;
/** A's open live help session with the instructor, made fresh with each world. */
let liveHelpId: string;

/** The people who each own rows of their own in the matrix world. */
type Person = "a" | "b" | "admin" | "instructor";
type Staff = "admin" | "instructor";
/** One row per owner, made fresh with each world, so a 404 means "not yours", never "no such row". */
interface OwnedRows {
	notification: Record<Person, string>;
	conversation: Record<Staff, string>;
	apiKey: Record<Staff, string>;
}
let rows: OwnedRows;

beforeAll(async () => {
	if (skip) return;
	testDb = await createTestDb();
	mock = await startMockOidcProvider({
		users: MATRIX_MOCK_USERS,
	});
	agent = await startFakeAgent(AGENT_TOKEN);
	keyDir = mkdtempSync(join(tmpdir(), "authz-matrix-key-"));
	keyHelper = await startFakeBackupKey(join(keyDir, "helper.sock"), {
		identity: MATRIX_KEY.identity,
		handedOut: null,
	});
});

afterAll(async () => {
	if (skip) return;
	await testDb.close();
	await mock.close();
	await agent.close();
	await keyHelper.close();
	rmSync(keyDir, { recursive: true, force: true });
});

/**
 * An administrator who must change their password, as the local
 * administrator is at first sign-in (SPEC.md section 5.3).
 */
const FLAGGED_MOCK_USER = "gail";

/**
 * An administrator who has not accepted the current acceptable-use
 * statement (SPEC.md section 5.1), so no role check can hide the gate.
 */
const UNACCEPTED_MOCK_USER = "frank";

/** A student whose only course is closed (SPEC.md section 5.2, "The post-course view"). */
const POST_COURSE_MOCK_USER = "rita";

type World = MatrixWorld & {
	flagged: CookieJar;
	unaccepted: CookieJar;
	postCourse: CookieJar;
};

/** Routes a flagged account may still reach: `/auth/*` and the change form. */
function passesGate(key: string): boolean {
	return splitKey(key).url.startsWith("/auth/") || key === "POST /me/password";
}

/** Routes an account that has not accepted may still reach: `/auth/*` and the statement. */
function passesUseGate(key: string): boolean {
	return (
		splitKey(key).url.startsWith("/auth/") ||
		key === "GET /me/acceptable-use" ||
		key === "POST /me/acceptable-use"
	);
}

/** Routes a post-course student may still reach: `/auth/*`, the project list, download and start. */
const POST_COURSE_ROUTES = new Set([
	"POST /workspaces",
	"GET /workspaces/:id",
	"HEAD /workspaces/:id",
	"POST /workspaces/:id/start",
	"GET /workspaces/:id/projects",
	"HEAD /workspaces/:id/projects",
	"GET /workspaces/:id/projects/:pid/download",
	"HEAD /workspaces/:id/projects/:pid/download",
]);

function passesCourseGate(key: string): boolean {
	return splitKey(key).url.startsWith("/auth/") || POST_COURSE_ROUTES.has(key);
}

async function userIdOf(subject: string): Promise<string> {
	return (
		await testDb.db
			.selectFrom("users")
			.select("id")
			.where("oidc_subject", "=", subject)
			.executeTakeFirstOrThrow()
	).id;
}

/** The staff accounts of the matrix world, by the sign-in subject of each. */
const STAFF_SUBJECT: Record<Staff, string> = { admin: "carol", instructor: "ivy" };
const SCOPES: readonly ApiKeyScope[] = ["read", "write", "destructive"];

/** A notification, and for staff a conversation and an API key, belonging to each person. */
async function seedOwnedRows(world: MatrixWorld): Promise<OwnedRows> {
	const owners: Record<Person, string> = {
		a: world.a.userId,
		b: world.b.userId,
		admin: await userIdOf(STAFF_SUBJECT.admin),
		instructor: await userIdOf(STAFF_SUBJECT.instructor),
	};
	const notification = {} as Record<Person, string>;
	for (const person of Object.keys(owners) as Person[]) {
		const made = await recordNotification(testDb.db, owners[person], {
			tone: "neutral",
			title: `Matrix notice of ${person}`,
			body: "Seeded for the ownership checks.",
		});
		notification[person] = made.id;
	}
	const conversation = {} as Record<Staff, string>;
	const apiKey = {} as Record<Staff, string>;
	for (const person of ["admin", "instructor"] as const) {
		conversation[person] = (
			await testDb.db
				.insertInto("assistant_conversations")
				.values({ user_id: owners[person] })
				.returning("id")
				.executeTakeFirstOrThrow()
		).id;
		const made = await createApiKey(testDb.db, owners[person], {
			name: `Owned key of ${person}`,
			scope: "read",
			periodDays: 30,
		});
		if (!made.ok) throw new Error(`no key for ${person}: ${made.reason}`);
		apiKey[person] = made.key.id;
	}
	return { notification, conversation, apiKey };
}

/** A fresh server and world, so one route's writes cannot reach the next. */
async function withWorld(
	run: (app: FastifyInstance, world: World) => Promise<void>,
): Promise<void> {
	await testDb.truncate();
	keyHelper.setState({ identity: MATRIX_KEY.identity, handedOut: null });
	const app = buildTestServer(testDb.db, mock.issuer, {
		AGENT_PORT: agent.port,
		BACKUP_KEY_SOCKET: keyHelper.socketPath,
	});
	await app.ready();
	try {
		const matrix = await buildMatrixWorld(app, testDb.db, AGENT_TOKEN);
		const flagged = new CookieJar();
		await loginAs(app, FLAGGED_MOCK_USER, flagged);
		await testDb.db
			.updateTable("users")
			.set({
				must_change_password: true,
				granted_role: "administrator",
				role: "administrator",
			})
			.where("oidc_subject", "=", FLAGGED_MOCK_USER)
			.execute();
		const unaccepted = new CookieJar();
		await loginAs(app, UNACCEPTED_MOCK_USER, unaccepted);
		await testDb.db
			.updateTable("users")
			.set({
				acceptable_use_version: null,
				granted_role: "administrator",
				role: "administrator",
			})
			.where("oidc_subject", "=", UNACCEPTED_MOCK_USER)
			.execute();
		// Only an invitation admits a first sign-in (SPEC.md section 24.13).
		await testDb.db
			.insertInto("account_invitations")
			.values({ email: "rita@example.edu", display_name: "rita", role: "student" })
			.execute();
		const postCourse = new CookieJar();
		await loginAs(app, POST_COURSE_MOCK_USER, postCourse);
		const closedCourse = await insertTestLtiMembership(
			testDb.db,
			await userIdOf(POST_COURSE_MOCK_USER),
			{ contextId: "closed-course" },
		);
		await testDb.db
			.updateTable("lti_contexts")
			.set({ closed_at: new Date().toISOString() })
			.where("id", "=", closedCourse)
			.execute();
		const world: World = { ...matrix, flagged, unaccepted, postCourse };
		pointId = crypto.randomUUID();
		await testDb.db
			.insertInto("recovery_points")
			.values({
				id: pointId,
				project_id: world.a.projectId,
				workspace_id: world.a.workspaceId,
				reason: "manual",
				created_by: `user:${world.a.userId}`,
				size_bytes: 1,
				sha256: "0".repeat(64),
				fingerprint: "f",
				// Old enough that "Create recovery point now" is not cooling down.
				created_at: new Date(Date.now() - 3_600_000).toISOString(),
				expires_at: new Date(Date.now() + 86_400_000).toISOString(),
			})
			.execute();
		checkRunId = crypto.randomUUID();
		await testDb.db
			.insertInto("check_runs")
			.values({
				id: checkRunId,
				project_id: world.a.projectId,
				check_id: "lint",
				agent_run_id: "matrix-1",
				state: "passed",
				started_at: new Date(Date.now() - 2000).toISOString(),
				ended_at: new Date(Date.now() - 1000).toISOString(),
				exit_code: 0,
			})
			.execute();
		// A has shared the project, so every owner route below is shown to
		// refuse the instructor even while a share is open (ADR 0057).
		await testDb.db
			.insertInto("project_shares")
			.values({
				project_id: world.a.projectId,
				course_id: world.courseId,
				ends_at: new Date(Date.now() + 3_600_000).toISOString(),
			})
			.execute();
		// A has live help open with the instructor too, so the owner routes
		// still refuse that instructor (ADR 0063).
		const helper = await testDb.db
			.selectFrom("users")
			.select("id")
			.where("oidc_subject", "=", "ivy")
			.executeTakeFirstOrThrow();
		liveHelpId = (
			await testDb.db
				.insertInto("live_help_sessions")
				.values({
					workspace_id: world.a.workspaceId,
					project_id: world.a.projectId,
					helper_user_id: helper.id,
					course_id: world.courseId,
					ends_at: new Date(Date.now() + 3_600_000).toISOString(),
				})
				.returning("id")
				.executeTakeFirstOrThrow()
		).id;
		rows = await seedOwnedRows(world);
		await run(app, world);
	} finally {
		await app.close();
	}
}

/** Agent calls, leaving out the listening registry's own background socket. */
function agentCalls(): string[] {
	return agent.requests
		.filter((one) => !one.url.startsWith("/listening/events"))
		.map((one) => `${one.method} ${one.url}`);
}

/**
 * Routes whose `:id` names a row that belongs to one person (SPEC.md sections
 * 20.4, 24.1 and 24.13). Anyone else's request for that row is a 404, and the
 * row stays as it was. `success` is what the owner gets.
 */
interface OwnedRoute {
	owners: readonly Person[];
	table: "notifications" | "assistant_conversations" | "api_keys";
	rowOf: (rows: OwnedRows, who: Person) => string;
	success: number;
	/** The row is gone after the owner's request; otherwise it changed. */
	removes: boolean;
}

const OWNED_ROUTES: Record<string, OwnedRoute> = {
	"PATCH /me/notifications/:id": {
		owners: ["a", "b", "admin", "instructor"],
		table: "notifications",
		rowOf: (all, who) => all.notification[who],
		success: 200,
		removes: false,
	},
	"DELETE /assistant/conversations/:id": {
		owners: ["admin", "instructor"],
		table: "assistant_conversations",
		rowOf: (all, who) => all.conversation[who as Staff],
		success: 204,
		removes: true,
	},
	"POST /me/api-keys/:id/renew": keyRoute(200),
	"POST /me/api-keys/:id/rotate": keyRoute(200),
	"POST /me/api-keys/:id/revoke": keyRoute(200),
};

function keyRoute(success: number): OwnedRoute {
	return {
		owners: ["admin", "instructor"],
		table: "api_keys",
		rowOf: (all, who) => all.apiKey[who as Staff],
		success,
		removes: false,
	};
}

/** The owned route a URL pattern belongs to, with the owner the sample names. */
function ownedRowOf(pattern: string): { id: string } | undefined {
	const key = Object.keys(OWNED_ROUTES).find((one) => splitKey(one).url === pattern);
	if (!key) return undefined;
	const route = OWNED_ROUTES[key] as OwnedRoute;
	return { id: route.rowOf(rows, route.owners[0] as Person) };
}

interface Sample {
	url: string;
	payload?: string | Buffer | object;
	headers: Record<string, string>;
}

/**
 * A request the owner could reasonably send on this route, aimed at the ids
 * given. Every caller sends the same one, so only who sent it differs.
 */
function sampleFor(
	key: string,
	world: MatrixWorld,
	ids: { workspaceId: string; projectId: string; terminalId: string },
): Sample {
	const { url: pattern } = splitKey(key);
	let url = pattern
		// A process id is a number inside the workspace, not a project.
		.replace("/processes/:pid/", "/processes/7/")
		.replace(":pid", ids.projectId)
		.replace(":projectId", ids.projectId)
		.replace(":tid", ids.terminalId)
		.replace(":checkId", "lint")
		.replace(":courseId", world.courseId)
		.replace(":courseUserId", world.a.userId)
		.replace(":userId", world.a.userId)
		.replace(":provider", "openai")
		.replace(":rpid", pointId)
		.replace(":runId", checkRunId)
		.replace(":sid", liveHelpId)
		.replace(":port", "5173")
		.replace("*", "index.html");
	const row = ownedRowOf(pattern);
	url =
		pattern.startsWith("/admin/users/:id") || pattern.startsWith("/admin/dex-users/:id")
			? url.replace(":id", world.a.userId)
			: url.replace(":id", row?.id ?? ids.workspaceId);

	const sample: Sample = { url: `${url}${QUERIES[pattern] ?? ""}`, headers: {} };
	if (pattern.startsWith("/__portikus/") || pattern === "/preview/authorize") {
		// Aim at A's real preview host, so only a session could open it.
		sample.headers.host = `${world.a.label}-5173.preview.localhost`;
	}
	if (pattern === "/mcp") {
		sample.headers.accept = "application/json, text/event-stream";
	}
	if (key === "PUT /workspaces/:id/projects/:pid/file") {
		sample.payload = "hello";
		sample.headers["content-type"] = "text/plain";
	} else if (key === "PUT /me/picture") {
		sample.payload = PIXEL_PNG;
		sample.headers["content-type"] = "image/png";
	} else if (key === "DELETE /workspaces/:id/projects/:pid") {
		sample.payload = { slug: world.a.projectSlug };
	} else if (PAYLOADS[key]) {
		sample.payload = PAYLOADS[key];
	}
	return sample;
}

interface Actor {
	name: string;
	headers: Record<string, string>;
}

function actorsOf(world: World) {
	return {
		anonymous: { name: "anonymous", headers: {} },
		a: { name: "student A", headers: { cookie: world.a.jar.cookieHeader() } },
		b: { name: "student B", headers: { cookie: world.b.jar.cookieHeader() } },
		admin: { name: "administrator", headers: { cookie: world.admin.cookieHeader() } },
		instructor: {
			name: "instructor",
			headers: { cookie: world.instructor.cookieHeader() },
		},
		disabled: {
			name: "disabled user",
			headers: { cookie: world.disabled.cookieHeader() },
		},
		flagged: {
			name: "administrator who must change their password",
			headers: { cookie: world.flagged.cookieHeader() },
		},
		unaccepted: {
			name: "administrator who has not accepted the acceptable-use statement",
			headers: { cookie: world.unaccepted.cookieHeader() },
		},
		postCourse: {
			name: "student whose only course is closed",
			headers: { cookie: world.postCourse.cookieHeader() },
		},
		bearer: {
			name: "A's agent token, no cookie",
			headers: { authorization: `Bearer ${world.a.agentToken}` },
		},
	} satisfies Record<string, Actor>;
}

/** A fresh API key for a matrix staff member, by sign-in subject. */
async function keyOf(subject: string, scope: ApiKeyScope): Promise<string> {
	const owner = await testDb.db
		.selectFrom("users")
		.select("id")
		.where("oidc_subject", "=", subject)
		.executeTakeFirstOrThrow();
	const made = await createApiKey(testDb.db, owner.id, {
		name: "Matrix key",
		scope,
		periodDays: 30,
	});
	if (!made.ok) throw new Error(`no key for ${subject}: ${made.reason}`);
	return made.secret;
}

interface StaffKey {
	holder: Staff;
	scope: ApiKeyScope;
	secret: string;
	label: string;
}

/** A valid key of every scope for the administrator and for the instructor. */
async function staffKeys(): Promise<StaffKey[]> {
	const keys: StaffKey[] = [];
	for (const holder of ["admin", "instructor"] as const) {
		for (const scope of SCOPES) {
			keys.push({
				holder,
				scope,
				secret: await keyOf(STAFF_SUBJECT[holder], scope),
				label: `the ${holder}'s ${scope} key`,
			});
		}
	}
	return keys;
}

/**
 * A state-changing request carries a matching Origin, so the only thing
 * that can refuse it is who sent it.
 */
function withOrigin(key: string, actor: Actor): Actor {
	if (!UNSAFE.has(splitKey(key).method)) return actor;
	return { ...actor, headers: { ...actor.headers, origin: PUBLIC_ORIGIN } };
}

async function send(
	app: FastifyInstance,
	key: string,
	sample: Sample,
	headers: Record<string, string>,
): Promise<{ res: LightMyRequestResponse; calls: string[] }> {
	const before = agentCalls().length;
	const res = await app.inject({
		method: splitKey(key).method as "GET",
		url: sample.url,
		headers: { ...sample.headers, ...headers },
		...(sample.payload === undefined ? {} : { payload: sample.payload }),
	});
	return { res, calls: agentCalls().slice(before) };
}

/** Make A's workspace listen on 5173 and wait until the API has heard. */
const ADMIN_STOP_KEY = "POST /admin/workspaces/:id/processes/:pid/stop";

/**
 * Answer every pending administrator stop "exited", as the worker would
 * after the host saw the process end, until the returned function is called.
 */
function standInStopWorker(): () => void {
	const timer = setInterval(() => {
		void testDb.db
			.updateTable("workspace_process_stops")
			.set({ outcome: "exited", done_at: new Date() })
			.where("done_at", "is", null)
			.execute()
			.catch(() => undefined);
	}, 50);
	timer.unref();
	return () => clearInterval(timer);
}

async function seedListener(app: FastifyInstance, world: MatrixWorld): Promise<void> {
	const key = world.a.agentToken.slice(AGENT_TOKEN.length + 1);
	const seeded = await fetch(`http://127.0.0.1:${agent.port}/__test/listening`, {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ key, services: [{ port: 5173 }] }),
	});
	expect(seeded.status).toBe(204);
	await expect
		.poll(async () => {
			const res = await app.inject({
				method: "GET",
				url: `/workspaces/${world.a.workspaceId}/listening`,
				headers: { cookie: world.a.jar.cookieHeader() },
			});
			return res.body.includes("5173");
		})
		.toBe(true);
}

/** Nothing about student A may appear in an answer to anyone else. */
function expectNoTraceOfA(world: MatrixWorld, body: string, who: string): void {
	for (const secret of [
		world.a.email,
		world.a.projectName,
		world.a.projectSlug,
		world.a.terminalName,
		world.a.label,
	]) {
		expect(body, `${who}'s answer names ${secret}`).not.toContain(secret);
	}
}

async function expectRefused(
	app: FastifyInstance,
	world: MatrixWorld,
	key: string,
	sample: Sample,
	actor: Actor,
	status: number,
): Promise<void> {
	const { res, calls } = await send(app, key, sample, actor.headers);
	expect(res.statusCode, `${key} for ${actor.name}`).toBe(status);
	expect(calls, `${key} for ${actor.name} reached the agent`).toEqual([]);
	expectNoTraceOfA(world, res.body, actor.name);
}

/** A request sent with a key must be answered `status`, never reach the agent, and name nothing of A. */
async function expectKeyAnswer(
	app: FastifyInstance,
	world: MatrixWorld,
	key: string,
	sample: Sample,
	headers: Record<string, string>,
	who: string,
	expected: { status: number; code?: string },
): Promise<void> {
	const { res, calls } = await send(app, key, sample, headers);
	const why = `${key} for ${who} answered ${res.statusCode} ${res.body.slice(0, 120)}`;
	expect(res.statusCode, why).toBe(expected.status);
	// A HEAD answer has no body to read a code from.
	if (expected.code !== undefined && splitKey(key).method !== "HEAD") {
		expect(res.json().code, why).toBe(expected.code);
	}
	expect(calls, `${why}, and reached the agent`).toEqual([]);
	expectNoTraceOfA(world, res.body, who);
}

/**
 * Allowed means the route did its work: a success, or an answer that came
 * back from the agent after the gate let the caller through.
 */
async function expectAllowed(
	app: FastifyInstance,
	key: string,
	sample: Sample,
	actor: Actor,
): Promise<LightMyRequestResponse> {
	const { res, calls } = await send(app, key, sample, actor.headers);
	const why = `${key} for ${actor.name} answered ${res.statusCode} ${res.body.slice(0, 200)}`;
	expect([401, 403], why).not.toContain(res.statusCode);
	if (REFUSED_BY_STATE[key] !== undefined) {
		expect(res.statusCode, why).toBe(REFUSED_BY_STATE[key]);
		return res;
	}
	expect(res.statusCode < 400 || calls.length > 0, why).toBe(true);
	return res;
}

/**
 * Every "METHOD url" in Fastify's printed route tree. Each line is one piece
 * of the path, indented four columns per level; the pieces join with nothing
 * between them, and a line that ends a route lists its methods.
 */
function printedRoutes(app: FastifyInstance): string[] {
	const keys: string[] = [];
	const parents: string[] = [];
	for (const line of app.printRoutes().split("\n")) {
		const match = /^(.*?)[├└]── (.*?)(?: \((.*)\))?$/.exec(line);
		if (!match) continue;
		const depth = (match[1] ?? "").length / 4;
		parents.length = depth;
		const url = parents.join("") + (match[2] ?? "");
		parents.push(match[2] ?? "");
		for (const method of match[3]?.split(", ") ?? []) keys.push(`${method} ${url}`);
	}
	return keys;
}

// --- Every route is classified, every class names a route ----

dbTest("every registered route has an access class, and back", async () => {
	const app = buildTestServer(testDb.db, mock.issuer, {
		AGENT_PORT: agent.port,
		BACKUP_KEY_SOCKET: keyHelper.socketPath,
	});
	const seen = new Map<string, boolean>();
	app.addHook("onRoute", (route) => {
		const methods = Array.isArray(route.method) ? route.method : [route.method];
		for (const method of methods) {
			seen.set(`${method} ${route.url}`, route.websocket === true);
		}
	});
	await app.ready();
	try {
		// The hook only sees routes registered after it was added. The printed
		// route tree lists every route, so one registered on the root instance
		// before the hook shows up here as unseen. Comparing both ways also
		// checks that the tree was read correctly.
		expect(
			printedRoutes(app).sort(),
			"routes registered outside the routes plugin in server.ts",
		).toEqual([...seen.keys()].sort());

		const unclassified = [...seen.keys()].filter((key) => !(key in ROUTE_POLICY));
		expect(unclassified, "routes with no class in route-policy.ts").toEqual([]);

		const gone = Object.keys(ROUTE_POLICY).filter((key) => {
			const { method, url } = splitKey(key);
			return !app.hasRoute({ method: method as "GET", url });
		});
		expect(gone, "route-policy.ts entries for routes that no longer exist").toEqual([]);

		const wrongSocketFlag = [...seen]
			.filter(
				([key, websocket]) => (ROUTE_POLICY[key]?.websocket ?? false) !== websocket,
			)
			.map(([key]) => key);
		expect(wrongSocketFlag, "routes whose websocket flag is wrong").toEqual([]);
	} finally {
		await app.close();
	}
});

// --- A valid staff API key never reaches a browser-only route ---------------

/** Routes any valid key may reach whatever its scope: the MCP server and the OpenAPI document. */
const KEY_DOORS = new Set([
	"GET /mcp",
	"POST /mcp",
	"GET /openapi.json",
	"HEAD /openapi.json",
]);

/** Caddy's loopback questions, answered before sign-in, so a key gets the anonymous answer (SPEC.md section 24.8). */
const ANSWERED_BEFORE_SIGN_IN = new Set([
	"GET /edge/signin-throttle",
	"HEAD /edge/signin-throttle",
	"GET /edge/certificate-ask",
	"HEAD /edge/certificate-ask",
	"GET /.well-known/portikus-preflight/:nonce",
	"HEAD /.well-known/portikus-preflight/:nonce",
]);

/** What each key scope may run (SPEC.md section 24.13): a scope covers its own risk and the ones below. */
const RISKS_OF_SCOPE: Record<ApiKeyScope, readonly Risk[]> = {
	read: ["read"],
	write: ["read", "change"],
	destructive: ["read", "change", "destructive"],
};

type KeyUse = "skip" | "door" | "browser-only" | "exposed";

function keyUseOf(key: string): KeyUse {
	if (ANSWERED_BEFORE_SIGN_IN.has(key)) return "skip";
	if (KEY_DOORS.has(key)) return "door";
	return operationByKey(key) === undefined ? "browser-only" : "exposed";
}

/** What a valid key gets on an exposed route, or null when the route's own answer is free. */
function exposedKeyAnswer(
	key: string,
	holder: Staff,
	scope: ApiKeyScope,
): { status: number; code?: string } | null {
	const operation = operationByKey(key);
	if (!operation) throw new Error(`${key} is not exposed`);
	if (!RISKS_OF_SCOPE[scope].includes(operation.risk)) {
		return { status: 403, code: "SCOPE_REQUIRED" };
	}
	const access = ROUTE_POLICY[key]?.access;
	// A key acts as its holder and no more: the holder's own role and ownership still apply.
	if (access === "admin" && holder === "instructor") {
		return { status: 403, code: "FORBIDDEN" };
	}
	if (access === "owner") return { status: 404 };
	return null;
}

test("every route is sorted for the valid-key checks", () => {
	const uses = new Map<KeyUse, number>();
	for (const key of httpKeys)
		uses.set(keyUseOf(key), (uses.get(keyUseOf(key)) ?? 0) + 1);
	expect(uses.get("skip")).toBe(6);
	expect(uses.get("door")).toBe(4);
	expect(uses.get("browser-only")).toBeGreaterThan(150);
	expect(uses.get("exposed")).toBeGreaterThan(50);
});

/**
 * Every kind of valid staff key against one route: browser-only routes
 * refuse it alone and with a valid cookie; exposed routes apply the
 * holder's role and the key's scope.
 */
async function expectKeysAnswered(
	app: FastifyInstance,
	world: World,
	key: string,
	own: Sample,
): Promise<void> {
	const use = keyUseOf(key);
	if (use === "skip" || use === "door") return;
	const keys = await staffKeys();
	const actors = actorsOf(world);
	const cookies = [actors.a, actors.b, actors.admin, actors.instructor];

	if (use === "browser-only") {
		const refused = { status: 403, code: "NOT_AVAILABLE_TO_API_KEYS" };
		for (const one of keys) {
			const headers = { authorization: `Bearer ${one.secret}` };
			await expectKeyAnswer(app, world, key, own, headers, one.label, refused);
		}
		// The key wins over a cookie that would have been let in: the cookie is ignored.
		for (const one of keys.filter((k) => k.scope === "destructive")) {
			for (const cookie of cookies) {
				const sent = withOrigin(key, cookie);
				const headers = { ...sent.headers, authorization: `Bearer ${one.secret}` };
				await expectKeyAnswer(
					app,
					world,
					key,
					own,
					headers,
					`${one.label} with ${cookie.name}'s cookie`,
					refused,
				);
			}
		}
		return;
	}

	for (const one of keys) {
		const expected = exposedKeyAnswer(key, one.holder, one.scope);
		if (!expected) continue;
		const headers = { authorization: `Bearer ${one.secret}` };
		await expectKeyAnswer(app, world, key, own, headers, one.label, expected);
		if (expected.code === "SCOPE_REQUIRED") {
			// A cookie that would be let in is no way round the key's scope.
			const sent = withOrigin(key, actors.admin);
			await expectKeyAnswer(
				app,
				world,
				key,
				own,
				{ ...sent.headers, authorization: `Bearer ${one.secret}` },
				`${one.label} with the administrator's cookie`,
				expected,
			);
		}
	}
}

// --- Every caller gets its class's answer --------------

const httpKeys = Object.keys(ROUTE_POLICY).filter((key) => {
	// A socket's upgrade is probed in ws-authz-matrix.test.ts.
	return !(ROUTE_POLICY[key]?.websocket && key.startsWith("GET "));
});

const signedInOnly: AccessClass[] = [
	"api-key",
	"self",
	"staff",
	"owner",
	"owner-or-admin",
	"admin",
	"course-instructor",
];

/** The LMS posts these cross-site; the token, state and nonce guard them. */
const CSRF_EXEMPT = new Set(["POST /lti/login", "POST /lti/launch"]);

dbDescribe("refused callers get the class's refusal", () => {
	for (const key of httpKeys) {
		const access = ROUTE_POLICY[key]?.access as AccessClass;

		test(`${key} (${access})`, () =>
			withWorld(async (app, world) => {
				const actors = actorsOf(world);
				const own = sampleFor(key, world, world.a);

				if (UNSAFE.has(splitKey(key).method) && !CSRF_EXEMPT.has(key)) {
					const cookie = world.a.jar.cookieHeader();
					const preview = `https://${world.a.label}-5173.preview.localhost`;
					const noOrigin = { name: "A with no Origin", headers: { cookie } };
					const fromPreview = {
						name: "A from a preview Origin",
						headers: { cookie, origin: preview },
					};
					// The MCP door answers every keyless refusal with 401 (SPEC.md section 24.8).
					const refusal = access === "api-key" ? 401 : 403;
					await expectRefused(app, world, key, own, noOrigin, refusal);
					await expectRefused(app, world, key, own, fromPreview, refusal);
				}

				if (signedInOnly.includes(access)) {
					for (const actor of [actors.anonymous, actors.disabled, actors.bearer]) {
						await expectRefused(app, world, key, own, withOrigin(key, actor), 401);
					}
				}

				const a = withOrigin(key, actors.a);
				const b = withOrigin(key, actors.b);
				const admin = withOrigin(key, actors.admin);
				const instructor = withOrigin(key, actors.instructor);
				const flagged = withOrigin(key, actors.flagged);
				const unaccepted = withOrigin(key, actors.unaccepted);
				const postCourse = withOrigin(key, actors.postCourse);

				if (access === "api-key") {
					// No browser session gets in, whatever it may otherwise reach.
					for (const actor of [
						a,
						b,
						admin,
						instructor,
						flagged,
						unaccepted,
						postCourse,
					]) {
						await expectRefused(app, world, key, own, actor, 401);
					}
				}

				if (signedInOnly.includes(access) && access !== "api-key" && !passesGate(key)) {
					await expectRefused(app, world, key, own, flagged, 403);
					if (!key.startsWith("HEAD ")) {
						const { res } = await send(app, key, own, flagged.headers);
						expect(res.json().code, `${key} for the flagged account`).toBe(
							"PASSWORD_CHANGE_REQUIRED",
						);
					}
				}

				if (
					signedInOnly.includes(access) &&
					access !== "api-key" &&
					!passesUseGate(key)
				) {
					await expectRefused(app, world, key, own, unaccepted, 403);
					if (!key.startsWith("HEAD ")) {
						const { res } = await send(app, key, own, unaccepted.headers);
						expect(res.json().code, `${key} for the unaccepted account`).toBe(
							"ACCEPTABLE_USE_REQUIRED",
						);
					}
				}

				if (
					signedInOnly.includes(access) &&
					access !== "api-key" &&
					!passesCourseGate(key)
				) {
					await expectRefused(app, world, key, own, postCourse, 403);
					if (!key.startsWith("HEAD ")) {
						const { res } = await send(app, key, own, postCourse.headers);
						expect(res.json().code, `${key} for the post-course student`).toBe(
							"COURSE_CLOSED",
						);
					}
				} else if (signedInOnly.includes(access) && access !== "api-key") {
					// Through the gate; A's rows are still not theirs.
					const { res } = await send(app, key, own, postCourse.headers);
					expect(res.statusCode, `${key} for the post-course student`).not.toBe(403);
				}

				if (access === "owner" || access === "owner-or-admin") {
					await expectRefused(app, world, key, own, b, 404);
					// Teaching A's course gives no way into A's workspace.
					await expectRefused(app, world, key, own, instructor, 404);
				}
				if (access === "owner") {
					await expectRefused(app, world, key, own, admin, 404);
				}
				if (access === "staff") {
					await expectRefused(app, world, key, own, a, 403);
					await expectRefused(app, world, key, own, b, 403);
				}
				if (access === "admin") {
					await expectRefused(app, world, key, own, a, 403);
					await expectRefused(app, world, key, own, b, 403);
					await expectRefused(app, world, key, own, instructor, 403);
				}
				if (access === "course-instructor" && key.includes(":courseId")) {
					// A is a student of the course; nobody but its instructor sees it.
					for (const actor of [a, b, admin]) {
						const { res } = await send(app, key, own, actor.headers);
						expect(res.statusCode, `${key} for ${actor.name}`).toBe(404);
					}
				}
				if (access === "course-instructor" && !key.includes(":courseId")) {
					for (const actor of [a, b, admin]) {
						const { res } = await send(app, key, own, actor.headers);
						expect(res.statusCode, `${key} for ${actor.name}`).toBe(200);
						if (key.startsWith("GET ")) expect(res.json()).toEqual([]);
					}
				}
				if (access === "public" || access === "preview-edge") {
					// Nobody gets more than a stranger's GET gets. A HEAD twin
					// outside the sign-in exemption may be refused outright.
					const getKey = key.replace(/^HEAD /, "GET ");
					const anonymous = withOrigin(getKey, actors.anonymous);
					const stranger = await send(app, getKey, own, anonymous.headers);
					if (access === "public") {
						expect([401, 403]).not.toContain(stranger.res.statusCode);
					}
					for (const actor of Object.values(actors)) {
						const headers = withOrigin(key, actor).headers;
						const { res, calls } = await send(app, key, own, headers);
						// The gate may refuse a flagged account outright, which is no more.
						const gated =
							actor === actors.flagged ||
							actor === actors.unaccepted ||
							actor === actors.postCourse;
						const refusals = gated ? [401, 403] : [401];
						expect(
							[stranger.res.statusCode, ...refusals],
							`${key} for ${actor.name} answered ${res.statusCode}`,
						).toContain(res.statusCode);
						expect(calls).toEqual([]);
					}
				}

				await expectKeysAnswered(app, world, key, own);
			}));
	}
});

// The routes on a person's own rows have their own test below, with real rows.
const allowedKeys = httpKeys.filter((key) => {
	const access = ROUTE_POLICY[key]?.access;
	return access !== "public" && access !== "preview-edge" && !(key in OWNED_ROUTES);
});

dbDescribe("allowed callers get through", () => {
	for (const key of allowedKeys) {
		const access = ROUTE_POLICY[key]?.access as AccessClass;
		const known = KNOWN_VULN[key];
		const run = known ? test.fails : test;

		// One world per allowed caller, so one caller's change (a pending
		// maintenance operation, say) cannot refuse the next.
		const callers = access === "owner-or-admin" ? ["admin", "a"] : ["one"];
		run(known ? `${known} (${key})` : `${key} (${access})`, async () => {
			for (const caller of callers)
				await withWorld(async (app, world) => {
					const actors = actorsOf(world);
					const own = sampleFor(key, world, world.a);
					const a = withOrigin(key, actors.a);
					const b = withOrigin(key, actors.b);
					const admin = withOrigin(key, actors.admin);
					const instructor = withOrigin(key, actors.instructor);

					if (key.includes("/me/picture") && !key.startsWith("PUT ")) {
						// Give every caller a picture of their own to read or remove.
						const put = sampleFor("PUT /me/picture", world, world.a);
						for (const actor of [a, b, admin, instructor]) {
							await send(
								app,
								"PUT /me/picture",
								put,
								withOrigin("PUT x", actor).headers,
							);
						}
					}

					if (key.includes("/listening/")) await seedListener(app, world);
					// The worker does not run here; answer an admin stop as it would (ADR 0087).
					const stopWorker =
						key === ADMIN_STOP_KEY ? standInStopWorker() : () => undefined;

					switch (access) {
						case "self": {
							// Each caller acts on its own account and sees nothing of A.
							const forB = await expectAllowed(app, key, own, b);
							expectNoTraceOfA(world, forB.body, "student B");
							const forAdmin = await expectAllowed(app, key, own, admin);
							expectNoTraceOfA(world, forAdmin.body, "administrator");
							const forInstructor = await expectAllowed(app, key, own, instructor);
							expectNoTraceOfA(world, forInstructor.body, "instructor");
							await expectAllowed(app, key, own, a);
							break;
						}
						case "staff": {
							const forAdmin = await expectAllowed(app, key, own, admin);
							expectNoTraceOfA(world, forAdmin.body, "administrator");
							const forInstructor = await expectAllowed(app, key, own, instructor);
							expectNoTraceOfA(world, forInstructor.body, "instructor");
							break;
						}
						case "owner":
							await expectAllowed(app, key, own, a);
							break;
						case "owner-or-admin":
							await expectAllowed(app, key, own, caller === "admin" ? admin : a);
							break;
						case "admin":
							await expectAllowed(app, key, own, admin);
							break;
						case "course-instructor":
							await expectAllowed(app, key, own, instructor);
							break;
						case "api-key": {
							// Both kinds of key holder get in, whatever the key's scope, and a
							// cookie sent along changes nothing.
							for (const one of await staffKeys()) {
								const headers = { authorization: `Bearer ${one.secret}` };
								await expectAllowed(app, key, own, { name: one.label, headers });
								await expectAllowed(app, key, own, {
									name: `${one.label} with a student's cookie`,
									headers: { ...headers, cookie: world.a.jar.cookieHeader() },
								});
							}
							break;
						}
					}
					stopWorker();
				});
		});
	}
});

// --- Students hold no API keys ------------------------------------

const ownKeyRoutes = Object.keys(ROUTE_POLICY).filter((key) =>
	splitKey(key).url.startsWith("/me/api-keys"),
);

test("the key routes are all on the staff class", () => {
	expect(ownKeyRoutes.length).toBeGreaterThanOrEqual(7);
	for (const key of ownKeyRoutes) expect(ROUTE_POLICY[key]?.access, key).toBe("staff");
});

dbTest("a student session gets 403 on every /me/api-keys route", () =>
	withWorld(async (app, world) => {
		const a = actorsOf(world).a;
		for (const key of ownKeyRoutes) {
			const own = sampleFor(key, world, world.a);
			const { res } = await send(app, key, own, withOrigin(key, a).headers);
			expect(res.statusCode, key).toBe(403);
		}
		const keys = await testDb.db
			.selectFrom("api_keys")
			.select("id")
			.where("user_id", "in", [world.a.userId, world.b.userId])
			.execute();
		expect(keys).toEqual([]);
	}),
);

// --- A row that belongs to someone else is a 404 -----------------

/** The whole row as the database holds it, or undefined when it is gone. */
async function snapshot(table: OwnedRoute["table"], id: string): Promise<unknown> {
	return testDb.db
		.selectFrom(table)
		.selectAll()
		.where("id", "=", id)
		.executeTakeFirst();
}

test("every route whose :id names a person's own row is in the table below", () => {
	// The ids of these routes stood in as a workspace id before real rows were seeded.
	for (const key of Object.keys(OWNED_ROUTES)) {
		expect(ROUTE_POLICY[key], key).toBeDefined();
	}
	expect(Object.keys(OWNED_ROUTES).sort()).toEqual([
		"DELETE /assistant/conversations/:id",
		"PATCH /me/notifications/:id",
		"POST /me/api-keys/:id/renew",
		"POST /me/api-keys/:id/revoke",
		"POST /me/api-keys/:id/rotate",
	]);
});

dbDescribe("someone else's real row is a 404 and stays as it was", () => {
	for (const [key, route] of Object.entries(OWNED_ROUTES)) {
		test(key, () =>
			withWorld(async (app, world) => {
				const actors = actorsOf(world);
				const pattern = splitKey(key).url;
				const first = sampleFor(key, world, world.a);
				const defaultId = ownedRowOf(pattern)?.id as string;
				for (const owner of route.owners) {
					const id = route.rowOf(rows, owner);
					const sample = { ...first, url: first.url.replace(defaultId, id) };
					const before = await snapshot(route.table, id);
					expect(before, `${owner}'s row is real`).toBeDefined();

					for (const other of route.owners.filter((one) => one !== owner)) {
						const refused = withOrigin(key, actors[other]);
						const { res, calls } = await send(app, key, sample, refused.headers);
						expect(res.statusCode, `${key}: ${other} on ${owner}'s row`).toBe(404);
						expect(calls).toEqual([]);
					}
					expect(
						await snapshot(route.table, id),
						"a refused request left a mark",
					).toEqual(before);

					const mine = withOrigin(key, actors[owner]);
					const { res } = await send(app, key, sample, mine.headers);
					expect(res.statusCode, `${key}: ${owner} on their own row`).toBe(
						route.success,
					);
					const after = await snapshot(route.table, id);
					if (route.removes) expect(after, "the row is gone").toBeUndefined();
					else expect(after, "the owner's request changed the row").not.toEqual(before);
				}
			}),
		);
	}
});

// --- A key is the only door a key opens -----------------------

dbTest(
	"every assistant route refuses a valid staff key, even with its owner's cookie",
	() =>
		withWorld(async (app, world) => {
			const assistantKeys = Object.keys(ROUTE_POLICY).filter(
				(key) =>
					splitKey(key).url.startsWith("/assistant/") &&
					!(ROUTE_POLICY[key]?.websocket && key.startsWith("GET ")),
			);
			// The socket's upgrade is refused in ws-authz-matrix.test.ts.
			expect(assistantKeys.sort()).toEqual([
				"DELETE /assistant/conversations/:id",
				"GET /assistant/conversations",
				"GET /assistant/status",
				"HEAD /assistant/conversations",
				"HEAD /assistant/status",
				"POST /assistant/conversations",
			]);
			const actors = actorsOf(world);
			const refused = { status: 403, code: "NOT_AVAILABLE_TO_API_KEYS" };
			const cookieOf: Record<Staff, Actor> = {
				admin: actors.admin,
				instructor: actors.instructor,
			};
			for (const key of assistantKeys) {
				for (const one of await staffKeys()) {
					// The holder's own conversation: the strongest case for a request that must fail.
					const sample = sampleFor(key, world, world.a);
					sample.url = sample.url.replace(
						rows.conversation.admin,
						rows.conversation[one.holder],
					);
					const own = withOrigin(key, cookieOf[one.holder]);
					for (const headers of [
						{ authorization: `Bearer ${one.secret}` },
						{ ...own.headers, authorization: `Bearer ${one.secret}` },
					]) {
						await expectKeyAnswer(app, world, key, sample, headers, one.label, refused);
					}
				}
			}
			for (const holder of ["admin", "instructor"] as const) {
				expect(
					await snapshot("assistant_conversations", rows.conversation[holder]),
					"a refused key deleted the holder's conversation",
				).toBeDefined();
			}
			const all = await testDb.db
				.selectFrom("assistant_conversations")
				.select("id")
				.execute();
			expect(all, "a refused key made a conversation").toHaveLength(2);
		}),
);

// An unknown or revoked key is a 401; the administrator's valid cookie is not a fallback.
dbTest("a key that is no good is never rescued by a valid cookie", () =>
	withWorld(async (app, world) => {
		const actors = actorsOf(world);
		const [good] = await staffKeys();
		if (!good) throw new Error("no key");
		// The administrator's keys are all revoked, the owned one included.
		await testDb.db
			.updateTable("api_keys")
			.set({ revoked_at: new Date().toISOString() })
			.where("user_id", "=", await userIdOf(STAFF_SUBJECT.admin))
			.execute();
		const key = "GET /me/settings";
		const sample = sampleFor(key, world, world.a);
		for (const bearer of [`portikus_${"x".repeat(40)}`, good.secret]) {
			const { res } = await send(app, key, sample, {
				...actors.admin.headers,
				authorization: `Bearer ${bearer}`,
			});
			expect(res.statusCode, "an unusable key fell back to the cookie").toBe(401);
		}
	}),
);

// --- A's workspace with B's child id is a 404 -----------------

// A process id belongs to whichever workspace's agent is asked, so it has no
// owner of its own to mix in.
const childKeys = httpKeys.filter(
	(key) => /:(pid|tid|checkId|rpid)/.test(key) && !key.includes("/processes/"),
);

dbDescribe("A's workspace id with B's child id is a 404", () => {
	for (const key of childKeys) {
		test(key, () =>
			withWorld(async (app, world) => {
				const mixed = sampleFor(key, world, {
					workspaceId: world.a.workspaceId,
					projectId: world.b.projectId,
					terminalId: world.b.terminalId,
				});
				const a = withOrigin(key, actorsOf(world).a);
				const { res, calls } = await send(app, key, mixed, a.headers);
				expect(res.statusCode).toBe(404);
				expect(calls, "the agent was called").toEqual([]);
				for (const secret of [world.b.projectName, world.b.terminalName]) {
					expect(res.body).not.toContain(secret);
				}
			}),
		);
	}
});

dbTest(
	"a post-course owner still reaches the workspace, its start, the project list and the download, and nothing else (SPEC.md section 5.2)",
	() =>
		withWorld(async (app, world) => {
			await testDb.db
				.updateTable("lti_contexts")
				.set({ closed_at: new Date().toISOString() })
				.where("id", "=", world.courseId)
				.execute();
			const headers = withOrigin("POST /workspaces", {
				name: "post-course A",
				headers: { cookie: world.a.jar.cookieHeader() },
			}).headers;
			const ws = `/workspaces/${world.a.workspaceId}`;
			const answers: Array<[string, string, number[]]> = [
				["GET", ws, [200]],
				["HEAD", ws, [200]],
				["GET", `${ws}/projects`, [200]],
				["GET", `${ws}/projects/${world.a.projectId}/download`, [200]],
				// Already running, so a start has nothing to do, but it is not refused.
				["POST", `${ws}/start`, [200, 202, 409]],
				// One workspace each: creating answers with the one A already has.
				["POST", "/workspaces", [200, 201, 409]],
			];
			for (const [method, url, statuses] of answers) {
				const res = await app.inject({
					method: method as "GET" | "HEAD" | "POST",
					url,
					headers,
				});
				expect(statuses, `${method} ${url} answered ${res.statusCode}`).toContain(
					res.statusCode,
				);
			}
			for (const [method, url] of [
				["GET", `${ws}/terminals`],
				["GET", `${ws}/projects/${world.a.projectId}/tree`],
				["GET", `${ws}/projects/${world.a.projectId}/chat-settings`],
				["GET", `${ws}/usage`],
			] as const) {
				const res = await app.inject({ method, url, headers });
				expect(res.statusCode, `${method} ${url}`).toBe(403);
				expect(res.json().code).toBe("COURSE_CLOSED");
			}
			const me = await app.inject({ method: "GET", url: "/auth/me", headers });
			expect(me.json().postCourse).toBe(true);

			// Reopening restores everything on the next request.
			await testDb.db
				.updateTable("lti_contexts")
				.set({ closed_at: null })
				.where("id", "=", world.courseId)
				.execute();
			const reopened = await app.inject({
				method: "GET",
				url: `${ws}/terminals`,
				headers,
			});
			expect(reopened.statusCode).toBe(200);
			expect(
				(await app.inject({ method: "GET", url: "/auth/me", headers })).json()
					.postCourse,
			).toBe(false);
		}),
);
