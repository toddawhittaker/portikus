import { createHash } from "node:crypto";
import { hostname } from "node:os";
import type { Role } from "@portikus/contracts";
import { type Kysely, sql } from "kysely";
import pg from "pg";
import { describe, expect, test } from "vitest";
import { createDb } from "./index.js";
import { migrateToLatest } from "./migrate.js";
import type { Database } from "./schema.js";

/**
 * Returns true when TEST_DATABASE_URL is set and a test database is
 * available. Prefer `dbTest` and `dbDescribe`; this is for the rare file
 * that mixes tests which need no database into a group that has hooks.
 */
export function hasTestDb(): boolean {
	return !!process.env.TEST_DATABASE_URL;
}

/**
 * In CI a missing test database is a setup mistake, never a reason to skip:
 * the skip would let most database tests pass by not running. Importing this
 * file in a CI job that has no TEST_DATABASE_URL therefore fails.
 */
export function assertTestDbInCi(env: NodeJS.ProcessEnv = process.env): void {
	if (env.CI && !env.TEST_DATABASE_URL) {
		throw new Error(
			"CI is set but TEST_DATABASE_URL is not: the database tests must run in CI, so give the job a test database.",
		);
	}
}

assertTestDbInCi();

if (!hasTestDb()) {
	console.log("TEST_DATABASE_URL is not set — database tests are skipped.");
}

/** `test` for a test that needs the database: it skips when none is configured. */
export const dbTest: ReturnType<typeof test.skipIf> = test.skipIf(!hasTestDb());

/**
 * `describe` for a group that needs the database. The group's hooks do not
 * run when it skips, so they need no guard of their own.
 */
export const dbDescribe: ReturnType<typeof describe.skipIf> = describe.skipIf(
	!hasTestDb(),
);

export interface TestDb {
	db: Kysely<Database>;
	/** Empty every table, then put back the rows a fresh database starts with. */
	truncate: () => Promise<void>;
	/** Destroy the connection pool. Call in afterAll. */
	close: () => Promise<void>;
}

/**
 * Every test file gets its own database, so the files can run in parallel.
 * The name carries a host identifier, the process id, and a hash of the
 * test file path: the host identifier keeps machines that share one
 * PostgreSQL server apart (process ids are only unique within a host or
 * PID namespace), the pid keeps two whole-suite runs on one machine apart,
 * and the hash keeps the files of one run apart and says which file a
 * leftover database came from. PostgreSQL identifiers stop at 63
 * characters, hence the trimmed base (30 + "_hXXXX" + "_p<pid>" + "_XXXXXXXX"
 * stays well under that).
 */
export function basePrefix(url: URL): string {
	return url.pathname
		.slice(1)
		.replace(/[^A-Za-z0-9_]/g, "_")
		.slice(0, 30);
}

/**
 * A short, stable identifier for this host, used to tell its own test
 * databases apart from another machine's. Exported so the orphan-sweep
 * test can build fixture database names that match and don't match it.
 */
export function hostId(): string {
	return createHash("sha256").update(hostname()).digest("hex").slice(0, 4);
}

function perFileDbName(url: URL, testPath: string): string {
	const hash = createHash("sha256").update(testPath).digest("hex").slice(0, 8);
	return `${basePrefix(url)}_h${hostId()}_p${process.pid}_${hash}`;
}

/**
 * Drop test databases left behind by runs whose process is gone. A test file
 * that crashes never reaches `close`, so without this the server collects
 * databases forever. Only this host's own databases are considered: a pid
 * that looks dead here might still be alive on another machine or in
 * another PID namespace sharing the same PostgreSQL server.
 */
export async function dropOrphanedDbs(url: string, prefix: string): Promise<void> {
	const client = new pg.Client({ connectionString: url });
	await client.connect();
	try {
		const escapedPrefix = prefix.replace(/_/g, "\\_");
		const { rows } = await client.query<{ datname: string }>(
			"SELECT datname FROM pg_database WHERE datname LIKE $1",
			[`${escapedPrefix}\\_h${hostId()}\\_p%`],
		);
		for (const { datname } of rows) {
			// Read the pid after the prefix: the base name can itself hold "_p1_".
			const pid = Number(
				/^_h[0-9a-f]+_p(\d+)_/.exec(datname.slice(prefix.length))?.[1],
			);
			if (!Number.isInteger(pid) || pid <= 0 || isProcessAlive(pid)) continue;
			try {
				await client.query(`DROP DATABASE IF EXISTS "${datname}" WITH (FORCE)`);
			} catch {
				// Someone else is using it; leaving it behind is harmless.
			}
		}
	} finally {
		await client.end();
	}
}

function isProcessAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		// EPERM means the process exists but belongs to another user.
		return (error as NodeJS.ErrnoException).code === "EPERM";
	}
}

/**
 * Pools per test file times test files must stay under the server's
 * max_connections (100 by default), so keep each file's pool small.
 */
const TEST_POOL_SIZE = 4;

/**
 * Test users have accepted the current acceptable-use statement unless a
 * test says otherwise, so only the gate's own tests meet the gate
 * (SPEC.md section 5.1). Read through jsonb so the
 * trigger does nothing while the migration tests step below migration 0020.
 */
const ACCEPT_USE_FOR_TEST_USERS = [
	`CREATE FUNCTION test_accept_use() RETURNS trigger LANGUAGE plpgsql AS $$
	BEGIN
		IF to_jsonb(NEW) ? 'acceptable_use_version' AND to_jsonb(NEW)->>'acceptable_use_version' IS NULL THEN
			NEW := jsonb_populate_record(NEW, jsonb_build_object(
				'acceptable_use_version',
				coalesce((SELECT acceptable_use_version FROM settings WHERE id = 1), 1),
				'acceptable_use_accepted_at', now()));
		END IF;
		RETURN NEW;
	END $$`,
	"CREATE TRIGGER test_accept_use BEFORE INSERT ON users FOR EACH ROW EXECUTE FUNCTION test_accept_use()",
];

/**
 * Create a database of this test file's own, run migrations, and return
 * helpers. Throws if TEST_DATABASE_URL is not set.
 *
 * While the file runs, TEST_DATABASE_URL points at that private database,
 * so code that reads it (the API test config) sees the same one. `close`
 * restores it and drops the database.
 */
export async function createTestDb(): Promise<TestDb> {
	const sharedUrl = process.env.TEST_DATABASE_URL;
	if (!sharedUrl) {
		throw new Error("TEST_DATABASE_URL is not set. Skipping database tests.");
	}

	const url = new URL(sharedUrl);
	const name = perFileDbName(url, expect.getState().testPath ?? "unknown");
	await dropOrphanedDbs(sharedUrl, basePrefix(url));
	// A crashed earlier run with the same pid could have left this behind.
	await runOnServer(sharedUrl, [
		`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`,
		`CREATE DATABASE "${name}"`,
	]);

	url.pathname = `/${name}`;
	const ownUrl = url.toString();
	process.env.TEST_DATABASE_URL = ownUrl;

	const db = createDb(ownUrl, TEST_POOL_SIZE);
	await migrateToLatest(db);
	await runOnServer(ownUrl, ACCEPT_USE_FOR_TEST_USERS);

	const truncate = async () => {
		const order = await deletionOrder(db);
		await sql.raw(order.map((name) => `delete from "${name}"`).join(";\n")).execute(db);
		await seedSingletons(db);
	};
	await inviteMockUsers(db);

	const close = async () => {
		await db.destroy();
		process.env.TEST_DATABASE_URL = sharedUrl;
		await runOnServer(sharedUrl, [`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`]);
	};

	return { db, truncate, close };
}

/**
 * A database for one Playwright run. The browser suite used to migrate the
 * shared database in place, so a checkout whose migration history differed
 * (a renamed or removed migration still recorded in `kysely_migration`)
 * could not start. This database is empty, migrated from the checkout that
 * created it, and named so the orphan sweep above drops it after the run
 * is gone. The fixed ports are unchanged.
 */
export async function createRunDatabase(
	sharedUrl: string,
): Promise<{ url: string; name: string }> {
	const url = new URL(sharedUrl);
	const prefix = basePrefix(url);
	await dropOrphanedDbs(sharedUrl, prefix);
	const name = `${prefix}_h${hostId()}_p${process.pid}_e2e`;
	await runOnServer(sharedUrl, [
		`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`,
		`CREATE DATABASE "${name}"`,
	]);
	url.pathname = `/${name}`;
	const ownUrl = url.toString();
	const db = createDb(ownUrl, TEST_POOL_SIZE);
	try {
		await migrateToLatest(db);
	} finally {
		await db.destroy();
	}
	await runOnServer(ownUrl, ACCEPT_USE_FOR_TEST_USERS);
	return { url: ownUrl, name };
}

/** Drop the database `createRunDatabase` made. */
export async function dropRunDatabase(sharedUrl: string, name: string): Promise<void> {
	await runOnServer(sharedUrl, [`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`]);
}

/** Run statements on the shared database, used to create and drop databases. */
async function runOnServer(url: string, statements: string[]): Promise<void> {
	const client = new pg.Client({ connectionString: url });
	await client.connect();
	try {
		for (const statement of statements) {
			await client.query(statement);
		}
	} finally {
		await client.end();
	}
}

/**
 * Every table, each one before the tables it references, so that deleting in
 * this order never meets a foreign key and a "set null" reference leaves no
 * stray row behind. Read from the database on each call: a migration test can
 * add or drop tables between calls. Deleting this way takes about 8 ms where
 * TRUNCATE takes about 55, because TRUNCATE makes new files for every table
 * and index, and it runs before every test.
 */
async function deletionOrder(db: Kysely<Database>): Promise<string[]> {
	const tables = await sql<{ name: string }>`
		select table_name as name from information_schema.tables
		where table_schema = current_schema() and table_type = 'BASE TABLE'
			and table_name not in ('kysely_migration', 'kysely_migration_lock')`.execute(db);
	const links = await sql<{ child: string; parent: string }>`
		select child.relname as child, parent.relname as parent
		from pg_constraint c
		join pg_class child on child.oid = c.conrelid
		join pg_class parent on parent.oid = c.confrelid
		where c.contype = 'f' and c.connamespace = current_schema()::regnamespace
			and c.conrelid <> c.confrelid`.execute(db);
	const children = new Map<string, string[]>();
	for (const { child, parent } of links.rows) {
		children.set(parent, [...(children.get(parent) ?? []), child]);
	}
	// Depth first through the tables that reference each one; they come out first.
	const ordered: string[] = [];
	const done = new Set<string>();
	const visit = (name: string): void => {
		if (done.has(name)) return;
		done.add(name);
		for (const child of children.get(name) ?? []) visit(child);
		ordered.push(name);
	};
	for (const { name } of tables.rows) visit(name);
	return ordered;
}

/**
 * Save the rows of a seeded, fixed-schema test database. Restore between
 * serial cases, including between two callers in the same case. Use real
 * tables in a separate schema so all pool connections see the same seed
 * and the application's own transactions still commit and roll back.
 * Like truncate(), this leaves sequences alone. Dropping the file's
 * database drops the seed too.
 */
export async function snapshotRows(db: Kysely<Database>): Promise<() => Promise<void>> {
	const tables = await deletionOrder(db);
	const save = tables.map(
		(name) => `create table fixture."${name}" as table "${name}"`,
	);
	await sql.raw(["create schema fixture", ...save].join(";")).execute(db);
	const clear = tables.map((name) => `delete from "${name}"`);
	const refill = tables
		.reverse()
		.map((name) => `insert into "${name}" table fixture."${name}"`);
	// The test_accept_use insert trigger supplies a default even for a user
	// deliberately marked as not having accepted. Restore that gate exactly.
	const restore = sql.raw(
		[
			...clear,
			...refill,
			`update users u set acceptable_use_version = null,
			acceptable_use_accepted_at = f.acceptable_use_accepted_at
			from fixture.users f where u.id = f.id and f.acceptable_use_version is null`,
		].join(";"),
	);
	return async () => {
		await restore.execute(db);
	};
}

/**
 * The rows a migrated, empty database holds: the two single-row tables the
 * migrations insert (a worker or host job would fill them in production)
 * and the mock people's invitations. `truncate` puts these back, so a test
 * starts from the same database whatever ran before it.
 */
async function seedSingletons(db: Kysely<Database>): Promise<void> {
	await sql`insert into ai_settings default values`.execute(db);
	await sql`insert into backup_status (id) values (1)`.execute(db);
	await inviteMockUsers(db);
}

/**
 * The mock sign-in provider's people (packages/auth testing) that tests
 * sign in. Only an invitation creates an account (SPEC.md section 24.13),
 * so each test database starts with one waiting for each of them; the
 * invitation tests delete them to meet the refusal.
 */
export const MOCK_INVITED_EMAILS = [
	"alice@example.edu",
	"bob@example.edu",
	"carol@example.edu",
	"dave@example.edu",
	"erin@example.edu",
	"frank@example.edu",
	"gail@example.edu",
	"ivy@example.edu",
] as const;

/** Insert a waiting student invitation for each of MOCK_INVITED_EMAILS. */
export async function inviteMockUsers(db: Kysely<Database>): Promise<void> {
	await db
		.insertInto("account_invitations")
		.values(
			MOCK_INVITED_EMAILS.map((email) => ({
				email,
				display_name: email.split("@")[0] ?? email,
				role: "student",
			})),
		)
		.execute();
}

export interface TestUserOverrides {
	oidc_issuer?: string;
	oidc_subject?: string;
	email?: string | null;
	display_name?: string;
	role?: Role;
	provider_role?: Role;
	granted_role?: Role | null;
	disabled_at?: string | null;
	shutdown_grace_seconds?: number | null;
}

/** Insert a user row and return its id. */
export async function insertTestUser(
	db: Kysely<Database>,
	overrides: TestUserOverrides = {},
): Promise<string> {
	const row = await db
		.insertInto("users")
		.values({
			oidc_issuer: "https://test.invalid",
			oidc_subject: `subject-${Math.random().toString(36).slice(2, 12)}`,
			display_name: "Test User",
			role: "student",
			...overrides,
		})
		.returning("id")
		.executeTakeFirstOrThrow();
	return row.id;
}

/** Insert a user who arrived by LTI launch, as `lti:<issuer>`, and return its id. */
export async function insertTestLtiUser(
	db: Kysely<Database>,
	issuer = "https://lms.test.invalid",
	overrides: TestUserOverrides = {},
): Promise<string> {
	return insertTestUser(db, { oidc_issuer: `lti:${issuer}`, ...overrides });
}

/** Insert a course if missing and one membership in it; returns the course id. */
export async function insertTestLtiMembership(
	db: Kysely<Database>,
	userId: string,
	options: {
		issuer?: string;
		contextId?: string;
		title?: string;
		role?: "student" | "instructor";
	} = {},
): Promise<string> {
	const course = await db
		.insertInto("lti_contexts")
		.values({
			platform_issuer: options.issuer ?? "https://lms.test.invalid",
			context_id: options.contextId ?? "course-1",
			title: options.title ?? "Test Course",
			platform_name: "Test LMS",
		})
		.onConflict((oc) =>
			oc
				.columns(["platform_issuer", "context_id"])
				.doUpdateSet({ updated_at: new Date().toISOString() }),
		)
		.returning("id")
		.executeTakeFirstOrThrow();
	await db
		.insertInto("lti_memberships")
		.values({
			context_id: course.id,
			user_id: userId,
			role: options.role ?? "student",
			last_launch_at: new Date().toISOString(),
		})
		.execute();
	return course.id;
}
