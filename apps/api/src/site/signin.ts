import {
	type AuthOptions,
	DEX_ACCOUNT_ISSUER,
	dexConnectorId,
	type LoginState,
	mapRole,
	type OidcClient,
	OidcError,
} from "@portikus/auth";
import {
	Role,
	type SigninSettings,
	SigninTestResult,
	SiteJobId,
	type SiteView,
} from "@portikus/contracts";
import { type Database, recordAudit } from "@portikus/db";
import type { FastifyRequest } from "fastify";
import type { Kysely } from "kysely";
import { z } from "zod";
import { requestMetadata } from "../sessions/start-session.js";
import { REMOVED_NAMESPACE } from "./removed-namespace.js";

/**
 * The sign-in provider's trial check (ADR 0059): a test
 * sign-in an administrator starts, and the rules the page and the root job
 * share. A test sign-in never creates a user, a session or a role.
 */

const SIGNIN_TESTED = "settings.signin_tested";

/** Where a test sign-in returns, with `?test=passed` or `?test=failed`. */
const SIGNIN_PAGE = "/admin/signin";

/**
 * What the login cookie carries for a test sign-in. The cookie is signed,
 * so the callback can trust it names the administrator who started it.
 */
const SigninTestMarker = z
	.object({
		adminId: z.string().uuid(),
		/** The open trial the test checks; null when no trial is open. */
		trialId: SiteJobId.nullable(),
		/** The Dex connector the site's provider signs in through. */
		connector: z.string().min(1),
	})
	.strict();
export type SigninTestMarker = z.infer<typeof SigninTestMarker>;

/**
 * The test marker in a login cookie's state, null for an ordinary sign-in,
 * or "invalid" when a marker is there but wrong. The caller refuses an
 * invalid one: a broken test must never finish as a real sign-in.
 */
export function signinTestOf(state: LoginState): SigninTestMarker | "invalid" | null {
	if (!Object.hasOwn(state, "signinTest")) return null;
	const parsed = SigninTestMarker.safeParse(
		(state as { signinTest?: unknown }).signinTest,
	);
	return parsed.success ? parsed.data : "invalid";
}

/** Dex's connector ID for each provider; "dex" means only local passwords. */
export function providerConnector(provider: SiteView["provider"]): string {
	return provider === "dex" ? "local" : provider;
}

/**
 * An issuer as one key: scheme and host in lower case, the default port
 * and trailing slashes dropped, so a cosmetic edit keeps every account.
 */
function issuerKey(raw: string): string {
	const trimmed = raw.trim();
	try {
		const url = new URL(trimmed);
		return `${url.protocol}//${url.host}${url.pathname.replace(/\/+$/, "")}${url.search}`;
	} catch {
		return trimmed.replace(/\/+$/, "");
	}
}

/** The LDAP port setup gives Dex when the host names none: LDAPS. */
const LDAP_DEFAULT_PORT = 636;

/**
 * An LDAP directory's namespace: the host in lower case with its port
 * always written, and the user base DN in lower case without spaces
 * around its separators.
 */
export function ldapNamespace(ldapHost: string, userBaseDn: string): string {
	const host = ldapHost.trim().toLowerCase();
	const hostPort = /:\d+$/.test(host) ? host : `${host}:${LDAP_DEFAULT_PORT}`;
	const dn = userBaseDn
		.toLowerCase()
		.split(",")
		.map((part) =>
			part
				.split("=")
				.map((side) => side.trim())
				.join("="),
		)
		.join(",");
	return `ldap:${hostPort}/${dn}`;
}

/**
 * The upstream identity namespace the site's provider signs people in
 * under: the provider with its issuer, tenant or directory. Dex keeps a
 * connector's ID when the upstream changes, so a subject alone cannot tell
 * two upstreams' people apart. Portikus's own address is not part of it,
 * so a hostname change keeps every account (SPEC.md sections 5.1, 24.13).
 * Google's subjects are global, so its namespace is the provider alone.
 * Null when the view does not yet say enough to tell (an LDAP view written
 * before the base DN was recorded).
 */
export function providerNamespace(view: SiteView): string | null {
	if (view.provider === "oidc") return `oidc:${issuerKey(view.oidcIssuer ?? "")}`;
	if (view.provider === "entra")
		return `entra:${(view.entraTenantId ?? "").trim().toLowerCase()}`;
	if (view.provider === "ldap") {
		// Unknown until setup has recorded the base DN.
		if (!view.ldapHost || view.ldapUserBaseDn === undefined) return null;
		return ldapNamespace(view.ldapHost, view.ldapUserBaseDn);
	}
	return providerConnector(view.provider);
}

/**
 * The namespace a Dex identity signs in under, or null when there is none
 * to check: not a Dex subject, or no install settings to read (a
 * development install). A local password is always `local`, whatever the
 * upstream provider.
 */
export function upstreamIssuerOf(
	view: SiteView | null,
	identity: { issuer: string; subject: string },
): string | null {
	if (!view || identity.issuer !== DEX_ACCOUNT_ISSUER) return null;
	const connector = dexConnectorId(identity.subject);
	if (connector === null) return null;
	if (connector === providerConnector(view.provider)) return providerNamespace(view);
	return connector;
}

/**
 * Whether the view cannot yet name the provider's namespace: an LDAP view
 * written before setup recorded the base DN. Until setup runs again no
 * account can be bound to the directory, so no sign-in change may start
 * (SPEC.md section 24.13).
 */
export function namespaceUnknown(view: SiteView): boolean {
	return providerNamespace(view) === null;
}

/**
 * The ids of Dex accounts on a connector whose namespace differs from
 * `namespace`. A removed account is never bound again.
 */
async function accountsToBind(
	db: Kysely<Database>,
	connector: string,
	namespace: string,
	onlyUnbound: boolean,
): Promise<string[]> {
	const rows = await db
		.selectFrom("users")
		.select(["id", "oidc_subject"])
		.where("oidc_issuer", "=", DEX_ACCOUNT_ISSUER)
		.where((eb) =>
			onlyUnbound
				? eb("upstream_issuer", "is", null)
				: eb.or([
						eb("upstream_issuer", "is", null),
						eb.and([
							eb("upstream_issuer", "!=", namespace),
							eb("upstream_issuer", "!=", REMOVED_NAMESPACE),
						]),
					]),
		)
		.execute();
	// The connector is inside the encoded subject, so SQL cannot filter on it.
	return rows
		.filter((r) => dexConnectorId(r.oidc_subject) === connector)
		.map((r) => r.id);
}

/**
 * Before a sign-in change goes on trial, bind every account on the current
 * provider that has not signed in since namespaces were recorded to the
 * current namespace, so a new issuer's identity with the same subject
 * cannot adopt it.
 */
export async function bindUnboundAccounts(
	db: Kysely<Database>,
	view: SiteView,
): Promise<void> {
	const namespace = providerNamespace(view);
	if (namespace === null) return;
	const ids = await accountsToBind(
		db,
		providerConnector(view.provider),
		namespace,
		true,
	);
	if (ids.length === 0) return;
	await db
		.updateTable("users")
		.set({ upstream_issuer: namespace })
		.where("id", "in", ids)
		.where("upstream_issuer", "is", null)
		.execute();
}

/**
 * The administrator said the new issuer's or directory's people are the old
 * one's: every account on the connector takes `namespace`, audited as one
 * row against `target`, the trial or the provider (ADR 0059). A removed
 * account is never moved, even one removed while this runs. Returns how many
 * accounts moved; with `skipIfNone`, a run that moves none writes no audit row.
 */
export async function carryOverAccounts(
	db: Kysely<Database>,
	to: { namespace: string; connector: string },
	adminId: string,
	target: string,
	options: { skipIfNone?: boolean } = {},
): Promise<number> {
	const { namespace, connector } = to;
	return db.transaction().execute(async (trx) => {
		const ids = await accountsToBind(trx, connector, namespace, false);
		const moved =
			ids.length === 0
				? []
				: await trx
						.updateTable("users")
						.set({ upstream_issuer: namespace })
						.where("id", "in", ids)
						.where("upstream_issuer", "is distinct from", REMOVED_NAMESPACE)
						.returning("id")
						.execute();
		if (moved.length === 0 && options.skipIfNone) return 0;
		await recordAudit(trx, {
			actor: `user:${adminId}`,
			target,
			action: "settings.signin_accounts_carried",
			result: "ok",
			metadata: { connector, upstreamIssuer: namespace, accounts: moved.length },
		});
		return moved.length;
	});
}

/** What a client secret was issued for, as the root job compares it. */
function secretIdentity(settings: {
	provider: string;
	entraTenantId?: string | null;
	oidcIssuer?: string | null;
	clientId?: string | null;
}): string {
	return JSON.stringify([
		settings.provider,
		settings.provider === "entra" ? (settings.entraTenantId ?? "") : "",
		settings.provider === "oidc" ? (settings.oidcIssuer ?? "") : "",
		settings.clientId ?? "",
	]);
}

/**
 * The root job's `missing_secret` rule, checked first so the page says so at
 * once: an upstream provider needs a new secret unless one is stored and
 * the provider, tenant, issuer and client ID are unchanged (ADR 0059).
 */
export function needsNewSecret(view: SiteView, settings: SigninSettings): boolean {
	if (settings.provider === "dex" || settings.clientSecret !== null) return false;
	if (!view.clientSecretSet) return true;
	return secretIdentity(view) !== secretIdentity(settings);
}

/**
 * The root job's other `missing_secret` rule: Google group checks need a
 * service-account key, sent now or already in place, or every Google sign-in fails.
 */
export function needsGoogleKey(view: SiteView, settings: SigninSettings): boolean {
	if (settings.provider !== "google" || settings.googleAdminEmail === undefined)
		return false;
	return settings.googleServiceAccountKey === undefined && view.googleKeySet !== true;
}

const TestMetadata = z.object({
	result: z.enum(["passed", "failed"]),
	role: Role.nullable(),
	connector: z.string().nullable(),
	trialId: SiteJobId.nullable(),
});

/** The newest test sign-in, from its audit row (ADR 0059). */
export async function latestSigninTest(
	db: Kysely<Database>,
): Promise<SigninTestResult | null> {
	const row = await db
		.selectFrom("audit_events")
		.select(["metadata", "at"])
		.where("action", "=", SIGNIN_TESTED)
		.orderBy("id", "desc")
		.limit(1)
		.executeTakeFirst();
	const metadata = TestMetadata.safeParse(row?.metadata);
	if (!row || !metadata.success) return null;
	return SigninTestResult.parse({ ...metadata.data, at: row.at.toISOString() });
}

/**
 * The callback for a test sign-in. It maps the provider's groups to a role
 * and writes one audit row, never an email; it writes no user row, no
 * session and no role change. Returns where to send the browser.
 */
export async function finishSigninTest(
	deps: { db: Kysely<Database>; oidc: OidcClient; auth: AuthOptions },
	request: FastifyRequest,
	callbackUrl: URL,
	state: LoginState,
	marker: SigninTestMarker,
): Promise<string> {
	// Only the administrator who started the test, still signed in, gets a result.
	const admin = request.user;
	if (!admin || admin.id !== marker.adminId || admin.role !== "administrator") {
		return SIGNIN_PAGE;
	}
	let role: Role | null = null;
	let connector: string | null = null;
	try {
		const { identity, claims } = await deps.oidc.completeLogin(callbackUrl, state);
		role = mapRole(claims, deps.auth);
		connector = dexConnectorId(identity.subject);
	} catch (error) {
		if (!(error instanceof OidcError)) throw error;
		// Name and code only: the message and the URL can carry a code, state or token.
		request.log.warn(
			{
				reason: "signin_test_failed",
				errorName: error.causeName,
				errorCode: error.causeCode,
				connector: marker.connector,
			},
			"the test sign-in with the identity provider failed",
		);
	}
	// A pass needs the provider's own connector, so the local password cannot stand in for it.
	const result = role !== null && connector === marker.connector ? "passed" : "failed";
	await recordAudit(deps.db, {
		actor: `user:${admin.id}`,
		target: marker.trialId ?? "none",
		action: SIGNIN_TESTED,
		result: result === "passed" ? "ok" : "failed",
		metadata: {
			result,
			role,
			connector,
			trialId: marker.trialId,
			...requestMetadata(request),
		},
	});
	return `${SIGNIN_PAGE}?test=${result}`;
}
