/**
 * Carrying LDAP accounts over to a new directory server or user base DN
 * from the Sign-in tab (SPEC.md sections 20.1, 24.13): every LDAP account
 * takes the new directory's namespace, so setup's guard then passes for
 * exactly that directory, and LDAP sign-in waits for setup to apply it.
 */
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEX_ACCOUNT_ISSUER, dexSubject } from "@portikus/auth";
import {
	CookieJar,
	csrfHeaders,
	loginAs,
	type MockOidcProvider,
	startMockOidcProvider,
} from "@portikus/auth/testing";
import type { SiteView } from "@portikus/contracts";
import { createTestDb, dbDescribe, type TestDb } from "@portikus/db/testing";
import { afterAll, afterEach, beforeAll, beforeEach, expect, test } from "vitest";
import { REMOVED_NAMESPACE } from "../site/removed-namespace.js";
import { upstreamIssuerOf } from "../site/signin.js";
import { buildTestServer, PUBLIC_URL } from "../testing/test-support.js";

let testDb: TestDb;
let mock: MockOidcProvider;
let dir = "";
let jobsDir = "";
let viewFile = "";

const VIEW: SiteView = {
	version: 1,
	apt: true,
	host: "portikus.example.edu",
	port: 443,
	previewSuffix: "preview.portikus.example.edu",
	previewSuffixSetByHand: false,
	provider: "ldap",
	entraTenantId: null,
	googleDomains: [],
	oidcIssuer: null,
	clientId: null,
	clientSecretSet: false,
	groupsClaim: "groups",
	groups: { student: "students", instructor: "teachers", admin: "admins" },
	certificateSource: "internal",
	ldapHost: "ad.example.edu",
	ldapUserBaseDn: "ou=People,dc=example,dc=edu",
};
const OLD_NS = "ldap:ad.example.edu:636/ou=people,dc=example,dc=edu";
const NEW_NS = "ldap:ad2.example.edu:3269/ou=people,dc=example,dc=edu";
const MOVE = {
	host: "AD2.example.edu:3269",
	userBaseDn: "OU=People, dc=example,dc=edu",
	samePeople: true,
};

beforeAll(async () => {
	testDb = await createTestDb();
	mock = await startMockOidcProvider({ redirectUris: [`${PUBLIC_URL}/auth/callback`] });
});

afterAll(async () => {
	await testDb.close();
	await mock.close();
});

beforeEach(async () => {
	await testDb.truncate();
	dir = await mkdtemp(join(tmpdir(), "admin-signin-ldap-"));
	jobsDir = join(dir, "site-jobs");
	viewFile = join(dir, "site-view.json");
	await mkdir(join(jobsDir, "status"), { recursive: true });
	await putView();
});

afterEach(async () => {
	if (dir) await rm(dir, { recursive: true, force: true });
});

async function putView(view: Partial<SiteView> = {}): Promise<void> {
	await writeFile(viewFile, JSON.stringify({ ...VIEW, ...view }));
}

async function signIn(who: string, overrides: Record<string, unknown> = {}) {
	const app = buildTestServer(testDb.db, mock.issuer, {
		SITE_JOBS_DIR: jobsDir,
		SITE_VIEW_FILE: viewFile,
		...overrides,
	});
	const jar = new CookieJar();
	await loginAs(app, who, jar);
	const carryOver = (payload: unknown) =>
		app.inject({
			method: "POST",
			url: "/admin/signin/ldap-carry-over",
			headers: csrfHeaders(jar, PUBLIC_URL),
			payload: payload as object,
		});
	return { app, carryOver };
}

async function person(
	connector: string,
	upstream: string | null,
): Promise<{ id: string; subject: string }> {
	const subject = dexSubject(`uid=p${Math.random().toString(36).slice(2)}`, connector);
	const row = await testDb.db
		.insertInto("users")
		.values({
			oidc_issuer: DEX_ACCOUNT_ISSUER,
			oidc_subject: subject,
			email: null,
			display_name: "Someone",
			role: "student",
			upstream_issuer: upstream,
		})
		.returning("id")
		.executeTakeFirstOrThrow();
	return { id: row.id, subject };
}

async function namespaceOf(id: string): Promise<string | null> {
	const row = await testDb.db
		.selectFrom("users")
		.select("upstream_issuer")
		.where("id", "=", id)
		.executeTakeFirstOrThrow();
	return row.upstream_issuer;
}

async function carriedRows() {
	return testDb.db
		.selectFrom("audit_events")
		.select(["actor", "target", "result", "metadata"])
		.where("action", "=", "settings.signin_accounts_carried")
		.execute();
}

dbDescribe("LDAP carry-over", () => {
	test("every LDAP account takes the new directory, and nothing else moves", async () => {
		const bound = await person("ldap", OLD_NS);
		const unbound = await person("ldap", null);
		const removed = await person("ldap", REMOVED_NAMESPACE);
		const local = await person("local", "local");
		const oidc = await person("oidc", "oidc:https://login.example.edu");
		const { app, carryOver } = await signIn("carol");

		const res = await carryOver(MOVE);
		expect(res.statusCode, res.body).toBe(200);
		expect(res.json()).toEqual({ accounts: 2 });
		expect(await namespaceOf(bound.id)).toBe(NEW_NS);
		expect(await namespaceOf(unbound.id)).toBe(NEW_NS);
		// A removed account is never bound again.
		expect(await namespaceOf(removed.id)).toBe(REMOVED_NAMESPACE);
		expect(await namespaceOf(local.id)).toBe("local");
		expect(await namespaceOf(oidc.id)).toBe("oidc:https://login.example.edu");

		const carol = await testDb.db
			.selectFrom("users")
			.select("id")
			.where("oidc_subject", "=", "carol")
			.executeTakeFirstOrThrow();
		expect(await carriedRows()).toEqual([
			{
				actor: `user:${carol.id}`,
				target: "ldap",
				result: "ok",
				metadata: { connector: "ldap", upstreamIssuer: NEW_NS, accounts: 2 },
			},
		]);
		// No root job is asked for: setup applies the directory itself.
		expect((await readdir(jobsDir)).filter((n) => n.startsWith("request-"))).toEqual(
			[],
		);
		await app.close();
	});

	test("the carried namespace is the one sign-in records once setup applies the directory", async () => {
		const ann = await person("ldap", OLD_NS);
		const { app, carryOver } = await signIn("carol");
		expect((await carryOver(MOVE)).statusCode).toBe(200);
		const identity = { issuer: DEX_ACCOUNT_ISSUER, subject: ann.subject };
		// Until then the view in force names the old directory, so sign-in is refused.
		expect(upstreamIssuerOf(VIEW, identity)).not.toBe(await namespaceOf(ann.id));
		const applied = { ...VIEW, ldapHost: "ad2.example.edu:3269" };
		expect(upstreamIssuerOf(applied, identity)).toBe(await namespaceOf(ann.id));
		await app.close();
	});

	test("the directory in force, however it is written, carries nothing", async () => {
		await person("ldap", OLD_NS);
		const { app, carryOver } = await signIn("carol");
		const res = await carryOver({
			host: "AD.Example.EDU:636",
			userBaseDn: "OU=People , DC=example,dc=edu",
			samePeople: true,
		});
		expect(res.statusCode).toBe(400);
		expect(res.json().message).toContain("directory in force");
		expect(await carriedRows()).toEqual([]);
		await app.close();
	});

	test("a mistaken carry-over can be carried back to the directory in force", async () => {
		const ann = await person("ldap", OLD_NS);
		const { app, carryOver } = await signIn("carol");
		const wrong = await carryOver({ ...MOVE, host: "typo.example.edu" });
		expect(wrong.statusCode, wrong.body).toBe(200);
		const wrongNs = "ldap:typo.example.edu:636/ou=people,dc=example,dc=edu";
		expect(await namespaceOf(ann.id)).toBe(wrongNs);
		// Sign-in is refused now: the directory in force is not the one Ann is bound to.
		const identity = { issuer: DEX_ACCOUNT_ISSUER, subject: ann.subject };
		expect(upstreamIssuerOf(VIEW, identity)).not.toBe(await namespaceOf(ann.id));

		const back = await carryOver({
			host: "ad.example.edu",
			userBaseDn: "ou=People,dc=example,dc=edu",
			samePeople: true,
		});
		expect(back.statusCode, back.body).toBe(200);
		expect(back.json()).toEqual({ accounts: 1 });
		expect(await namespaceOf(ann.id)).toBe(OLD_NS);
		expect(upstreamIssuerOf(VIEW, identity)).toBe(await namespaceOf(ann.id));
		expect(await carriedRows()).toHaveLength(2);
		await app.close();
	});

	test("a directory no account would move to is refused, whatever it is", async () => {
		await person("ldap", NEW_NS);
		const { app, carryOver } = await signIn("carol");
		const res = await carryOver(MOVE);
		expect(res.statusCode).toBe(400);
		expect(res.json().message).toContain("nothing to carry over");
		expect(await carriedRows()).toEqual([]);
		await app.close();
	});

	test("refused while another provider is in force, before setup recorded the base DN, or off apt", async () => {
		const ann = await person("ldap", OLD_NS);
		await putView({
			provider: "oidc",
			oidcIssuer: "https://login.example.edu",
			clientId: "portikus",
			clientSecretSet: true,
		});
		const { app, carryOver } = await signIn("carol");
		const notLdap = await carryOver(MOVE);
		expect(notLdap.statusCode).toBe(409);
		expect(notLdap.json().message).toContain("only while LDAP");

		await writeFile(viewFile, JSON.stringify({ ...VIEW, ldapUserBaseDn: undefined }));
		const early = await carryOver(MOVE);
		expect(early.statusCode).toBe(409);
		expect(early.json().message).toContain("sudo portikus setup");

		await putView({ apt: false });
		expect((await carryOver(MOVE)).statusCode).toBe(409);
		expect(await namespaceOf(ann.id)).toBe(OLD_NS);
		expect(await carriedRows()).toEqual([]);
		await app.close();
	});

	test("needs the same-people box, a host name and a base DN", async () => {
		const ann = await person("ldap", OLD_NS);
		const { app, carryOver } = await signIn("carol");
		for (const body of [
			{ ...MOVE, samePeople: false },
			{ host: MOVE.host, userBaseDn: MOVE.userBaseDn },
			{ ...MOVE, host: "ldaps://ad2.example.edu" },
			{ ...MOVE, host: "ad2.example.edu:" },
			{ ...MOVE, host: "dc.straße.example" },
			{ ...MOVE, userBaseDn: "  " },
			{ ...MOVE, userBaseDn: "ou=People\ndc=example" },
			{ ...MOVE, extra: 1 },
		]) {
			const res = await carryOver(body);
			expect(res.statusCode, JSON.stringify(body)).toBe(400);
		}
		expect(await namespaceOf(ann.id)).toBe(OLD_NS);
		await app.close();
	});

	test("a student cannot, and a server without site jobs answers 404", async () => {
		const ann = await person("ldap", OLD_NS);
		const student = await signIn("alice");
		expect((await student.carryOver(MOVE)).statusCode).toBe(403);
		await student.app.close();
		const plain = await signIn("carol", { SITE_JOBS_DIR: undefined });
		expect((await plain.carryOver(MOVE)).statusCode).toBe(404);
		await plain.app.close();
		expect(await namespaceOf(ann.id)).toBe(OLD_NS);
	});
});
