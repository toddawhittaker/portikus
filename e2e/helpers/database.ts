import { test } from "@playwright/test";
import pg from "pg";
import { TEST_DATABASE_URL } from "../ports";

/** The lock for specs that change the one row in the settings table. */
export const SETTINGS_ROW_LOCK = "e2e-settings-row";

/** Held shared by specs that need the microphone, and alone by the spec that turns it off. */
export const VOICE_SWITCH_LOCK = "e2e-voice-switch";

/**
 * Held shared by specs that need code help on for both languages, and alone
 * by the specs that change the language set.
 */
export const CODE_HELP_SWITCH_LOCK = "e2e-code-help-switch";

/** The stored form of every code-help language that has shipped (e2e cannot import the contracts). */
export const CODE_HELP_ALL_LANGUAGES = "{python,typescript}";

/**
 * Take a lock that every Playwright worker shares, for a spec that changes
 * site-wide state other workers would see: `--repeat-each` puts each repeat
 * of a serial group on its own worker. Take it in `beforeAll` and release it
 * in `afterAll`, which runs after the last page closes, so no page of one
 * holder is still saving while the next holder runs. A PostgreSQL advisory
 * lock lives with its connection, so a crashed worker releases it.
 */
async function lockSharedState(
	name: string,
	{ shared = false }: { shared?: boolean } = {},
): Promise<() => Promise<void>> {
	const client = new pg.Client({ connectionString: TEST_DATABASE_URL });
	await client.connect();
	// Shared holders run alongside each other; an exclusive holder waits for them all.
	const lock = shared ? "pg_advisory_lock_shared" : "pg_advisory_lock";
	await client.query(`select ${lock}(hashtext($1))`, [name]);
	return async () => {
		await client.end();
	};
}

/** The longest a test or hook waits for another spec to let go of a lock. */
const LOCK_WAIT_MS = 600_000;

/**
 * `lockSharedState` with the wait kept out of the caller's budget. Another
 * spec may hold the lock for its whole file, so how long the wait takes says
 * nothing about the caller: a 30-second test or hook that waited inside its
 * own budget timed out under load.
 *
 * `testInfo.setTimeout` changes the budget of whatever is running, but
 * `testInfo.timeout` reads only the test's own. In a test or `beforeEach`,
 * which run on the test's budget, that budget is raised by exactly the time
 * waited, so the caller's own work keeps what it had. Any other hook
 * (`beforeAll`, `afterAll`, `afterEach`) runs on a budget of its own that
 * cannot be read, so that hook gets LOCK_WAIT_MS in all, for its waits and
 * its work.
 */
export async function holdSharedState(
	name: string,
	options: { shared?: boolean } = {},
): Promise<() => Promise<void>> {
	const info = test.info();
	const budget = info.timeout;
	const started = Date.now();
	info.setTimeout(budget + LOCK_WAIT_MS);
	// `setTimeout` moved `timeout` only if the test's own budget is running; 0 means no timeout.
	const onTestBudget = budget === 0 || info.timeout !== budget;
	if (budget === 0) info.setTimeout(0);
	else if (!onTestBudget) info.setTimeout(LOCK_WAIT_MS);
	const release = await lockSharedState(name, options);
	if (budget > 0 && onTestBudget) info.setTimeout(budget + (Date.now() - started));
	return release;
}

/** Run one statement on the test database. A client per call needs no teardown. */
export async function query<T extends pg.QueryResultRow = pg.QueryResultRow>(
	text: string,
	values: unknown[] = [],
): Promise<T[]> {
	const client = new pg.Client({ connectionString: TEST_DATABASE_URL });
	await client.connect();
	try {
		const result = await client.query<T>(text, values);
		return result.rows;
	} finally {
		await client.end();
	}
}

/** Put code help back on for every language; call while holding the settings row lock. */
export async function resetCodeHelpLanguages(): Promise<void> {
	await query("update settings set code_help_languages = $1 where id = 1", [
		CODE_HELP_ALL_LANGUAGES,
	]);
}

/**
 * Insert `count` audit events for one made-up target, each a second after the
 * one before, so the newest has the highest id and `n` in its metadata. Giving
 * each test its own target keeps other tests' rows out of the filtered view.
 * Returns the new ids, oldest first.
 */
export async function seedAuditEvents(
	target: string,
	count: number,
): Promise<number[]> {
	const rows = await query<{ id: string }>(
		`insert into audit_events (actor, target, action, result, metadata, at)
		 select 'system', $1, 'workspace.stop_requested', 'success',
		        jsonb_build_object('n', n), now() - make_interval(secs => $2 - n)
		 from generate_series(1, $2::int) as n
		 order by n returning id`,
		[target, count],
	);
	return rows.map((row) => Number(row.id));
}
