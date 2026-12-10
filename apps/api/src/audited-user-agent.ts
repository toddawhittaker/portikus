import { maskSecrets } from "@portikus/observability";

/** The most of a caller's user agent an audit row keeps. */
const USER_AGENT_MAX = 200;

/**
 * A caller's user agent as an audit row stores it: any credential masked and
 * the length capped, since a caller may put any text in that header
 * (SPEC.md section 24.11).
 */
export function auditedUserAgent(userAgent: string | undefined): string | null {
	return userAgent === undefined
		? null
		: maskSecrets(userAgent).slice(0, USER_AGENT_MAX);
}
