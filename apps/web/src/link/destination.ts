/**
 * Where starting an account link may send the browser (SPEC.md §24.3): the
 * identity provider's own origin, over https, or plain http only when that
 * provider is itself on this machine, as in development.
 */
import type { StartLinkResponse } from "@portikus/contracts";

export const UNTRUSTED_SIGN_IN_TEXT =
	"Portikus was sent a sign-in address it does not trust, so it did not open it.";

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]"]);

/** The SSO sign-in address to open, or an error when it is not the provider's. */
export function checkedLinkDestination({
	redirectUrl,
	providerOrigin,
}: StartLinkResponse): string {
	let destination: URL;
	let provider: URL;
	try {
		destination = new URL(redirectUrl);
		provider = new URL(providerOrigin);
	} catch {
		throw new Error(UNTRUSTED_SIGN_IN_TEXT);
	}
	const transport =
		provider.protocol === "https:" ||
		(provider.protocol === "http:" && LOOPBACK_HOSTS.has(provider.hostname));
	const trusted =
		transport &&
		provider.origin === providerOrigin &&
		destination.origin === provider.origin &&
		destination.username === "" &&
		destination.password === "";
	if (!trusted) throw new Error(UNTRUSTED_SIGN_IN_TEXT);
	return destination.href;
}
