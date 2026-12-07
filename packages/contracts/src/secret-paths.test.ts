import { describe, expect, test } from "vitest";
import { isSecretPath } from "./secret-paths.js";

/** The secret-looking names of SPEC.md §24.6 (ADR 0057). */

describe("isSecretPath", () => {
	test.each([
		".git",
		".git/config",
		"sub/.git/HEAD",
		".env",
		".env.local",
		".env.production",
		"api/.env",
		"server.pem",
		"certs/tls.key",
		"id_rsa",
		"id_rsa.pub",
		"keys/id_ed25519",
		".npmrc",
		".netrc",
		".pypirc",
		".portikus",
		".portikus/checks.json",
		".ENV",
		"Server.PEM",
	])("hides %s", (path) => {
		expect(isSecretPath(path)).toBe(true);
	});

	test.each([
		"",
		".env.example",
		"api/.env.example",
		"src/app.ts",
		".gitignore",
		".github/workflows/ci.yml",
		"environment.ts",
		"keys.txt",
		"monkey.ts",
		"README.md",
		"docs/pem-notes.md",
	])("shows %s", (path) => {
		expect(isSecretPath(path)).toBe(false);
	});
});
