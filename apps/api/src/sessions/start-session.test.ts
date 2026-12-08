/**
 * Upstream identity namespaces at sign-in (SPEC.md sections 5.1, 24.13):
 * Dex keeps a connector's ID when its upstream issuer changes, so a subject
 * alone must never carry an account from one issuer's person to another's.
 */
import { DEX_ACCOUNT_ISSUER, dexLocalSubject, dexSubject } from "@portikus/auth";
import type { SiteView } from "@portikus/contracts";
import { createTestDb, dbDescribe, type TestDb } from "@portikus/db/testing";
import type { FastifyReply } from "fastify";
import { afterAll, beforeAll, beforeEach, expect, test, vi } from "vitest";
import { toAuthOptions } from "../auth-options.js";
import { REMOVED_NAMESPACE } from "../site/removed-namespace.js";
import {
	carryOverAccounts,
	providerNamespace,
	upstreamIssuerOf,
} from "../site/signin.js";
import { testConfig } from "../testing/test-support.js";
import { completeSignIn } from "./start-session.js";

const VIEW: SiteView = {
	version: 1,
	apt: true,
	host: "portikus.example.edu",
	port: 443,
	previewSuffix: "preview.portikus.example.edu",
	previewSuffixSetByHand: false,
	provider: "oidc",
	entraTenantId: null,
	googleDomains: [],
	oidcIssuer: "https://login.example.edu",
	clientId: "portikus",
	clientSecretSet: true,
	groupsClaim: "groups",
	groups: { student: "students", instructor: "teachers", admin: "admins" },
	certificateSource: "internal",
};
const NEW_ISSUER: SiteView = { ...VIEW, oidcIssuer: "https://idp.other.example.org" };
const NEW_HOST: SiteView = {
	...VIEW,
	host: "code.example.edu",
	port: 8443,
	previewSuffix: "preview.code.example.edu",
};

const auth = toAuthOptions(testConfig("http://127.0.0.1:1"));
let t: TestDb;

beforeAll(async () => {
	t = await createTestDb();
});
afterAll(async () => {
	await t?.close();
});
beforeEach(async () => {
	await t.truncate();
});

function reply(): FastifyReply {
	return { setCookie: vi.fn() } as unknown as FastifyReply;
}

function person(userId: string, email: string) {
	return {
		issuer: DEX_ACCOUNT_ISSUER,
		subject: dexSubject(userId, "oidc"),
		email,
		displayName: email,
		preferredUsername: null,
	};
}

/** An OIDC sign-in through the provider `view` describes. */
function signIn(identity: ReturnType<typeof person>, view: SiteView | null) {
	return completeSignIn(t.db, auth, reply(), {
		identity,
		role: "student",
		method: "oidc",
		loginMetadata: {},
		emailVerified: true,
		upstreamIssuer: upstreamIssuerOf(view, identity),
	});
}

async function account(subject: string) {
	return t.db
		.selectFrom("users")
		.selectAll()
		.where("oidc_subject", "=", subject)
		.executeTakeFirst();
}

async function sessionsOf(userId: string) {
	return t.db
		.selectFrom("sessions")
		.select("id")
		.where("user_id", "=", userId)
		.execute();
}

/** An administrator to receive site alerts, and an instructor grant for the old person. */
async function seed() {
	await t.db
		.insertInto("users")
		.values({
			oidc_issuer: DEX_ACCOUNT_ISSUER,
			oidc_subject: dexLocalSubject("local-admin"),
			display_name: "Admin",
			role: "administrator",
			granted_role: "administrator",
		})
		.execute();
	const old = person("u-1001", "ada@example.edu");
	await t.db
		.insertInto("users")
		.values({
			oidc_issuer: old.issuer,
			oidc_subject: old.subject,
			email: old.email,
			display_name: "Ada",
			role: "instructor",
			granted_role: "instructor",
		})
		.execute();
	return old;
}

dbDescribe("upstream issuer at sign-in", () => {
	test("an existing account with none takes the current namespace at its next sign-in", async () => {
		const old = await seed();
		const result = await signIn(old, VIEW);
		expect(result.ok).toBe(true);
		expect((await account(old.subject))?.upstream_issuer).toBe(
			"oidc:https://login.example.edu",
		);
	});

	test("an issuer change isolates identical upstream subjects", async () => {
		const old = await seed();
		expect((await signIn(old, VIEW)).ok).toBe(true);
		const before = await account(old.subject);
		if (!before) throw new Error("no account");
		const sessionsBefore = await sessionsOf(before.id);

		// Someone else at the new issuer, given the same user ID by it.
		const stranger = { ...old, email: "mallory@other.example.org" };
		expect(await signIn(stranger, NEW_ISSUER)).toEqual({
			ok: false,
			reason: "issuer_changed",
		});
		// No session and no change to the old account, its grant or its binding.
		expect(await sessionsOf(before.id)).toEqual(sessionsBefore);
		expect(await account(old.subject)).toEqual(before);
		const denied = await t.db
			.selectFrom("audit_events")
			.selectAll()
			.where("action", "=", "auth.login")
			.where("result", "=", "denied")
			.execute();
		expect(denied).toEqual([
			expect.objectContaining({
				actor: `subject:${old.subject}`,
				target: before.id,
				metadata: { reason: "issuer_changed" },
			}),
		]);
		const alerts = await t.db
			.selectFrom("notifications")
			.innerJoin("users", "users.id", "notifications.user_id")
			.select(["users.role", "notifications.tone", "notifications.site_alert"])
			.execute();
		expect(alerts).toEqual([
			{ role: "administrator", tone: "warning", site_alert: true },
		]);

		// A new person at the new issuer is not admitted on a subject alone ...
		const newcomer = person("u-2002", "bea@other.example.org");
		expect(await signIn(newcomer, NEW_ISSUER)).toEqual({
			ok: false,
			reason: "not_invited",
		});
		// ... but claims an invitation of their own, and gets none of the old grants.
		await t.db
			.insertInto("account_invitations")
			.values({ email: newcomer.email, display_name: "Bea", role: "student" })
			.execute();
		const claimed = await signIn(newcomer, NEW_ISSUER);
		expect(claimed.ok).toBe(true);
		expect(await account(newcomer.subject)).toMatchObject({
			role: "student",
			granted_role: null,
			upstream_issuer: "oidc:https://idp.other.example.org",
		});
	});

	test("a new person holding an invitation is refused when an older account has their subject, and the binding stays", async () => {
		const old = await seed();
		expect((await signIn(old, VIEW)).ok).toBe(true);
		const before = await account(old.subject);
		if (!before) throw new Error("no account");

		const invitee = { ...old, email: "mallory@other.example.org" };
		await t.db
			.insertInto("account_invitations")
			.values({ email: invitee.email, display_name: "Mallory", role: "instructor" })
			.execute();

		for (let attempt = 0; attempt < 2; attempt++) {
			expect(await signIn(invitee, NEW_ISSUER)).toEqual({
				ok: false,
				reason: "issuer_changed",
			});
		}
		// The invitation still waits, so it works once the older account is carried over or removed.
		const invitation = await t.db
			.selectFrom("account_invitations")
			.select(["claimed_at", "claimed_by", "revoked_at"])
			.executeTakeFirstOrThrow();
		expect(invitation).toEqual({
			claimed_at: null,
			claimed_by: null,
			revoked_at: null,
		});
		// The older account keeps its grant and its binding, and gets no session.
		expect(await account(old.subject)).toEqual(before);
		expect(await sessionsOf(before.id)).toHaveLength(1);
		// Administrators are told once, and the notice names both ways out.
		const alerts = await t.db
			.selectFrom("notifications")
			.select(["title", "body"])
			.where("site_alert", "=", true)
			.execute();
		expect(alerts).toHaveLength(1);
		expect(alerts[0]?.body).toContain("carry accounts over");
		expect(alerts[0]?.body).toContain("has to be removed");
		expect(alerts[0]?.body).toContain("invitation");
	});

	test("a Portikus hostname change preserves upstream identity", async () => {
		const old = await seed();
		expect(upstreamIssuerOf(NEW_HOST, old)).toBe(upstreamIssuerOf(VIEW, old));
		const first = await signIn(old, VIEW);
		const moved = await signIn(old, NEW_HOST);
		expect(moved).toEqual(first);
		expect(await account(old.subject)).toMatchObject({
			role: "instructor",
			upstream_issuer: "oidc:https://login.example.edu",
		});
	});

	test("an Entra tenant change is an issuer change too", async () => {
		const entra: SiteView = { ...VIEW, provider: "entra", oidcIssuer: null };
		const subject = dexSubject("oid-1", "entra");
		const identity = { issuer: DEX_ACCOUNT_ISSUER, subject };
		expect(upstreamIssuerOf({ ...entra, entraTenantId: "tenant-a" }, identity)).toBe(
			"entra:tenant-a",
		);
		expect(upstreamIssuerOf({ ...entra, entraTenantId: "tenant-b" }, identity)).toBe(
			"entra:tenant-b",
		);
	});

	test("a local password, a non-Dex subject and a development install have no upstream issuer to check", async () => {
		const local = { issuer: DEX_ACCOUNT_ISSUER, subject: dexLocalSubject("ann") };
		expect(upstreamIssuerOf(VIEW, local)).toBe("local");
		expect(upstreamIssuerOf(NEW_ISSUER, local)).toBe("local");
		expect(
			upstreamIssuerOf(VIEW, { issuer: DEX_ACCOUNT_ISSUER, subject: "plain" }),
		).toBe(null);
		expect(upstreamIssuerOf(VIEW, { issuer: "https://idp", subject: "x" })).toBe(null);
		expect(upstreamIssuerOf(null, local)).toBe(null);
	});

	test("a course launch is never checked", async () => {
		const result = await completeSignIn(t.db, auth, reply(), {
			identity: {
				issuer: "lti:https://lms.example.edu",
				subject: "learner-1",
				email: null,
				displayName: "Learner",
				preferredUsername: null,
			},
			role: "student",
			method: "lti",
			loginMetadata: {},
			upstreamIssuer: "oidc:https://anything",
		});
		expect(result.ok).toBe(true);
		expect((await account("learner-1"))?.upstream_issuer).toBeNull();
	});
});

async function alertCount() {
	const row = await t.db
		.selectFrom("notifications")
		.select((eb) => eb.fn.countAll<string>().as("n"))
		.executeTakeFirstOrThrow();
	return Number(row.n);
}

dbDescribe("a removed single sign-on account (SPEC.md section 24.13)", () => {
	test("is refused as disabled under any provider, with no alert and nothing changed", async () => {
		const old = await seed();
		await t.db
			.updateTable("users")
			.set({
				upstream_issuer: REMOVED_NAMESPACE,
				disabled_at: new Date().toISOString(),
			})
			.where("oidc_subject", "=", old.subject)
			.execute();
		const before = await account(old.subject);
		for (const view of [VIEW, NEW_ISSUER]) {
			const result = await signIn(old, view);
			expect(result).toEqual({ ok: false, reason: "disabled", userId: before?.id });
		}
		expect(await alertCount()).toBe(0);
		expect(await sessionsOf(before?.id ?? "")).toEqual([]);
		expect(await account(old.subject)).toEqual(before);
		const denied = await t.db
			.selectFrom("audit_events")
			.select(["target", "metadata"])
			.where("action", "=", "auth.login")
			.execute();
		expect(denied).toEqual([
			{ target: before?.id, metadata: { reason: "removed" } },
			{ target: before?.id, metadata: { reason: "removed" } },
		]);
	});
});

dbDescribe("the refused-sign-in alert", () => {
	test("is raised once per account until the account is carried over", async () => {
		const old = await seed();
		const other = person("u-1002", "bob@example.edu");
		expect((await signIn(old, VIEW)).ok).toBe(true);
		expect((await signIn(other, VIEW)).ok).toBe(true);

		// The same person trying again and again raises one alert.
		for (let i = 0; i < 3; i++) {
			expect(await signIn(old, NEW_ISSUER)).toEqual({
				ok: false,
				reason: "issuer_changed",
			});
		}
		expect(await alertCount()).toBe(1);
		// Each refusal is still audited.
		const denied = await t.db
			.selectFrom("audit_events")
			.select("id")
			.where("action", "=", "auth.login")
			.where("result", "=", "denied")
			.execute();
		expect(denied).toHaveLength(3);

		// Another account raises its own.
		expect((await signIn(other, NEW_ISSUER)).ok).toBe(false);
		expect(await alertCount()).toBe(2);

		// Carried over to the new issuer, then the issuer changes back: alert again.
		const admin = await account(dexLocalSubject("local-admin"));
		await carryOverAccounts(
			t.db,
			{ namespace: providerNamespace(NEW_ISSUER) ?? "", connector: "oidc" },
			admin?.id ?? "",
			"trial-1",
		);
		expect((await signIn(old, VIEW)).ok).toBe(false);
		expect(await alertCount()).toBe(3);
		expect((await signIn(old, VIEW)).ok).toBe(false);
		expect(await alertCount()).toBe(3);
	});
});

dbDescribe("the namespace is normalized", () => {
	test("a trailing slash or a capitalized scheme or host is the same issuer", () => {
		const identity = { issuer: DEX_ACCOUNT_ISSUER, subject: dexSubject("u-1", "oidc") };
		const ns = upstreamIssuerOf(VIEW, identity);
		expect(ns).toBe("oidc:https://login.example.edu");
		for (const issuer of [
			"https://login.example.edu/",
			"HTTPS://Login.Example.EDU",
			" https://login.example.edu// ",
		]) {
			expect(upstreamIssuerOf({ ...VIEW, oidcIssuer: issuer }, identity), issuer).toBe(
				ns,
			);
		}
		// The path is the issuer's own and keeps its case.
		const realm = { ...VIEW, oidcIssuer: "https://login.example.edu/realms/Main/" };
		expect(upstreamIssuerOf(realm, identity)).toBe(
			"oidc:https://login.example.edu/realms/Main",
		);
	});

	test("an issuer edited only cosmetically keeps everyone signed in", async () => {
		const old = await seed();
		expect((await signIn(old, VIEW)).ok).toBe(true);
		const edited = { ...VIEW, oidcIssuer: "https://Login.example.edu/" };
		expect((await signIn(old, edited)).ok).toBe(true);
	});
});

dbDescribe("an LDAP namespace names the directory", () => {
	const LDAP: SiteView = {
		...VIEW,
		provider: "ldap",
		oidcIssuer: null,
		clientId: null,
		clientSecretSet: false,
		ldapHost: "ad.example.edu",
		ldapUserBaseDn: "OU=People, DC=example,DC=edu",
	};
	const uid = { issuer: DEX_ACCOUNT_ISSUER, subject: dexSubject("jdoe", "ldap") };

	test("its host, with the default port made explicit, and its user base DN", () => {
		const ns = upstreamIssuerOf(LDAP, uid);
		expect(ns).toBe("ldap:ad.example.edu:636/ou=people,dc=example,dc=edu");
		expect(upstreamIssuerOf({ ...LDAP, ldapHost: "AD.Example.edu:636" }, uid)).toBe(ns);
		expect(upstreamIssuerOf({ ...LDAP, ldapHost: "ad.other.edu" }, uid)).not.toBe(ns);
		expect(
			upstreamIssuerOf({ ...LDAP, ldapHost: "ad.example.edu:3269" }, uid),
		).not.toBe(ns);
		expect(
			upstreamIssuerOf({ ...LDAP, ldapUserBaseDn: "ou=staff,dc=example,dc=edu" }, uid),
		).not.toBe(ns);
	});

	test("a view written before the base DN was recorded checks nothing yet", () => {
		const { ldapUserBaseDn: _, ...older } = LDAP;
		expect(upstreamIssuerOf(older, uid)).toBeNull();
	});

	test("another directory's same uid does not reach the account", async () => {
		await seed();
		const jdoe = { ...person("x", "jdoe@example.edu"), subject: uid.subject };
		await t.db
			.insertInto("users")
			.values({
				oidc_issuer: DEX_ACCOUNT_ISSUER,
				oidc_subject: uid.subject,
				email: jdoe.email,
				display_name: "J Doe",
				role: "student",
			})
			.execute();
		expect((await signIn(jdoe, LDAP)).ok).toBe(true);
		expect(await signIn(jdoe, { ...LDAP, ldapHost: "ldap.other.example.org" })).toEqual(
			{
				ok: false,
				reason: "issuer_changed",
			},
		);
	});
});
