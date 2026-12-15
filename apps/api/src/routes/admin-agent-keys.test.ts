import { randomBytes } from "node:crypto";
import { DEX_ACCOUNT_ISSUER } from "@portikus/auth";
import { CookieJar, csrfHeaders, loginAs } from "@portikus/auth/testing";
import {
	AGENT_KEY_UPLOAD_MAX_ROWS,
	AgentKeyList,
	AgentKeyUploadResult,
} from "@portikus/contracts";
import { dbTest } from "@portikus/db/testing";
import { beforeEach, describe, expect } from "vitest";
import { openAgentKey, sealAgentKey } from "../agent-keys/store.js";
import { sealAiKey } from "../ai/settings.js";
import {
	ageProof,
	localAdministrator,
	proveStepUp,
	sendAs,
} from "../testing/step-up.js";
import { PUBLIC_URL, testConfig, useApiWorld } from "../testing/test-support.js";

/**
 * Per-student coding-agent provider keys on the admin page (SPEC.md sections
 * 10.6 and 24.8): upload a CSV per provider, list by hint only, revoke by
 * deleting the row. Every key is built at run time; none is real.
 */

const world = useApiWorld();
const CONFIG = testConfig("http://127.0.0.1:1/unused");

let carol: CookieJar;
let alice: CookieJar;

function anthropicKey(): string {
	return `sk-ant-test-${randomBytes(20).toString("hex")}`;
}

function openaiKey(): string {
	return `sk-test-${randomBytes(20).toString("hex")}`;
}

beforeEach(async () => {
	carol = new CookieJar();
	alice = new CookieJar();
	await loginAs(world.app, "carol", carol);
	await loginAs(world.app, "alice", alice);
	await loginAs(world.app, "bob", new CookieJar());
});

async function idOf(subject: string): Promise<string> {
	const row = await world.db
		.selectFrom("users")
		.select("id")
		.where("oidc_subject", "=", subject)
		.executeTakeFirstOrThrow();
	return row.id;
}

function upload(jar: CookieJar, provider: string, csv: string) {
	return world.app.inject({
		method: "POST",
		url: "/admin/agent-keys/upload",
		headers: csrfHeaders(jar, PUBLIC_URL),
		payload: { provider, csv },
	});
}

function list(jar: CookieJar = carol) {
	return world.app.inject({
		method: "GET",
		url: "/admin/agent-keys",
		headers: { cookie: jar.cookieHeader() },
	});
}

function revoke(jar: CookieJar, userId: string, provider: string) {
	return world.app.inject({
		method: "DELETE",
		url: `/admin/agent-keys/${userId}/${provider}`,
		headers: csrfHeaders(jar, PUBLIC_URL),
	});
}

/** The stored key for a student and provider, opened, or null when there is none. */
async function keyFor(
	userId: string,
	provider: "anthropic" | "openai",
): Promise<string | null> {
	const row = await world.db
		.selectFrom("agent_provider_keys")
		.select("key_sealed")
		.where("user_id", "=", userId)
		.where("provider", "=", provider)
		.executeTakeFirst();
	return row ? openAgentKey(CONFIG, userId, provider, row.key_sealed) : null;
}

function csv(...rows: string[][]): string {
	return `${["login,key", ...rows.map((r) => r.join(","))].join("\r\n")}\r\n`;
}

async function stored() {
	return world.db
		.selectFrom("agent_provider_keys")
		.selectAll()
		.orderBy("provider")
		.execute();
}

async function auditOf(action: string) {
	return world.db
		.selectFrom("audit_events")
		.select(["actor", "target", "metadata"])
		.where("action", "=", action)
		.orderBy("id")
		.execute();
}

describe("upload", () => {
	dbTest(
		"a student's key is sealed, kept by its last four characters and audited by them",
		async () => {
			const key = anthropicKey();
			const res = await upload(carol, "anthropic", csv(["Alice@Example.edu", key]));
			expect(res.statusCode, res.body).toBe(200);
			const result = AgentKeyUploadResult.parse(res.json());
			expect(result.rows).toEqual([
				{
					line: 2,
					login: "Alice@Example.edu",
					outcome: "issued",
					keyHint: key.slice(-4),
					reason: null,
				},
			]);
			const alice = await idOf("alice");
			const [row] = await stored();
			expect(row?.user_id).toBe(alice);
			expect(row?.key_hint).toBe(key.slice(-4));
			expect(row?.key_sealed).not.toContain(key);
			expect(row?.issued_by).toBe(await idOf("carol"));
			expect(openAgentKey(CONFIG, alice, "anthropic", row?.key_sealed ?? "")).toBe(key);
			const audit = await auditOf("agent_key.issued");
			expect(audit).toEqual([
				{
					actor: `user:${await idOf("carol")}`,
					target: `user:${alice}`,
					metadata: { provider: "anthropic", keyHint: key.slice(-4), replaced: false },
				},
			]);
			expect(res.body).not.toContain(key);
		},
	);

	dbTest("a second upload replaces the key and its issue time", async () => {
		await upload(carol, "openai", csv(["alice@example.edu", openaiKey()]));
		const [first] = await stored();
		await world.db
			.updateTable("agent_provider_keys")
			.set({ issued_at: new Date("2026-01-01T00:00:00Z") })
			.execute();
		const next = openaiKey();
		const res = await upload(carol, "openai", csv(["alice@example.edu", next]));
		expect(res.json().rows[0]).toMatchObject({
			outcome: "replaced",
			keyHint: next.slice(-4),
		});
		const [row] = await stored();
		expect(row?.key_sealed).not.toBe(first?.key_sealed);
		expect(row?.issued_at.getTime()).toBeGreaterThan(Date.parse("2026-01-02"));
		expect(await keyFor(await idOf("alice"), "openai")).toBe(next);
	});

	dbTest(
		"two uploads for one student at once give one issued and one replaced, each audited as such (SPEC.md 24.8)",
		async () => {
			const alice = await idOf("alice");
			for (let round = 0; round < 6; round++) {
				await world.db.deleteFrom("agent_provider_keys").execute();
				await world.db
					.deleteFrom("audit_events")
					.where("action", "=", "agent_key.issued")
					.execute();
				const results = await Promise.all([
					upload(carol, "openai", csv(["alice@example.edu", openaiKey()])),
					upload(carol, "openai", csv(["alice@example.edu", openaiKey()])),
				]);
				const outcomes = results.map((res) => res.json().rows[0].outcome).sort();
				expect(outcomes, `round ${round}`).toEqual(["issued", "replaced"]);
				const audit = await auditOf("agent_key.issued");
				expect(
					audit.map((row) => row.metadata?.replaced).sort(),
					`round ${round}`,
				).toEqual([false, true]);
				expect(await stored()).toHaveLength(1);
				expect((await stored())[0]?.user_id).toBe(alice);
			}
		},
	);

	dbTest("a Portikus account may be named by its username", async () => {
		await world.db
			.updateTable("users")
			.set({ oidc_issuer: DEX_ACCOUNT_ISSUER, preferred_username: "Bobby" })
			.where("oidc_subject", "=", "bob")
			.execute();
		const res = await upload(carol, "openai", csv(["bobby", openaiKey()]));
		expect(res.json().rows[0].outcome).toBe("issued");
		expect((await stored())[0]?.user_id).toBe(await idOf("bob"));
	});

	dbTest(
		"a login that merely contains sk- (risk-management@..., disk-usage01) is a login, not a key",
		async () => {
			await loginAs(world.app, "erin", new CookieJar());
			await world.db
				.updateTable("users")
				.set({ email: "risk-management@uni.edu" })
				.where("oidc_subject", "=", "alice")
				.execute();
			await world.db
				.updateTable("users")
				.set({ email: "ask-me@x.org" })
				.where("oidc_subject", "=", "erin")
				.execute();
			await world.db
				.updateTable("users")
				.set({ oidc_issuer: DEX_ACCOUNT_ISSUER, preferred_username: "disk-usage01" })
				.where("oidc_subject", "=", "bob")
				.execute();
			const res = await upload(
				carol,
				"anthropic",
				csv(
					["risk-management@uni.edu", anthropicKey()],
					["ask-me@x.org", anthropicKey()],
					["disk-usage01", anthropicKey()],
					// Glued to a word, so no key: refused as an unknown login, but its
					// long run after sk- is never echoed.
					["brisk-management-and-compliance-office@uni.edu", anthropicKey()],
				),
			);
			expect(res.statusCode, res.body).toBe(200);
			const rows = res.json().rows as {
				login: string;
				outcome: string;
				reason: string | null;
			}[];
			expect(rows.map((r) => [r.login, r.outcome, r.reason])).toEqual([
				["risk-management@uni.edu", "issued", null],
				["ask-me@x.org", "issued", null],
				["disk-usage01", "issued", null],
				["(not shown)", "refused", "No account has this login."],
			]);
			expect(await stored()).toHaveLength(3);
		},
	);

	dbTest(
		"each bad row is refused on its own and the good rows are stored",
		async () => {
			await world.db
				.updateTable("users")
				.set({ role: "instructor" })
				.where("oidc_subject", "=", "bob")
				.execute();
			const swapped = anthropicKey();
			const rows: string[][] = [
				["alice@example.edu", anthropicKey()],
				["nobody@example.edu", anthropicKey()],
				["bob@example.edu", anthropicKey()],
				["carol@example.edu", anthropicKey()],
				["alice@example.edu", anthropicKey()],
				["", anthropicKey()],
				["someone@example.edu", "short"],
				[swapped, "alice@example.edu"],
				["alice@example.edu", openaiKey(), "extra"],
			];
			const res = await upload(carol, "anthropic", csv(...rows));
			expect(res.statusCode).toBe(200);
			const outcome = res
				.json()
				.rows.map((r: { outcome: string; reason: string }) => [r.outcome, r.reason]);
			expect(outcome).toEqual([
				["issued", null],
				["refused", "No account has this login."],
				["refused", "Keys are only for student accounts."],
				["refused", "Keys are only for student accounts."],
				["refused", "Repeats row 2."],
				["refused", "The login is empty."],
				["refused", "The key must be 16 to 400 characters with no spaces."],
				["refused", "The login column holds a key; the columns are login, then key."],
				["refused", "The row has 3 fields; the header has 2."],
			]);
			// A key in the login column is never echoed back.
			expect(res.body).not.toContain(swapped);
			expect(await stored()).toHaveLength(1);
		},
	);

	dbTest("a key of the other provider is refused", async () => {
		const asOpenai = await upload(
			carol,
			"openai",
			csv(["alice@example.edu", anthropicKey()]),
		);
		expect(asOpenai.json().rows[0].reason).toBe(
			"This is an Anthropic key, not an OpenAI key.",
		);
		const asAnthropic = await upload(
			carol,
			"anthropic",
			csv(["alice@example.edu", openaiKey()]),
		);
		expect(asAnthropic.json().rows[0].reason).toMatch(/not an Anthropic key/);
		expect(await stored()).toEqual([]);
	});

	dbTest("an OpenAI key must start with sk-", async () => {
		const res = await upload(
			carol,
			"openai",
			csv(["alice@example.edu", `proj_${randomBytes(20).toString("hex")}`]),
		);
		expect(res.json().rows[0]).toMatchObject({
			outcome: "refused",
			reason: "This is not an OpenAI key; OpenAI keys start with sk-.",
		});
		expect(await stored()).toEqual([]);
	});

	dbTest(
		"a key in the login column is never sent back, whatever else is wrong with the row",
		async () => {
			const keys = [
				anthropicKey(),
				anthropicKey(),
				anthropicKey(),
				anthropicKey(),
				anthropicKey(),
			];
			const text = [
				"login,key",
				// A row that is only the key.
				keys[0],
				// The key first, then the login and an empty column.
				`${keys[1]},alice@example.edu,`,
				// The key behind a stray quote, and behind "Bearer ".
				`'${keys[2]},alice@example.edu`,
				`Bearer ${keys[3]},alice@example.edu`,
				// Not a login of any shape: shown as a placeholder.
				`x${keys[4]}y!,alice@example.edu`,
				"<b>odd</b>,short",
				"",
			].join("\r\n");
			const res = await upload(carol, "anthropic", text);
			expect(res.statusCode, res.body).toBe(200);
			for (const key of keys) expect(res.body).not.toContain(key.slice(12));
			const rows = res.json().rows as {
				login: string;
				outcome: string;
				reason: string;
			}[];
			expect(rows.map((r) => r.outcome)).toEqual(Array(6).fill("refused"));
			expect(rows.map((r) => r.login)).toEqual(Array(6).fill("(not shown)"));
			expect(rows[2]?.reason).toBe(
				"The login column holds a key; the columns are login, then key.",
			);
			expect(rows[3]?.reason).toBe(
				"The login column holds a key; the columns are login, then key.",
			);
			expect(await stored()).toEqual([]);
		},
	);

	dbTest(
		"a refused login that looks like an email or a username is shown",
		async () => {
			const res = await upload(
				carol,
				"anthropic",
				csv(["nobody@example.edu", anthropicKey()], ["some.user_1", anthropicKey()]),
			);
			expect(res.json().rows.map((r: { login: string }) => r.login)).toEqual([
				"nobody@example.edu",
				"some.user_1",
			]);
		},
	);

	dbTest("the server's own shared key is refused for a student", async () => {
		const shared = anthropicKey();
		process.env.ANTHROPIC_API_KEY = shared;
		try {
			const res = await upload(carol, "anthropic", csv(["alice@example.edu", shared]));
			expect(res.json().rows[0].reason).toMatch(/server's own shared key/);
		} finally {
			delete process.env.ANTHROPIC_API_KEY;
		}
		expect(await stored()).toEqual([]);
	});

	dbTest("a key repeated within the file is refused on every later row", async () => {
		const key = anthropicKey();
		const res = await upload(
			carol,
			"anthropic",
			csv(["alice@example.edu", key], ["bob@example.edu", key]),
		);
		const rows = AgentKeyUploadResult.parse(res.json()).rows;
		expect(rows.map((r) => r.outcome)).toEqual(["issued", "refused"]);
		expect(rows[1]?.reason).toBe(
			"The same key is on row 2; each student needs a key of their own.",
		);
		expect(await keyFor(await idOf("bob"), "anthropic")).toBeNull();
	});

	dbTest("the built-in AI's key, unsealed from settings, is refused", async () => {
		const key = openaiKey();
		await world.db
			.updateTable("ai_settings")
			.set({ key_sealed: sealAiKey(CONFIG, key), key_hint: key.slice(-4) })
			.execute();
		const res = await upload(carol, "openai", csv(["alice@example.edu", key]));
		const [row] = AgentKeyUploadResult.parse(res.json()).rows;
		expect(row?.outcome).toBe("refused");
		expect(row?.reason).toBe(
			"This is the built-in AI's key; each student needs a key of their own.",
		);
		expect(await stored()).toEqual([]);
	});

	dbTest(
		"a key another student already holds is refused, and its holder may be issued it again",
		async () => {
			const key = anthropicKey();
			await upload(carol, "anthropic", csv(["alice@example.edu", key]));
			const bob = await upload(carol, "anthropic", csv(["bob@example.edu", key]));
			const [refused] = AgentKeyUploadResult.parse(bob.json()).rows;
			expect(refused?.outcome).toBe("refused");
			expect(refused?.reason).toBe(
				"Another student already holds this key; each student needs a key of their own.",
			);
			expect(await keyFor(await idOf("bob"), "anthropic")).toBeNull();
			const again = await upload(carol, "anthropic", csv(["alice@example.edu", key]));
			expect(AgentKeyUploadResult.parse(again.json()).rows[0]?.outcome).toBe(
				"replaced",
			);
		},
	);

	dbTest(
		"two uploads at once of one key for two students issue it to only one (SPEC.md 10.6, 24.8)",
		async () => {
			for (let round = 0; round < 6; round++) {
				await world.db.deleteFrom("agent_provider_keys").execute();
				const key = anthropicKey();
				const results = await Promise.all([
					upload(carol, "anthropic", csv(["alice@example.edu", key])),
					upload(carol, "anthropic", csv(["bob@example.edu", key])),
				]);
				const rows = results.map(
					(res) => AgentKeyUploadResult.parse(res.json()).rows[0],
				);
				expect(rows.map((row) => row?.outcome).sort(), `round ${round}`).toEqual([
					"issued",
					"refused",
				]);
				expect(rows.find((row) => row?.outcome === "refused")?.reason).toBe(
					"Another student already holds this key; each student needs a key of their own.",
				);
				expect(await stored(), `round ${round}`).toHaveLength(1);
			}
		},
	);

	dbTest(
		"uploads at once for the same student, and for another provider, still succeed",
		async () => {
			const results = await Promise.all([
				upload(carol, "anthropic", csv(["alice@example.edu", anthropicKey()])),
				upload(carol, "anthropic", csv(["alice@example.edu", anthropicKey()])),
				upload(carol, "openai", csv(["bob@example.edu", openaiKey()])),
			]);
			const outcomes = results.map((res) => res.json().rows[0].outcome);
			expect(outcomes.slice(0, 2).sort()).toEqual(["issued", "replaced"]);
			expect(outcomes[2]).toBe("issued");
			expect(await stored()).toHaveLength(2);
		},
	);

	dbTest(
		"an upload waits for a built-in AI key save in progress and refuses the key it saves",
		async () => {
			const key = openaiKey();
			let finished = false;
			let pending: ReturnType<typeof upload> | null = null;
			// Holds the same row lock the built-in key save takes (admin-ai.ts).
			await world.db.transaction().execute(async (trx) => {
				await trx
					.selectFrom("ai_settings")
					.select("id")
					.where("id", "=", 1)
					.forUpdate()
					.execute();
				pending = upload(carol, "openai", csv(["alice@example.edu", key]));
				void pending.then(() => {
					finished = true;
				});
				await new Promise((resolve) => setTimeout(resolve, 300));
				expect(finished).toBe(false);
				await trx
					.updateTable("ai_settings")
					.set({ key_sealed: sealAiKey(CONFIG, key), key_hint: key.slice(-4) })
					.execute();
			});
			const res = await (pending as unknown as ReturnType<typeof upload>);
			const [row] = AgentKeyUploadResult.parse(res.json()).rows;
			expect(row?.outcome).toBe("refused");
			expect(row?.reason).toBe(
				"This is the built-in AI's key; each student needs a key of their own.",
			);
			expect(await stored()).toEqual([]);
		},
	);

	dbTest(
		"a bad provider, a bad header, an empty file, and a file too big or too long are refused whole",
		async () => {
			const bad = await upload(
				carol,
				"gemini",
				csv(["alice@example.edu", anthropicKey()]),
			);
			expect(bad.statusCode).toBe(400);
			const header = await upload(
				carol,
				"openai",
				"email,key\r\nalice@example.edu,x\r\n",
			);
			expect(header.statusCode).toBe(400);
			expect(header.json().message).toMatch(/header must be login,key/);
			const empty = await upload(carol, "openai", "login,key\r\n");
			expect(empty.json().message).toMatch(/no rows after the header/);
			const big = await upload(
				carol,
				"openai",
				`login,key\r\n${"a".repeat(65 * 1024)}`,
			);
			expect(big.statusCode).toBe(400);
			const many = Array.from({ length: AGENT_KEY_UPLOAD_MAX_ROWS + 1 }, (_, i) => [
				`p${i}@x.edu`,
				"k",
			]);
			const long = await upload(carol, "openai", csv(...many));
			expect(long.statusCode).toBe(400);
			expect(long.json().message).toMatch(/at most 2000/);
			expect(await stored()).toEqual([]);
		},
	);
});

describe("list and revoke", () => {
	dbTest(
		"the list shows the name, the provider and the hint, never the key",
		async () => {
			const key = anthropicKey();
			await upload(carol, "anthropic", csv(["alice@example.edu", key]));
			const res = await list();
			expect(res.statusCode).toBe(200);
			expect(res.headers["cache-control"]).toBe("no-store");
			const view = AgentKeyList.parse(res.json());
			expect(view.keys).toEqual([
				{
					userId: await idOf("alice"),
					name: "Alice Student",
					email: "alice@example.edu",
					provider: "anthropic",
					keyHint: key.slice(-4),
					issuedAt: expect.any(String),
				},
			]);
			const sealed = (await stored())[0]?.key_sealed ?? "";
			expect(res.body).not.toContain(key);
			expect(res.body).not.toContain(sealed);
		},
	);

	dbTest(
		"revoke deletes the row, audits the hint and leaves the other provider's key",
		async () => {
			const key = anthropicKey();
			await upload(carol, "anthropic", csv(["alice@example.edu", key]));
			await upload(carol, "openai", csv(["alice@example.edu", openaiKey()]));
			const alice = await idOf("alice");
			const res = await revoke(carol, alice, "anthropic");
			expect(res.statusCode).toBe(204);
			expect((await stored()).map((r) => r.provider)).toEqual(["openai"]);
			expect(await keyFor(alice, "anthropic")).toBeNull();
			expect(await auditOf("agent_key.revoked")).toEqual([
				{
					actor: `user:${await idOf("carol")}`,
					target: `user:${alice}`,
					metadata: { provider: "anthropic", keyHint: key.slice(-4) },
				},
			]);
			expect((await revoke(carol, alice, "anthropic")).statusCode).toBe(404);
			expect((await revoke(carol, alice, "gemini")).statusCode).toBe(400);
		},
	);
});

describe("who may", () => {
	dbTest("a student is refused every route", async () => {
		await upload(carol, "anthropic", csv(["alice@example.edu", anthropicKey()]));
		const own = await idOf("alice");
		expect((await list(alice)).statusCode).toBe(403);
		const mine = await upload(alice, "openai", csv(["alice@example.edu", openaiKey()]));
		expect(mine.statusCode).toBe(403);
		expect((await revoke(alice, own, "anthropic")).statusCode).toBe(403);
		expect(await stored()).toHaveLength(1);
	});

	dbTest("upload and revoke need a proof from the last 30 minutes", async () => {
		const admin = await localAdministrator(world.app, world.db);
		await ageProof(world.db, admin.id);
		const body = { provider: "openai", csv: csv(["alice@example.edu", openaiKey()]) };
		const refused = await sendAs(
			world.app,
			admin.jar,
			"POST",
			"/admin/agent-keys/upload",
			body,
		);
		expect(refused.statusCode).toBe(403);
		expect(refused.json().stepUp).toEqual({ kind: "window" });
		expect(await stored()).toEqual([]);
		await proveStepUp(world.app, admin);
		const done = await sendAs(
			world.app,
			admin.jar,
			"POST",
			"/admin/agent-keys/upload",
			body,
		);
		expect(done.statusCode, done.body).toBe(200);

		await ageProof(world.db, admin.id);
		const url = `/admin/agent-keys/${await idOf("alice")}/openai`;
		const kept = await sendAs(world.app, admin.jar, "DELETE", url);
		expect(kept.statusCode).toBe(403);
		expect(await stored()).toHaveLength(1);
		await proveStepUp(world.app, admin);
		expect((await sendAs(world.app, admin.jar, "DELETE", url)).statusCode).toBe(204);
	});
});

describe("sealing", () => {
	dbTest("a seal opens only for its owner and provider", async () => {
		const key = anthropicKey();
		const alice = await idOf("alice");
		const bob = await idOf("bob");
		const sealed = sealAgentKey(CONFIG, alice, "anthropic", key);
		expect(sealed).not.toContain(key);
		expect(openAgentKey(CONFIG, alice, "anthropic", sealed)).toBe(key);
		expect(openAgentKey(CONFIG, bob, "anthropic", sealed)).toBeNull();
		expect(openAgentKey(CONFIG, alice, "openai", sealed)).toBeNull();
		// A row copied onto another person never opens as theirs.
		await world.db
			.insertInto("agent_provider_keys")
			.values({
				user_id: bob,
				provider: "anthropic",
				key_sealed: sealed,
				key_hint: "abcd",
			})
			.execute();
		expect(await keyFor(bob, "anthropic")).toBeNull();
		const other = { SECOND_FACTOR_KEY: "6a".repeat(32) };
		expect(openAgentKey(other, alice, "anthropic", sealed)).toBeNull();
	});
});
