import { describe, expect, it } from "vitest";
import {
	authorizedTarget,
	authorizeHeaders,
	BRIDGE_PREFIX,
	bridgedPath,
	CLEAR_COOKIES_PATH,
	CLEARING_HOST,
	edgeOrigin,
	edgeRoute,
} from "../e2e/preview-edge.js";

const host = "ws-1234abcd-5173.preview.localhost:5173";

describe("authorizeHeaders", () => {
	it("tells the API the upgrade, and the Origin as the edge would see it", () => {
		const upgrade = authorizeHeaders({
			host,
			uri: "/socket?x=1",
			cookie: "portikus-preview=abc",
			origin: `http://${host}`,
			upgrade: "websocket",
		});
		expect(upgrade["x-portikus-upgrade"]).toBe("websocket");
		// The stand-in's browser is plain HTTP where the edge's is TLS, so the
		// preview origin is spelled the way a deployed browser sends it.
		expect(upgrade.origin).toBe(`https://${host}`);
		expect(upgrade["x-forwarded-uri"]).toBe("/socket?x=1");
		expect(upgrade["x-forwarded-host"]).toBe(host);
		expect(upgrade["x-forwarded-proto"]).toBe("https");
		expect(upgrade.cookie).toBe("portikus-preview=abc");
	});

	it("names no upgrade on a plain request, and passes another site's Origin as it came", () => {
		const plain = authorizeHeaders({
			host,
			uri: "/",
			cookie: "",
			origin: "https://elsewhere.example",
			upgrade: null,
		});
		expect(plain["x-portikus-upgrade"]).toBeUndefined();
		expect(plain.origin).toBe("https://elsewhere.example");
		const none = authorizeHeaders({
			host,
			uri: "/",
			cookie: "",
			origin: null,
			upgrade: null,
		});
		expect(none.origin).toBeUndefined();
	});

	it("copies nothing a client sent but its cookie and Origin", () => {
		const names = Object.keys(
			authorizeHeaders({ host, uri: "/", cookie: "a=b", origin: null, upgrade: null }),
		);
		expect(names.sort()).toEqual([
			"cookie",
			"x-forwarded-host",
			"x-forwarded-proto",
			"x-forwarded-uri",
		]);
	});
});

describe("edgeOrigin", () => {
	it.each([
		[`http://${host}`, `https://${host}`],
		["http://elsewhere.example", "http://elsewhere.example"],
		["null", "null"],
	])("spells %s as %s", (given, expected) => {
		expect(edgeOrigin(given)).toBe(expected);
	});
});

describe("authorizedTarget", () => {
	const answer = (headers: Record<string, string>) =>
		authorizedTarget(
			new Headers({ "x-portikus-upstream": "10.0.0.2:5173", ...headers }),
		);

	it("sends an owner to the upstream", () => {
		expect(answer({ "x-portikus-viewer": "owner" })).toEqual({
			address: "10.0.0.2:5173",
			scheme: "http",
		});
	});

	it("sends a helper to the relay, and never reads a relay for an owner", () => {
		expect(
			answer({ "x-portikus-viewer": "helper", "x-portikus-relay": "127.0.0.1:41000" }),
		).toEqual({ address: "127.0.0.1:41000", scheme: "http" });
		expect(
			answer({ "x-portikus-viewer": "owner", "x-portikus-relay": "127.0.0.1:41000" }),
		).toEqual({ address: "10.0.0.2:5173", scheme: "http" });
	});

	it("fails closed with 502 for a helper with no relay", () => {
		expect(answer({ "x-portikus-viewer": "helper" })).toEqual({ status: 502 });
	});

	it("fails closed with 502 when the answer names no viewer", () => {
		expect(answer({})).toEqual({ status: 502 });
		expect(answer({ "x-portikus-relay": "127.0.0.1:41000" })).toEqual({ status: 502 });
	});

	it.each(["", "admin", "Owner", "helper2"])(
		"fails closed with 502 for the viewer %j",
		(viewer) => {
			expect(answer({ "x-portikus-viewer": viewer })).toEqual({ status: 502 });
		},
	);

	it("carries the scheme the upstream speaks, for an owner and for a helper", () => {
		expect(
			answer({ "x-portikus-viewer": "owner", "x-portikus-upstream-scheme": "https" }),
		).toEqual({ address: "10.0.0.2:5173", scheme: "https" });
		expect(
			answer({
				"x-portikus-viewer": "helper",
				"x-portikus-relay": "127.0.0.1:41000",
				"x-portikus-upstream-scheme": "https",
			}),
		).toEqual({ address: "127.0.0.1:41000", scheme: "https" });
		expect(
			answer({ "x-portikus-viewer": "owner", "x-portikus-upstream-scheme": "ftp" }),
		).toMatchObject({ scheme: "http" });
	});

	it("throws when an owner's answer names no upstream", () => {
		expect(() =>
			authorizedTarget(new Headers({ "x-portikus-viewer": "owner" })),
		).toThrow("no upstream");
	});
});

describe("bridgedPath", () => {
	it.each([
		["/__portikus/ports/3000/", "/"],
		["/__portikus/ports/3000/app.js", "/app.js"],
		["/__portikus/ports/8080/a/b/c", "/a/b/c"],
		["/__portikus/ports/5173//double", "//double"],
	])("strips the prefix from %s, leaving %s", (given, expected) => {
		expect(bridgedPath(given)).toBe(expected);
	});

	it.each([
		"/__portikus/ports/",
		"/__portikus/ports/3000",
		"/__portikus/ports/0/",
		"/__portikus/ports/03000/",
		"/__portikus/ports/abc/",
		"/__portikus/ports//x",
		"/__portikus/ports/3000x/",
		"/other/__portikus/ports/3000/",
	])("is not a bridge path: %s", (given) => {
		expect(bridgedPath(given)).toBeNull();
	});

	it("starts where the edge's bridge handler does", () => {
		expect(BRIDGE_PREFIX).toBe("/__portikus/ports/");
	});
});

describe("edgeRoute", () => {
	const preview = "ws-1234abcd-5173.preview.localhost";

	it("sends only the clearing page on the clearing host to the API", () => {
		expect(edgeRoute(CLEARING_HOST, CLEAR_COOKIES_PATH)).toBe("api");
		for (const path of ["/", "/__portikus/bootstrap", "/__portikus/reset", "/sw.js"]) {
			expect(edgeRoute(CLEARING_HOST, path), path).toBe("not-found");
		}
	});

	it("sends a preview host's bootstrap and reset to the API, and the clearing page to the preview", () => {
		expect(edgeRoute(preview, "/__portikus/bootstrap")).toBe("api");
		expect(edgeRoute(preview, "/__portikus/reset")).toBe("api");
		expect(edgeRoute(preview, CLEAR_COOKIES_PATH)).toBe("preview");
		expect(edgeRoute(preview, "/")).toBe("preview");
	});
});
