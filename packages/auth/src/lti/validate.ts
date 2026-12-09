import {
	createOutboundFetch,
	OUTBOUND_DESTINATIONS,
	type OutboundFetch,
} from "@portikus/observability";
import {
	compactVerify,
	createLocalJWKSet,
	decodeProtectedHeader,
	errors,
	type JSONWebKeySet,
	type JWTVerifyGetKey,
} from "jose";
import { isOnOrigin } from "./login.js";
import type { LtiPlatform } from "./platforms.js";
import { type LtiRole, mapLtiRoles } from "./roles.js";
import type { LtiLoginState } from "./state.js";

/**
 * Every reason a launch is refused, one per check (ADR 0025). `state_missing` and `state_mismatch` come from `checkLaunchState`
 * and `consumeLoginState`; the rest from {@link validateLaunchToken}.
 */
export type LtiRefusal =
	| "state_missing"
	| "state_mismatch"
	| "alg_not_allowed"
	| "bad_signature"
	| "missing_key_id"
	| "keyset_unavailable"
	| "unknown_issuer"
	| "wrong_audience"
	| "expired"
	| "issued_in_future"
	| "not_yet_valid"
	| "nonce_mismatch"
	| "unknown_deployment"
	| "deployment_mismatch"
	| "wrong_message_type"
	| "wrong_version"
	| "wrong_target"
	| "target_mismatch"
	| "missing_subject"
	| "bad_roles"
	| "missing_resource_link"
	| "bad_context"
	| "bad_deep_link_settings"
	| "bad_deep_link_return_url"
	| "resource_link_not_accepted"
	| "not_instructor";

/** What a valid launch says about the person and the course. No token or raw claims. */
interface LtiLaunchCommon {
	platform: LtiPlatform;
	/** The deployment the message came through; a Deep Linking response must echo it. */
	deploymentId: string;
	subject: string;
	/** `name`, else given and family name, else "LTI user". */
	displayName: string;
	/** For the profile only; never used to find or link an account. */
	email: string | null;
	/** `preferred_username`, else the custom claim `username`; names the workspace (SPEC.md section 14.3). */
	username: string | null;
	role: LtiRole;
	/** Absent when the launch had no context claim: sign in, record no membership. */
	context: { id: string; title: string } | null;
	targetLinkUri: string;
	/** The NRPS claim's `context_memberships_url`, or null when absent or unusable. */
	membershipsUrl: string | null;
}

/** A resource-link launch: the person opens Portikus from a course link. */
export interface LtiResourceLinkLaunch extends LtiLaunchCommon {
	kind: "resource_link";
	/** The link's custom parameters that are strings and within bounds; untrusted input. */
	custom: Record<string, string>;
}

/** A Deep Linking request: an instructor picks what a new course link opens. */
export interface LtiDeepLinkingLaunch extends LtiLaunchCommon {
	kind: "deep_linking";
	/** Where the signed response is posted; https, or http for a mock platform. */
	deepLinkReturnUrl: string;
	/** The opaque `data` value the response must echo, or null when none was sent. */
	deepLinkData: string | null;
	/** How the platform can show the new link; never empty. */
	acceptPresentationDocumentTargets: PresentationTarget[];
}

/** The presentation targets LTI Deep Linking 2.0 defines. */
const PRESENTATION_TARGETS = [
	"embed",
	"frame",
	"iframe",
	"window",
	"popup",
	"overlay",
	"none",
] as const;

export type PresentationTarget = (typeof PRESENTATION_TARGETS)[number];

export type LtiLaunch = LtiResourceLinkLaunch | LtiDeepLinkingLaunch;

export type LtiLaunchResult =
	| { ok: true; launch: LtiLaunch }
	| { ok: false; reason: LtiRefusal; platform: LtiPlatform | null };

/** Returns the key-lookup function for a keyset URL, cached per URL. */
export type KeySetSource = (keysetUrl: string) => JWTVerifyGetKey;

const CLAIM = "https://purl.imsglobal.org/spec/lti/claim/";
const DEEP_LINKING_SETTINGS =
	"https://purl.imsglobal.org/spec/lti-dl/claim/deep_linking_settings";
const NRPS_CLAIM = "https://purl.imsglobal.org/spec/lti-nrps/claim/namesroleservice";
const MAX_URL_LENGTH = 2048;
// The data value is echoed back verbatim, so an oversized one is refused rather than carried.
const MAX_DEEP_LINK_DATA_LENGTH = 4096;
const CLOCK_SKEW_SECONDS = 60;
const MAX_CUSTOM_PARAMETERS = 50;
const MAX_CUSTOM_NAME_LENGTH = 100;

const KEYSET_CACHE_MS = 600_000;
// Both the gap between refetches for an unknown kid and the backoff after a failed fetch.
const KEYSET_COOLDOWN_MS = 30_000;
const KEYSET_MAX_KEYS = 20;

class KeySetUnavailable extends Error {}

/** Fetch and bound one keyset; any failure is KeySetUnavailable or a jose JWKS error. */
async function fetchKeySet(
	url: string,
	fetchKeys: OutboundFetch,
): Promise<JSONWebKeySet> {
	const response = await fetchKeys(url, {
		headers: { accept: "application/json" },
		redirect: "manual",
	});
	if (response.status !== 200) {
		await response.body?.cancel().catch(() => {});
		throw new KeySetUnavailable(`keyset answered ${response.status}`);
	}
	let parsed: unknown;
	try {
		parsed = JSON.parse(await response.text());
	} catch {
		throw new KeySetUnavailable("keyset body unreadable, too large or not JSON");
	}
	const keys = objectClaim(parsed)?.keys;
	if (!Array.isArray(keys) || keys.length > KEYSET_MAX_KEYS) {
		throw new KeySetUnavailable("keyset has no keys array or too many keys");
	}
	return parsed as JSONWebKeySet;
}

/**
 * One keyset URL's keys: cached 10 minutes, refetched for an unknown `kid`
 * at most every 30 seconds, and after a failed fetch not fetched again for
 * 30 seconds, so a failing keyset costs at most one request per 30 seconds
 * however many launches arrive. Concurrent launches share one fetch.
 */
function remoteKeySet(
	url: string,
	fetchKeys: OutboundFetch,
	clock: () => number,
): JWTVerifyGetKey {
	let keys: ReturnType<typeof createLocalJWKSet> | null = null;
	let fetchedAt = Number.NEGATIVE_INFINITY;
	let attemptedAt = Number.NEGATIVE_INFINITY;
	let failedAt = Number.NEGATIVE_INFINITY;
	let inflight: Promise<ReturnType<typeof createLocalJWKSet>> | null = null;

	function reload() {
		if (inflight) return inflight;
		if (clock() - failedAt < KEYSET_COOLDOWN_MS) {
			return Promise.reject(new KeySetUnavailable("keyset failed recently"));
		}
		attemptedAt = clock();
		// A set that cannot be built, such as one with a malformed entry,
		// fails like a fetch that failed and waits out the same 30 seconds.
		inflight = fetchKeySet(url, fetchKeys)
			.then(createLocalJWKSet)
			.then(
				(set) => {
					keys = set;
					fetchedAt = clock();
					return set;
				},
				(error: unknown) => {
					failedAt = clock();
					throw error;
				},
			)
			.finally(() => {
				inflight = null;
			});
		return inflight;
	}

	return async (header, token) => {
		const set = keys && clock() - fetchedAt < KEYSET_CACHE_MS ? keys : await reload();
		try {
			return await set(header, token);
		} catch (error) {
			const mayRefetch = clock() - attemptedAt >= KEYSET_COOLDOWN_MS;
			if (!(error instanceof errors.JWKSNoMatchingKey) || !mayRefetch) throw error;
			return (await reload())(header, token);
		}
	};
}

/**
 * One keyset per URL, kept for the life of the process. With a proxy URL
 * the fetches go through the forward proxy (ADR 0027). `clock` is for tests.
 */
export function createKeySetSource(
	proxyUrl?: string | null,
	clock: () => number = Date.now,
): KeySetSource {
	const outboundFetch = createOutboundFetch(proxyUrl, OUTBOUND_DESTINATIONS.ltiKeySet);
	const sets = new Map<string, JWTVerifyGetKey>();
	return (keysetUrl) => {
		let set = sets.get(keysetUrl);
		if (!set) {
			set = remoteKeySet(keysetUrl, outboundFetch, clock);
			sets.set(keysetUrl, set);
		}
		return set;
	};
}

export interface ValidateLaunchInput {
	/** The `id_token` form field. Never log it. */
	idToken: string;
	/** The row `consumeLoginState` returned for this launch's state. */
	loginState: LtiLoginState;
	platforms: readonly LtiPlatform[];
	publicUrl: string;
	keySets: KeySetSource;
	now?: Date;
}

function isString(value: unknown): value is string {
	return typeof value === "string";
}

function objectClaim(value: unknown): Record<string, unknown> | null {
	return typeof value === "object" && value !== null && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: null;
}

function displayNameOf(claims: Record<string, unknown>): string {
	if (isString(claims.name) && claims.name.trim() !== "") return claims.name.trim();
	const parts = [claims.given_name, claims.family_name]
		.filter(isString)
		.map((p) => p.trim())
		.filter((p) => p !== "");
	return parts.length > 0 ? parts.join(" ") : "LTI user";
}

/**
 * The custom claim's string parameters. Anything else, and anything past the
 * bounds, is dropped rather than refusing the launch.
 */
function customOf(claims: Record<string, unknown>): Record<string, string> {
	const custom: Record<string, string> = {};
	const source = objectClaim(claims[`${CLAIM}custom`]);
	if (!source) return custom;
	for (const [name, value] of Object.entries(source).slice(0, MAX_CUSTOM_PARAMETERS)) {
		if (name.length > MAX_CUSTOM_NAME_LENGTH) continue;
		if (!isString(value) || value.length > MAX_URL_LENGTH) continue;
		custom[name] = value;
	}
	return custom;
}

/** LTI 1.3 has no username claim, so an LMS may send one as a custom parameter. */
function usernameOf(claims: Record<string, unknown>): string | null {
	const custom = objectClaim(claims[`${CLAIM}custom`]);
	for (const value of [claims.preferred_username, custom?.username]) {
		// A leading `$` is a substitution variable the LMS did not fill in.
		if (isString(value) && value.trim() !== "" && !value.trim().startsWith("$")) {
			return value.trim();
		}
	}
	return null;
}

type Platform = ValidateLaunchInput["platforms"][number];

/**
 * Check the token's algorithm, its platform, and its signature, in that order,
 * and return its claims. No claim is read before the signature holds.
 */
async function verifySignature(
	input: ValidateLaunchInput,
	platform: Platform | null,
): Promise<{ claims: Record<string, unknown> } | { reason: LtiRefusal }> {
	let header: ReturnType<typeof decodeProtectedHeader>;
	try {
		header = decodeProtectedHeader(input.idToken);
	} catch {
		return { reason: "bad_signature" };
	}
	if (header.alg !== "RS256") return { reason: "alg_not_allowed" };
	// jose would pick the only key of a one-key set for a header with no kid.
	if (typeof header.kid !== "string" || header.kid === "") {
		return { reason: "missing_key_id" };
	}
	if (!platform) return { reason: "unknown_issuer" };

	try {
		const { payload } = await compactVerify(
			input.idToken,
			input.keySets(platform.keysetUrl),
			{ algorithms: ["RS256"] },
		);
		const parsed = objectClaim(JSON.parse(new TextDecoder().decode(payload)));
		if (!parsed) return { reason: "bad_signature" };
		return { claims: parsed };
	} catch (error) {
		if (
			error instanceof errors.JWSSignatureVerificationFailed ||
			error instanceof errors.JWKSNoMatchingKey ||
			error instanceof errors.JWSInvalid ||
			error instanceof SyntaxError
		) {
			return { reason: "bad_signature" };
		}
		return { reason: "keyset_unavailable" };
	}
}

/**
 * The audience is this client alone, as a string or a one-entry array, and
 * an `azp`, when present, is this client too. No other party is trusted.
 */
function audienceMatches(claims: Record<string, unknown>, clientId: string): boolean {
	const aud = claims.aud;
	const only = Array.isArray(aud) && aud.length === 1 ? aud[0] : aud;
	if (only !== clientId) return false;
	return claims.azp === undefined || claims.azp === clientId;
}

function isFiniteNumber(value: unknown): value is number {
	return typeof value === "number" && Number.isFinite(value);
}

/** Refuse a token that is expired, issued in the future, or not yet valid, within the skew. */
function checkTimes(claims: Record<string, unknown>, now: Date): LtiRefusal | null {
	const nowSeconds = Math.floor(now.getTime() / 1000);
	if (!isFiniteNumber(claims.exp) || claims.exp + CLOCK_SKEW_SECONDS <= nowSeconds) {
		return "expired";
	}
	if (!isFiniteNumber(claims.iat) || claims.iat - CLOCK_SKEW_SECONDS > nowSeconds) {
		return "issued_in_future";
	}
	if (
		claims.nbf !== undefined &&
		(!isFiniteNumber(claims.nbf) || claims.nbf - CLOCK_SKEW_SECONDS > nowSeconds)
	) {
		return "not_yet_valid";
	}
	return null;
}

/** The optional context claim, or "bad" when it is present but malformed. */
function contextOf(claims: Record<string, unknown>): LtiLaunch["context"] | "bad" {
	const rawContext = claims[`${CLAIM}context`];
	if (rawContext === undefined) return null;
	const ctx = objectClaim(rawContext);
	if (!ctx || !isString(ctx.id) || ctx.id.length < 1 || ctx.id.length > 255) {
		return "bad";
	}
	return { id: ctx.id, title: isString(ctx.title) ? ctx.title : "" };
}

/** An absolute URL of bounded length, https or (for a mock platform) http. */
function platformUrl(value: unknown, platform: LtiPlatform): string | null {
	if (!isString(value) || value.length > MAX_URL_LENGTH) return null;
	let url: URL;
	try {
		url = new URL(value);
	} catch {
		return null;
	}
	const allowed = platform.mock ? ["https:", "http:"] : ["https:"];
	return allowed.includes(url.protocol) ? value : null;
}

/** The roster URL from the NRPS claim; an unusable one means no roster, not a refused launch. */
function membershipsUrlOf(
	claims: Record<string, unknown>,
	platform: LtiPlatform,
): string | null {
	const nrps = objectClaim(claims[NRPS_CLAIM]);
	return nrps ? platformUrl(nrps.context_memberships_url, platform) : null;
}

type DeepLinkSettings = {
	returnUrl: string;
	data: string | null;
	targets: PresentationTarget[];
};

function isPresentationTarget(value: unknown): value is PresentationTarget {
	return (PRESENTATION_TARGETS as readonly unknown[]).includes(value);
}

/** The deep-linking settings claim, or the refusal that says what is wrong with it. */
function deepLinkSettingsOf(
	claims: Record<string, unknown>,
	platform: LtiPlatform,
): DeepLinkSettings | LtiRefusal {
	const settings = objectClaim(claims[DEEP_LINKING_SETTINGS]);
	if (!settings) return "bad_deep_link_settings";
	const data = settings.data;
	if (
		data !== undefined &&
		(!isString(data) || data.length > MAX_DEEP_LINK_DATA_LENGTH)
	) {
		return "bad_deep_link_settings";
	}
	const returnUrl = platformUrl(settings.deep_link_return_url, platform);
	if (!returnUrl) return "bad_deep_link_return_url";
	const acceptTypes = settings.accept_types;
	if (!Array.isArray(acceptTypes) || !acceptTypes.includes("ltiResourceLink")) {
		return "resource_link_not_accepted";
	}
	// Required by Deep Linking 2.0; the response must use one of them.
	const targets = settings.accept_presentation_document_targets;
	if (
		!Array.isArray(targets) ||
		targets.length === 0 ||
		!targets.every(isPresentationTarget)
	) {
		return "bad_deep_link_settings";
	}
	return { returnUrl, data: isString(data) ? data : null, targets };
}

/** Whether the token was issued by this platform, for this tool, now, and for this login. */
function checkToken(
	claims: Record<string, unknown>,
	platform: LtiPlatform,
	nonce: string,
	now: Date,
): LtiRefusal | null {
	// The login started with this platform, so the token must come from it.
	if (claims.iss !== platform.issuer) return "unknown_issuer";
	if (!audienceMatches(claims, platform.clientId)) return "wrong_audience";
	const timeRefusal = checkTimes(claims, now);
	if (timeRefusal) return timeRefusal;
	if (claims.nonce !== nonce) return "nonce_mismatch";
	return null;
}

type LaunchMessage = {
	deploymentId: string;
	messageType: "LtiResourceLinkRequest" | "LtiDeepLinkingRequest";
	target: string;
	sub: string;
	roles: string[];
};

/**
 * The LTI message claims every launch needs, or the refusal for the first
 * one that is wrong. The signed target and deployment must also be the
 * ones the login was started with.
 */
function messageOf(
	claims: Record<string, unknown>,
	platform: LtiPlatform,
	publicUrl: string,
	loginState: LtiLoginState,
): LaunchMessage | LtiRefusal {
	const deploymentId = claims[`${CLAIM}deployment_id`];
	if (!isString(deploymentId) || !platform.deploymentIds.includes(deploymentId)) {
		return "unknown_deployment";
	}
	// The deployment hint is optional at login; when sent, the token must agree.
	if (loginState.deploymentId !== null && deploymentId !== loginState.deploymentId) {
		return "deployment_mismatch";
	}
	const messageType = claims[`${CLAIM}message_type`];
	if (
		messageType !== "LtiResourceLinkRequest" &&
		messageType !== "LtiDeepLinkingRequest"
	) {
		return "wrong_message_type";
	}
	if (claims[`${CLAIM}version`] !== "1.3.0") return "wrong_version";

	const target = claims[`${CLAIM}target_link_uri`];
	if (!isString(target) || !isOnOrigin(target, publicUrl)) return "wrong_target";
	if (target !== loginState.targetLinkUri) return "target_mismatch";

	const sub = claims.sub;
	if (!isString(sub) || sub.length < 1 || sub.length > 255) return "missing_subject";

	// A Deep Linking request has no resource link: it is how one gets made.
	if (messageType === "LtiResourceLinkRequest") {
		const resourceLink = objectClaim(claims[`${CLAIM}resource_link`]);
		if (!resourceLink || !isString(resourceLink.id) || resourceLink.id === "") {
			return "missing_resource_link";
		}
	}
	// Required; an empty list is a person with no role here, mapped to student.
	const roles = claims[`${CLAIM}roles`];
	if (!Array.isArray(roles) || !roles.every(isString)) return "bad_roles";
	return { deploymentId, messageType, target, sub, roles };
}

/**
 * Check a launch's id_token against the login it answers. The signature is
 * checked (RS256 only, against the registration's keyset) before any claim
 * is trusted; every refusal carries one reason code.
 */
export async function validateLaunchToken(
	input: ValidateLaunchInput,
): Promise<LtiLaunchResult> {
	const { loginState } = input;
	const platform =
		input.platforms.find(
			(p) =>
				p.issuer === loginState.platformIssuer && p.clientId === loginState.clientId,
		) ?? null;
	const refuse = (reason: LtiRefusal): LtiLaunchResult => ({
		ok: false,
		reason,
		platform,
	});

	const verified = await verifySignature(input, platform);
	if ("reason" in verified) return refuse(verified.reason);
	const { claims } = verified;
	// verifySignature refuses before this point when there is no platform.
	if (!platform) return refuse("unknown_issuer");

	const tokenRefusal = checkToken(
		claims,
		platform,
		loginState.nonce,
		input.now ?? new Date(),
	);
	if (tokenRefusal) return refuse(tokenRefusal);

	const message = messageOf(claims, platform, input.publicUrl, loginState);
	if (isString(message)) return refuse(message);
	const { deploymentId, messageType, target, sub, roles } = message;

	const context = contextOf(claims);
	if (context === "bad") return refuse("bad_context");

	const role = mapLtiRoles(roles);
	const common: LtiLaunchCommon = {
		platform,
		deploymentId,
		subject: sub,
		displayName: displayNameOf(claims),
		email: isString(claims.email) && claims.email !== "" ? claims.email : null,
		username: usernameOf(claims),
		role,
		context,
		targetLinkUri: target,
		membershipsUrl: membershipsUrlOf(claims, platform),
	};
	if (messageType === "LtiResourceLinkRequest") {
		return {
			ok: true,
			launch: { ...common, kind: "resource_link", custom: customOf(claims) },
		};
	}

	const settings = deepLinkSettingsOf(claims, platform);
	if (isString(settings)) return refuse(settings);
	// Only teaching staff choose what a course link opens.
	if (role !== "instructor") return refuse("not_instructor");
	return {
		ok: true,
		launch: {
			...common,
			kind: "deep_linking",
			deepLinkReturnUrl: settings.returnUrl,
			deepLinkData: settings.data,
			acceptPresentationDocumentTargets: settings.targets,
		},
	};
}
