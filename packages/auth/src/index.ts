/** OIDC login, server-side sessions, and authorization helpers (SPEC.md sections 5 and 24, STACK.md section 8). */

export {
	type ApiKeyIdentity,
	allowedKeyPeriods,
	bearerApiKey,
	type ChangedKey,
	type CreateKeyInput,
	type CreateKeyRefusal,
	createApiKey,
	expireApiKeys,
	hashApiKey,
	type KeyTarget,
	listApiKeys,
	listApiKeysForAdmin,
	type RenewRefusal,
	renewApiKey,
	resolveApiKey,
	revokeApiKeys,
	touchApiKey,
} from "./api-keys.js";
export {
	BREACHED_PASSWORD_MESSAGE,
	isBreachedPassword,
} from "./breached-passwords.js";
export {
	createDexApi,
	DEX_PASSWORD_LENGTH,
	type DexApi,
	type DexPassword,
	generateDexPassword,
	hashDexPassword,
	loadDexApi,
} from "./dex-api.js";
export { DexPasswordGone } from "./dex-password-gone.js";
export {
	DEX_ACCOUNT_ISSUER,
	dexConnectorId,
	dexLocalSubject,
	dexLocalUserId,
	dexSubject,
	localDexUserId,
} from "./dex-subject.js";
export {
	bindLinkIntent,
	consumeLinkIntent,
	courseIssuer,
	courseLinkWindow,
	findLinkIntent,
	isCourseIssuer,
	LINK_INTENT_TTL_SECONDS,
	LINK_WINDOW_SECONDS,
	type LinkIntent,
	type LinkRefusal,
	type LinkWindow,
	linkAccounts,
	listLinks,
	pendingLinkIntent,
	platformIssuerOf,
	precreateDexAccount,
	resolveIdentity,
	saveLinkIntent,
	sessionLinkState,
	unlinkAccount,
} from "./links.js";
export {
	LOCAL_ADMIN_USER_ID,
	LocalAdminEmailTaken,
	resetLocalAdmin,
	runResetAdmin,
} from "./local-admin.js";
export {
	type DeepLinkingResponseInput,
	type DeepLinkResourceLink,
	signDeepLinkingResponse,
} from "./lti/deep-linking.js";
export { isOnOrigin, type LtiLoginParams, startLtiLogin } from "./lti/login.js";
export {
	fetchNrpsMembers,
	NrpsError,
	type NrpsErrorKind,
	type NrpsMember,
	type NrpsMembershipsInput,
	type NrpsTokenInput,
	requestNrpsToken,
} from "./lti/nrps.js";
export {
	approvedOrigins,
	type LtiPlatform,
	loadPlatformsFile,
	PlatformsFileError,
} from "./lti/platforms.js";
export {
	checkLaunchState,
	consumeLoginState,
	ltiStateCookieName,
	ltiStateCookieOptions,
	readLtiStateCookie,
	saveLoginState,
	staleLtiStateCookies,
} from "./lti/state.js";
export { toolJwks, toolKeyId } from "./lti/tool-key.js";
export {
	createKeySetSource,
	type LtiDeepLinkingLaunch,
	type LtiLaunch,
	type LtiRefusal,
	type LtiResourceLinkLaunch,
	type PresentationTarget,
	validateLaunchToken,
} from "./lti/validate.js";
export {
	createOidcClient,
	type LoginState,
	type OidcClient,
	OidcError,
} from "./oidc.js";
export {
	type AuthenticationResponseJSON,
	type ChallengeStore,
	checkPasskey,
	createChallengeStore,
	listPasskeys,
	passkeyAuthenticationOptions,
	passkeyRegistrationOptions,
	type RegistrationResponseJSON,
	type RelyingParty,
	relyingParty,
	verifyPasskeyRegistration,
} from "./passkey.js";
export {
	type ApiKeyHooks,
	authPlugin,
	connectorCookieName,
	connectorCookieOptions,
	DEX_PASSWORD_ROUTE,
	loginCookieName,
	loginCookieOptions,
	requireRole,
	requireUser,
	sessionCookieName,
	sessionCookieOptions,
	sessionGate,
} from "./plugin.js";
export {
	grantAdministrator,
	grantInstructor,
	LAST_ADMINISTRATOR_REFUSAL,
	lockAccountAndAdministrators,
	type RoleChange,
	revokeAdministrator,
	revokeInstructor,
} from "./roles.js";
export {
	accountNeedsSecondFactor,
	aiKeySealKey,
	checkSecondFactor,
	enrolTotp,
	isRecoveryCodeShape,
	markSecondFactorPassed,
	openPendingTotp,
	openSecret,
	replaceRecoveryCodes,
	resetSecondFactor,
	sealPendingTotp,
	sealSecret,
	secondFactorApplies,
	secondFactorKey,
	storeFactor,
	useRecoveryCode,
} from "./second-factor.js";
export {
	createSession,
	deleteSession,
	ELEVATED_SESSION_MAX_SECONDS,
	hashSessionToken,
	loadSession,
	loadSessionById,
	loadSessionsByIds,
	replaceSessionToken,
	roleFromProvider,
	SESSION_IDLE_SECONDS,
	type SessionMethod,
	type SessionOrigin,
	sessionOrigin,
	upsertUser,
} from "./sessions.js";
export { base32Encode, generateTotpSecret, matchTotp, otpauthUri } from "./totp.js";
export {
	type AuthOptions,
	isStaff,
	mapRole,
	type Role,
	type StaffRole,
} from "./types.js";
