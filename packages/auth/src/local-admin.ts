import { type Database, migrateToLatest, recordAudit } from "@portikus/db";
import type { Kysely } from "kysely";
import { revokeApiKeys } from "./api-keys.js";
import { type DexApi, generateDexPassword, hashDexPassword } from "./dex-api.js";
import { DEX_ACCOUNT_ISSUER, dexLocalSubject } from "./dex-subject.js";
import { precreateDexAccount } from "./links.js";
import { resetSecondFactor } from "./second-factor.js";

/**
 * The local administrator every install has (SPEC.md section 5.1;
 * ADR 0031). Its Dex user ID is a constant, so `reset-admin` can
 * always find both its password and its Portikus account.
 */
export const LOCAL_ADMIN_USER_ID = "local-admin";

/** Exit codes of `reset-admin --if-missing` when the account exists (SPEC.md section 5.1). */
const EXIT_EXISTS_FLAG_SET = 10;
const EXIT_EXISTS_FLAG_CLEAR = 11;

/** Dex dropped the password between the lookup and the update; nothing changed. */
export class LocalAdminPasswordGone extends Error {
	constructor() {
		super("the Dex password disappeared during the reset; nothing changed, try again");
	}
}

/** Dex already holds another password with the email the new one needs. */
export class LocalAdminEmailTaken extends Error {
	constructor() {
		super(
			"another Dex password already uses this email; choose another with --email (portikus_admin_email)",
		);
	}
}

interface ResetLocalAdminInput {
	db: Kysely<Database>;
	dex: DexApi;
	/** PUBLIC_URL, for the default email admin@<host>. */
	publicUrl: string;
	email?: string | undefined;
	/** Do nothing when the account exists, even disabled. */
	ifMissing?: boolean;
}

type ResetLocalAdminResult =
	| { outcome: "created" | "reset"; userId: string; email: string; password: string }
	| { outcome: "exists"; mustChangePassword: boolean };

/**
 * Give the local administrator a new one-time password, restore its
 * administrator grant, re-enable it, set the flag, clear its second
 * factors, end its sessions, and revoke its API keys for good: a key
 * copied before the reset must not work again once the password is set.
 * The password is returned for the caller to write to the root-only file;
 * it is never logged or audited.
 */
export async function resetLocalAdmin(
	input: ResetLocalAdminInput,
): Promise<ResetLocalAdminResult> {
	const { db, dex } = input;
	const subject = dexLocalSubject(LOCAL_ADMIN_USER_ID);
	const account = await db
		.selectFrom("users")
		.select(["id", "email", "must_change_password"])
		.where("oidc_issuer", "=", DEX_ACCOUNT_ISSUER)
		.where("oidc_subject", "=", subject)
		.executeTakeFirst();
	if (account && input.ifMissing) {
		return { outcome: "exists", mustChangePassword: account.must_change_password };
	}

	const existing = (await dex.listPasswords()).find(
		(p) => p.userId === LOCAL_ADMIN_USER_ID,
	);
	const email =
		existing?.email ??
		input.email ??
		account?.email ??
		`admin@${new URL(input.publicUrl).hostname}`;
	const password = generateDexPassword();
	const hash = await hashDexPassword(password);

	const userId = await db.transaction().execute(async (trx) => {
		const now = new Date().toISOString();
		let id: string;
		if (account) {
			id = account.id;
			await trx
				.updateTable("users")
				.set({
					disabled_at: null,
					granted_role: "administrator",
					// The grant is the highest role, so the effective role is too.
					role: "administrator",
					must_change_password: true,
					updated_at: now,
				})
				.where("id", "=", id)
				.execute();
		} else {
			id = await precreateDexAccount(trx, {
				userId: LOCAL_ADMIN_USER_ID,
				email,
				username: "admin",
				displayName: "Local administrator",
				role: "administrator",
				mustChangePassword: true,
			});
		}
		// The recovery path for a lost second factor too (SPEC.md section 24.13).
		if (account) await resetSecondFactor(trx, id, "host:root");
		await trx.deleteFrom("sessions").where("user_id", "=", id).execute();
		await trx
			.updateTable("preview_sessions")
			.set({ revoked_at: now })
			.where("user_id", "=", id)
			.where("revoked_at", "is", null)
			.execute();
		// No person did this, so the key records its owner as the one who revoked it.
		for (const key of await revokeApiKeys(trx, { userId: id }, id)) {
			await recordAudit(trx, {
				actor: "host:root",
				target: id,
				action: "api_key.revoked",
				result: "ok",
				metadata: { reason: "local_admin_reset", keyId: key.id, name: key.name },
			});
		}
		await recordAudit(trx, {
			actor: "host:root",
			target: id,
			action: account ? "local_admin.reset" : "local_admin.created",
			result: "ok",
			metadata: {},
		});
		// Last, so a refusal rolls the account back with it.
		if (existing) {
			const updated = await dex.updatePassword(existing.email, hash);
			if (updated === "not_found") throw new LocalAdminPasswordGone();
		} else {
			const created = await dex.createPassword({
				email,
				username: "admin",
				userId: LOCAL_ADMIN_USER_ID,
				hash,
			});
			if (created === "already_exists") throw new LocalAdminEmailTaken();
		}
		return id;
	});

	return { outcome: account ? "reset" : "created", userId, email, password };
}

/** Where `runResetAdmin` writes: standard output gets the password and nothing else. */
export interface ResetAdminIo {
	stdout: (text: string) => void;
	stderr: (text: string) => void;
}

/** What `runResetAdmin` needs from the process, so tests can pass their own. */
export interface ResetAdminDeps {
	db: Kysely<Database>;
	dex: DexApi;
	env: { PUBLIC_URL?: string | undefined };
}

/**
 * The command behind `portikus reset-admin` (SPEC.md section 5.1). Standard output
 * carries only the password, which the caller pipes into the root-only
 * file; every other message goes to standard error. Returns the exit code:
 * 0 with a new password, 10 or 11 when `--if-missing` found the account
 * with the flag set or clear, 1 on failure, 2 for bad arguments. It
 * applies any pending migrations first, as the API does when it starts.
 */
export async function runResetAdmin(
	args: string[],
	deps: ResetAdminDeps,
	io: ResetAdminIo,
): Promise<number> {
	const parsed = parseResetAdminArgs(args);
	if (typeof parsed === "string") {
		io.stderr(`${parsed}\nusage: reset-admin [--if-missing] [--email <address>]\n`);
		return 2;
	}
	const { PUBLIC_URL: publicUrl } = deps.env;
	if (!publicUrl) {
		io.stderr("PUBLIC_URL must be set\n");
		return 2;
	}
	// After an upgrade the API may not have migrated yet; on an old schema the
	// lookup would miss the administrator and reset its password (SPEC.md 5.1).
	try {
		const applied = await migrateToLatest(deps.db);
		if (applied.length > 0) io.stderr(`Applied migrations: ${applied.join(", ")}\n`);
	} catch {
		io.stderr(
			"The database schema could not be brought up to date; nothing changed. Start the API (systemctl start portikus-api), then try again.\n",
		);
		return 1;
	}
	try {
		const result = await resetLocalAdmin({
			db: deps.db,
			dex: deps.dex,
			publicUrl,
			email: parsed.email,
			ifMissing: parsed.ifMissing,
		});
		if (result.outcome === "exists") {
			io.stderr("The local administrator exists; nothing changed.\n");
			return result.mustChangePassword ? EXIT_EXISTS_FLAG_SET : EXIT_EXISTS_FLAG_CLEAR;
		}
		io.stdout(`${result.password}\n`);
		io.stderr(`Local administrator ${result.email} ${result.outcome}.\n`);
		return 0;
	} catch (err) {
		if (err instanceof LocalAdminEmailTaken || err instanceof LocalAdminPasswordGone) {
			io.stderr(`${err.message}\n`);
			return 1;
		}
		// The gRPC status only: the failed call carried a password hash.
		const code = (err as { code?: unknown }).code;
		if (typeof code === "number") {
			io.stderr(`Dex could not be reached (gRPC status ${code}).\n`);
			return 1;
		}
		throw err;
	}
}

function parseResetAdminArgs(
	args: string[],
): { ifMissing: boolean; email: string | undefined } | string {
	let ifMissing = false;
	let email: string | undefined;
	for (let i = 0; i < args.length; i++) {
		const arg = args[i];
		if (arg === "--if-missing") {
			ifMissing = true;
		} else if (arg === "--email") {
			const value = args[++i];
			if (!value || !/^[^\s@]+@[^\s@]+$/.test(value)) return "--email needs an address";
			email = value.toLowerCase();
		} else {
			return `unknown argument: ${arg}`;
		}
	}
	return { ifMissing, email };
}
