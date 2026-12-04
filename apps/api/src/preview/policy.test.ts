import { expect, test } from "vitest";
import { testConfig } from "../testing/test-support.js";
import { portAllowed, previewOriginFor, requestHost } from "./policy.js";

const config = testConfig("http://127.0.0.1:3002");

test("a port inside the range and off the deny list is allowed", () => {
	expect(portAllowed(config, 5173)).toBe(true);
	expect(portAllowed(config, 1024)).toBe(true);
	expect(portAllowed(config, 65535)).toBe(true);
});

test("a port below the range, on the deny list, or the agent's own is refused", () => {
	expect(portAllowed(config, 80)).toBe(false);
	expect(portAllowed(config, 22)).toBe(false);
	expect(portAllowed(config, 5432)).toBe(false);
	// The agent port is added to the deny list whatever the variable says.
	expect(portAllowed(config, 7400)).toBe(false);
	expect(portAllowed(config, 70000)).toBe(false);
	expect(portAllowed(config, 5173.5)).toBe(false);
});

test("a narrowed range refuses ports outside it", () => {
	const narrow = testConfig("http://127.0.0.1:3002", {
		PREVIEW_PORT_MIN: 3000,
		PREVIEW_PORT_MAX: 4000,
	});
	expect(portAllowed(narrow, 2999)).toBe(false);
	expect(portAllowed(narrow, 3000)).toBe(true);
	expect(portAllowed(narrow, 4001)).toBe(false);
});

test("the host comes from X-Forwarded-Host first, with the public port removed", () => {
	// testConfig's public URL is on port 5173.
	expect(
		requestHost(config, {
			"x-forwarded-host": "tw7-5173.preview.localhost:5173",
			host: "someone-else.example",
		}),
	).toBe("tw7-5173.preview.localhost");
	expect(requestHost(config, { host: "TW7-5173.Preview.Localhost:5173" })).toBe(
		"tw7-5173.preview.localhost",
	);
	expect(requestHost(config, { host: "tw7-5173.preview.localhost" })).toBe(
		"tw7-5173.preview.localhost",
	);
});

test("a host that is not a plain name is refused", () => {
	expect(requestHost(config, {})).toBeNull();
	expect(requestHost(config, { host: "" })).toBeNull();
	expect(requestHost(config, { host: ":5173" })).toBeNull();
	expect(requestHost(config, { host: "[::1]:5173" })).toBeNull();
	expect(requestHost(config, { host: "user@evil.example" })).toBeNull();
});

/** BROWSER-HANDLING.md §8: one accepted authority, one preview identity. */
test.each([
	["another port", "tw7-5173.preview.localhost:8443"],
	["the public port with a leading zero", "tw7-5173.preview.localhost:05173"],
	["an empty port", "tw7-5173.preview.localhost:"],
	["two ports", "tw7-5173.preview.localhost:5173:5173"],
	["a trailing dot", "tw7-5173.preview.localhost."],
	["a trailing dot before the port", "tw7-5173.preview.localhost.:5173"],
	["a Kelvin sign that lowercases to k", "\u212Aw7-5173.preview.localhost"],
	["a Unicode letter", "tw\u00e9-5173.preview.localhost"],
	["a full-width digit in the port", "tw7-5173.preview.localhost:５173"],
	["a space", "tw7-5173.preview.localhost :5173"],
	["a NUL byte", "tw7-5173.preview.localhost\u0000"],
	["a percent escape", "tw7%2d5173.preview.localhost"],
	["a path", "tw7-5173.preview.localhost/x"],
])("an authority with %s is refused", (_name, host) => {
	expect(requestHost(config, { "x-forwarded-host": host })).toBeNull();
});

test("only the configured public port is accepted, or none", () => {
	const tls = testConfig("http://127.0.0.1:3002", {
		PUBLIC_URL: "https://portikus.example.edu",
	});
	expect(requestHost(tls, { host: "tw7-5173.preview.localhost" })).toBe(
		"tw7-5173.preview.localhost",
	);
	expect(requestHost(tls, { host: "tw7-5173.preview.localhost:443" })).toBe(
		"tw7-5173.preview.localhost",
	);
	expect(requestHost(tls, { host: "tw7-5173.preview.localhost:8443" })).toBeNull();
	const odd = testConfig("http://127.0.0.1:3002", {
		PUBLIC_URL: "https://portikus.example.edu:8443",
	});
	expect(requestHost(odd, { host: "tw7-5173.preview.localhost:8443" })).toBe(
		"tw7-5173.preview.localhost",
	);
	expect(requestHost(odd, { host: "tw7-5173.preview.localhost:443" })).toBeNull();
});

test("punycode is passed on as its literal ASCII text", () => {
	expect(requestHost(config, { host: "XN--tw7-5173.preview.localhost" })).toBe(
		"xn--tw7-5173.preview.localhost",
	);
});

test("the preview origin carries the public port only when it is not 443", () => {
	expect(
		previewOriginFor(
			testConfig("http://127.0.0.1:3002", {
				PUBLIC_URL: "https://portikus.example.edu:8443",
			}),
			"tw7-5173.preview.localhost",
		),
	).toBe("https://tw7-5173.preview.localhost:8443");
	expect(
		previewOriginFor(
			testConfig("http://127.0.0.1:3002", {
				PUBLIC_URL: "https://portikus.example.edu",
			}),
			"tw7-5173.preview.localhost",
		),
	).toBe("https://tw7-5173.preview.localhost");
	expect(
		previewOriginFor(
			testConfig("http://127.0.0.1:3002", {
				PUBLIC_URL: "https://portikus.example.edu:443",
			}),
			"tw7-5173.preview.localhost",
		),
	).toBe("https://tw7-5173.preview.localhost");
});
