/** Where starting an account link may send the browser (SPEC.md §24.3). */
import { expect, test } from "vitest";
import { checkedLinkDestination, UNTRUSTED_SIGN_IN_TEXT } from "./destination.js";

const PROVIDER = "https://portikus.example.edu";

test.each([
	["the bundled Dex", `${PROVIDER}/dex/auth?client_id=portikus`, PROVIDER],
	[
		"another https provider",
		"https://idp.example.edu/authorize?x=1",
		"https://idp.example.edu",
	],
	[
		"a provider on this machine in development",
		"http://127.0.0.1:3002/authorize",
		"http://127.0.0.1:3002",
	],
	[
		"localhost in development",
		"http://localhost:3002/authorize",
		"http://localhost:3002",
	],
])("%s is opened", (_name, redirectUrl, providerOrigin) => {
	expect(checkedLinkDestination({ redirectUrl, providerOrigin })).toBe(redirectUrl);
});

test.each([
	["another origin", "https://evil.example/dex/auth", PROVIDER],
	["a look-alike host", "https://portikus.example.edu.evil.example/dex/auth", PROVIDER],
	["another port", "https://portikus.example.edu:8443/dex/auth", PROVIDER],
	[
		"plain http to a provider on https",
		"http://portikus.example.edu/dex/auth",
		PROVIDER,
	],
	[
		"plain http off this machine",
		"http://idp.example.edu/authorize",
		"http://idp.example.edu",
	],
	["userinfo", "https://me:pw@portikus.example.edu/dex/auth", PROVIDER],
	["a script address", "javascript:alert(1)", PROVIDER],
	["a provider origin with a path", `${PROVIDER}/dex/auth`, `${PROVIDER}/dex`],
	["an address that does not parse", "not a url", PROVIDER],
])("%s is refused", (_name, redirectUrl, providerOrigin) => {
	expect(() => checkedLinkDestination({ redirectUrl, providerOrigin })).toThrow(
		UNTRUSTED_SIGN_IN_TEXT,
	);
});
