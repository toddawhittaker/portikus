import { createOutboundFetch, OUTBOUND_DESTINATIONS } from "@portikus/observability";
import * as client from "openid-client";
import { DEX_ACCOUNT_ISSUER } from "./dex-subject.js";
import type { OidcIdentity } from "./sessions.js";
import type { AuthOptions } from "./types.js";

/** A library error code is a short constant such as `OAUTH_INVALID_RESPONSE`; anything else is not logged. */
const SAFE_CODE = /^[A-Z][A-Z0-9_]{0,63}$/;

/**
 * Anything that went wrong talking to the identity provider. The message
 * is deliberately coarse: it must never contain tokens, codes, or the
 * client secret, because it is logged and may reach the browser. The
 * library's own error is not kept as `cause`: the log serializer appends
 * each cause's message, and that message can carry a code or token. Only
 * `causeName` and `causeCode` survive (ADR 0012, STACK.md section 15).
 */
export class OidcError extends Error {
	readonly causeName: string | undefined;
	readonly causeCode: string | undefined;

	constructor(message: string, options?: { cause: unknown }) {
		super(message);
		this.name = "OidcError";
		const cause = options?.cause;
		if (cause instanceof Error) {
			this.causeName = cause.name;
			const code = (cause as { code?: unknown }).code;
			this.causeCode =
				typeof code === "string" && SAFE_CODE.test(code) ? code : undefined;
		}
	}
}

export interface LoginState {
	verifier: string;
	state: string;
	nonce: string;
}

export interface OidcClient {
	/**
	 * `prompt: "login"` asks the provider to re-authenticate the user, the
	 * standard OIDC way; linking an account uses it (ADR 0026).
	 * `connectorId` is Dex's `connector_id`, which skips its chooser page.
	 */
	buildLoginRedirect(options?: {
		prompt?: "login";
		connectorId?: string;
	}): Promise<{ url: string; state: LoginState }>;
	completeLogin(
		callbackUrl: URL,
		state: LoginState,
	): Promise<{
		identity: OidcIdentity;
		claims: Record<string, unknown>;
	}>;
}

function pickString(claims: Record<string, unknown>, key: string): string | null {
	const value = claims[key];
	return typeof value === "string" && value.length > 0 ? value : null;
}

export function createOidcClient(opts: AuthOptions): OidcClient {
	const outboundFetch = createOutboundFetch(
		opts.outboundProxyUrl,
		OUTBOUND_DESTINATIONS.oidcSignIn,
	);
	const redirectUri = new URL("/auth/callback", opts.publicUrl).href;
	// Discovery is lazy and memoised so the service starts even when the
	// identity provider is down, and retries after a failure.
	let discovery: Promise<client.Configuration> | null = null;

	const getConfig = async (): Promise<client.Configuration> => {
		if (!discovery) {
			const pending = client.discovery(
				new URL(opts.issuerUrl),
				opts.clientId,
				opts.clientSecret,
				undefined,
				{
					[client.customFetch]: outboundFetch,
					...(opts.issuerUrl.startsWith("http:")
						? { execute: [client.allowInsecureRequests] }
						: {}),
				},
			);
			discovery = pending;
			pending.catch(() => {
				if (discovery === pending) {
					discovery = null;
				}
			});
		}
		try {
			return await discovery;
		} catch (cause) {
			throw new OidcError("identity provider discovery failed", { cause });
		}
	};

	return {
		async buildLoginRedirect(options = {}) {
			const config = await getConfig();
			const verifier = client.randomPKCECodeVerifier();
			const challenge = await client.calculatePKCECodeChallenge(verifier);
			const state = client.randomState();
			const nonce = client.randomNonce();

			const url = client.buildAuthorizationUrl(config, {
				redirect_uri: redirectUri,
				scope: opts.scopes,
				code_challenge: challenge,
				code_challenge_method: "S256",
				state,
				nonce,
				...(options.prompt ? { prompt: options.prompt } : {}),
				...(options.connectorId ? { connector_id: options.connectorId } : {}),
			});

			return { url: url.href, state: { verifier, state, nonce } };
		},

		async completeLogin(callbackUrl, state) {
			const config = await getConfig();

			let tokens: client.TokenEndpointResponse & client.TokenEndpointResponseHelpers;
			try {
				tokens = await client.authorizationCodeGrant(config, callbackUrl, {
					pkceCodeVerifier: state.verifier,
					expectedState: state.state,
					expectedNonce: state.nonce,
				});
			} catch (cause) {
				throw new OidcError("the login could not be completed", { cause });
			}

			const idClaims = tokens.claims();
			if (!idClaims) {
				throw new OidcError("the identity provider returned no ID token claims");
			}

			// Dex puts `groups` in userinfo, so it is always asked (SPEC.md section 5.1).
			let claims: Record<string, unknown>;
			try {
				const userinfo = await client.fetchUserInfo(
					config,
					tokens.access_token,
					idClaims.sub,
				);
				// Userinfo is the fresher source, so it wins on conflict.
				claims = { ...idClaims, ...userinfo };
			} catch (cause) {
				throw new OidcError("the userinfo request failed", { cause });
			}

			const subject = pickString(claims, "sub");
			if (!subject) {
				throw new OidcError("the identity provider returned no subject");
			}
			const email = pickString(claims, "email");
			const preferredUsername = pickString(claims, "preferred_username");
			const displayName =
				pickString(claims, "name") ?? preferredUsername ?? email ?? subject;

			return {
				identity: {
					// openid-client has already checked `iss` against the discovered
					// Dex URL; accounts are keyed by the logical issuer (SPEC.md 5.1).
					issuer: DEX_ACCOUNT_ISSUER,
					subject,
					email,
					displayName,
					preferredUsername,
				},
				claims,
			};
		},
	};
}
