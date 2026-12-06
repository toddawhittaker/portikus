import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import {
	approvedOrigins,
	findPlatform,
	type LtiPlatform,
	loadPlatformsFile,
	PlatformsFileError,
	parsePlatformsFile,
} from "./platforms.js";

const canvas: LtiPlatform = {
	name: "Canvas",
	issuer: "https://canvas.instructure.com",
	clientId: "10000000000001",
	authLoginUrl: "https://sso.canvaslms.com/api/lti/authorize_redirect",
	keysetUrl: "https://sso.canvaslms.com/api/lti/security/jwks",
	deploymentIds: ["1:abc"],
	mock: false,
};

function file(...platforms: unknown[]): unknown {
	return { version: 1, platforms };
}

function problem(data: unknown): string {
	try {
		parsePlatformsFile(data);
	} catch (error) {
		expect(error).toBeInstanceOf(PlatformsFileError);
		return (error as Error).message;
	}
	throw new Error("expected the file to be refused");
}

describe("parsePlatformsFile", () => {
	test("accepts the brief's example", () => {
		expect(parsePlatformsFile(file(canvas))).toEqual([canvas]);
	});

	test("accepts two registrations with different issuers", () => {
		const second = {
			...canvas,
			name: "Moodle",
			issuer: "https://moodle.example.edu",
			clientId: "2",
		};
		expect(parsePlatformsFile(file(canvas, second))).toHaveLength(2);
	});

	test("refuses a second registration of one issuer, whatever its client id, key set or deployments", () => {
		const second = {
			...canvas,
			name: "Canvas 2",
			clientId: "2",
			keysetUrl: "https://sso.canvaslms.com/other-jwks",
			deploymentIds: ["9:z"],
		};
		const message = problem(file(canvas, second));
		expect(message).toContain("platforms.1.issuer");
		expect(message).toContain(`"${canvas.issuer}" is already registered by "Canvas"`);
		expect(message).toContain('remove "Canvas 2"');
	});

	test("names each later duplicate of an issuer once", () => {
		const message = problem(
			file(
				canvas,
				{ ...canvas, name: "B", clientId: "b" },
				{ ...canvas, name: "C", clientId: "c" },
			),
		);
		expect(message).toContain("platforms.1.issuer");
		expect(message).toContain("platforms.2.issuer");
	});

	test("allows http only for a mock registration", () => {
		const mock = {
			...canvas,
			name: "mock-lms",
			issuer: "http://10.100.0.1:8765",
			authLoginUrl: "http://10.100.0.1:8765/authorize",
			keysetUrl: "http://10.100.0.1:8765/.well-known/jwks.json",
			authTokenUrl: "http://10.100.0.1:8765/token",
			mock: true,
		};
		expect(parsePlatformsFile(file(mock))).toEqual([mock]);
	});

	test("keeps an https authTokenUrl and treats it as optional", () => {
		const withToken = {
			...canvas,
			authTokenUrl: "https://sso.canvaslms.com/login/oauth2/token",
		};
		expect(parsePlatformsFile(file(withToken))).toEqual([withToken]);
		expect(parsePlatformsFile(file(canvas))[0]?.authTokenUrl).toBeUndefined();
	});

	test.each([
		["a wrong version", { version: 2, platforms: [] }, "version"],
		["no platforms key", { version: 1 }, "platforms"],
		["an empty platforms list", { version: 1, platforms: [] }, "platforms"],
		["an unknown top-level key", { version: 1, platforms: [], extra: 1 }, "extra"],
		["an unknown platform key", file({ ...canvas, secret: "x" }), "secret"],
		["an empty name", file({ ...canvas, name: "" }), "platforms.0.name"],
		["a long name", file({ ...canvas, name: "x".repeat(61) }), "platforms.0.name"],
		["a non-URL issuer", file({ ...canvas, issuer: "canvas" }), "platforms.0.issuer"],
		["an empty client id", file({ ...canvas, clientId: "" }), "platforms.0.clientId"],
		["a bad authLoginUrl", file({ ...canvas, authLoginUrl: "nope" }), "authLoginUrl"],
		["a bad keysetUrl", file({ ...canvas, keysetUrl: "nope" }), "keysetUrl"],
		["no deployment ids", file({ ...canvas, deploymentIds: [] }), "deploymentIds"],
		[
			"an empty deployment id",
			file({ ...canvas, deploymentIds: [""] }),
			"deploymentIds",
		],
		["a missing mock flag", file({ ...canvas, mock: undefined }), "mock"],
		[
			"an http issuer without mock",
			file({ ...canvas, issuer: "http://canvas.example.edu" }),
			"platforms.0.issuer: must be an https URL",
		],
		[
			"an http authLoginUrl without mock",
			file({ ...canvas, authLoginUrl: "http://sso.example.edu/a" }),
			"platforms.0.authLoginUrl",
		],
		[
			"an http keysetUrl without mock",
			file({ ...canvas, keysetUrl: "http://sso.example.edu/k" }),
			"platforms.0.keysetUrl",
		],
		["a bad authTokenUrl", file({ ...canvas, authTokenUrl: "nope" }), "authTokenUrl"],
		[
			"an http authTokenUrl without mock",
			file({ ...canvas, authTokenUrl: "http://sso.example.edu/t" }),
			"platforms.0.authTokenUrl",
		],
		[
			"a non-web authTokenUrl even for a mock",
			file({ ...canvas, authTokenUrl: "file:///etc/passwd", mock: true }),
			"platforms.0.authTokenUrl",
		],
		[
			"a non-web scheme even for a mock",
			file({ ...canvas, keysetUrl: "file:///etc/passwd", mock: true }),
			"platforms.0.keysetUrl",
		],
		[
			"a duplicate name",
			file(canvas, { ...canvas, clientId: "2" }),
			'platforms.1.name: duplicate name "Canvas"',
		],
		[
			"a duplicate issuer and client id",
			file(canvas, { ...canvas, name: "Other" }),
			"platforms.1.issuer",
		],
		[
			"a service origin with a path",
			file({ ...canvas, serviceOrigins: ["https://lms.example.edu/api"] }),
			"platforms.0.serviceOrigins.0",
		],
		[
			"a service origin with a trailing slash",
			file({ ...canvas, serviceOrigins: ["https://lms.example.edu/"] }),
			"platforms.0.serviceOrigins.0",
		],
		[
			"a service origin that is not a URL",
			file({ ...canvas, serviceOrigins: ["lms.example.edu"] }),
			"platforms.0.serviceOrigins.0",
		],
		[
			"a service origin in capitals",
			file({ ...canvas, serviceOrigins: ["https://LMS.example.edu"] }),
			"platforms.0.serviceOrigins.0",
		],
		[
			"a non-web service origin even for a mock",
			file({ ...canvas, serviceOrigins: ["ftp://lms.example.edu"], mock: true }),
			"platforms.0.serviceOrigins.0",
		],
		[
			"an http service origin without mock",
			file({ ...canvas, serviceOrigins: ["http://lms.example.edu"] }),
			"platforms.0.serviceOrigins.0: must be an https origin",
		],
		[
			"eleven service origins",
			file({
				...canvas,
				serviceOrigins: Array.from(
					{ length: 11 },
					(_, i) => `https://h${i}.example.edu`,
				),
			}),
			"platforms.0.serviceOrigins",
		],
	])("refuses %s", (_label, data, expected) => {
		expect(problem(data)).toContain(expected);
	});
});

describe("allowRepeatedIssuers", () => {
	const second = { ...canvas, name: "Canvas 2", clientId: "2" };

	test("keeps both registrations in file order, for the API at start", () => {
		expect(
			parsePlatformsFile(file(canvas, second), { allowRepeatedIssuers: true }),
		).toEqual([canvas, second]);
	});

	test("still refuses a repeated name and every other problem", () => {
		expect(() =>
			parsePlatformsFile(file(canvas, { ...canvas, clientId: "2" }), {
				allowRepeatedIssuers: true,
			}),
		).toThrow(/duplicate name "Canvas"/);
		expect(() =>
			parsePlatformsFile(file(canvas, { ...second, keysetUrl: "nope" }), {
				allowRepeatedIssuers: true,
			}),
		).toThrow(/keysetUrl/);
	});

	test("is off by default", () => {
		expect(problem(file(canvas, second))).toContain("already registered");
	});
});

describe("serviceOrigins", () => {
	test("keeps up to ten https origins, with a port", () => {
		const serviceOrigins = Array.from(
			{ length: 10 },
			(_, i) => `https://h${i}.example.edu:8443`,
		);
		expect(parsePlatformsFile(file({ ...canvas, serviceOrigins }))[0]).toEqual({
			...canvas,
			serviceOrigins,
		});
	});

	test("allows an http origin for a mock registration", () => {
		const mock = {
			...canvas,
			issuer: "http://10.100.0.1:8765",
			authLoginUrl: "http://10.100.0.1:8765/authorize",
			keysetUrl: "http://10.100.0.1:8765/jwks",
			serviceOrigins: ["http://10.100.0.1:8766"],
			mock: true,
		};
		expect(parsePlatformsFile(file(mock))[0]?.serviceOrigins).toEqual([
			"http://10.100.0.1:8766",
		]);
	});
});

describe("approvedOrigins", () => {
	test("is the origins of the issuer and the three URLs, then the service origins, each once", () => {
		expect(
			approvedOrigins({
				...canvas,
				authTokenUrl: "https://sso.canvaslms.com/login/oauth2/token",
				serviceOrigins: ["https://roster.example.edu", "https://sso.canvaslms.com"],
			}),
		).toEqual([
			"https://canvas.instructure.com",
			"https://sso.canvaslms.com",
			"https://roster.example.edu",
		]);
	});

	test("skips an absent token URL and service origins", () => {
		expect(approvedOrigins(canvas)).toEqual([
			"https://canvas.instructure.com",
			"https://sso.canvaslms.com",
		]);
	});

	test("keeps a non-default port in the origin", () => {
		expect(
			approvedOrigins({ ...canvas, keysetUrl: "https://sso.canvaslms.com:8443/jwks" }),
		).toContain("https://sso.canvaslms.com:8443");
	});
});

describe("loadPlatformsFile", () => {
	let dir: string;

	beforeAll(async () => {
		dir = await mkdtemp(join(tmpdir(), "lti-platforms-"));
	});

	afterAll(async () => {
		await rm(dir, { recursive: true, force: true });
	});

	test("reads a good file", async () => {
		const path = join(dir, "good.json");
		await writeFile(path, JSON.stringify(file(canvas)));
		expect(await loadPlatformsFile(path)).toEqual([canvas]);
	});

	test("names a missing file", async () => {
		await expect(loadPlatformsFile(join(dir, "missing.json"))).rejects.toThrow(
			/cannot read \(ENOENT\)/,
		);
	});

	test("names bad JSON", async () => {
		const path = join(dir, "bad.json");
		await writeFile(path, "{");
		await expect(loadPlatformsFile(path)).rejects.toThrow(/not valid JSON/);
	});
});

describe("findPlatform", () => {
	const moodle = {
		...canvas,
		name: "Moodle",
		issuer: "https://moodle.example.edu",
		clientId: "2",
	};

	test("finds by issuer", () => {
		expect(findPlatform([canvas, moodle], moodle.issuer, undefined)).toBe(moodle);
	});

	test("finds by issuer when the client id is its own", () => {
		expect(findPlatform([canvas, moodle], moodle.issuer, "2")).toBe(moodle);
	});

	test("refuses another client id for the issuer", () => {
		expect(findPlatform([canvas], canvas.issuer, "nope")).toBeNull();
	});

	test("refuses an unknown issuer", () => {
		expect(
			findPlatform([canvas], "https://evil.example.com", canvas.clientId),
		).toBeNull();
	});
});
