import { generateKeyPairSync, type KeyObject, sign } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import type { LtiPlatform } from "./platforms.js";
import type { LtiLoginState } from "./state.js";
import {
	createKeySetSource,
	type LtiRefusal,
	validateLaunchToken,
} from "./validate.js";

const PUBLIC_URL = "https://portikus.example.edu";
const CLAIM = "https://purl.imsglobal.org/spec/lti/claim/";
const NOW = new Date("2026-09-23T12:00:00Z");
const NOW_S = Math.floor(NOW.getTime() / 1000);

function keyPair(): { privateKey: KeyObject; publicKey: KeyObject } {
	return generateKeyPairSync("rsa", { modulusLength: 2048 });
}

const good = keyPair();
const other = keyPair();

let server: Server;
let jwksHits = 0;
let jwksStatus = 200;
let platform: LtiPlatform;

function b64(value: unknown): string {
	return Buffer.from(JSON.stringify(value)).toString("base64url");
}

/** Build a JWT by hand, so a test can make it wrong in exactly one way. */
function token(
	claims: Record<string, unknown>,
	options: {
		alg?: string;
		/** null leaves the header with no kid. */
		kid?: string | null;
		key?: KeyObject;
		tamper?: boolean;
		/** The payload as raw JSON text, for values JSON.stringify cannot write. */
		payload?: string;
	} = {},
): string {
	const header = {
		alg: options.alg ?? "RS256",
		typ: "JWT",
		...(options.kid !== null && { kid: options.kid ?? "good" }),
	};
	const payload =
		options.payload === undefined
			? b64(claims)
			: Buffer.from(options.payload).toString("base64url");
	const input = `${b64(header)}.${payload}`;
	if (options.alg === "none") return `${input}.`;
	let signature = sign("sha256", Buffer.from(input), options.key ?? good.privateKey);
	if (options.tamper) signature = Buffer.from(signature.map((b) => b ^ 0xff));
	return `${input}.${signature.toString("base64url")}`;
}

const loginState: LtiLoginState = {
	nonce: "the-nonce",
	platformIssuer: "https://lms.example.edu",
	clientId: "client-1",
	targetLinkUri: `${PUBLIC_URL}/`,
	deploymentId: "dep-1",
};

function claims(): Record<string, unknown> {
	return {
		iss: "https://lms.example.edu",
		aud: "client-1",
		sub: "user-123",
		exp: NOW_S + 300,
		iat: NOW_S,
		nonce: "the-nonce",
		name: "Ivy Instructor",
		email: "ivy@example.edu",
		[`${CLAIM}deployment_id`]: "dep-1",
		[`${CLAIM}message_type`]: "LtiResourceLinkRequest",
		[`${CLAIM}version`]: "1.3.0",
		[`${CLAIM}target_link_uri`]: `${PUBLIC_URL}/`,
		[`${CLAIM}resource_link`]: { id: "rl-1" },
		[`${CLAIM}roles`]: ["http://purl.imsglobal.org/vocab/lis/v2/membership#Instructor"],
		[`${CLAIM}context`]: { id: "ctx-1", title: "CS 101" },
	};
}

beforeAll(async () => {
	const jwk = {
		...good.publicKey.export({ format: "jwk" }),
		kid: "good",
		alg: "RS256",
		use: "sig",
	};
	server = createServer((_req, res) => {
		jwksHits += 1;
		res.statusCode = jwksStatus;
		res.setHeader("content-type", "application/json");
		res.end(JSON.stringify({ keys: [jwk] }));
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const { port } = server.address() as AddressInfo;
	platform = {
		name: "Test LMS",
		issuer: "https://lms.example.edu",
		clientId: "client-1",
		authLoginUrl: "https://lms.example.edu/authorize",
		keysetUrl: `http://127.0.0.1:${port}/jwks`,
		deploymentIds: ["dep-1"],
		mock: true,
	};
});

afterAll(async () => {
	await new Promise((resolve) => server.close(resolve));
});

async function validate(idToken: string, state: LtiLoginState = loginState) {
	return validateLaunchToken({
		idToken,
		loginState: state,
		platforms: [platform],
		publicUrl: PUBLIC_URL,
		keySets: createKeySetSource(),
		now: NOW,
	});
}

async function refusal(
	idToken: string,
	state?: LtiLoginState,
): Promise<LtiRefusal | null> {
	const result = await validate(idToken, state);
	return result.ok ? null : result.reason;
}

describe("validateLaunchToken", () => {
	test("accepts a good launch and maps it", async () => {
		const result = await validate(token(claims()));
		expect(result).toEqual({
			ok: true,
			launch: {
				kind: "resource_link",
				platform,
				deploymentId: "dep-1",
				subject: "user-123",
				displayName: "Ivy Instructor",
				email: "ivy@example.edu",
				username: null,
				role: "instructor",
				context: { id: "ctx-1", title: "CS 101" },
				targetLinkUri: `${PUBLIC_URL}/`,
				membershipsUrl: null,
				custom: {},
			},
		});
	});

	test("a resource-link launch keeps only string custom parameters within bounds", async () => {
		const result = await validate(
			token({
				...claims(),
				[`${CLAIM}custom`]: {
					portikus_project: "Lab 1",
					number: 7,
					nested: { a: "b" },
					long: "x".repeat(2049),
					["n".repeat(101)]: "too long a name",
				},
			}),
		);
		expect(
			result.ok && result.launch.kind === "resource_link" && result.launch.custom,
		).toEqual({
			portikus_project: "Lab 1",
		});
	});

	test("at most 50 custom parameters are kept", async () => {
		const many = Object.fromEntries(
			Array.from({ length: 60 }, (_, i) => [`p${i}`, "v"]),
		);
		const result = await validate(token({ ...claims(), [`${CLAIM}custom`]: many }));
		const custom =
			result.ok && result.launch.kind === "resource_link" ? result.launch.custom : {};
		expect(Object.keys(custom)).toHaveLength(50);
	});

	test("a launch with no context signs in with no course", async () => {
		const c = claims();
		delete c[`${CLAIM}context`];
		const result = await validate(token(c));
		expect(result.ok && result.launch.context).toBeNull();
	});

	test.each<[string, Record<string, unknown>]>([
		["a one-element array", { aud: ["client-1"] }],
		["a one-element array with azp", { aud: ["client-1"], azp: "client-1" }],
		["the client id with azp", { aud: "client-1", azp: "client-1" }],
	])("the audience may be %s", async (_label, audience) => {
		expect((await validate(token({ ...claims(), ...audience }))).ok).toBe(true);
	});

	test("an empty roles array is a student", async () => {
		const result = await validate(token({ ...claims(), [`${CLAIM}roles`]: [] }));
		expect(result.ok && result.launch.role).toBe("student");
	});

	test("an nbf within the clock skew is accepted", async () => {
		expect((await validate(token({ ...claims(), nbf: NOW_S + 30 }))).ok).toBe(true);
	});

	test("a login with no deployment hint accepts any registered deployment", async () => {
		const result = await validate(token(claims()), {
			...loginState,
			deploymentId: null,
		});
		expect(result.ok).toBe(true);
	});

	test("a deployment other than the login's hint is refused even when registered", async () => {
		const result = await validateLaunchToken({
			idToken: token(claims()),
			loginState: { ...loginState, deploymentId: "dep-2" },
			platforms: [{ ...platform, deploymentIds: ["dep-1", "dep-2"] }],
			publicUrl: PUBLIC_URL,
			keySets: createKeySetSource(),
			now: NOW,
		});
		expect(!result.ok && result.reason).toBe("deployment_mismatch");
	});

	test.each<[string, string | null]>([
		["another path on this origin", `${PUBLIC_URL}/projects`],
		["no stored target", null],
	])(
		"a target that differs from the login's (%s) is refused",
		async (_label, stored) => {
			const result = await validate(token(claims()), {
				...loginState,
				targetLinkUri: stored,
			});
			expect(!result.ok && result.reason).toBe("target_mismatch");
		},
	);

	test("the clock skew allows 60 seconds either way", async () => {
		expect(
			(await validate(token({ ...claims(), exp: NOW_S - 30, iat: NOW_S + 30 }))).ok,
		).toBe(true);
	});

	test.each([
		["name", { name: "  Sam Student " }, "Sam Student"],
		[
			"given and family name",
			{ name: undefined, given_name: "Lee", family_name: "Learner" },
			"Lee Learner",
		],
		["nothing", { name: undefined }, "LTI user"],
	])("display name from %s", async (_label, extra, expected) => {
		const result = await validate(token({ ...claims(), ...extra }));
		expect(result.ok && result.launch.displayName).toBe(expected);
	});

	test.each<[string, Record<string, unknown>, string | null]>([
		["preferred_username", { preferred_username: " ivy " }, "ivy"],
		["the custom claim", { [`${CLAIM}custom`]: { username: "ivy.i" } }, "ivy.i"],
		[
			"preferred_username over the custom claim",
			{ preferred_username: "ivy", [`${CLAIM}custom`]: { username: "other" } },
			"ivy",
		],
		[
			"a blank preferred_username",
			{ preferred_username: " ", [`${CLAIM}custom`]: { username: "c" } },
			"c",
		],
		["a non-string custom username", { [`${CLAIM}custom`]: { username: 7 } }, null],
		[
			"a custom claim that is not an object",
			{ [`${CLAIM}custom`]: "username=x" },
			null,
		],
		[
			"an unfilled substitution variable",
			{ [`${CLAIM}custom`]: { username: "$Canvas.user.loginId" } },
			null,
		],
		["nothing", {}, null],
	])("username from %s", async (_label, extra, expected) => {
		const result = await validate(token({ ...claims(), ...extra }));
		expect(result.ok && result.launch.username).toBe(expected);
	});

	test("an absent email is null and an untitled context has an empty title", async () => {
		const result = await validate(
			token({ ...claims(), email: undefined, [`${CLAIM}context`]: { id: "c" } }),
		);
		expect(result.ok && result.launch.email).toBeNull();
		expect(result.ok && result.launch.context).toEqual({ id: "c", title: "" });
	});

	// Each token below is wrong in exactly one way.
	test.each<[LtiRefusal, () => string]>([
		["alg_not_allowed", () => token(claims(), { alg: "none" })],
		["alg_not_allowed", () => token(claims(), { alg: "HS256" })],
		["bad_signature", () => token(claims(), { tamper: true })],
		["bad_signature", () => token(claims(), { key: other.privateKey })],
		["bad_signature", () => "not-a-jwt"],
		["missing_key_id", () => token(claims(), { kid: null })],
		["missing_key_id", () => token(claims(), { kid: "" })],
		["unknown_issuer", () => token({ ...claims(), iss: "https://evil.example.com" })],
		["wrong_audience", () => token({ ...claims(), aud: "someone-else" })],
		["wrong_audience", () => token({ ...claims(), aud: ["someone-else", "x"] })],
		["wrong_audience", () => token({ ...claims(), aud: ["client-1", "other"] })],
		[
			"wrong_audience",
			() => token({ ...claims(), aud: ["client-1", "other"], azp: "other" }),
		],
		[
			"wrong_audience",
			() => token({ ...claims(), aud: ["client-1", "other"], azp: "client-1" }),
		],
		["wrong_audience", () => token({ ...claims(), aud: [] })],
		["wrong_audience", () => token({ ...claims(), aud: "client-1", azp: "other" })],
		["wrong_audience", () => token({ ...claims(), aud: ["client-1"], azp: "other" })],
		["wrong_audience", () => token({ ...claims(), aud: ["client-1"], azp: 7 })],
		["expired", () => token({ ...claims(), exp: String(NOW_S + 300) })],
		[
			"expired",
			() =>
				token(
					{},
					{ payload: JSON.stringify(claims()).replace(/"exp":\d+/, '"exp":1e400') },
				),
		],
		["issued_in_future", () => token({ ...claims(), iat: String(NOW_S) })],
		[
			"issued_in_future",
			() =>
				token(
					{},
					{ payload: JSON.stringify(claims()).replace(/"iat":\d+/, '"iat":-1e400') },
				),
		],
		["not_yet_valid", () => token({ ...claims(), nbf: NOW_S + 61 })],
		["not_yet_valid", () => token({ ...claims(), nbf: "soon" })],
		["not_yet_valid", () => token({ ...claims(), nbf: null })],
		["bad_roles", () => token({ ...claims(), [`${CLAIM}roles`]: undefined })],
		["bad_roles", () => token({ ...claims(), [`${CLAIM}roles`]: "Instructor" })],
		["bad_roles", () => token({ ...claims(), [`${CLAIM}roles`]: ["Instructor", 7] })],
		["expired", () => token({ ...claims(), exp: NOW_S - 61 })],
		["expired", () => token({ ...claims(), exp: undefined })],
		["issued_in_future", () => token({ ...claims(), iat: NOW_S + 61 })],
		["issued_in_future", () => token({ ...claims(), iat: undefined })],
		["nonce_mismatch", () => token({ ...claims(), nonce: "replayed" })],
		[
			"unknown_deployment",
			() => token({ ...claims(), [`${CLAIM}deployment_id`]: "dep-9" }),
		],
		[
			"wrong_message_type",
			() =>
				token({ ...claims(), [`${CLAIM}message_type`]: "LtiSubmissionReviewRequest" }),
		],
		["wrong_version", () => token({ ...claims(), [`${CLAIM}version`]: "1.1" })],
		[
			"wrong_target",
			() =>
				token({
					...claims(),
					[`${CLAIM}target_link_uri`]: "https://evil.example.com/",
				}),
		],
		[
			"wrong_target",
			() => token({ ...claims(), [`${CLAIM}target_link_uri`]: "not a url" }),
		],
		["missing_subject", () => token({ ...claims(), sub: undefined })],
		["missing_subject", () => token({ ...claims(), sub: "" })],
		["missing_subject", () => token({ ...claims(), sub: "x".repeat(256) })],
		[
			"missing_resource_link",
			() => token({ ...claims(), [`${CLAIM}resource_link`]: {} }),
		],
		[
			"bad_context",
			() => token({ ...claims(), [`${CLAIM}context`]: { id: "x".repeat(256) } }),
		],
		["bad_context", () => token({ ...claims(), [`${CLAIM}context`]: "ctx" })],
	])("refuses %s", async (reason, build) => {
		expect(await refusal(build())).toBe(reason);
	});

	test("refuses a login whose registration is gone as unknown_issuer", async () => {
		const result = await validate(token(claims()), { ...loginState, clientId: "gone" });
		expect(result).toEqual({ ok: false, reason: "unknown_issuer", platform: null });
	});

	test("a refusal names the platform for the audit row", async () => {
		const result = await validate(token({ ...claims(), nonce: "x" }));
		expect(!result.ok && result.platform?.name).toBe("Test LMS");
	});

	test("an unreachable keyset is keyset_unavailable", async () => {
		jwksStatus = 500;
		try {
			expect(await refusal(token(claims()))).toBe("keyset_unavailable");
		} finally {
			jwksStatus = 200;
		}
	});

	test("an unknown kid refetches the keyset at most once per 30 seconds", async () => {
		const keySets = createKeySetSource();
		const run = (idToken: string) =>
			validateLaunchToken({
				idToken,
				loginState,
				platforms: [platform],
				publicUrl: PUBLIC_URL,
				keySets,
				now: NOW,
			});
		const before = jwksHits;
		expect((await run(token(claims()))).ok).toBe(true);
		expect(jwksHits - before).toBe(1);
		// Cached: a second good launch fetches nothing.
		expect((await run(token(claims()))).ok).toBe(true);
		expect(jwksHits - before).toBe(1);
		// Two unknown kids in a row cause at most one refetch.
		const unknown = token(claims(), { kid: "rotated", key: other.privateKey });
		expect(await run(unknown)).toMatchObject({ ok: false, reason: "bad_signature" });
		expect(await run(unknown)).toMatchObject({ ok: false, reason: "bad_signature" });
		expect(jwksHits - before).toBeLessThanOrEqual(2);
	});

	test("the key set source reuses one set per URL", () => {
		const keySets = createKeySetSource();
		expect(keySets(platform.keysetUrl)).toBe(keySets(platform.keysetUrl));
	});
});

const DL = "https://purl.imsglobal.org/spec/lti-dl/claim/deep_linking_settings";
const NRPS = "https://purl.imsglobal.org/spec/lti-nrps/claim/namesroleservice";
const RETURN_URL = "https://lms.example.edu/deep_links/return";

/** A good Deep Linking request from an instructor: no resource link, settings present. */
function deepLinkClaims(
	settings: Record<string, unknown> = {},
): Record<string, unknown> {
	const c = claims();
	delete c[`${CLAIM}resource_link`];
	return {
		...c,
		[`${CLAIM}message_type`]: "LtiDeepLinkingRequest",
		[DL]: {
			deep_link_return_url: RETURN_URL,
			accept_types: ["link", "ltiResourceLink"],
			accept_presentation_document_targets: ["window"],
			data: "opaque-123",
			...settings,
		},
	};
}

describe("validateLaunchToken for Deep Linking", () => {
	test("accepts an instructor's request and returns its return URL and data", async () => {
		const result = await validate(token(deepLinkClaims()));
		expect(result.ok).toBe(true);
		if (!result.ok) return;
		expect(result.launch).toMatchObject({
			kind: "deep_linking",
			deploymentId: "dep-1",
			subject: "user-123",
			role: "instructor",
			deepLinkReturnUrl: RETURN_URL,
			deepLinkData: "opaque-123",
			acceptPresentationDocumentTargets: ["window"],
		});
	});

	test("every LTI presentation target is known", async () => {
		const targets = ["embed", "frame", "iframe", "window", "popup", "overlay", "none"];
		const result = await validate(
			token(deepLinkClaims({ accept_presentation_document_targets: targets })),
		);
		expect(
			result.ok &&
				result.launch.kind === "deep_linking" &&
				result.launch.acceptPresentationDocumentTargets,
		).toEqual(targets);
	});

	test("absent data is null", async () => {
		const result = await validate(token(deepLinkClaims({ data: undefined })));
		expect(result.ok && result.launch.kind === "deep_linking").toBe(true);
		expect(
			result.ok && result.launch.kind === "deep_linking" && result.launch.deepLinkData,
		).toBeNull();
	});

	test("a mock platform may use an http return URL", async () => {
		const url = "http://127.0.0.1:9/return";
		const result = await validate(token(deepLinkClaims({ deep_link_return_url: url })));
		expect(
			result.ok &&
				result.launch.kind === "deep_linking" &&
				result.launch.deepLinkReturnUrl,
		).toBe(url);
	});

	test("a real platform may not use an http return URL", async () => {
		const result = await validateLaunchToken({
			idToken: token(
				deepLinkClaims({ deep_link_return_url: "http://lms.example.edu/r" }),
			),
			loginState,
			platforms: [{ ...platform, mock: false }],
			publicUrl: PUBLIC_URL,
			keySets: createKeySetSource(),
			now: NOW,
		});
		expect(!result.ok && result.reason).toBe("bad_deep_link_return_url");
	});

	// The shared checks still run first: signature, audience, nonce and the rest.
	test.each<[LtiRefusal, () => string]>([
		["bad_signature", () => token(deepLinkClaims(), { key: other.privateKey })],
		["wrong_audience", () => token({ ...deepLinkClaims(), aud: "someone-else" })],
		[
			"unknown_issuer",
			() => token({ ...deepLinkClaims(), iss: "https://evil.example.com" }),
		],
		["nonce_mismatch", () => token({ ...deepLinkClaims(), nonce: "replayed" })],
		["expired", () => token({ ...deepLinkClaims(), exp: NOW_S - 61 })],
		[
			"wrong_target",
			() =>
				token({
					...deepLinkClaims(),
					[`${CLAIM}target_link_uri`]: "https://evil.example.com/",
				}),
		],
		["bad_deep_link_settings", () => token({ ...deepLinkClaims(), [DL]: undefined })],
		["bad_deep_link_settings", () => token({ ...deepLinkClaims(), [DL]: "settings" })],
		["bad_deep_link_settings", () => token(deepLinkClaims({ data: 7 }))],
		["bad_deep_link_settings", () => token(deepLinkClaims({ data: "x".repeat(4097) }))],
		[
			"bad_deep_link_return_url",
			() => token(deepLinkClaims({ deep_link_return_url: undefined })),
		],
		[
			"bad_deep_link_return_url",
			() => token(deepLinkClaims({ deep_link_return_url: "not a url" })),
		],
		[
			"bad_deep_link_return_url",
			() => token(deepLinkClaims({ deep_link_return_url: "javascript:alert(1)" })),
		],
		[
			"bad_deep_link_return_url",
			() =>
				token(
					deepLinkClaims({
						deep_link_return_url: `https://lms.example.edu/${"x".repeat(2048)}`,
					}),
				),
		],
		[
			"resource_link_not_accepted",
			() => token(deepLinkClaims({ accept_types: ["link"] })),
		],
		[
			"resource_link_not_accepted",
			() => token(deepLinkClaims({ accept_types: undefined })),
		],
		[
			"not_instructor",
			() =>
				token({
					...deepLinkClaims(),
					[`${CLAIM}roles`]: [
						"http://purl.imsglobal.org/vocab/lis/v2/membership#Learner",
					],
				}),
		],
		["not_instructor", () => token({ ...deepLinkClaims(), [`${CLAIM}roles`]: [] })],
		[
			"bad_deep_link_settings",
			() => token(deepLinkClaims({ accept_presentation_document_targets: undefined })),
		],
		[
			"bad_deep_link_settings",
			() => token(deepLinkClaims({ accept_presentation_document_targets: [] })),
		],
		[
			"bad_deep_link_settings",
			() => token(deepLinkClaims({ accept_presentation_document_targets: "window" })),
		],
		[
			"bad_deep_link_settings",
			() =>
				token(
					deepLinkClaims({ accept_presentation_document_targets: ["window", "tab"] }),
				),
		],
	])("refuses %s", async (reason, build) => {
		expect(await refusal(build())).toBe(reason);
	});

	test("a resource-link launch still needs its resource link", async () => {
		const c = claims();
		delete c[`${CLAIM}resource_link`];
		expect(await refusal(token(c))).toBe("missing_resource_link");
	});
});

describe("the NRPS claim", () => {
	const membershipsUrl = "https://lms.example.edu/api/lti/courses/1/names_and_roles";

	test.each(["resource link", "deep linking"])(
		"a %s launch returns the memberships URL",
		async (kind) => {
			const base = kind === "resource link" ? claims() : deepLinkClaims();
			const nrps = {
				context_memberships_url: membershipsUrl,
				service_versions: ["2.0"],
			};
			const result = await validate(token({ ...base, [NRPS]: nrps }));
			expect(result.ok && result.launch.membershipsUrl).toBe(membershipsUrl);
		},
	);

	test.each<[string, unknown]>([
		["a missing claim", undefined],
		["a claim that is not an object", "url"],
		["a missing URL", {}],
		["a URL that is not a string", { context_memberships_url: 7 }],
		["a URL that does not parse", { context_memberships_url: "not a url" }],
		["a non-web URL", { context_memberships_url: "file:///etc/passwd" }],
	])("%s gives null and the launch still succeeds", async (_label, value) => {
		const result = await validate(token({ ...claims(), [NRPS]: value }));
		expect(result.ok).toBe(true);
		expect(result.ok && result.launch.membershipsUrl).toBeNull();
	});
});

describe("the key set fetch", () => {
	type Answer = (res: import("node:http").ServerResponse) => void;
	let keyServer: Server;
	let keyUrl: string;
	let hits = 0;
	let answer: Answer;
	let clock = 0;
	const jwkOf = (publicKey: KeyObject, kid: string) => ({
		...publicKey.export({ format: "jwk" }),
		kid,
		alg: "RS256",
		use: "sig",
	});
	const serveKeys =
		(...keys: unknown[]): Answer =>
		(res) => {
			res.setHeader("content-type", "application/json");
			res.end(JSON.stringify({ keys }));
		};

	beforeAll(async () => {
		keyServer = createServer((_req, res) => {
			hits += 1;
			answer(res);
		});
		await new Promise<void>((resolve) => keyServer.listen(0, "127.0.0.1", resolve));
		keyUrl = `http://127.0.0.1:${(keyServer.address() as AddressInfo).port}/jwks`;
	});

	afterAll(async () => {
		keyServer.closeAllConnections();
		await new Promise((resolve) => keyServer.close(resolve));
	});

	/** A fresh source on a fake clock, and a launch through it. */
	function launcher() {
		hits = 0;
		clock = 1_000_000;
		const keySets = createKeySetSource(null, () => clock);
		return (idToken: string) =>
			validateLaunchToken({
				idToken,
				loginState,
				platforms: [{ ...platform, keysetUrl: keyUrl }],
				publicUrl: PUBLIC_URL,
				keySets,
				now: NOW,
			});
	}

	test("a body over 64 KiB is abandoned", async () => {
		const run = launcher();
		const padding = "x".repeat(70 * 1024);
		answer = (res) => {
			res.setHeader("content-type", "application/json");
			res.end(JSON.stringify({ keys: [jwkOf(good.publicKey, "good")], padding }));
		};
		expect(await run(token(claims()))).toMatchObject({ reason: "keyset_unavailable" });
	});

	test("an endless body is cut off at the cap, not read to the end", async () => {
		const run = launcher();
		let written = 0;
		answer = (res) => {
			res.setHeader("content-type", "application/json");
			const chunk = Buffer.alloc(16 * 1024, 0x20);
			const pump = () => {
				while (!res.destroyed && written < 50 * 1024 * 1024) {
					written += chunk.length;
					if (!res.write(chunk)) return res.once("drain", pump);
				}
				res.end();
			};
			pump();
		};
		expect(await run(token(claims()))).toMatchObject({ reason: "keyset_unavailable" });
		expect(written).toBeLessThan(50 * 1024 * 1024);
	});

	test("more than 20 keys is refused, 20 is accepted", async () => {
		const spare = jwkOf(other.publicKey, "spare");
		const keys = (n: number) => [
			jwkOf(good.publicKey, "good"),
			...Array.from({ length: n - 1 }, (_, i) => ({ ...spare, kid: `spare-${i}` })),
		];
		let run = launcher();
		answer = serveKeys(...keys(21));
		expect(await run(token(claims()))).toMatchObject({ reason: "keyset_unavailable" });
		run = launcher();
		answer = serveKeys(...keys(20));
		expect((await run(token(claims()))).ok).toBe(true);
	});

	test.each<[string, Answer]>([
		[
			"an error status",
			(res) => {
				res.statusCode = 503;
				res.end("down");
			},
		],
		[
			"a body that is not JSON",
			(res) => {
				res.end("<html>");
			},
		],
		["a body with no keys array", (res) => res.end("{}")],
	])("%s is keyset_unavailable", async (_label, failing) => {
		const run = launcher();
		answer = failing;
		expect(await run(token(claims()))).toMatchObject({ reason: "keyset_unavailable" });
	});

	test("after a failed fetch the URL is not fetched again for 30 seconds", async () => {
		const run = launcher();
		answer = (res) => {
			res.statusCode = 500;
			res.end();
		};
		for (let i = 0; i < 5; i += 1) {
			expect(await run(token(claims()))).toMatchObject({
				reason: "keyset_unavailable",
			});
		}
		expect(hits).toBe(1);

		// Recovered, but still inside the backoff.
		answer = serveKeys(jwkOf(good.publicKey, "good"));
		clock += 29_000;
		expect(await run(token(claims()))).toMatchObject({ reason: "keyset_unavailable" });
		expect(hits).toBe(1);
		clock += 1_000;
		expect((await run(token(claims()))).ok).toBe(true);
		expect(hits).toBe(2);
	});

	test("a key set with a malformed entry is a failed fetch, held off for 30 seconds", async () => {
		const run = launcher();
		answer = (res) => {
			res.setHeader("content-type", "application/json");
			res.end('{"keys": [1]}');
		};
		for (let i = 0; i < 5; i += 1) {
			expect(await run(token(claims()))).toMatchObject({
				reason: "keyset_unavailable",
			});
		}
		expect(hits).toBe(1);

		answer = serveKeys(jwkOf(good.publicKey, "good"));
		clock += 29_000;
		expect(await run(token(claims()))).toMatchObject({ reason: "keyset_unavailable" });
		expect(hits).toBe(1);
		clock += 1_000;
		expect((await run(token(claims()))).ok).toBe(true);
		expect(hits).toBe(2);
	});

	test("concurrent launches share one fetch", async () => {
		const run = launcher();
		answer = serveKeys(jwkOf(good.publicKey, "good"));
		const results = await Promise.all([1, 2, 3].map(() => run(token(claims()))));
		expect(results.every((r) => r.ok)).toBe(true);
		expect(hits).toBe(1);
	});

	test("keys are cached for 10 minutes", async () => {
		const run = launcher();
		answer = serveKeys(jwkOf(good.publicKey, "good"));
		expect((await run(token(claims()))).ok).toBe(true);
		clock += 599_000;
		expect((await run(token(claims()))).ok).toBe(true);
		expect(hits).toBe(1);
		clock += 1_000;
		expect((await run(token(claims()))).ok).toBe(true);
		expect(hits).toBe(2);
	});

	test("a rotated key is found by refetching once the 30-second cooldown passes", async () => {
		const run = launcher();
		answer = serveKeys(jwkOf(good.publicKey, "good"));
		expect((await run(token(claims()))).ok).toBe(true);

		// The platform rotates to a new key.
		answer = serveKeys(jwkOf(other.publicKey, "rotated"));
		const rotated = token(claims(), { kid: "rotated", key: other.privateKey });
		expect(await run(rotated)).toMatchObject({ reason: "bad_signature" });
		expect(hits).toBe(1);
		clock += 30_000;
		expect((await run(rotated)).ok).toBe(true);
		expect(hits).toBe(2);
		// The new set is cached; another unknown kid inside the cooldown fetches nothing.
		const unknown = token(claims(), { kid: "unknown", key: other.privateKey });
		expect(await run(unknown)).toMatchObject({ reason: "bad_signature" });
		expect(hits).toBe(2);
	});

	test("a body that stalls is abandoned after the 5-second timeout", async () => {
		const run = launcher();
		answer = (res) => {
			res.setHeader("content-type", "application/json");
			res.write('{"keys": [');
		};
		const started = Date.now();
		expect(await run(token(claims()))).toMatchObject({
			reason: "keyset_unavailable",
		});
		expect(Date.now() - started).toBeLessThan(8_000);
	}, 10_000);
});
