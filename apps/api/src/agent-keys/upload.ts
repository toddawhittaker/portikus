import { DEX_ACCOUNT_ISSUER } from "@portikus/auth";
import type { ApiConfig } from "@portikus/config";
import {
	AGENT_KEY_COLUMNS,
	AGENT_KEY_UPLOAD_MAX_BYTES,
	AGENT_KEY_UPLOAD_MAX_ROWS,
	type AgentKeyProvider,
	CsvError,
	parseCsv,
} from "@portikus/contracts";
import type { Database } from "@portikus/db";
import { type Kysely, sql } from "kysely";
import { openAiKey } from "../ai/settings.js";
import { openAgentKey } from "./store.js";

/**
 * Reading and checking a key upload (SPEC.md section 10.6). A row names an
 * account by the email or Portikus username the account import uses, and
 * carries that student's key for the upload's provider. Nothing here writes.
 */

/** A whole-file problem: the file is refused before any row is looked at. */
export class KeyFileError extends Error {}

interface KeyFileRow {
	line: number;
	login: string;
	key: string;
	fieldCount: number;
}

/** What to do with one row: store the key for this account, or why not. */
type CheckedRow =
	| { line: number; login: string; userId: string; key: string; refused: null }
	| { line: number; login: string; refused: string };

// Printable ASCII without spaces, as every provider key is.
const KEY_SHAPE = /^[\x21-\x7e]{16,400}$/;
const ANTHROPIC_PREFIX = "sk-ant-";
const OPENAI_PREFIX = "sk-";

// A provider key in a cell: a token that starts with sk- (not the tail of a
// word, as in risk-management@uni.edu or disk-usage01) and has a key's length
// and a digit, as every provider key does (sk-ant-api03-...). It may sit behind
// a quote, "Bearer " or other stray text.
const KEY_TOKEN = /(?<![A-Za-z0-9])sk-(?=[\w-]*\d)[\w-]{20,}/i;
// Any long run after sk-, even glued to a word: never echoed back, whatever the cell is.
const KEY_RUN = /sk-[\w-]{20,}/i;
const EMAIL = /^[^\s@"'<>,]{1,64}@[^\s@"'<>,]{1,190}$/;
const USERNAME = /^[A-Za-z0-9._-]{1,64}$/;

/** What a result shows for a login that is not a plain email or username. */
const LOGIN_NOT_SHOWN = "(not shown)";

/**
 * The login as the upload result may show it: only an email or a username.
 * Anything else, a key put in the wrong column above all, is never sent back.
 */
function shownLogin(login: string): string {
	if (login === "") return "";
	if (KEY_RUN.test(login)) return LOGIN_NOT_SHOWN;
	return EMAIL.test(login) || USERNAME.test(login) ? login : LOGIN_NOT_SHOWN;
}

/** The data rows of a key file, or KeyFileError for a bad file. */
export function readKeyFile(text: string): KeyFileRow[] {
	if (Buffer.byteLength(text, "utf8") > AGENT_KEY_UPLOAD_MAX_BYTES) {
		throw new KeyFileError("The file is larger than 64 KB.");
	}
	let records: string[][];
	try {
		records = parseCsv(text);
	} catch (err) {
		if (err instanceof CsvError) throw new KeyFileError(err.message);
		throw err;
	}
	const [header, ...data] = records;
	if (!header) throw new KeyFileError("The file is empty.");
	const names = header.map((cell) => cell.trim().toLowerCase());
	if (names.join(",") !== AGENT_KEY_COLUMNS.join(",")) {
		throw new KeyFileError(
			`The header must be ${AGENT_KEY_COLUMNS.join(",")}, with no other columns.`,
		);
	}
	if (data.length === 0)
		throw new KeyFileError("The file has no rows after the header.");
	if (data.length > AGENT_KEY_UPLOAD_MAX_ROWS) {
		throw new KeyFileError(
			`The file has ${data.length} rows; at most ${AGENT_KEY_UPLOAD_MAX_ROWS} are allowed.`,
		);
	}
	return data.map((record, index) => ({
		line: index + 2,
		login: (record[0] ?? "").trim(),
		key: (record[1] ?? "").trim(),
		fieldCount: record.length,
	}));
}

/** Why the key cannot be this provider's, or null. Never repeats the key. */
function keyProblem(
	key: string,
	provider: AgentKeyProvider,
	inUse: KeysInUse,
): string | null {
	if (!KEY_SHAPE.test(key)) {
		return "The key must be 16 to 400 characters with no spaces.";
	}
	if (provider === "anthropic" && !key.startsWith(ANTHROPIC_PREFIX)) {
		return "This is not an Anthropic key; Anthropic keys start with sk-ant-.";
	}
	if (provider === "openai" && key.startsWith(ANTHROPIC_PREFIX)) {
		return "This is an Anthropic key, not an OpenAI key.";
	}
	if (provider === "openai" && !key.startsWith(OPENAI_PREFIX)) {
		return "This is not an OpenAI key; OpenAI keys start with sk-.";
	}
	if (inUse.shared.includes(key)) {
		return `This is the server's own shared key; ${OWN_KEY}`;
	}
	if (key === inUse.builtIn) {
		return `This is the built-in AI's key; ${OWN_KEY}`;
	}
	return null;
}

/** Keys a student's upload must not repeat (SPEC.md section 10.6). */
export interface KeysInUse {
	/** The API's own shared keys, from its environment. */
	shared: readonly string[];
	/** The built-in AI's key, unsealed from its settings, if one opens. */
	builtIn: string | null;
	/** Each key this provider's students hold now, to the student holding it. */
	held: ReadonlyMap<string, string>;
}

const OWN_KEY = "each student needs a key of their own.";

/**
 * The keys in use that an upload for this provider must not hand out again:
 * the shared and built-in AI keys, and every student's stored key for the
 * provider, unsealed (an institution holds hundreds at most).
 */
export async function keysInUse(
	db: Kysely<Database>,
	config: Pick<ApiConfig, "SECOND_FACTOR_KEY">,
	provider: AgentKeyProvider,
	shared: readonly string[],
): Promise<KeysInUse> {
	const settings = await db
		.selectFrom("ai_settings")
		.select("key_sealed")
		.executeTakeFirst();
	const sealed = settings?.key_sealed ?? null;
	const rows = await db
		.selectFrom("agent_provider_keys")
		.select(["user_id", "key_sealed"])
		.where("provider", "=", provider)
		.execute();
	const held = new Map<string, string>();
	for (const row of rows) {
		const key = openAgentKey(config, row.user_id, provider, row.key_sealed);
		if (key !== null) held.set(key, row.user_id);
	}
	return {
		shared,
		builtIn: sealed === null ? null : openAiKey(config, sealed),
		held,
	};
}

interface Account {
	id: string;
	role: string;
}

/** Accounts each login names: by email, or by a Portikus account's username. */
async function accountsByLogin(
	db: Kysely<Database>,
	logins: string[],
): Promise<Map<string, Account[]>> {
	const found = new Map<string, Account[]>();
	if (logins.length === 0) return found;
	const rows = await db
		.selectFrom("users")
		.select([
			"id",
			"role",
			sql<string | null>`lower(email)`.as("email"),
			sql<string | null>`case when oidc_issuer = ${DEX_ACCOUNT_ISSUER}
				then lower(preferred_username) end`.as("username"),
		])
		.where((eb) =>
			eb.or([
				eb(sql`lower(email)`, "in", logins),
				eb.and([
					eb("oidc_issuer", "=", DEX_ACCOUNT_ISSUER),
					eb(sql`lower(preferred_username)`, "in", logins),
				]),
			]),
		)
		.execute();
	for (const row of rows) {
		for (const login of new Set([row.email, row.username])) {
			if (login === null || !logins.includes(login)) continue;
			found.set(login, [...(found.get(login) ?? []), { id: row.id, role: row.role }]);
		}
	}
	return found;
}

/**
 * Check every row: the shape of its key, that no other row, student, shared
 * or built-in AI key has it, the account it names, and that the account is a
 * student's. Keys are only for students, since a key reaches
 * only its owner's own workspace and staff have no course spending to cap.
 */
export async function checkKeyRows(
	db: Kysely<Database>,
	provider: AgentKeyProvider,
	rows: KeyFileRow[],
	inUse: KeysInUse,
): Promise<CheckedRow[]> {
	const logins = [...new Set(rows.map((r) => r.login.toLowerCase()).filter(Boolean))];
	const accounts = await accountsByLogin(db, logins);
	const seen = new Map<string, number>();
	const seenKey = new Map<string, number>();
	const seenAccount = new Map<string, number>();
	return rows.map((row) => {
		const refuse = (refused: string): CheckedRow => ({
			line: row.line,
			login: shownLogin(row.login),
			refused,
		});
		// First, so a misplaced key gets the reason that names the mistake.
		if (KEY_TOKEN.test(row.login)) {
			return refuse("The login column holds a key; the columns are login, then key.");
		}
		if (row.fieldCount !== AGENT_KEY_COLUMNS.length) {
			return refuse(`The row has ${row.fieldCount} fields; the header has 2.`);
		}
		if (!row.login) return refuse("The login is empty.");
		const login = row.login.toLowerCase();
		const earlier = seen.get(login);
		if (earlier !== undefined) return refuse(`Repeats row ${earlier}.`);
		seen.set(login, row.line);
		const problem = keyProblem(row.key, provider, inUse);
		if (problem) return refuse(problem);
		const sameKey = seenKey.get(row.key);
		if (sameKey !== undefined) {
			return refuse(`The same key is on row ${sameKey}; ${OWN_KEY}`);
		}
		seenKey.set(row.key, row.line);
		const matches = accounts.get(login) ?? [];
		if (matches.length === 0) return refuse("No account has this login.");
		if (matches.length > 1) {
			return refuse("More than one account has this login.");
		}
		const [account] = matches as [Account];
		if (account.role !== "student")
			return refuse("Keys are only for student accounts.");
		const sameAccount = seenAccount.get(account.id);
		if (sameAccount !== undefined) {
			return refuse(`Names the same account as row ${sameAccount}.`);
		}
		seenAccount.set(account.id, row.line);
		const holder = inUse.held.get(row.key);
		if (holder !== undefined && holder !== account.id) {
			return refuse(`Another student already holds this key; ${OWN_KEY}`);
		}
		return {
			line: row.line,
			login: row.login,
			userId: account.id,
			key: row.key,
			refused: null,
		};
	});
}
