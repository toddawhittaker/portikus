import { generateKeyPairSync } from "node:crypto";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defineConfig, devices } from "@playwright/test";
import { BACKUP_KEY_SOCKET, BACKUP_KEY_STATE } from "./e2e/backup-key";
import { CERTIFICATE_JOBS_DIR, CERTIFICATE_STATUS_DIR } from "./e2e/certificate-jobs";
import { FAKE_DEX_CERT_DIR } from "./e2e/fake-host-files";
import {
	E2E_ANONYMOUS_LIMIT,
	FAKE_AGENT_TOKEN,
	FAKE_DEX_RIGHT_PASSWORD,
} from "./e2e/helpers";
import { IMAGE_JOBS_DIR, IMAGES_DIR } from "./e2e/image-jobs";
import { E2E_JOURNAL_FILE } from "./e2e/journal-file";
import { MAIL_CAPTURE_FILE } from "./e2e/mail";
import { ALERTS_JOBS_DIR, NOTIFY_FILE } from "./e2e/notify-jobs";
import {
	API_ORIGIN,
	API_PORT,
	FAKE_AGENT_PORT,
	FAKE_DEX_GRPC_PORT,
	FAKE_DEX_HTTP_PORT,
	FAKE_MODEL_PORT,
	MOCK_LMS_ORIGIN,
	MOCK_LMS_PORT,
	MOCK_ISSUER as MOCK_OIDC_ISSUER,
	OIDC_PORT,
	TEST_DATABASE_URL,
	WEB_PORT,
	WEB_ORIGIN as WEB_URL,
} from "./e2e/ports";
import { REGISTRY_JOBS_DIR } from "./e2e/registry-jobs";
import { ROOT_SHELL_SOCKET } from "./e2e/root-shell";
import {
	LTI_ADMIN_PLATFORMS_FILE,
	OPERATOR_PROXY_HOSTS_FILE,
	PROXY_HOSTS_FILE,
	SITE_JOBS_DIR,
	SITE_VIEW_FILE,
} from "./e2e/site-jobs";
import { writeDexGrpcCerts } from "./packages/auth/dist/testing/fake-dex-grpc.js";

// The mock LMS registration and the tool key for this run (ADR 0025).
// Keyed by the mock's port so runs never share them; the
// config loads more than once, so the writes are idempotent.
const ltiDir = join(tmpdir(), `portikus-e2e-lti-${MOCK_LMS_PORT}`);
const ltiPlatformsFile = join(ltiDir, "lti-platforms.json");
const ltiToolKeyFile = join(ltiDir, "lti-tool-key.pem");
mkdirSync(ltiDir, { recursive: true });
writeFileSync(
	ltiPlatformsFile,
	JSON.stringify({
		version: 1,
		platforms: [
			{
				name: "mock-lms",
				issuer: MOCK_LMS_ORIGIN,
				clientId: "portikus-mock",
				authLoginUrl: `${MOCK_LMS_ORIGIN}/authorize`,
				keysetUrl: `${MOCK_LMS_ORIGIN}/.well-known/jwks.json`,
				authTokenUrl: `${MOCK_LMS_ORIGIN}/token`,
				deploymentIds: ["mock-deployment-1"],
				mock: true,
			},
		],
	}),
);
if (!existsSync(ltiToolKeyFile)) {
	const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
	writeFileSync(ltiToolKeyFile, privateKey.export({ type: "pkcs8", format: "pem" }), {
		mode: 0o600,
	});
}

// The fake Dex gRPC API's certificates for this run (ADR 0028);
// kept when present, so the config loading more than once changes nothing.
const dexCerts = writeDexGrpcCerts(FAKE_DEX_CERT_DIR, "e2e");

// The Workspace image section's job directory and image store (e2e/image-jobs.ts).
mkdirSync(IMAGE_JOBS_DIR, { recursive: true });
mkdirSync(IMAGES_DIR, { recursive: true });
// The Certificate tab's job and status directories (e2e/certificate-jobs.ts).
mkdirSync(CERTIFICATE_JOBS_DIR, { recursive: true });
mkdirSync(CERTIFICATE_STATUS_DIR, { recursive: true });
// The Docker tab's cache helper directory (e2e/registry-jobs.ts).
mkdirSync(REGISTRY_JOBS_DIR, { recursive: true });
// The Notifications section's job directory (e2e/notify-jobs.ts); no
// notify.json yet, so every alert channel starts off.
mkdirSync(ALERTS_JOBS_DIR, { recursive: true });
// The site pages' job directory (e2e/site-jobs.ts); no view file, so the
// address and sign-in settings start unavailable, as off an apt install.
mkdirSync(SITE_JOBS_DIR, { recursive: true });

// The API's standard output, copied here, is the journal the fake journalctl
// reads for the Logs tab (docs/adr/0036). It is emptied when the API starts.
const journalFile = E2E_JOURNAL_FILE;
// The API starts journalctl with only PATH and LANG, so a wrapper names the
// journal file and the node binary itself.
const fakeJournalctl = join(tmpdir(), `portikus-e2e-journalctl-${API_PORT}.sh`);
writeFileSync(
	fakeJournalctl,
	`#!/bin/sh\nFAKE_JOURNAL_FILE='${journalFile}' exec '${process.execPath}' '${join(process.cwd(), "e2e/fake-journalctl.mjs")}' "$@"\n`,
	{ mode: 0o755 },
);

// The web app's build for this run (the last web server below).
const webDist = join(tmpdir(), `portikus-e2e-web-${WEB_PORT}`);

const DOCKER_SPECS = /admin-docker(-seed|-sizes)?\.spec\.ts$/;
// The Health tab spec empties and seeds the one health_samples table before
// each test, so two copies of it under --repeat-each would delete each
// other's samples. It runs one copy at a time.
const HEALTH_SPECS = /admin-health\.spec\.ts$/;
// The site page specs share the fake site job's directory, view and page
// files (e2e/site-jobs.ts), so they run one file at a time. assistant-setup
// resets that store before each test, so it runs here too. The issuer
// conflict spec writes the view and uses the same mock account, and so does
// the account-link spec's refusal of an account bound to an earlier provider.
const SITE_SPECS =
	/(admin-(lms|proxy-hosts|address|signin)|site-jobs|assistant-setup|invitation-issuer-conflict|account-link)\.spec\.ts$/;
// The terminal draws on a WebGL canvas where the browser has one, and the
// other specs read terminal text from the DOM renderer's rows. They run with
// WebGL off, which is the fallback path; this spec runs with it on.
const WEBGL_SPECS = /terminal-webgl\.spec\.ts$/;
const NO_WEBGL = { launchOptions: { args: ["--disable-3d-apis"] } };
// The walk-through video records against the rehearsal VM, never in these runs.
const DEMO = /e2e\/demo\//;

export default defineConfig({
	testDir: "./e2e",
	fullyParallel: true,
	forbidOnly: !!process.env.CI,
	retries: process.env.CI ? 1 : 0,
	reporter: "list",
	testIgnore: DEMO,
	use: {
		baseURL: WEB_URL,
		trace: "on-first-retry",
	},
	projects: [
		// Runs first and stops the suite if the servers belong to another run.
		{ name: "setup", testMatch: /environment\.setup\.ts$/ },
		{
			name: "chromium",
			testIgnore: [DOCKER_SPECS, SITE_SPECS, HEALTH_SPECS, WEBGL_SPECS, DEMO],
			use: { ...devices["Desktop Chrome"], ...NO_WEBGL },
			dependencies: ["setup"],
		},
		{
			name: "terminal-webgl",
			testMatch: WEBGL_SPECS,
			use: { ...devices["Desktop Chrome"] },
			dependencies: ["setup"],
		},
		{
			// The Docker specs share one settings row, the seed tables and the
			// fake cache helper's directory, so they run one file at a time.
			name: "docker",
			testMatch: DOCKER_SPECS,
			workers: 1,
			use: { ...devices["Desktop Chrome"], ...NO_WEBGL },
			dependencies: ["setup"],
		},
		{
			name: "health",
			testMatch: HEALTH_SPECS,
			workers: 1,
			use: { ...devices["Desktop Chrome"], ...NO_WEBGL },
			dependencies: ["setup"],
		},
		{
			name: "site",
			testMatch: SITE_SPECS,
			workers: 1,
			use: { ...devices["Desktop Chrome"], ...NO_WEBGL },
			dependencies: ["setup"],
		},
		// The cross-site preview cookie in WebKit. CI installs Chromium only,
		// so this runs when PORTIKUS_E2E_WEBKIT=1 and WebKit is installed.
		...(process.env.PORTIKUS_E2E_WEBKIT === "1"
			? [
					{
						name: "webkit",
						testMatch: /preview-cross-site\.spec\.ts$/,
						use: { ...devices["Desktop Safari"] },
						dependencies: ["setup"],
					},
				]
			: []),
	],
	webServer: [
		{
			// Stands in for the workspace agent, which normally runs inside a
			// container the browser tests do not start (see e2e/helpers.ts).
			command: "node e2e/fake-agent-server.mjs",
			port: FAKE_AGENT_PORT,
			env: {
				FAKE_AGENT_PORT: String(FAKE_AGENT_PORT),
				FAKE_AGENT_TOKEN: FAKE_AGENT_TOKEN,
			},
			timeout: 120_000,
		},
		{
			// Stands in for the AI provider, so the assistant tests never call a real model.
			command: "node e2e/fake-model-server.mjs",
			port: FAKE_MODEL_PORT,
			env: { FAKE_MODEL_PORT: String(FAKE_MODEL_PORT) },
			timeout: 120_000,
		},
		{
			command: "node packages/auth/dist/testing/mock-oidc-main.js",
			url: `${MOCK_OIDC_ISSUER}/.well-known/openid-configuration`,
			env: {
				MOCK_OIDC_PORT: String(OIDC_PORT),
				MOCK_OIDC_ISSUER,
				MOCK_OIDC_CLIENT_ID: "portikus-dev",
				MOCK_OIDC_CLIENT_SECRET: "portikus-dev-secret",
				MOCK_OIDC_REDIRECT_URI: `${WEB_URL}/auth/callback`,
			},
			timeout: 120_000,
		},
		{
			// The mock LMS (packages/mock-lms), trusted by the platforms file above.
			command: `node packages/mock-lms/dist/main.js --tool-url ${WEB_URL} --port ${MOCK_LMS_PORT} --bind 127.0.0.1 --issuer ${MOCK_LMS_ORIGIN}`,
			url: `${MOCK_LMS_ORIGIN}/.well-known/jwks.json`,
			timeout: 120_000,
		},
		{
			// Stands in for Dex's gRPC API, so the Users view can manage Dex users.
			command: "node e2e/fake-dex-grpc.mjs",
			port: FAKE_DEX_GRPC_PORT,
			env: {
				FAKE_DEX_GRPC_PORT: String(FAKE_DEX_GRPC_PORT),
				FAKE_DEX_GRPC_CERT_DIR: FAKE_DEX_CERT_DIR,
			},
			timeout: 120_000,
		},
		{
			// Stands in for Dex's password form post, which the API relays.
			command: "node e2e/fake-dex-login.mjs",
			port: FAKE_DEX_HTTP_PORT,
			env: {
				FAKE_DEX_HTTP_PORT: String(FAKE_DEX_HTTP_PORT),
				FAKE_DEX_RIGHT_PASSWORD,
			},
			timeout: 120_000,
		},
		{
			// The fake backup key, root-shell and controller-check helpers run beside the API, in its process group.
			command: `node e2e/fake-backup-key-server.mjs & node e2e/fake-root-shell-server.mjs & node e2e/fake-controller-check.mjs & : > ${journalFile} && node packages/db/dist/migrate.js && node apps/api/dist/index.js | tee -a ${journalFile}`,
			url: `${API_ORIGIN}/health`,
			env: {
				NODE_ENV: "test",
				PORT: String(API_PORT),
				// Model requests go to the fake model server instead of the saved address.
				AI_TEST_BASE_URL: `http://127.0.0.1:${FAKE_MODEL_PORT}/v1`,
				AGENT_PORT: String(FAKE_AGENT_PORT),
				DATABASE_URL: TEST_DATABASE_URL,
				PUBLIC_URL: WEB_URL,
				OIDC_ISSUER_URL: MOCK_OIDC_ISSUER,
				OIDC_CLIENT_ID: "portikus-dev",
				OIDC_CLIENT_SECRET: "portikus-dev-secret",
				OIDC_SCOPES: "openid profile email",
				OIDC_GROUPS_CLAIM: "groups",
				OIDC_STUDENT_GROUP: "portikus-students",
				OIDC_ADMIN_GROUP: "portikus-administrators",
				LTI_PLATFORMS_FILE: ltiPlatformsFile,
				LTI_TOOL_KEY_FILE: ltiToolKeyFile,
				DEX_GRPC_ADDR: `127.0.0.1:${FAKE_DEX_GRPC_PORT}`,
				DEX_GRPC_CA: dexCerts.ca,
				DEX_GRPC_CERT: dexCerts.clientCert,
				DEX_GRPC_KEY: dexCerts.clientKey,
				DEX_HTTP_URL: `http://127.0.0.1:${FAKE_DEX_HTTP_PORT}`,
				SESSION_COOKIE_SECRET: "e2e-session-secret-not-for-production-0000",
				SECOND_FACTOR_KEY: "e2".repeat(32),
				SESSION_TTL_SECONDS: "3600",
				PRESENCE_TTL_SECONDS: "60",
				// One template, so projects.spec.ts can use the template option;
				// the "no templates" case fakes an empty list in the browser.
				PROJECT_TEMPLATES: "Starter=https://example.com/starter.git",
				// One full local run makes more than 150 sign-in starts a minute
				// from 127.0.0.1; unit tests keep the real limit.
				SIGNIN_START_LIMIT_PER_MINUTE: "100000",
				// Above what a full run sends from 127.0.0.1 in a minute, and low
				// enough that anonymous-limit.spec.ts can reach it from another address.
				ANONYMOUS_REQUEST_LIMIT_PER_MINUTE: String(E2E_ANONYMOUS_LIMIT),
				JOURNALCTL_PATH: fakeJournalctl,
				// A fake alerts job directory the notification tests play the root job in,
				// and the settings file it writes (ADR 0052).
				NOTIFY_FILE,
				ALERTS_JOBS_DIR,
				// Account email lands here instead of going out (SPEC.md section 5.3).
				MAIL_CAPTURE_FILE,
				// A fake site job directory, view and page files the site page tests
				// play the root site job in (ADR 0059).
				SITE_JOBS_DIR,
				SITE_VIEW_FILE,
				PROXY_HOSTS_FILE,
				LTI_ADMIN_PLATFORMS_FILE,
				OPERATOR_PROXY_HOSTS_FILE,
				// A fake image job directory the admin-image tests play the root job in.
				IMAGE_JOBS_DIR,
				// A fake certificate job directory the admin-certificate tests play the root job in;
				// the API reads the status directory beside it.
				CERTIFICATE_JOBS_DIR,
				// A fake cache helper directory the admin-docker tests play the helper in.
				REGISTRY_JOBS_DIR,
				// A server that backs itself up and holds its key (ADR 0044).
				BACKUP_KEY_SOCKET,
				BACKUP_KEY_STATE,
				// A fake root-shell helper that echoes input, for the Root shell tab (ADR 0051).
				ROOT_SHELL_SOCKET,
				// The suite starts, stops and writes files for a few users far
				// faster than a person; unit tests keep the real limits.
				WORKSPACE_LIFECYCLE_LIMIT_PER_MINUTE: "100000",
				FILE_WRITE_LIMIT_PER_MINUTE: "100000",
				// admin-image.spec.ts waits for the timer's release notices.
				RELEASE_NOTICE_SECONDS: "2",
			},
			timeout: 120_000,
		},
		{
			// A production build, not the dev server, whose on-demand transforms
			// stall page loads under load. Built here, so every run tests the
			// current source, into a directory of the run's own, so runs in one
			// checkout never serve each other's half-written build.
			command: `pnpm --filter @portikus/web exec vite build --outDir ${webDist} --emptyOutDir && pnpm --filter @portikus/web exec vite preview --outDir ${webDist}`,
			url: WEB_URL,
			env: { PORTIKUS_WEB_PORT: String(WEB_PORT), PORTIKUS_API_PORT: String(API_PORT) },
			timeout: 120_000,
		},
	],
});
