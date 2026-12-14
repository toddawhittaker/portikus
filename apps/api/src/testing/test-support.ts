import { createOidcClient } from "@portikus/auth";
import {
	CookieJar,
	csrfHeaders,
	loginAs,
	MOCK_USERS,
	type MockOidcProvider,
	type MockUser,
	startMockOidcProvider,
} from "@portikus/auth/testing";
import type { ApiConfig } from "@portikus/config";
import type { Database } from "@portikus/db";
import {
	createTestDb,
	hasTestDb,
	insertTestLtiMembership,
	type TestDb,
} from "@portikus/db/testing";
import { type Logger, silentLogger } from "@portikus/observability";
import type { FastifyInstance } from "fastify";
import type { Kysely } from "kysely";
import { afterAll, beforeAll, beforeEach } from "vitest";
import { toAuthOptions } from "../auth-options.js";
import { buildServer } from "../server.js";
import type { FakeAgent } from "./fake-agent/index.js";

export const PUBLIC_URL = "http://127.0.0.1:5173";

/** The API configuration the tests run against, pointed at the mock provider. */
export function testConfig(
	issuerUrl: string,
	overrides: Partial<ApiConfig> = {},
): ApiConfig {
	return {
		NODE_ENV: "test",
		PORT: 3000,
		LOG_LEVEL: "info",
		DATABASE_URL: process.env.TEST_DATABASE_URL ?? "",
		PRESENCE_TTL_SECONDS: 60,
		AGENT_PORT: 7400,
		WORKSPACE_RECOVERY_SIZE_GIB: 3,
		RECOVERY_RETENTION_DAYS: 14,
		PUBLIC_URL,
		OIDC_ISSUER_URL: issuerUrl,
		OIDC_CLIENT_ID: "portikus-dev",
		OIDC_CLIENT_SECRET: "portikus-dev-secret",
		OIDC_SCOPES: "openid profile email",
		OIDC_GROUPS_CLAIM: "groups",
		OIDC_STUDENT_GROUP: "portikus-students",
		OIDC_ADMIN_GROUP: "portikus-administrators",
		OIDC_INSTRUCTOR_GROUP: "portikus-instructors",
		OIDC_DEFAULT_ROLE: "none",
		SESSION_COOKIE_SECRET: "test-session-secret",
		SECOND_FACTOR_KEY: "5f".repeat(32),
		SESSION_TTL_SECONDS: 43200,
		PROJECT_TEMPLATES: "",
		projectTemplates: [],
		PREVIEW_SUFFIX: "preview.localhost",
		PREVIEW_PORT_MIN: 1024,
		PREVIEW_PORT_MAX: 65535,
		PREVIEW_DENIED_PORTS: "22,2375,2376,5432",
		PREVIEW_TICKET_TTL_SECONDS: 30,
		RELEASE_NOTICE_SECONDS: 3600,
		SIGNIN_START_LIMIT_PER_MINUTE: 150,
		PASSWORD_ATTEMPT_LIMIT_PER_10_MINUTES: 30,
		// No real journal in tests; the logs routes answer LOGS_UNAVAILABLE.
		JOURNALCTL_PATH: "/nonexistent/journalctl",
		WORKSPACE_LIFECYCLE_LIMIT_PER_MINUTE: 20,
		FILE_WRITE_LIMIT_PER_MINUTE: 600,
		ANONYMOUS_REQUEST_LIMIT_PER_MINUTE: 600,
		// Root shells off, and no settings file, so every alert is off.
		ROOT_SHELL_SOCKET: "",
		NOTIFY_FILE: "/nonexistent/notify.json",
		// No site job and no page-owned files (ADR 0059).
		SITE_VIEW_FILE: "/nonexistent/site-view.json",
		PROXY_HOSTS_FILE: "/nonexistent/proxy-hosts.json",
		LTI_ADMIN_PLATFORMS_FILE: "/nonexistent/lti-platforms-admin.json",
		OPERATOR_PROXY_HOSTS_FILE: "/nonexistent/operator-proxy-hosts.json",
		previewDeniedPorts: [22, 2375, 2376, 5432, 7400],
		...overrides,
	};
}

/**
 * Build a server wired to the mock provider on `issuerUrl`. Pass `logger`
 * when a test needs to read the API's own log lines.
 */
export function buildTestServer(
	db: Kysely<Database>,
	issuerUrl: string,
	overrides: Partial<ApiConfig> = {},
	logger: Logger = silentLogger(),
): FastifyInstance {
	const config = testConfig(issuerUrl, overrides);
	return buildServer({
		db,
		config,
		logger,
		oidc: createOidcClient(toAuthOptions(config)),
		// The registry must notice a workspace within one test's patience.
		previewPollIntervalMs: 50,
	});
}

/** The issuer of a server whose tests sign in by session cookie and never reach a provider. */
const UNUSED_ISSUER = "http://127.0.0.1:1/unused";

export interface ApiWorldOptions {
	/** Start a fake workspace agent with this token and point AGENT_PORT at it. */
	agent?: string;
	/** Overrides for the API config; a function runs before each test's server is built, for values known only by then. */
	config?: Partial<ApiConfig> | (() => Partial<ApiConfig>);
	/** The logger each test's server gets, made before the server so a test can read the lines it collects. */
	logger?: () => Logger;
	/** The mock provider's people, when a test signs in more than alice, bob and carol. */
	users?: Record<string, MockUser>;
	/** `false` when tests sign in by session cookie and need no provider. */
	mock?: false;
	/** `false` when each test builds its own server, because it needs settings or timing the shared one cannot give. */
	server?: false;
	/**
	 * `false` when the file seeds once in a `beforeAll` of its own and its tests
	 * share those rows: nothing runs before each test, so no truncate, no fake
	 * agent reset and no server.
	 */
	reset?: false;
}

/** What `useApiWorld` hands a test file. Reads fail loudly when the part was not asked for. */
export interface ApiWorld {
	readonly testDb: TestDb;
	readonly db: Kysely<Database>;
	readonly mock: MockOidcProvider;
	readonly agent: FakeAgent;
	/**
	 * A fresh server for each test, closed after it. A test that needs one with
	 * other settings closes this one and assigns its own; whichever is current at
	 * the end is closed.
	 */
	app: FastifyInstance;
}

/**
 * The setup most API test files repeat: a database of the file's own, the mock
 * provider, optionally a fake agent, and before each test a truncated
 * database, a fake agent reset to new and a new server. Call it once at the
 * top of the file or group; a hook of the file's own registered after it runs
 * after the server is built, so seed the fake agent there, not in a `beforeAll`,
 * unless `reset: false` keeps one seeding for the whole file.
 */
export function useApiWorld(options: ApiWorldOptions = {}): ApiWorld {
	let testDb: TestDb | undefined;
	let mock: MockOidcProvider | undefined;
	let agent: FakeAgent | undefined;
	let app: FastifyInstance | undefined;
	const part = <T>(value: T | undefined, name: string): T => {
		if (value === undefined) throw new Error(`the API world has no ${name} here`);
		return value;
	};
	const world: ApiWorld = {
		get testDb() {
			return part(testDb, "database");
		},
		get db() {
			return part(testDb, "database").db;
		},
		get mock() {
			return part(mock, "mock provider (mock: false, or the database is skipped)");
		},
		get agent() {
			return part(agent, "fake agent (pass agent: token)");
		},
		get app() {
			return part(
				app,
				"server (server: false, reset: false, or the database is skipped)",
			);
		},
		set app(value: FastifyInstance) {
			app = value;
		},
	};

	beforeAll(async () => {
		if (!hasTestDb()) return;
		testDb = await createTestDb();
		if (options.mock !== false) {
			mock = await startMockOidcProvider({
				...(options.users ? { users: options.users } : {}),
				redirectUris: [`${PUBLIC_URL}/auth/callback`],
			});
		}
		if (options.agent !== undefined) {
			const { startFakeAgent } = await import("./fake-agent/index.js");
			agent = await startFakeAgent(options.agent);
		}
	});

	afterAll(async () => {
		await testDb?.close();
		await mock?.close();
		await agent?.close();
	});

	if (options.reset === false) return world;

	beforeEach(async () => {
		if (!testDb) return;
		await testDb.truncate();
		agent?.reset();
		// A `server: false` test that forgets to assign `world.app` meets the
		// error from `part`, not the last test's closed server.
		app = undefined;
		if (options.server === false) return;
		const config =
			typeof options.config === "function" ? options.config() : options.config;
		const server = buildTestServer(
			testDb.db,
			mock?.issuer ?? UNUSED_ISSUER,
			{
				...(agent ? { AGENT_PORT: agent.port } : {}),
				...config,
			},
			options.logger?.(),
		);
		app = server;
		await server.ready();
		return async () => {
			// A test may swap `world.app` for its own; close both so a swap
			// that threw midway leaks nothing.
			await server.close();
			if (app && app !== server) await app.close();
		};
	});

	return world;
}

/** What one student owns in the authorization matrix world. */
interface MatrixStudent {
	jar: CookieJar;
	userId: string;
	email: string;
	workspaceId: string;
	label: string;
	agentToken: string;
	projectId: string;
	projectName: string;
	projectSlug: string;
	terminalId: string;
	terminalName: string;
}

export interface MatrixWorld {
	a: MatrixStudent;
	b: MatrixStudent;
	admin: CookieJar;
	disabled: CookieJar;
	/** Teaches `courseId`, in which A is a student; owns nothing. */
	instructor: CookieJar;
	courseId: string;
}

/** A mock user the matrix signs in and then disables. */
const DISABLED_MOCK_USER: MockUser = {
	sub: "erin",
	email: "erin@example.edu",
	name: "Erin Disabled",
	groups: ["portikus-students"],
};

/** A mock user in the instructor group. */
const INSTRUCTOR_MOCK_USER: MockUser = {
	sub: "ivy",
	email: "ivy@example.edu",
	name: "Ivy Instructor",
	groups: ["portikus-instructors"],
};

/** Every mock user `buildMatrixWorld` signs in. */
export const MATRIX_MOCK_USERS: Record<string, MockUser> = {
	...MOCK_USERS,
	[DISABLED_MOCK_USER.sub]: DISABLED_MOCK_USER,
	[INSTRUCTOR_MOCK_USER.sub]: INSTRUCTOR_MOCK_USER,
};

let matrixWorlds = 0;

async function matrixStudent(
	app: FastifyInstance,
	db: Kysely<Database>,
	user: "alice" | "bob",
	agentToken: string,
): Promise<MatrixStudent> {
	const jar = new CookieJar();
	await loginAs(app, user, jar);
	const created = await app.inject({
		method: "POST",
		url: "/workspaces",
		headers: csrfHeaders(jar, PUBLIC_URL),
	});
	const workspaceId = created.json().id as string;
	const row = await db
		.updateTable("workspaces")
		.set({
			state: "running",
			agent_address: "127.0.0.1",
			agent_token: agentToken,
			updated_at: new Date().toISOString(),
		})
		.where("id", "=", workspaceId)
		.returning(["label", "owner_user_id"])
		.executeTakeFirstOrThrow();

	const projectName = `${user}-secret-project`;
	const project = await app.inject({
		method: "POST",
		url: `/workspaces/${workspaceId}/projects`,
		headers: csrfHeaders(jar, PUBLIC_URL),
		payload: { name: projectName, source: "new" },
	});
	if (project.statusCode !== 201) {
		throw new Error(`project create answered ${project.statusCode}`);
	}
	const projectId = project.json().id as string;

	const terminalName = `${user}-secret-terminal`;
	const terminal = await app.inject({
		method: "POST",
		url: `/workspaces/${workspaceId}/terminals`,
		headers: csrfHeaders(jar, PUBLIC_URL),
		payload: { name: terminalName, projectId },
	});
	if (terminal.statusCode !== 201) {
		throw new Error(`terminal create answered ${terminal.statusCode}`);
	}

	return {
		jar,
		userId: row.owner_user_id,
		email: MOCK_USERS[user]?.email ?? "",
		workspaceId,
		label: row.label,
		agentToken,
		projectId,
		projectName,
		projectSlug: project.json().slug as string,
		terminalId: terminal.json().id as string,
		terminalName,
	};
}

/**
 * The world of the authorization matrix (SPEC.md section 5.2): students A
 * and B, each with a running workspace on the fake agent, a project, and a
 * terminal; an administrator who owns nothing; and a disabled user whose
 * session row is still there. The mock provider must know
 * `MATRIX_MOCK_USERS`, and the app's AGENT_PORT must be the fake agent's,
 * started with `agentToken`.
 */
export async function buildMatrixWorld(
	app: FastifyInstance,
	db: Kysely<Database>,
	agentToken: string,
): Promise<MatrixWorld> {
	// The worker seeds this row in production; the admin routes need it.
	await db
		.insertInto("settings")
		.values({ id: 1, shutdown_grace_seconds: 900 })
		.onConflict((oc) => oc.doNothing())
		.execute();
	// A new key per world gives each one an empty directory on the fake agent.
	matrixWorlds += 1;
	const a = await matrixStudent(app, db, "alice", `${agentToken}:a${matrixWorlds}`);
	const b = await matrixStudent(app, db, "bob", `${agentToken}:b${matrixWorlds}`);
	const admin = new CookieJar();
	await loginAs(app, "carol", admin);
	const disabled = new CookieJar();
	await loginAs(app, DISABLED_MOCK_USER.sub, disabled);
	await db
		.updateTable("users")
		.set({ disabled_at: new Date().toISOString() })
		.where("oidc_subject", "=", DISABLED_MOCK_USER.sub)
		.execute();
	const instructor = new CookieJar();
	await loginAs(app, INSTRUCTOR_MOCK_USER.sub, instructor);
	const instructorRow = await db
		.selectFrom("users")
		.select("id")
		.where("oidc_subject", "=", INSTRUCTOR_MOCK_USER.sub)
		.executeTakeFirstOrThrow();
	const courseId = await insertTestLtiMembership(db, instructorRow.id, {
		role: "instructor",
	});
	await insertTestLtiMembership(db, a.userId);
	return { a, b, admin, disabled, instructor, courseId };
}
