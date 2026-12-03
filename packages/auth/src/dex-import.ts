/**
 * The one-time import of the retired users file into Dex's storage
 * (ADR 0028, ADR 0028). Every entry keeps its bcrypt hash
 * and user ID, so its subject, and so its Portikus account and workspace,
 * stay the same. A password made through the gRPC API carries no groups, so
 * an instructor or administrator in the file becomes that account's
 * `granted_role`. The import runs at most once per site, and never into a
 * Dex that already holds passwords.
 */
import { type Database, recordAudit } from "@portikus/db";
import { errorMessage } from "@portikus/observability";
import { type Kysely, sql } from "kysely";
import type { DexApi } from "./dex-api.js";
import { DEX_ACCOUNT_ISSUER, dexLocalSubject } from "./dex-subject.js";
import { precreateDexAccount } from "./links.js";
import { grantAdministrator, grantInstructor } from "./roles.js";
import type { Role } from "./types.js";

export interface ImportedUser {
	username: string;
	email: string;
	displayName: string;
	userId: string;
	passwordHash: string;
	role: Role;
}

export type DexImportReport =
	| { status: "already_imported"; at: string }
	| { status: "skipped"; passwordsInDex: number }
	| {
			status: "imported";
			usernames: string[];
			granted: string[];
			precreated: string[];
	  };

const ACTOR = "operator:dex-import";
/** The audit row that marks the import as done for this site, for good. */
const IMPORTED = "dex.users_imported";

async function importedAt(db: Kysely<Database>): Promise<string | null> {
	const row = await db
		.selectFrom("audit_events")
		.select("at")
		.where("action", "=", IMPORTED)
		.where("result", "=", "ok")
		.orderBy("id")
		.executeTakeFirst();
	return row ? new Date(row.at).toISOString() : null;
}
const ROLES = new Set(["student", "instructor", "administrator"]);

function field(entry: Record<string, unknown>, name: string, i: number): string {
	const value = entry[name];
	if (typeof value !== "string" || value === "") {
		throw new Error(`users[${i}].${name} must be a non-empty string`);
	}
	return value;
}

/** Validate a version 1 users file; throws naming the entry, never a hash. */
export function parseUsersFile(raw: unknown): ImportedUser[] {
	const file = raw as { version?: unknown; users?: unknown } | null;
	if (file?.version !== 1 || !Array.isArray(file.users) || file.users.length === 0) {
		throw new Error("the users file must be version 1 with at least one user");
	}
	return file.users.map((u: Record<string, unknown>, i) => {
		const role = field(u, "role", i);
		if (!ROLES.has(role)) throw new Error(`users[${i}].role is not a known role`);
		return {
			username: field(u, "username", i),
			email: field(u, "email", i),
			displayName: field(u, "displayName", i),
			userId: field(u, "userId", i),
			passwordHash: field(u, "passwordHash", i),
			role: role as ImportedUser["role"],
		};
	});
}

/**
 * Set the grant on the account Dex will sign this user into, creating the
 * account first when they have never signed in. A disabled account is left
 * alone. Returns what it did.
 */
async function grant(
	trx: Kysely<Database>,
	user: ImportedUser & { role: "instructor" | "administrator" },
): Promise<"granted" | "precreated" | "unchanged"> {
	const row = await trx
		.selectFrom("users")
		.select(["id", "granted_role", "disabled_at"])
		.where("oidc_issuer", "=", DEX_ACCOUNT_ISSUER)
		.where("oidc_subject", "=", dexLocalSubject(user.userId))
		.forUpdate()
		.executeTakeFirst();
	if (!row) {
		const id = await precreateDexAccount(trx, {
			userId: user.userId,
			email: user.email,
			username: user.username,
			displayName: user.displayName,
			role: user.role,
		});
		await audit(trx, id, { from: null, to: user.role });
		return "precreated";
	}
	// An administrator grant is never lowered to instructor.
	if (
		row.disabled_at !== null ||
		row.granted_role === user.role ||
		row.granted_role === "administrator"
	) {
		return "unchanged";
	}
	const result =
		user.role === "administrator"
			? await grantAdministrator(trx, row.id)
			: await grantInstructor(trx, row.id);
	if (!result.ok) return "unchanged";
	if (result.from === result.to) {
		// Already that role from the file's groups, which Dex will not send: keep it as a grant.
		await trx
			.updateTable("users")
			.set({ granted_role: user.role, updated_at: new Date().toISOString() })
			.where("id", "=", row.id)
			.execute();
	}
	await audit(trx, row.id, { from: result.from, to: result.to });
	return "granted";
}

function audit(
	trx: Kysely<Database>,
	target: string,
	change: { from: string | null; to: string },
) {
	return recordAudit(trx, {
		actor: ACTOR,
		target,
		action: "user.role_changed",
		result: "ok",
		metadata: { ...change, source: "import" },
	});
}

/** Takes the import lock for this transaction, then reads when the site was imported, if ever. */
async function lockImport(trx: Kysely<Database>): Promise<string | null> {
	await sql`select pg_advisory_xact_lock(hashtext(${IMPORTED}))`.execute(trx);
	return importedAt(trx);
}

/** Grants every instructor and administrator in the file; students need no grant. */
async function grantStaff(
	trx: Kysely<Database>,
	users: ImportedUser[],
): Promise<{ granted: string[]; precreated: string[] }> {
	const granted: string[] = [];
	const precreated: string[] = [];
	for (const user of users) {
		if (user.role === "student") continue;
		const result = await grant(trx, { ...user, role: user.role });
		if (result === "granted") granted.push(user.username);
		if (result === "precreated") precreated.push(user.username);
	}
	return { granted, precreated };
}

/** Creates each user's Dex password, adding it to `created` so a failure can delete it again. */
async function createPasswords(
	dex: DexApi,
	users: ImportedUser[],
	created: ImportedUser[],
): Promise<void> {
	for (const user of users) {
		const result = await dex.createPassword({
			email: user.email,
			username: user.username,
			userId: user.userId,
			hash: user.passwordHash,
		});
		if (result === "already_exists") {
			throw new Error(`Dex already has a password for ${user.username}`);
		}
		created.push(user);
	}
}

/**
 * Import every user into an empty Dex, and their grants into Portikus, all
 * or nothing, and at most once per site: the run that succeeds writes an
 * audit row with its grants, and every later run stops at that row, so an
 * administrator who removes every Dex user does not bring the file back.
 * A failure deletes the passwords this run created and rolls the grants
 * back, so the next run starts again from an empty Dex.
 */
export async function importUsersFile(
	db: Kysely<Database>,
	dex: DexApi,
	users: ImportedUser[],
): Promise<DexImportReport> {
	const at = await importedAt(db);
	if (at !== null) return { status: "already_imported", at };
	const existing = await dex.listPasswords();
	if (existing.length > 0) {
		// Mark the site imported too, so a Dex emptied later never gets the file.
		return await db.transaction().execute(async (trx) => {
			const done = await lockImport(trx);
			if (done !== null) return { status: "already_imported", at: done } as const;
			await recordAudit(trx, {
				actor: ACTOR,
				target: "dex",
				action: IMPORTED,
				result: "ok",
				metadata: { skipped: true, passwordsInDex: existing.length },
			});
			return { status: "skipped", passwordsInDex: existing.length } as const;
		});
	}

	const created: ImportedUser[] = [];
	try {
		return await db.transaction().execute(async (trx) => {
			// One import at a time; the second waits here, then sees the marker.
			const done = await lockImport(trx);
			if (done !== null) return { status: "already_imported", at: done } as const;
			const { granted, precreated } = await grantStaff(trx, users);
			await createPasswords(dex, users, created);
			await recordAudit(trx, {
				actor: ACTOR,
				target: "dex",
				action: IMPORTED,
				result: "ok",
				metadata: { users: users.length },
			});
			return {
				status: "imported",
				usernames: users.map((u) => u.username),
				granted,
				precreated,
			} as const;
		});
	} catch (err) {
		const leftBehind: string[] = [];
		for (const user of created) {
			await dex.deletePassword(user.email).catch(() => {
				leftBehind.push(user.username);
			});
		}
		if (leftBehind.length === 0) throw err;
		throw new Error(
			`${errorMessage(err)}; ` +
				`could not remove these Dex passwords again, delete them before the next run: ${leftBehind.join(", ")}`,
			{ cause: err },
		);
	}
}

/** The plain-text report the command prints: usernames only. */
export function formatImportReport(report: DexImportReport): string {
	if (report.status === "already_imported") {
		return `The users file was already imported on ${report.at}; it is retired and nothing was imported.\n`;
	}
	if (report.status === "skipped") {
		return `Dex already holds ${report.passwordsInDex} passwords; nothing imported.\n`;
	}
	const list = (names: string[]) => (names.length > 0 ? names.join(", ") : "none");
	return [
		`Imported into Dex: ${list(report.usernames)}`,
		`Grants set: ${list(report.granted)}`,
		`Accounts created for a grant: ${list(report.precreated)}`,
		"",
	].join("\n");
}
