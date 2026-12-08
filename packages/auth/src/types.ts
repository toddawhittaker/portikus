import type { Role } from "@portikus/contracts";

export type { Role };

/** The roles that count as staff (SPEC.md section 5.2). */
export const STAFF_ROLES = [
	"administrator",
	"instructor",
] as const satisfies readonly Role[];
export type StaffRole = (typeof STAFF_ROLES)[number];

/** Whether this role is an administrator or an instructor. */
export function isStaff(role: Role | undefined): role is StaffRole {
	return role === "administrator" || role === "instructor";
}

export interface AuthUser {
	id: string;
	email: string | null;
	displayName: string;
	role: Role;
	/** The account must change its password before anything else (SPEC.md section 5.3). */
	mustChangePassword: boolean;
	/** The account has not accepted the current acceptable-use statement (SPEC.md section 5.1). */
	mustAcceptUse: boolean;
	/**
	 * What the session still owes the second-factor check (SPEC.md section
	 * 24.13): enrol a factor, verify one, or nothing.
	 */
	secondFactor: "enrol" | "verify" | null;
	/** This session is one the second-factor check covers; only such a session may manage factors. */
	secondFactorApplies: boolean;
	/**
	 * A student whose every LMS course is closed: only the project list,
	 * download and start remain (SPEC.md section 5.2, "The post-course view").
	 */
	postCourse: boolean;
	/**
	 * The site is staff only and this account is not staff: nothing but the
	 * staff-only page and sign-out remain (SPEC.md sections 5.1 and 24.11).
	 */
	staffOnly: boolean;
}

/** Everything the auth helpers need, validated by the service's config loader. */
export interface AuthOptions {
	publicUrl: string;
	issuerUrl: string;
	clientId: string;
	clientSecret: string;
	scopes: string;
	groupsClaim: string;
	studentGroup: string;
	adminGroup: string;
	/** OIDC_INSTRUCTOR_GROUP (SPEC.md section 5.2). */
	instructorGroup: string;
	cookieSecret: string;
	sessionTtlSeconds: number;
	/** OIDC_DEFAULT_ROLE: the role when no group matches; absent means none. */
	defaultRole?: "none" | "student";
	/** OUTBOUND_PROXY_URL; absent means direct. */
	outboundProxyUrl?: string | null;
}

export const SESSION_COOKIE = "portikus_session";
export const LOGIN_COOKIE = "portikus_login";
/** Remembers the Dex connector last used, so signing in again skips Dex's chooser. */
export const CONNECTOR_COOKIE = "portikus_connector";

/**
 * Map the identity provider's group claim to a platform role; the highest
 * role wins. With none of the groups the answer is OIDC_DEFAULT_ROLE:
 * null (refused) or student (SPEC.md section 5.2).
 */
export function mapRole(
	claims: Record<string, unknown>,
	opts: AuthOptions,
): Role | null {
	// An empty claim name means the site takes no roles from the token.
	const raw = opts.groupsClaim === "" ? undefined : claims[opts.groupsClaim];
	const groups =
		typeof raw === "string"
			? [raw]
			: Array.isArray(raw)
				? raw.filter((g): g is string => typeof g === "string")
				: [];

	if (groups.includes(opts.adminGroup)) {
		return "administrator";
	}
	if (groups.includes(opts.instructorGroup)) {
		return "instructor";
	}
	if (groups.includes(opts.studentGroup)) {
		return "student";
	}
	return opts.defaultRole === "student" ? "student" : null;
}
