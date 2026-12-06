import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	createApiKey,
	createDexApi,
	createOidcClient,
	createSession,
	DEX_ACCOUNT_ISSUER,
	type DexApi,
	dexLocalSubject,
	hashDexPassword,
	LOCAL_ADMIN_USER_ID,
} from "@portikus/auth";
import {
	type DexGrpcCerts,
	type FakeDexGrpc,
	type MockOidcProvider,
	startFakeDexGrpc,
	startMockOidcProvider,
	writeDexGrpcCerts,
} from "@portikus/auth/testing";
import { createTestDb, dbDescribe, type TestDb } from "@portikus/db/testing";
import { collectingLogger } from "@portikus/observability/testing";
import bcrypt from "bcryptjs";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, beforeEach, expect, test, vi } from "vitest";
import { createAdminSender } from "../account-email/admin-send.js";
import { issueAccountEmailToken } from "../account-email/tokens.js";
import { editDexUser } from "../admin/dex-user-edit.js";
import { toAuthOptions } from "../auth-options.js";
import { buildServer } from "../server.js";
import { failAuditFor } from "../testing/fail-audit.js";
import { PUBLIC_URL, testConfig } from "../testing/test-support.js";

/** A send the next reset email waits in, then succeeds or fails as `release` says. */
const sendHold = vi.hoisted(() => ({
	next: null as null | { entered: () => void; release: Promise<boolean> },
}));
vi.mock("../account-email/send.js", async (importOriginal) => {
	const real = await importOriginal<typeof import("../account-email/send.js")>();
	return {
		...real,
		sendAccountEmail: async (...args: Parameters<typeof real.sendAccountEmail>) => {
			const hold = sendHold.next;
			sendHold.next = null;
			if (hold) {
				hold.entered();
				if (!(await hold.release))
					return { ok: false as const, reason: "failed" as const };
			}
			return real.sendAccountEmail(...args);
		},
	};
});

/**
 * Forgotten password by email (SPEC.md sections 5.3 and 24.13): one answer
 * for every request, throttles, single-use links, the install administrator
 * left out, and every session ended by a completed reset.
 */

const OLD = "the-old-password-here";
const NEW = "a-brand-new-long-password";
const ORIGIN = new URL(PUBLIC_URL).origin;

let testDb: TestDb;
let mock: MockOidcProvider;
let dir: string;
let certs: DexGrpcCerts;
let fake: FakeDexGrpc;
let dex: DexApi;
let app: FastifyInstance;
let mailFile: string;
let lines: Record<string, unknown>[];

/** A pause the API's next Dex listing waits in, after Dex has answered. */
let pauseAfterList: { reached: () => void; release: Promise<void> } | null = null;
/** Makes the API's Dex password updates fail as an unreachable Dex does. */
let failUpdates = false;
/** How many times the API listed Dex's passwords. */
let listCalls = 0;

/** The API's Dex client, with the test's pause and failure points. */
function hookedDex(base: DexApi): DexApi {
	return {
		...base,
		async listPasswords() {
			listCalls++;
			const listed = await base.listPasswords();
			const pause = pauseAfterList;
			pauseAfterList = null;
			if (pause) {
				pause.reached();
				await pause.release;
			}
			return listed;
		},
		async updatePassword(email, hash) {
			if (failUpdates) throw Object.assign(new Error("unavailable"), { code: 14 });
			return base.updatePassword(email, hash);
		},
	};
}

beforeAll(async () => {
	testDb = await createTestDb();
	mock = await startMockOidcProvider({ redirectUris: [`${PUBLIC_URL}/auth/callback`] });
	dir = mkdtempSync(join(tmpdir(), "password-reset-test-"));
	certs = writeDexGrpcCerts(dir);
	fake = await startFakeDexGrpc(certs);
	dex = createDexApi({
		address: fake.address,
		ca: readFileSync(certs.ca),
		cert: readFileSync(certs.clientCert),
		key: readFileSync(certs.clientKey),
	});
});

afterAll(async () => {
	dex.close();
	await fake.close();
	rmSync(dir, { recursive: true, force: true });
	await testDb.close();
	await mock.close();
});

let mailCount = 0;
beforeEach(async () => {
	await testDb.truncate();
	fake.passwords.clear();
	pauseAfterList = null;
	failUpdates = false;
	listCalls = 0;
	sendHold.next = null;
	mailFile = join(dir, `mail-${++mailCount}.jsonl`);
	await switchOn(true);
	const collected = collectingLogger("debug");
	lines = collected.lines;
	const config = testConfig(mock.issuer, { MAIL_CAPTURE_FILE: mailFile });
	app = buildServer({
		db: testDb.db,
		config,
		logger: collected.logger,
		oidc: createOidcClient(toAuthOptions(config)),
		dex: hookedDex(dex),
	});
	await app.ready();
	return async () => {
		await app.close();
	};
});

async function switchOn(on: boolean) {
	await testDb.db.deleteFrom("settings").execute();
	await testDb.db
		.insertInto("settings")
		.values({ id: 1, shutdown_grace_seconds: 600, account_email_enabled: on })
		.execute();
}

/** A Dex local account with a password, as T3 or an administrator would make it. */
async function account(email: string, dexUserId: string = crypto.randomUUID()) {
	await dex.createPassword({
		email,
		username: email.split("@")[0] ?? "x",
		userId: dexUserId,
		hash: await hashDexPassword(OLD),
	});
	const row = await testDb.db
		.insertInto("users")
		.values({
			oidc_issuer: DEX_ACCOUNT_ISSUER,
			oidc_subject: dexLocalSubject(dexUserId),
			email,
			display_name: email,
			role: "student",
			provider_role: "student",
			must_change_password: true,
		})
		.returning("id")
		.executeTakeFirstOrThrow();
	return row.id;
}

function mails(): { to: { address: string }[]; subject: string; text: string }[] {
	try {
		return readFileSync(mailFile, "utf8")
			.trim()
			.split("\n")
			.filter(Boolean)
			.map((line) => JSON.parse(line));
	} catch {
		return [];
	}
}

function requestReset(login: string, ip = "192.0.2.10") {
	return app.inject({
		method: "POST",
		url: "/auth/password-reset",
		headers: { origin: ORIGIN },
		remoteAddress: ip,
		payload: { login },
	});
}

function completeReset(token: string, password = NEW, ip = "192.0.2.20") {
	return app.inject({
		method: "POST",
		url: "/auth/password-reset/complete",
		headers: { origin: ORIGIN },
		remoteAddress: ip,
		payload: { token, password },
	});
}

async function auditRows(action: string) {
	return testDb.db
		.selectFrom("audit_events")
		.select(["target", "result", "metadata"])
		.where("action", "=", action)
		.orderBy("id")
		.execute();
}

/**
 * Every request so far has been decided and audited. A send's last writes
 * (marking its link sent, or revoking it when the send failed) come after
 * its audit row, so a test that reads those closes the API, which waits for
 * the detached work, and rebuilds it.
 */
async function settled(count: number) {
	await vi.waitFor(async () => {
		expect((await auditRows("user.password_reset_requested")).length).toBe(count);
	});
}

function tokenFrom(text: string): string {
	const match = text.match(/\/reset-password#([A-Za-z0-9_-]{43})/);
	if (!match?.[1]) throw new Error("no link in the message");
	return match[1];
}

dbDescribe("asking for a reset link", () => {
	test("a known and an unknown login get the same answer; only the account is mailed", async () => {
		await account("alice@example.edu");
		const known = await requestReset("Alice@Example.edu ");
		const unknown = await requestReset("nobody@example.edu");
		expect(known.statusCode).toBe(202);
		expect(unknown.statusCode).toBe(202);
		expect(known.body).toBe(unknown.body);
		expect(Object.keys(known.headers).sort()).toEqual(
			Object.keys(unknown.headers).sort(),
		);
		await settled(1);
		const sent = mails();
		expect(sent).toHaveLength(1);
		expect(sent[0]?.to).toEqual([{ address: "alice@example.edu", name: "" }]);
		expect(sent[0]?.text).toContain(`${PUBLIC_URL}/reset-password#`);
		const token = tokenFrom(sent[0]?.text ?? "");
		// The token is never audited or logged.
		const rows = await auditRows("user.password_reset_requested");
		expect(JSON.stringify(rows)).not.toContain(token);
		expect(rows[0]?.metadata).toMatchObject({ tokenId: expect.any(String) });
		expect(JSON.stringify(lines)).not.toContain(token);
	});

	test("with account email off nothing is sent and no link is made", async () => {
		await switchOn(false);
		await account("alice@example.edu");
		expect((await requestReset("alice@example.edu")).statusCode).toBe(202);
		// Closing waits for the detached work.
		await app.close();
		expect(mails()).toEqual([]);
		const tokens = await testDb.db
			.selectFrom("account_email_tokens")
			.select("id")
			.execute();
		expect(tokens).toEqual([]);
	});

	test("logins that match no account do not count toward the site-wide cap", async () => {
		for (let i = 0; i < 3; i++) {
			await requestReset(`nobody${i}@example.edu`, `198.51.100.${i}`);
		}
		await app.close();
		const counters = await testDb.db
			.selectFrom("signin_counters")
			.select("key")
			.where("scope", "=", "reset-site")
			.execute();
		expect(counters).toEqual([]);
	});

	test("the site-wide cap still holds back real accounts once full", async () => {
		await account("alice@example.edu");
		await testDb.db
			.insertInto("signin_counters")
			.values({
				scope: "reset-site",
				key: "site",
				window_started_at: new Date(),
				expires_at: new Date(Date.now() + 3_600_000),
				count: 100,
				reported: false,
			})
			.execute();
		expect((await requestReset("alice@example.edu")).statusCode).toBe(202);
		await app.close();
		expect(mails()).toEqual([]);
	});

	test("an anonymous reset preserves a pending invitation", async () => {
		const id = await account("alice@example.edu");
		const invite = await issueAccountEmailToken(testDb.db, {
			userId: id,
			purpose: "invite",
			createdBy: null,
		});
		await requestReset("alice@example.edu");
		await settled(1);
		expect(mails()).toHaveLength(1);
		const live = await testDb.db
			.selectFrom("account_email_tokens")
			.select("purpose")
			.where("user_id", "=", id)
			.where("revoked_at", "is", null)
			.orderBy("purpose")
			.execute();
		expect(live.map((r) => r.purpose)).toEqual(["invite", "reset"]);
		expect((await completeReset(invite.token)).statusCode).toBe(204);
	});

	test("a reset link that could not be sent is revoked and the invitation stays live", async () => {
		const id = await account("alice@example.edu");
		const invite = await issueAccountEmailToken(testDb.db, {
			userId: id,
			purpose: "invite",
			createdBy: null,
		});
		// Mail fails: no capture file, and no SMTP server is set.
		await app.close();
		await rebuild(testConfig(mock.issuer));
		expect((await requestReset("alice@example.edu")).statusCode).toBe(202);
		// Closing waits for the detached send, whose revoke follows its audit row.
		await app.close();
		await rebuild(testConfig(mock.issuer));
		const rows = await testDb.db
			.selectFrom("account_email_tokens")
			.select(["id", "revoked_at"])
			.where("user_id", "=", id)
			.where("purpose", "=", "reset")
			.execute();
		expect(rows.map((r) => r.revoked_at !== null)).toEqual([true]);
		const audits = await auditRows("user.password_reset_requested");
		expect(audits.map((r) => r.result)).toEqual(["failed"]);
		expect(audits[0]?.metadata).toMatchObject({ tokenId: rows[0]?.id });
		expect((await completeReset(invite.token)).statusCode).toBe(204);
	});

	test("a request without the site's origin is refused", async () => {
		const res = await app.inject({
			method: "POST",
			url: "/auth/password-reset",
			headers: { origin: "https://evil.example" },
			payload: { login: "alice@example.edu" },
		});
		expect(res.statusCode).toBe(403);
	});

	test("the install administrator is refused silently", async () => {
		const id = await account("admin@example.edu", LOCAL_ADMIN_USER_ID);
		expect((await requestReset("admin@example.edu")).statusCode).toBe(202);
		await settled(1);
		expect(mails()).toEqual([]);
		const rows = await auditRows("user.password_reset_requested");
		expect(rows[0]).toMatchObject({ target: id, result: "denied" });
	});

	test("one address gets five requests an hour, then 429", async () => {
		for (let i = 0; i < 5; i++) {
			expect((await requestReset(`x${i}@example.edu`)).statusCode).toBe(202);
		}
		expect((await requestReset("x5@example.edu")).statusCode).toBe(429);
		// Another address is not held back.
		expect((await requestReset("x6@example.edu", "198.51.100.1")).statusCode).toBe(202);
	});
});

/** Rebuild the API with another configuration, as the mail tests need. */
async function rebuild(config: ReturnType<typeof testConfig>) {
	app = buildServer({
		db: testDb.db,
		config,
		logger: collectingLogger("debug").logger,
		oidc: createOidcClient(toAuthOptions(config)),
		dex: hookedDex(dex),
	});
	await app.ready();
}

async function accountCount(key: string): Promise<number> {
	const row = await testDb.db
		.selectFrom("signin_counters")
		.select("count")
		.where("scope", "=", "reset-account")
		.where("key", "=", key)
		.executeTakeFirst();
	return row?.count ?? 0;
}

async function liveResetLinks(userId: string) {
	return testDb.db
		.selectFrom("account_email_tokens")
		.select("id")
		.where("user_id", "=", userId)
		.where("purpose", "=", "reset")
		.where("used_at", "is", null)
		.where("revoked_at", "is", null)
		.where("expires_at", ">", new Date())
		.execute();
}

dbDescribe("repeated reset requests (SPEC.md section 5.3)", () => {
	test("reuse a live link: one email, and the allowance is not spent", async () => {
		const id = await account("alice@example.edu");
		for (let i = 0; i < 5; i++) {
			expect(
				(await requestReset("alice@example.edu", `198.51.100.${i}`)).statusCode,
			).toBe(202);
			await settled(i + 1);
		}
		expect(mails()).toHaveLength(1);
		expect(await accountCount("alice@example.edu")).toBe(1);
		expect(await liveResetLinks(id)).toHaveLength(1);
		expect((await completeReset(tokenFrom(mails()[0]?.text ?? ""))).statusCode).toBe(
			204,
		);
	});

	test("a link whose audit row cannot be written does not work", async () => {
		const id = await account("alice@example.edu");
		const restore = await failAuditFor(testDb.db, "user.password_reset_requested");
		try {
			expect((await requestReset("alice@example.edu")).statusCode).toBe(202);
			await vi.waitFor(async () => {
				const revoked = await testDb.db
					.selectFrom("account_email_tokens")
					.select("id")
					.where("user_id", "=", id)
					.where("revoked_at", "is not", null)
					.execute();
				expect(revoked).toHaveLength(1);
			});
		} finally {
			await restore();
		}
		expect(await liveResetLinks(id)).toEqual([]);
		const token = tokenFrom(mails()[0]?.text ?? "");
		expect((await completeReset(token)).statusCode).toBe(400);
	});

	test("requests at the same moment send one link", async () => {
		await account("alice@example.edu");
		let entered = () => {};
		const atSend = new Promise<void>((resolve) => {
			entered = resolve;
		});
		let finish: (ok: boolean) => void = () => {};
		sendHold.next = {
			entered,
			release: new Promise<boolean>((resolve) => {
				finish = resolve;
			}),
		};
		// The first request's link is made and its send held; the others then read Dex and decide.
		await requestReset("alice@example.edu");
		await atSend;
		await Promise.all(
			[1, 2].map((i) => requestReset("alice@example.edu", `198.51.100.${i}`)),
		);
		// Both answer at once, as reuses of the link being sent, while its send is still held.
		await settled(2);
		expect(listCalls).toBe(3);
		const early = await auditRows("user.password_reset_requested");
		expect(early.map((r) => r.metadata)).toEqual([
			expect.objectContaining({ reused: true, stillSending: true }),
			expect.objectContaining({ reused: true, stillSending: true }),
		]);
		finish(true);
		await settled(3);
		expect(mails()).toHaveLength(1);
		expect(await accountCount("alice@example.edu")).toBe(1);
	});

	test("requests sent together send one link", async () => {
		await account("alice@example.edu");
		await Promise.all(
			[0, 1, 2].map((i) => requestReset("alice@example.edu", `198.51.100.${i}`)),
		);
		await settled(3);
		expect(mails()).toHaveLength(1);
		expect(await accountCount("alice@example.edu")).toBe(1);
	});

	test("at the send cap a live link keeps working", async () => {
		const id = await account("alice@example.edu");
		await requestReset("alice@example.edu");
		await settled(1);
		await testDb.db
			.updateTable("signin_counters")
			.set({ count: 3 })
			.where("scope", "=", "reset-account")
			.execute();
		for (let i = 0; i < 3; i++) {
			await requestReset("alice@example.edu", `198.51.100.${i}`);
			await settled(i + 2);
		}
		expect(mails()).toHaveLength(1);
		expect(await liveResetLinks(id)).toHaveLength(1);
		expect((await completeReset(tokenFrom(mails()[0]?.text ?? ""))).statusCode).toBe(
			204,
		);
	});

	test("once the link expires, the next request sends one new link", async () => {
		const start = Date.now();
		vi.useFakeTimers({ toFake: ["Date"] });
		try {
			vi.setSystemTime(start);
			await account("alice@example.edu");
			await requestReset("alice@example.edu");
			await settled(1);
			vi.setSystemTime(start + 31 * 60_000);
			for (let i = 0; i < 3; i++) {
				await requestReset("alice@example.edu", `198.51.100.${i}`);
				await settled(i + 2);
			}
			const sent = mails();
			expect(sent).toHaveLength(2);
			expect(await accountCount("alice@example.edu")).toBe(2);
			expect((await completeReset(tokenFrom(sent[0]?.text ?? ""))).statusCode).toBe(
				400,
			);
			expect((await completeReset(tokenFrom(sent[1]?.text ?? ""))).statusCode).toBe(
				204,
			);
		} finally {
			vi.useRealTimers();
		}
	});

	test("one Dex lookup per issuance, made under the account's lock", async () => {
		await account("alice@example.edu");
		await requestReset("alice@example.edu");
		await settled(1);
		expect(listCalls).toBe(1);
		// A reused link needs the lookup too, to know the address is still current.
		await requestReset("alice@example.edu", "198.51.100.1");
		await settled(2);
		expect(listCalls).toBe(2);
	});

	test("an email change that lands while a request reads Dex leaves no live link", async () => {
		const id = await account("old@example.edu");
		let reached = () => {};
		const atPause = new Promise<void>((resolve) => {
			reached = resolve;
		});
		let release = () => {};
		pauseAfterList = {
			reached,
			release: new Promise<void>((resolve) => {
				release = resolve;
			}),
		};
		await requestReset("old@example.edu");
		// The task has read the old address from Dex under the account's lock.
		await atPause;
		const config = testConfig(mock.issuer, { MAIL_CAPTURE_FILE: mailFile });
		const logger = collectingLogger("debug").logger;
		// The change waits for that lock, then ends every link the request made.
		const edited = editDexUser(
			{
				db: testDb.db,
				dex,
				sender: createAdminSender({ db: testDb.db, config, logger }),
				publicUrl: PUBLIC_URL,
			},
			{ id, actorId: id, body: { email: "new@example.edu" }, metadata: {} },
		);
		release();
		expect(await edited).toMatchObject({ emailed: true });
		// Closing waits for the detached task.
		await app.close();
		expect(await liveResetLinks(id)).toEqual([]);
	});

	test("after an email change only the new address can ask for a link", async () => {
		const id = await account("old@example.edu");
		const config = testConfig(mock.issuer, { MAIL_CAPTURE_FILE: mailFile });
		await editDexUser(
			{
				db: testDb.db,
				dex,
				sender: createAdminSender({
					db: testDb.db,
					config,
					logger: collectingLogger("debug").logger,
				}),
				publicUrl: PUBLIC_URL,
			},
			{ id, actorId: id, body: { email: "new@example.edu" }, metadata: {} },
		);
		const before = mails().length;
		await requestReset("old@example.edu");
		await requestReset("new@example.edu", "198.51.100.1");
		await settled(1);
		const sent = mails().slice(before);
		expect(sent.map((m) => m.to[0]?.address)).toEqual(["new@example.edu"]);
		expect(sent[0]?.text).toContain("/reset-password#");
	});

	test("a request during a send that then fails sends nothing; asking again sends a link", async () => {
		const id = await account("alice@example.edu");
		let entered = () => {};
		const atSend = new Promise<void>((resolve) => {
			entered = resolve;
		});
		let finish: (ok: boolean) => void = () => {};
		sendHold.next = {
			entered,
			release: new Promise<boolean>((resolve) => {
				finish = resolve;
			}),
		};
		await requestReset("alice@example.edu");
		// The first link is issued and its send is under way.
		await atSend;
		await requestReset("alice@example.edu", "198.51.100.1");
		// The second request answers at once as a reuse of the link being sent, without waiting.
		await settled(1);
		finish(false);
		// Closing waits for the failed send, whose revoke follows its audit row.
		await app.close();
		await rebuild(testConfig(mock.issuer, { MAIL_CAPTURE_FILE: mailFile }));
		const audits = await auditRows("user.password_reset_requested");
		expect(audits.map((r) => r.result)).toEqual(["ok", "failed"]);
		expect(audits[0]?.metadata).toMatchObject({ reused: true, stillSending: true });
		expect(mails()).toHaveLength(0);
		expect(await liveResetLinks(id)).toEqual([]);
		// The accepted cost: the person asks again, and this time a link goes out.
		await requestReset("alice@example.edu", "198.51.100.2");
		await settled(3);
		const sent = mails();
		expect(sent).toHaveLength(1);
		expect(await liveResetLinks(id)).toHaveLength(1);
		expect((await completeReset(tokenFrom(sent[0]?.text ?? ""))).statusCode).toBe(204);
	});

	test("a request during a send that succeeds reuses that link and sends nothing", async () => {
		const id = await account("alice@example.edu");
		let entered = () => {};
		const atSend = new Promise<void>((resolve) => {
			entered = resolve;
		});
		let finish: (ok: boolean) => void = () => {};
		sendHold.next = {
			entered,
			release: new Promise<boolean>((resolve) => {
				finish = resolve;
			}),
		};
		await requestReset("alice@example.edu");
		await atSend;
		await requestReset("alice@example.edu", "198.51.100.1");
		await vi.waitFor(() => expect(listCalls).toBe(2));
		finish(true);
		await settled(2);
		expect(mails()).toHaveLength(1);
		expect(await accountCount("alice@example.edu")).toBe(1);
		expect(await liveResetLinks(id)).toHaveLength(1);
		const audits = await auditRows("user.password_reset_requested");
		expect(
			audits.filter((r) => (r.metadata as { reused?: boolean }).reused),
		).toHaveLength(1);
	});
});

dbDescribe("completing a reset", () => {
	async function linkFor(email: string) {
		const id = await account(email);
		const issued = await issueAccountEmailToken(testDb.db, {
			userId: id,
			purpose: "reset",
			createdBy: null,
		});
		return { id, token: issued.token, tokenId: issued.id };
	}

	test("sets the password, ends every session, clears the flag and starts none", async () => {
		const { id, token, tokenId } = await linkFor("alice@example.edu");
		await createSession(testDb.db, id, 3600, { method: "oidc", courseUserId: null });
		const other = await issueAccountEmailToken(testDb.db, {
			userId: id,
			purpose: "invite",
			createdBy: null,
		});

		const res = await completeReset(token);
		expect(res.statusCode).toBe(204);
		expect(res.headers["set-cookie"]).toBeUndefined();

		const hash = fake.passwords.get("alice@example.edu")?.hash.toString("utf8") ?? "";
		expect(await bcrypt.compare(NEW, hash)).toBe(true);
		const sessions = await testDb.db
			.selectFrom("sessions")
			.select("id")
			.where("user_id", "=", id)
			.execute();
		expect(sessions).toEqual([]);
		const user = await testDb.db
			.selectFrom("users")
			.select("must_change_password")
			.where("id", "=", id)
			.executeTakeFirstOrThrow();
		expect(user.must_change_password).toBe(false);
		// Other links are revoked.
		expect((await completeReset(other.token)).statusCode).toBe(400);

		const rows = await auditRows("user.password_reset_by_email");
		expect(rows).toHaveLength(1);
		expect(rows[0]?.metadata).toMatchObject({ tokenId });
		expect(JSON.stringify(rows)).not.toContain(token);
		await vi.waitFor(() => {
			expect(mails().map((m) => m.subject)).toEqual([
				"Your Portikus password was changed",
			]);
		});
		expect(mails()[0]?.to).toEqual([{ address: "alice@example.edu", name: "" }]);
	});

	test("revokes the person's API keys, audited, and a failed reset keeps them", async () => {
		const { id, token } = await linkFor("alice@example.edu");
		await testDb.db
			.updateTable("users")
			.set({ role: "instructor" })
			.where("id", "=", id)
			.execute();
		const made = await createApiKey(testDb.db, id, {
			name: "Laptop",
			scope: "read",
			periodDays: 30,
		});
		if (!made.ok) throw new Error(made.reason);
		const revokedAt = async () =>
			(
				await testDb.db
					.selectFrom("api_keys")
					.select("revoked_at")
					.where("id", "=", made.key.id)
					.executeTakeFirstOrThrow()
			).revoked_at;

		// Dex refusing the new password rolls the whole reset back.
		const held = [...fake.passwords.entries()];
		fake.passwords.clear();
		expect((await completeReset(token)).statusCode).toBe(400);
		expect(await revokedAt()).toBeNull();

		for (const [email, password] of held) fake.passwords.set(email, password);
		expect((await completeReset(token)).statusCode).toBe(204);
		expect(await revokedAt()).not.toBeNull();
		expect(await auditRows("api_key.revoked")).toEqual([
			expect.objectContaining({
				target: id,
				metadata: expect.objectContaining({
					keyId: made.key.id,
					reason: "password_reset",
				}),
			}),
		]);
	});

	test.each(["reset", "invite"] as const)(
		"racing completions of one %s link: exactly one succeeds",
		async (purpose) => {
			const id = await account("alice@example.edu");
			const issued = await issueAccountEmailToken(testDb.db, {
				userId: id,
				purpose,
				createdBy: null,
			});
			const results = await Promise.all(
				[0, 1, 2, 3].map((i) =>
					completeReset(issued.token, `racing-password-number-${i}`, `198.51.100.${i}`),
				),
			);
			expect(results.map((r) => r.statusCode).sort()).toEqual([204, 400, 400, 400]);
			expect(await auditRows("user.password_reset_by_email")).toHaveLength(1);
		},
	);

	test("a forced Dex failure leaves the account gated and a retry completes", async () => {
		const { id, token } = await linkFor("alice@example.edu");
		await testDb.db
			.updateTable("users")
			.set({ must_change_password: false })
			.where("id", "=", id)
			.execute();
		await createSession(testDb.db, id, 3600, { method: "oidc", courseUserId: null });
		const other = await issueAccountEmailToken(testDb.db, {
			userId: id,
			purpose: "invite",
			createdBy: null,
		});
		const gated = async () =>
			(
				await testDb.db
					.selectFrom("users")
					.select("must_change_password")
					.where("id", "=", id)
					.executeTakeFirstOrThrow()
			).must_change_password;

		failUpdates = true;
		const failed = await completeReset(token);
		expect(failed.statusCode).toBe(503);
		expect(failed.json().code).toBe("DEX_UNAVAILABLE");
		expect(await gated()).toBe(true);
		const sessions = await testDb.db
			.selectFrom("sessions")
			.select("id")
			.where("user_id", "=", id)
			.execute();
		expect(sessions).toEqual([]);
		expect(await auditRows("user.password_reset_by_email")).toEqual([]);

		failUpdates = false;
		expect((await completeReset(token)).statusCode).toBe(204);
		expect(await gated()).toBe(false);
		const hash = fake.passwords.get("alice@example.edu")?.hash.toString("utf8") ?? "";
		expect(await bcrypt.compare(NEW, hash)).toBe(true);
		expect(await auditRows("user.password_reset_by_email")).toHaveLength(1);
		// The other link ended with the first try and stays ended.
		expect((await completeReset(other.token)).statusCode).toBe(400);
	});

	test("a link works once", async () => {
		const { token } = await linkFor("alice@example.edu");
		expect((await completeReset(token)).statusCode).toBe(204);
		const again = await completeReset(token, "yet-another-long-password");
		expect(again.statusCode).toBe(400);
		expect(again.json().code).toBe("RESET_LINK_INVALID");
	});

	test("a weak or breached password is refused without using up the link", async () => {
		const { token } = await linkFor("alice@example.edu");
		expect((await completeReset(token, "short")).statusCode).toBe(400);
		expect((await completeReset(token, "PASSWORDPASSWORD")).statusCode).toBe(400);
		expect((await completeReset(token)).statusCode).toBe(204);
	});

	// Each request bcrypt-hashes the new password before the link is checked,
	// so 22 requests are 22 hashes of CPU work; a loaded machine needs the room.
	test("twenty wrong links in ten minutes from one address, then 429", {
		timeout: 60_000,
	}, async () => {
		const { token } = await linkFor("alice@example.edu");
		for (let i = 0; i < 20; i++) {
			expect((await completeReset("b".repeat(43))).statusCode).toBe(400);
		}
		expect((await completeReset(token)).statusCode).toBe(429);
		expect((await completeReset(token, NEW, "198.51.100.9")).statusCode).toBe(204);
	});
});
