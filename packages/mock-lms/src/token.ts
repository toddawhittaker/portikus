import { randomUUID } from "node:crypto";
import { type CryptoKey, exportJWK, generateKeyPair, type JWK, SignJWT } from "jose";
import { membershipsUrl, NRPS_CLAIM } from "./roster.js";
import {
	CLIENT_ID,
	type Course,
	DEPLOYMENT_ID,
	type Person,
	ROLE_URIS,
	type RoleName,
} from "./seed.js";

// Each defect makes a launch wrong in exactly one way, so a test knows which check refused it.
export const DEFECTS = [
	"bad_signature",
	"wrong_aud",
	"expired",
	"replayed_nonce",
	"unknown_deployment",
	"wrong_message_type",
	"wrong_version",
	"alg_none",
	"wrong_target",
	"extra_aud",
	"wrong_azp",
	"no_kid",
	"not_yet_valid",
	"bad_exp",
	"no_roles",
	"target_mismatch",
	"deployment_mismatch",
] as const;

export type Defect = (typeof DEFECTS)[number];

export function isDefect(value: string): value is Defect {
	return (DEFECTS as readonly string[]).includes(value);
}

const LTI = "https://purl.imsglobal.org/spec/lti/claim/";
const LIFETIME_SECONDS = 300;

export interface Signer {
	kid: string;
	privateKey: CryptoKey;
	// Signs bad_signature launches under the same kid, so only the signature is wrong.
	strangerKey: CryptoKey;
	jwks: { keys: JWK[] };
}

// A fresh key per process: nothing this mock signs outlives it.
export async function createSigner(): Promise<Signer> {
	const kid = randomUUID();
	const { privateKey, publicKey } = await generateKeyPair("RS256", {
		extractable: true,
	});
	const stranger = await generateKeyPair("RS256");
	const jwk = await exportJWK(publicKey);
	return {
		kid,
		privateKey,
		strangerKey: stranger.privateKey,
		jwks: { keys: [{ ...jwk, kid, alg: "RS256", use: "sig" }] },
	};
}

/** A stored Deep Linking content item the mock can launch. */
export interface ContentLink {
	id: string;
	courseKey: string;
	title: string;
	url: string;
	custom: Record<string, string>;
}

export interface DeepLinkRequest {
	returnUrl: string;
	data: string;
	/** Leaves out the required accept_presentation_document_targets setting. */
	noPresentationTargets?: boolean;
}

const DL = "https://purl.imsglobal.org/spec/lti-dl/claim/";

export interface LaunchClaimsInput {
	issuer: string;
	toolUrl: string;
	person: Person;
	course: Course;
	role: RoleName;
	nonce: string;
	now: number;
	defect?: Defect;
	/** Makes this a Deep Linking request instead of a resource link launch. */
	deepLink?: DeepLinkRequest;
	/** Launches this stored link, with its URL and custom parameters. */
	link?: ContentLink;
}

function messageType(defect: Defect | undefined, deepLink: boolean): string {
	if (defect === "wrong_message_type") {
		return "LtiSubmissionReviewRequest";
	}
	return deepLink ? "LtiDeepLinkingRequest" : "LtiResourceLinkRequest";
}

function audience(defect: Defect | undefined): string | string[] {
	if (defect === "wrong_aud") return "some-other-tool";
	if (defect === "extra_aud") return [CLIENT_ID, "some-other-tool"];
	return CLIENT_ID;
}

function targetLink(input: LaunchClaimsInput): string {
	if (input.defect === "wrong_target") return "https://elsewhere.invalid/";
	// On the tool's origin, but not the target the login named.
	if (input.defect === "target_mismatch") return `${input.toolUrl}/elsewhere`;
	return input.link?.url ?? `${input.toolUrl}/`;
}

function deepLinkSettings(deepLink: DeepLinkRequest): Record<string, unknown> {
	return {
		deep_link_return_url: deepLink.returnUrl,
		accept_types: ["ltiResourceLink"],
		...(!deepLink.noPresentationTargets && {
			accept_presentation_document_targets: ["window"],
		}),
		accept_multiple: true,
		auto_create: false,
		data: deepLink.data,
	};
}

export function launchClaims(input: LaunchClaimsInput): Record<string, unknown> {
	const { person, course, defect } = input;
	const { deepLink, link } = input;
	const iat = defect === "expired" ? input.now - 3600 : input.now;
	const exp = iat + LIFETIME_SECONDS;
	return {
		iss: input.issuer,
		sub: person.sub,
		aud: audience(defect),
		...(defect === "wrong_azp" && { azp: "some-other-tool" }),
		iat,
		exp: defect === "bad_exp" ? String(exp) : exp,
		...(defect === "not_yet_valid" && { nbf: input.now + 3600 }),
		nonce: input.nonce,
		name: `${person.givenName} ${person.familyName}`,
		given_name: person.givenName,
		family_name: person.familyName,
		email: person.email,
		...(person.preferredUsername && { preferred_username: person.preferredUsername }),
		...((person.customUsername || link) && {
			[`${LTI}custom`]: {
				...(person.customUsername && { username: person.customUsername }),
				...link?.custom,
			},
		}),
		[NRPS_CLAIM]: {
			context_memberships_url: membershipsUrl(input.issuer, course.id),
			service_versions: ["2.0"],
		},
		...(deepLink && { [`${DL}deep_linking_settings`]: deepLinkSettings(deepLink) }),
		[`${LTI}message_type`]: messageType(defect, deepLink !== undefined),
		[`${LTI}version`]: defect === "wrong_version" ? "1.1.0" : "1.3.0",
		[`${LTI}deployment_id`]:
			defect === "unknown_deployment" ? "unknown-deployment" : DEPLOYMENT_ID,
		[`${LTI}target_link_uri`]: targetLink(input),
		...(!deepLink && {
			[`${LTI}resource_link`]: link
				? { id: link.id, title: link.title }
				: { id: `${course.id}-portikus`, title: "Portikus" },
		}),
		[`${LTI}context`]: {
			id: course.id,
			label: course.label,
			title: course.title,
			type: ["http://purl.imsglobal.org/vocab/lis/v2/course#CourseOffering"],
		},
		...(defect !== "no_roles" && { [`${LTI}roles`]: [ROLE_URIS[input.role]] }),
	};
}

export async function signLaunch(
	signer: Signer,
	claims: Record<string, unknown>,
	defect?: Defect,
): Promise<string> {
	if (defect === "alg_none") {
		const encode = (value: object) =>
			Buffer.from(JSON.stringify(value)).toString("base64url");
		return `${encode({ alg: "none", typ: "JWT" })}.${encode(claims)}.`;
	}
	const key = defect === "bad_signature" ? signer.strangerKey : signer.privateKey;
	// With no kid, a one-key set would still let a lenient verifier pick the key.
	const kid = defect === "no_kid" ? {} : { kid: signer.kid };
	return new SignJWT(claims)
		.setProtectedHeader({ alg: "RS256", typ: "JWT", ...kid })
		.sign(key);
}
