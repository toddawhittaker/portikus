import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createDb } from "@portikus/db";
import { createTestDb, dbDescribe, hasTestDb, type TestDb } from "@portikus/db/testing";
import bcrypt from "bcryptjs";
import { sql } from "kysely";
import { afterAll, beforeAll, beforeEach, expect, test, vi } from "vitest";
import { createApiKey, renewApiKey, resolveApiKey } from "./api-keys.js";
import { createDexApi, type DexApi } from "./dex-api.js";
import { DEX_ACCOUNT_ISSUER, dexLocalSubject } from "./dex-subject.js";
import { LOCAL_ADMIN_USER_ID, runResetAdmin } from "./local-admin.js";
import { createSession, hashSessionToken } from "./sessions.js";
import {
	type DexGrpcCerts,
	type FakeDexGrpc,
	startFakeDexGrpc,
	writeDexGrpcCerts,
} from "./testing/fake-dex-grpc.js";

/**
 * The local administrator and `reset-admin` (SPEC.md section
 * 5.1) against a database and the fake Dex gRPC server.
 */

const PUBLIC_URL = "https://portikus.example.edu";
const DEFAULT_EMAIL = "admin@portikus.example.edu";
const ENV = { PUBLIC_URL };

let t: TestDb;
let dir: string;
let certs: DexGrpcCerts;
let fake: FakeDexGrpc;
let dex: DexApi;

beforeAll(async () => {
	dir = mkdtempSync(join(tmpdir(), "local-admin-test-"));
	certs = writeDexGrpcCerts(dir);
	fake = await startFakeDexGrpc(certs);
	dex = createDexApi({
		address: fake.address,
		ca: readFileSync(certs.ca),
		cert: readFileSync(certs.clientCert),
		key: readFileSync(certs.clientKey),
	});
	if (hasTestDb()) t = await createTestDb();
});

afterAll(async () => {
	dex.close();
	await fake.close();
	rmSync(dir, { recursive: true, force: true });
	if (hasTestDb()) await t.close();
});

beforeEach(async () => {
	fake.passwords.clear();
	if (hasTestDb()) await t.truncate();
});

/** Run the command as `reset-admin-main` does, capturing both streams. */
async function run(...args: string[]) {
	const out: string[] = [];
	const err: string[] = [];
	// Anything written straight to the process, which must never hold a password.
	const direct: string[] = [];
	const spies = [
		vi.spyOn(process.stdout, "write").mockImplementation((chunk) => {
			direct.push(String(chunk));
			return true;
		}),
		vi.spyOn(process.stderr, "write").mockImplementation((chunk) => {
			direct.push(String(chunk));
			return true;
		}),
		vi.spyOn(console, "log").mockImplementation((...parts) => {
			direct.push(parts.join(" "));
		}),
		vi.spyOn(console, "error").mockImplementation((...parts) => {
			direct.push(parts.join(" "));
		}),
	];
	let code: number;
	try {
		code = await runResetAdmin(
			args,
			{ db: t.db, dex, env: ENV },
			{ stdout: (text) => out.push(text), stderr: (text) => err.push(text) },
		);
	} finally {
		for (const spy of spies) spy.mockRestore();
	}
	return { code, stdout: out.join(""), stderr: err.join(""), direct: direct.join("") };
}

async function account() {
	return t.db
		.selectFrom("users")
		.selectAll()
		.where("oidc_issuer", "=", DEX_ACCOUNT_ISSUER)
		.where("oidc_subject", "=", dexLocalSubject(LOCAL_ADMIN_USER_ID))
		.executeTakeFirstOrThrow();
}

function storedHash(email: string): string {
	return fake.passwords.get(email)?.hash.toString("utf8") ?? "";
}

async function auditRows() {
	return t.db
		.selectFrom("audit_events")
		.select(["actor", "target", "action", "result", "metadata"])
		.orderBy("id")
		.execute();
}

/** A main session and a preview session for the account. */
async function openSessions(userId: string): Promise<void> {
	const session = await createSession(t.db, userId, 3600, {
		method: "oidc",
		courseUserId: null,
	});
	const workspaceId = crypto.randomUUID();
	await t.db
		.insertInto("workspaces")
		.values({
			id: workspaceId,
			owner_user_id: userId,
			incus_instance_name: `ws-${workspaceId.slice(0, 8)}`,
			label: `adm-${workspaceId.slice(0, 8)}`,
			state: "stopped",
			desired_state: "stopped",
		})
		.execute();
	await t.db
		.insertInto("preview_sessions")
		.values({
			token_hash: `hash-${workspaceId}`,
			user_id: userId,
			session_id: hashSessionToken(session.token),
			workspace_id: workspaceId,
			port: 3000,
			preview_host: "x.preview.localhost",
		})
		.execute();
}

dbDescribe("reset-admin", () => {
	test("creates the local administrator; stdout is exactly the password", async () => {
		const { code, stdout, stderr, direct } = await run("--if-missing");
		expect(code).toBe(0);
		expect(stdout).toMatch(/^[A-Za-z0-9]{20}\n$/);
		const password = stdout.trim();
		expect(stderr).not.toContain(password);
		expect(stderr).toContain(DEFAULT_EMAIL);
		expect(direct).not.toContain(password);

		const stored = fake.passwords.get(DEFAULT_EMAIL);
		expect(stored?.user_id).toBe(LOCAL_ADMIN_USER_ID);
		expect(storedHash(DEFAULT_EMAIL)).toMatch(/^\$2[aby]\$10\$/);
		expect(await bcrypt.compare(password, storedHash(DEFAULT_EMAIL))).toBe(true);

		expect(await account()).toMatchObject({
			email: DEFAULT_EMAIL,
			role: "administrator",
			granted_role: "administrator",
			must_change_password: true,
			disabled_at: null,
		});
		const audit = await auditRows();
		expect(audit).toEqual([
			{
				actor: "host:root",
				target: (await account()).id,
				action: "local_admin.created",
				result: "ok",
				metadata: {},
			},
		]);
		expect(JSON.stringify(audit)).not.toContain(DEFAULT_EMAIL);
	});

	test("--email names the new password's email", async () => {
		const { code } = await run("--email", "Root@Example.edu");
		expect(code).toBe(0);
		expect(fake.passwords.get("root@example.edu")?.user_id).toBe(LOCAL_ADMIN_USER_ID);
		expect((await account()).email).toBe("root@example.edu");
	});

	test("--if-missing changes nothing once the account exists: 10 flagged, 11 clear", async () => {
		const first = await run("--if-missing");
		const hash = storedHash(DEFAULT_EMAIL);
		const before = await account();

		const again = await run("--if-missing", "--email", "other@example.edu");
		expect(again.code).toBe(10);
		expect(again.stdout).toBe("");
		expect(storedHash(DEFAULT_EMAIL)).toBe(hash);
		expect(await account()).toEqual(before);
		expect(await auditRows()).toHaveLength(1);
		expect(await bcrypt.compare(first.stdout.trim(), storedHash(DEFAULT_EMAIL))).toBe(
			true,
		);

		await t.db
			.updateTable("users")
			.set({ must_change_password: false })
			.where("id", "=", before.id)
			.execute();
		const cleared = await run("--if-missing");
		expect(cleared.code).toBe(11);
		expect(cleared.stdout).toBe("");
	});

	test("--if-missing after an address move finds the migrated account and keeps its password", async () => {
		// The account as migration 0044 leaves it: same subject, logical issuer.
		const { id } = await t.db
			.insertInto("users")
			.values({
				oidc_issuer: DEX_ACCOUNT_ISSUER,
				oidc_subject: dexLocalSubject(LOCAL_ADMIN_USER_ID),
				email: DEFAULT_EMAIL,
				display_name: "Local administrator",
				role: "administrator",
				granted_role: "administrator",
				must_change_password: true,
			})
			.returning("id")
			.executeTakeFirstOrThrow();
		await dex.createPassword({
			email: DEFAULT_EMAIL,
			username: "admin",
			userId: LOCAL_ADMIN_USER_ID,
			hash: "$2b$10$kept",
		});
		const update = vi.spyOn(dex, "updatePassword");
		try {
			const moved = await runResetAdmin(
				["--if-missing"],
				{ db: t.db, dex, env: { PUBLIC_URL: "https://moved.example.edu" } },
				{ stdout: () => {}, stderr: () => {} },
			);
			expect(moved).toBe(10);
			expect(update).not.toHaveBeenCalled();
		} finally {
			update.mockRestore();
		}
		expect(storedHash(DEFAULT_EMAIL)).toBe("$2b$10$kept");
		const rows = await t.db.selectFrom("users").select("id").execute();
		expect(rows).toEqual([{ id }]);
	});

	test("--if-missing before the API has migrated applies 0044 first and keeps the administrator", async () => {
		// An upgraded site whose API has not restarted: the row still under Dex's URL, 0044 pending.
		const { id } = await t.db
			.insertInto("users")
			.values({
				oidc_issuer: "https://old.example.edu/dex",
				oidc_subject: dexLocalSubject(LOCAL_ADMIN_USER_ID),
				email: DEFAULT_EMAIL,
				display_name: "Local administrator",
				role: "administrator",
				granted_role: "administrator",
				must_change_password: false,
			})
			.returning("id")
			.executeTakeFirstOrThrow();
		await sql`delete from kysely_migration where name = '0044_dex_account_issuer'`.execute(
			t.db,
		);
		await dex.createPassword({
			email: DEFAULT_EMAIL,
			username: "admin",
			userId: LOCAL_ADMIN_USER_ID,
			hash: "$2b$10$kept",
		});
		const update = vi.spyOn(dex, "updatePassword");
		const err: string[] = [];
		try {
			const code = await runResetAdmin(
				["--if-missing"],
				{ db: t.db, dex, env: ENV },
				{ stdout: () => {}, stderr: (text) => err.push(text) },
			);
			expect(code).toBe(11);
			expect(update).not.toHaveBeenCalled();
		} finally {
			update.mockRestore();
		}
		expect(err.join("")).toContain("Applied migrations: 0044_dex_account_issuer");
		expect(storedHash(DEFAULT_EMAIL)).toBe("$2b$10$kept");
		expect(await t.db.selectFrom("users").select("id").execute()).toEqual([{ id }]);
		expect((await account()).id).toBe(id);
	});

	test("refuses, and changes nothing, when the schema cannot be brought up to date", async () => {
		// Nothing listens on port 1, so the migrator's first query fails.
		const unreachable = createDb("postgres://portikus@127.0.0.1:1/portikus", 1);
		const err: string[] = [];
		let code: number;
		try {
			code = await runResetAdmin(
				[],
				{ db: unreachable, dex, env: ENV },
				{ stdout: () => {}, stderr: (text) => err.push(text) },
			);
		} finally {
			await unreachable.destroy();
		}
		expect(code).toBe(1);
		expect(err.join("")).toContain("could not be brought up to date");
		expect(fake.passwords.size).toBe(0);
		expect(await t.db.selectFrom("users").select("id").execute()).toEqual([]);
	});

	test("--if-missing leaves a removed (disabled) account alone", async () => {
		await run();
		const { id } = await account();
		await t.db
			.updateTable("users")
			.set({ disabled_at: new Date().toISOString(), must_change_password: false })
			.where("id", "=", id)
			.execute();
		expect((await run("--if-missing")).code).toBe(11);
		expect((await account()).disabled_at).not.toBeNull();
	});

	test("a reset restores the grant, re-enables, sets the flag, clears the second factor and ends every session", async () => {
		const first = await run();
		const { id } = await account();
		await t.db
			.insertInto("user_second_factors")
			.values({ user_id: id, kind: "totp", secret: "v1:sealed", label: "Phone" })
			.execute();
		await t.db
			.insertInto("user_recovery_codes")
			.values({ user_id: id, code_hash: "hash" })
			.execute();
		await t.db
			.updateTable("users")
			.set({
				disabled_at: new Date().toISOString(),
				granted_role: null,
				role: "student",
				must_change_password: false,
			})
			.where("id", "=", id)
			.execute();
		await openSessions(id);

		const reset = await run();
		expect(reset.code).toBe(0);
		const password = reset.stdout.trim();
		expect(password).not.toBe(first.stdout.trim());
		expect(reset.stderr).not.toContain(password);
		expect(await bcrypt.compare(password, storedHash(DEFAULT_EMAIL))).toBe(true);
		expect(await bcrypt.compare(first.stdout.trim(), storedHash(DEFAULT_EMAIL))).toBe(
			false,
		);

		expect(await account()).toMatchObject({
			id,
			role: "administrator",
			granted_role: "administrator",
			must_change_password: true,
			disabled_at: null,
		});
		const sessions = await t.db
			.selectFrom("sessions")
			.select("id")
			.where("user_id", "=", id)
			.execute();
		expect(sessions).toEqual([]);
		const previews = await t.db
			.selectFrom("preview_sessions")
			.select("id")
			.where("user_id", "=", id)
			.where("revoked_at", "is", null)
			.execute();
		expect(previews).toEqual([]);
		const factors = await t.db
			.selectFrom("user_second_factors")
			.select("id")
			.where("user_id", "=", id)
			.execute();
		expect(factors).toEqual([]);
		const codes = await t.db
			.selectFrom("user_recovery_codes")
			.select("code_hash")
			.where("user_id", "=", id)
			.execute();
		expect(codes).toEqual([]);
		expect((await auditRows()).map((r) => [r.action, r.actor])).toEqual([
			["local_admin.created", "host:root"],
			["auth.second_factor_reset", "host:root"],
			["local_admin.reset", "host:root"],
		]);
	});

	/** A key the administrator made before the reset, as `createApiKey` gives it. */
	async function makeKey(userId: string, name: string, periodDays: 30 | null) {
		const made = await createApiKey(t.db, userId, { name, scope: "write", periodDays });
		if (!made.ok) throw new Error(`createApiKey refused: ${made.reason}`);
		return made;
	}

	test("reset-admin permanently revokes existing keys", async () => {
		await run();
		const { id } = await account();
		await t.db
			.updateTable("users")
			.set({ must_change_password: false })
			.where("id", "=", id)
			.execute();
		const lasting = await makeKey(id, "deploy", null);
		const monthly = await makeKey(id, "ci", 30);
		expect(await resolveApiKey(t.db, lasting.secret)).not.toBeNull();

		const reset = await run();
		expect(reset.code).toBe(0);
		// The administrator sets a new password, which clears the flag.
		await t.db
			.updateTable("users")
			.set({ must_change_password: false })
			.where("id", "=", id)
			.execute();

		expect(await resolveApiKey(t.db, lasting.secret)).toBeNull();
		expect(await resolveApiKey(t.db, monthly.secret)).toBeNull();
		for (const key of [lasting, monthly]) {
			expect(await renewApiKey(t.db, id, key.key.id, { newSecret: true })).toEqual({
				ok: false,
				reason: "revoked",
			});
		}
		const revoked = (await auditRows()).filter((r) => r.action === "api_key.revoked");
		expect(revoked).toEqual(
			[lasting, monthly].map((key) =>
				expect.objectContaining({
					actor: "host:root",
					target: id,
					result: "ok",
					metadata: {
						reason: "local_admin_reset",
						keyId: key.key.id,
						name: key.key.name,
					},
				}),
			),
		);
	});

	test("reset-admin --if-missing preserves existing keys", async () => {
		await run();
		const { id } = await account();
		await t.db
			.updateTable("users")
			.set({ must_change_password: false })
			.where("id", "=", id)
			.execute();
		const key = await makeKey(id, "deploy", null);

		const again = await run("--if-missing");
		expect(again.code).toBe(11);
		expect(await resolveApiKey(t.db, key.secret)).not.toBeNull();
		expect((await auditRows()).map((r) => r.action)).not.toContain("api_key.revoked");
	});

	test("recreates a deleted Dex password under the same subject and account", async () => {
		await run("--email", "keep@example.edu");
		const before = await account();
		fake.passwords.clear();

		const again = await run();
		expect(again.code).toBe(0);
		// The account's stored email, since --email was not given this time.
		expect(fake.passwords.get("keep@example.edu")?.user_id).toBe(LOCAL_ADMIN_USER_ID);
		const after = await account();
		expect(after.id).toBe(before.id);
		expect(after.oidc_subject).toBe(dexLocalSubject(LOCAL_ADMIN_USER_ID));
	});

	test("fails, prints no password and changes nothing when the Dex password vanishes before the update", async () => {
		await run();
		const before = await account();
		await t.db
			.updateTable("users")
			.set({ must_change_password: false, granted_role: null, role: "student" })
			.where("id", "=", before.id)
			.execute();
		await openSessions(before.id);
		const auditBefore = await auditRows();
		const hashBefore = storedHash(DEFAULT_EMAIL);
		// Listed, then gone by the time the update arrives.
		const update = vi.spyOn(dex, "updatePassword").mockResolvedValueOnce("not_found");
		let result: Awaited<ReturnType<typeof run>>;
		try {
			result = await run();
		} finally {
			update.mockRestore();
		}
		expect(result.code).toBe(1);
		expect(result.stdout).toBe("");
		expect(result.stderr).not.toBe("");
		expect(storedHash(DEFAULT_EMAIL)).toBe(hashBefore);
		expect(await account()).toMatchObject({
			must_change_password: false,
			granted_role: null,
			role: "student",
		});
		const sessions = await t.db
			.selectFrom("sessions")
			.select("id")
			.where("user_id", "=", before.id)
			.execute();
		expect(sessions).toHaveLength(1);
		expect(await auditRows()).toEqual(auditBefore);
	});

	test("refuses an email another Dex password holds, and makes no account", async () => {
		await dex.createPassword({
			email: DEFAULT_EMAIL,
			username: "someone",
			userId: crypto.randomUUID(),
			hash: "$2b$10$x",
		});
		const { code, stdout, stderr } = await run();
		expect(code).toBe(1);
		expect(stdout).toBe("");
		expect(stderr).toContain("portikus_admin_email");
		const rows = await t.db.selectFrom("users").select("id").execute();
		expect(rows).toEqual([]);
		expect(await auditRows()).toEqual([]);
	});

	test("Dex being down fails with the status only, and changes nothing", async () => {
		fake.failing = true;
		try {
			const { code, stdout, stderr } = await run();
			expect(code).toBe(1);
			expect(stdout).toBe("");
			expect(stderr).toMatch(/gRPC status \d+/);
		} finally {
			fake.failing = false;
		}
		expect(await t.db.selectFrom("users").select("id").execute()).toEqual([]);
	});

	test("refuses bad arguments with status 2", async () => {
		expect((await run("--bogus")).code).toBe(2);
		expect((await run("--email")).code).toBe(2);
		expect((await run("--email", "not-an-address")).code).toBe(2);
		const missing = await runResetAdmin(
			[],
			{ db: t.db, dex, env: {} },
			{ stdout: () => {}, stderr: () => {} },
		);
		expect(missing).toBe(2);
	});
});
