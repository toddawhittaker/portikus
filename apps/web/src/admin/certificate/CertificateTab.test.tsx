import {
	ACME_DIRECTORY_PRESETS,
	type AdminCertificate,
	type CertificateJobView,
	type CertificatePreflight,
	type CertificateSettingsView,
	type CertificateStatusFile,
} from "@portikus/contracts";
import {
	act,
	cleanup,
	fireEvent,
	screen,
	waitFor,
	within,
} from "@testing-library/react";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { AssistantProvider, useAssistant } from "../../assistant/AssistantContext.js";
import { json, renderWithQuery, stubFetch, USER } from "../../test-utils.js";
import { CertificateTab } from "./CertificateTab.js";
import { certificateKey } from "./queries.js";

beforeEach(() => {
	vi.useFakeTimers({ toFake: ["Date"] });
	vi.setSystemTime(new Date("2026-09-30T12:00:00Z"));
});
afterEach(() => {
	vi.useRealTimers();
	vi.unstubAllGlobals();
});

const JOB_ID = "33333333-3333-4333-8333-333333333333";
const PEM = "-----BEGIN CERTIFICATE-----\nMIIfake\n-----END CERTIFICATE-----\n";
// A fake key, split so the secret scanner does not mistake it for a real one.
const KEY = `-----BEGIN ${"PRIVATE"} KEY-----\nMIIfake\n-----END ${"PRIVATE"} KEY-----\n`;

const SETTINGS: CertificateSettingsView = {
	source: "acme",
	directory: ACME_DIRECTORY_PRESETS.letsencrypt,
	email: "it@example.edu",
	eab: null,
	challenge: {
		mode: "dns01",
		provider: "cloudflare",
		fields: {},
		secretsSet: { api_token: true },
	},
};

const STATUS: CertificateStatusFile = {
	checkedAt: "2026-09-30T11:00:00.000Z",
	source: "acme",
	settings: SETTINGS,
	previousAvailable: true,
	site: {
		name: "portikus.example.edu",
		issuer: "CN=R11,O=Let's Encrypt,C=US",
		names: ["portikus.example.edu", "*.preview.portikus.example.edu"],
		notBefore: "2026-09-01T00:00:00.000Z",
		notAfter: "2026-11-30T00:00:00.000Z",
	},
	preview: {
		name: "sample.preview.portikus.example.edu",
		issuer: "CN=R11,O=Let's Encrypt,C=US",
		names: ["portikus.example.edu", "*.preview.portikus.example.edu"],
		notBefore: "2026-09-01T00:00:00.000Z",
		notAfter: "2026-11-30T00:00:00.000Z",
	},
	lastRenewal: { ok: true, at: "2026-09-01T00:00:00.000Z", message: null },
};

function data(over: Partial<AdminCertificate> = {}): AdminCertificate {
	return {
		siteName: "portikus.example.edu",
		previewSuffix: "preview.portikus.example.edu",
		settings: SETTINGS,
		previousAvailable: true,
		status: STATUS,
		job: null,
		rootCertificateAvailable: false,
		...over,
	};
}

function job(over: Partial<CertificateJobView> = {}): CertificateJobView {
	return {
		id: JOB_ID,
		kind: "apply",
		state: "running",
		step: "Testing with the staging directory",
		message: null,
		restored: false,
		requestedAt: null,
		startedAt: "2026-09-30T11:30:00.000Z",
		finishedAt: null,
		request: { kind: "apply", settings: data().settings },
		...over,
	};
}

const PASSED: CertificatePreflight = {
	ok: true,
	checks: [
		{ name: "dns-site", result: "passed", message: "Resolves to 203.0.113.7." },
		{ name: "reach-preview", result: "warning", message: "Did not answer in time." },
	],
};

// Only a DNS check under HTTP-01 fails; every other finding is a warning.
const FAILED: CertificatePreflight = {
	ok: false,
	checks: [
		{
			name: "dns-preview",
			result: "failed",
			message:
				"x1.preview.portikus.example.edu resolves to 198.51.100.9, not this server.",
		},
	],
};

/** Answers the page's reads with `page`, and records every POST. */
function serve(
	page: AdminCertificate,
	answers: { preflight?: CertificatePreflight; post?: () => Response } = {},
) {
	return stubFetch((url, init) => {
		if (url === "/admin/certificate/preflight")
			return json(200, answers.preflight ?? PASSED);
		if (init?.method === "POST") {
			return answers.post ? answers.post() : json(202, job({ state: "queued" }));
		}
		if (url.startsWith("/admin/certificate/jobs/")) {
			return json(200, { job: page.job ?? job(), log: ["reloading caddy"] });
		}
		return json(200, page);
	});
}

/** Shows what a Diagnose button asked the assistant to open. */
function Opened() {
	const { pending } = useAssistant();
	return <p data-testid="opened">{JSON.stringify(pending?.context ?? null)}</p>;
}

function posted(fetch: ReturnType<typeof stubFetch>, url: string) {
	return fetch.mock.calls
		.filter(([u, init]) => u === url && init?.method === "POST")
		.map(([, init]) => JSON.parse(String(init?.body)));
}

test("says the tab is off when the API answers 404", async () => {
	stubFetch(() => json(404, { code: "NOT_FOUND", message: "Not found." }));
	renderWithQuery(<CertificateTab />);
	expect(
		await screen.findByText("Certificate management is off on this site"),
	).toBeTruthy();
});

test("shows the source, issuer, names, expiry and last renewal", async () => {
	serve(data());
	renderWithQuery(<CertificateTab />);
	expect((await screen.findByTestId("cert-source")).textContent).toBe(
		"ACME with Let's Encrypt, DNS-01 through Cloudflare",
	);
	expect(screen.getByTestId("cert-issuer-site").textContent).toBe(
		"CN=R11,O=Let's Encrypt,C=US",
	);
	const site = screen.getByTestId("cert-row-site");
	expect(within(site).getByText("*.preview.portikus.example.edu")).toBeTruthy();
	expect(screen.getByTestId("cert-expires-site").textContent).toContain("in 60 days");
	expect(screen.getByTestId("cert-last-renewal").textContent).toMatch(/^Succeeded, /);
	expect(screen.queryByTestId("cert-expiry-notice")).toBeNull();
	expect(screen.queryByTestId("cert-root")).toBeNull();
});

test("an expiry inside 14 days and a failed renewal are called out", async () => {
	serve(
		data({
			status: {
				...STATUS,
				site: STATUS.site
					? { ...STATUS.site, notAfter: "2026-10-05T00:00:00.000Z" }
					: null,
				lastRenewal: {
					ok: false,
					at: "2026-09-30T10:00:00.000Z",
					message: "DNS provider said: invalid credentials",
				},
			},
		}),
	);
	renderWithQuery(<CertificateTab />);
	expect((await screen.findByTestId("cert-expiry-notice")).textContent).toContain(
		"expires in 4 days",
	);
	expect(
		within(screen.getByTestId("cert-expires-site")).getByText("Expires soon"),
	).toBeTruthy();
	expect(screen.getByTestId("cert-renewal-notice").textContent).toContain(
		"invalid credentials",
	);
});

// SPEC.md 24.10: the internal authority's short-lived certificates renew themselves.
test("no expiry banner under the internal authority, even inside a day", async () => {
	serve(
		data({
			settings: { source: "internal" },
			status: {
				...STATUS,
				source: "internal",
				settings: { source: "internal" },
				site: STATUS.site
					? { ...STATUS.site, notAfter: "2026-09-30T20:00:00.000Z" }
					: null,
			},
		}),
	);
	renderWithQuery(<CertificateTab />);
	await screen.findByTestId("cert-table");
	expect(screen.queryByTestId("cert-expiry-notice")).toBeNull();
});

// SPEC.md 24.10: the internal authority on a public address is called out until it is replaced.
test("the internal authority on a public address gets a warning", async () => {
	const internal = { source: "internal" as const };
	serve(
		data({
			settings: internal,
			status: {
				...STATUS,
				source: "internal",
				settings: internal,
				internalOnPublic: { since: "2026-09-30T10:00:00Z", addresses: ["203.0.113.7"] },
			},
		}),
	);
	renderWithQuery(<CertificateTab />);
	const notice = await screen.findByTestId("cert-public-notice");
	expect(notice.textContent).toContain("resolves to a public address (203.0.113.7)");
	expect(notice.textContent).toContain("browsers cannot check");
});

test("no public-address warning on a private address, an older file, or another source", async () => {
	const internal = { source: "internal" as const };
	for (const status of [
		{
			...STATUS,
			source: "internal" as const,
			settings: internal,
			internalOnPublic: null,
		},
		{ ...STATUS, source: "internal" as const, settings: internal },
		{
			...STATUS,
			internalOnPublic: { since: "2026-09-30T10:00:00Z", addresses: ["203.0.113.7"] },
		},
	]) {
		serve(data({ status }));
		renderWithQuery(<CertificateTab />);
		await screen.findByTestId("cert-table");
		expect(screen.queryByTestId("cert-public-notice")).toBeNull();
		cleanup();
	}
});

test("before the first check the page says so", async () => {
	serve(data({ status: null, settings: null }));
	renderWithQuery(<CertificateTab />);
	expect((await screen.findByTestId("cert-not-checked")).textContent).toContain(
		"has not been checked yet",
	);
	expect(screen.getByTestId("cert-source").textContent).toBe("Unknown");
});

test("Renew now asks for a renewal", async () => {
	const fetch = serve(data());
	renderWithQuery(<CertificateTab />);
	fireEvent.click(await screen.findByTestId("cert-renew"));
	await waitFor(() =>
		expect(posted(fetch, "/admin/certificate/jobs")).toEqual([{ kind: "renew" }]),
	);
});

test("an uploaded certificate has no Renew now, and Roll back says why it is off", async () => {
	const fetch = serve(
		data({
			settings: {
				source: "files",
				site: {
					certificate: {
						issuer: "CN=Campus CA",
						names: ["portikus.example.edu"],
						notBefore: "2026-01-01T00:00:00.000Z",
						notAfter: "2027-01-01T00:00:00.000Z",
					},
					privateKeySet: true,
				},
				preview: null,
			},
			previousAvailable: false,
		}),
	);
	renderWithQuery(<CertificateTab />);
	const rollback = await screen.findByTestId("cert-rollback");
	expect(screen.queryByTestId("cert-renew")).toBeNull();
	expect(rollback.getAttribute("aria-disabled")).toBe("true");
	expect(
		document.getElementById(rollback.getAttribute("aria-describedby") ?? "")
			?.textContent,
	).toBe("There are no earlier settings to roll back to.");
	fireEvent.click(rollback);
	expect(screen.queryByTestId("cert-rollback-confirm")).toBeNull();
	expect(posted(fetch, "/admin/certificate/jobs")).toEqual([]);
});

test("Roll back asks first, then requests it", async () => {
	const fetch = serve(data());
	renderWithQuery(<CertificateTab />);
	fireEvent.click(await screen.findByTestId("cert-rollback"));
	const dialog = await screen.findByTestId("cert-rollback-confirm");
	fireEvent.click(within(dialog).getByRole("button", { name: "Roll back" }));
	await waitFor(() =>
		expect(posted(fetch, "/admin/certificate/jobs")).toEqual([{ kind: "rollback" }]),
	);
});

test("a running job turns every action off and shows its step and log", async () => {
	serve(data({ job: job() }));
	renderWithQuery(<CertificateTab />);
	expect((await screen.findByTestId("cert-job-state")).textContent).toContain(
		"Testing with the staging directory",
	);
	expect(screen.getByTestId("cert-job-kind").textContent).toBe(
		"Apply: ACME with Let's Encrypt, DNS-01 through Cloudflare",
	);
	for (const id of ["cert-renew", "cert-rollback", "cert-test", "cert-apply"]) {
		const button = screen.getByTestId(id);
		expect(button.getAttribute("aria-disabled"), id).toBe("true");
		expect(button.getAttribute("aria-describedby"), id).toBe("cert-busy-note");
	}
	await waitFor(() =>
		expect(screen.getByTestId("cert-job-log").textContent).toContain("reloading caddy"),
	);
});

test("a failed apply says why and that the previous certificate is still in use", async () => {
	serve(
		data({
			job: job({
				state: "failed",
				step: "Put the previous settings back",
				message: "Cloudflare refused the token: Invalid access token",
				restored: true,
				finishedAt: "2026-09-30T11:35:00.000Z",
			}),
		}),
	);
	renderWithQuery(<CertificateTab />);
	expect((await screen.findByTestId("cert-job-message")).textContent).toBe(
		"Cloudflare refused the token: Invalid access token",
	);
	expect(screen.getByTestId("cert-job-restored").textContent).toContain("still in use");
	expect(screen.getByTestId("cert-job-state").textContent).toContain("Failed");
});

test("a stored secret reads as set and starts blank", async () => {
	serve(data());
	renderWithQuery(<CertificateTab />);
	const token = (await screen.findByLabelText("API token")) as HTMLInputElement;
	expect(token.value).toBe("");
	expect(token.type).toBe("password");
	expect(token.getAttribute("aria-describedby")).toBe("cert-dns-api_token-hint");
	expect(document.getElementById("cert-dns-api_token-hint")?.textContent).toBe(
		"Set. Leave blank to keep it.",
	);
	expect(document.getElementById("cert-eab-hmac-hint")?.textContent).toBe("Not set.");
});

test("Test only runs the checks, then asks for a test with the stored secret kept", async () => {
	const fetch = serve(data());
	renderWithQuery(<CertificateTab />);
	fireEvent.click(await screen.findByTestId("cert-test"));
	expect((await screen.findByTestId("cert-preflight-summary")).textContent).toBe(
		"The checks passed with 1 warning. Warnings do not block: this server cannot reach itself from inside its sandbox, so the reach checks are advisory.",
	);
	expect(screen.getByTestId("cert-check-reach-preview").textContent).toContain(
		"Did not answer in time.",
	);
	expect(posted(fetch, "/admin/certificate/preflight")).toEqual([{ mode: "dns01" }]);
	await waitFor(() =>
		expect(posted(fetch, "/admin/certificate/jobs")).toEqual([
			{
				kind: "test",
				settings: {
					source: "acme",
					directory: ACME_DIRECTORY_PRESETS.letsencrypt,
					email: "it@example.edu",
					challenge: { mode: "dns01", dns: { provider: "cloudflare", fields: {} } },
				},
			},
		]),
	);
	expect(screen.getByTestId("cert-test-note").textContent).toContain(
		"Let's Encrypt staging",
	);
});

test("a failed HTTP-01 check blocks Apply and names the name that is wrong", async () => {
	const fetch = serve(data(), { preflight: FAILED });
	renderWithQuery(<CertificateTab />);
	fireEvent.click(await screen.findByTestId("cert-mode-http01"));
	fireEvent.click(screen.getByTestId("cert-apply"));
	expect((await screen.findByTestId("cert-preflight-summary")).textContent).toBe(
		"1 check failed. Fix it and try again.",
	);
	expect(screen.getByTestId("cert-check-dns-preview").textContent).toContain(
		"x1.preview.portikus.example.edu resolves to 198.51.100.9",
	);
	expect(screen.queryByTestId("cert-apply-confirm")).toBeNull();
	expect(posted(fetch, "/admin/certificate/preflight")).toEqual([{ mode: "http01" }]);
	expect(posted(fetch, "/admin/certificate/jobs")).toEqual([]);
});

test("HTTP-01 reach and port-80 warnings do not block Apply", async () => {
	serve(data(), {
		preflight: {
			ok: true,
			checks: [
				{ name: "reach-site", result: "warning", message: "Did not answer." },
				{ name: "http-port-80", result: "warning", message: "Did not answer." },
			],
		},
	});
	renderWithQuery(<CertificateTab />);
	fireEvent.click(await screen.findByTestId("cert-mode-http01"));
	fireEvent.click(screen.getByTestId("cert-apply"));
	expect((await screen.findByTestId("cert-preflight-summary")).textContent).toContain(
		"Warnings do not block",
	);
	expect(await screen.findByTestId("cert-apply-confirm")).toBeTruthy();
});

/** Every variable any mutation in the cache still holds, as text. */
function heldVariables(client: ReturnType<typeof renderWithQuery>): string {
	return JSON.stringify(
		client
			.getMutationCache()
			.getAll()
			.map((m) => m.state.variables),
	);
}

const TWO_ZONES: CertificateSettingsView = {
	...SETTINGS,
	challenge: {
		mode: "dns01",
		provider: "cloudflare",
		fields: {},
		secretsSet: { api_token: true },
		previewDns: {
			provider: "digitalocean",
			fields: {},
			secretsSet: { api_token: true },
		},
	},
};

test("one account shows no preview account until the box is ticked, and then offers its own", async () => {
	const fetch = serve(data());
	renderWithQuery(<CertificateTab />);
	const box = await screen.findByRole("checkbox", {
		name: "Preview domain in its own DNS zone",
	});
	expect((box as HTMLInputElement).checked).toBe(false);
	expect(screen.queryByTestId("cert-dns-preview")).toBeNull();
	fireEvent.click(screen.getByTestId("cert-test"));
	await waitFor(() => expect(posted(fetch, "/admin/certificate/jobs")).toHaveLength(1));
	expect(JSON.stringify(posted(fetch, "/admin/certificate/jobs"))).not.toContain(
		"previewDns",
	);
	fireEvent.click(box);
	const group = within(
		await screen.findByRole("group", { name: "Preview domain DNS provider" }),
	);
	// Each field names its account, so the two API tokens are told apart.
	expect(
		group.getByRole("combobox", { name: /^Preview domain Provider/ }),
	).toBeTruthy();
	expect(
		within(screen.getByTestId("cert-dns")).getByLabelText("API token"),
	).toBeTruthy();
	// A secret is write-only: it starts blank, type password, and reads as not set.
	const token = group.getByLabelText("Preview domain API token") as HTMLInputElement;
	expect(token.type).toBe("password");
	expect(token.value).toBe("");
	expect(token.getAttribute("aria-describedby")).toBe(
		"cert-preview-dns-api_token-hint",
	);
	expect(document.getElementById("cert-preview-dns-api_token-hint")?.textContent).toBe(
		"Not set.",
	);
});

test("a stored preview account reads as set, is kept on a blank secret, and is sent with its provider", async () => {
	const fetch = serve(data({ settings: TWO_ZONES }));
	renderWithQuery(<CertificateTab />);
	const group = within(
		await screen.findByRole("group", { name: "Preview domain DNS provider" }),
	);
	const token = group.getByLabelText("Preview domain API token") as HTMLInputElement;
	expect(token.value).toBe("");
	expect(document.getElementById("cert-preview-dns-api_token-hint")?.textContent).toBe(
		"Set. Leave blank to keep it.",
	);
	expect(group.getByRole("combobox", { name: /Provider/ }).textContent).toContain(
		"DigitalOcean",
	);
	fireEvent.click(screen.getByTestId("cert-test"));
	await waitFor(() =>
		expect(posted(fetch, "/admin/certificate/jobs")).toEqual([
			{
				kind: "test",
				settings: {
					source: "acme",
					directory: ACME_DIRECTORY_PRESETS.letsencrypt,
					email: "it@example.edu",
					challenge: {
						mode: "dns01",
						dns: { provider: "cloudflare", fields: {} },
						previewDns: { provider: "digitalocean", fields: {} },
					},
				},
			},
		]),
	);
});

test("an empty preview secret with nothing stored stops the request and takes focus", async () => {
	const fetch = serve(data());
	renderWithQuery(<CertificateTab />);
	fireEvent.click(
		await screen.findByRole("checkbox", { name: "Preview domain in its own DNS zone" }),
	);
	fireEvent.click(screen.getByTestId("cert-apply"));
	const token = (await within(
		await screen.findByTestId("cert-dns-preview"),
	).findByLabelText("Preview domain API token")) as HTMLInputElement;
	await waitFor(() => expect(document.activeElement).toBe(token));
	expect(token.getAttribute("aria-invalid")).toBe("true");
	expect(document.getElementById("cert-preview-dns-api_token-err")?.textContent).toBe(
		"Enter the API token.",
	);
	// The site account's own stored token is untouched by this.
	expect(
		(screen.getByTestId("cert-dns").querySelector("input") as HTMLInputElement).value,
	).toBe("");
	expect(posted(fetch, "/admin/certificate/jobs")).toEqual([]);
});

test("unticking the box clears the stored preview account: the request leaves it out", async () => {
	const fetch = serve(data({ settings: TWO_ZONES }));
	renderWithQuery(<CertificateTab />);
	fireEvent.click(
		await screen.findByRole("checkbox", { name: "Preview domain in its own DNS zone" }),
	);
	expect(screen.queryByTestId("cert-dns-preview")).toBeNull();
	fireEvent.click(screen.getByTestId("cert-test"));
	await waitFor(() => expect(posted(fetch, "/admin/certificate/jobs")).toHaveLength(1));
	expect(JSON.stringify(posted(fetch, "/admin/certificate/jobs"))).not.toContain(
		"previewDns",
	);
});

test("HTTP-01 hides the preview account and sends none", async () => {
	serve(data({ settings: TWO_ZONES }));
	renderWithQuery(<CertificateTab />);
	fireEvent.click(await screen.findByRole("radio", { name: /^HTTP-01/ }));
	expect(screen.queryByTestId("cert-dns-preview")).toBeNull();
	expect(
		screen.queryByRole("checkbox", { name: "Preview domain in its own DNS zone" }),
	).toBeNull();
});

test("Test only drops the typed secret from the mutation but keeps it in the form", async () => {
	const fetch = serve(data());
	const client = renderWithQuery(<CertificateTab />);
	const token = (await screen.findByLabelText("API token")) as HTMLInputElement;
	fireEvent.change(token, { target: { value: "fake-typed-token" } });
	fireEvent.click(screen.getByTestId("cert-test"));
	await waitFor(() => expect(posted(fetch, "/admin/certificate/jobs")).toHaveLength(1));
	await waitFor(() => expect(heldVariables(client)).not.toContain("fake-typed-token"));
	// Kept on purpose, so Apply can follow the test without typing it again.
	expect(token.value).toBe("fake-typed-token");
});

test("Apply drops the typed secret from the mutation and the form", async () => {
	const fetch = serve(data());
	const client = renderWithQuery(<CertificateTab />);
	const token = (await screen.findByLabelText("API token")) as HTMLInputElement;
	fireEvent.change(token, { target: { value: "fake-typed-token" } });
	fireEvent.click(screen.getByTestId("cert-apply"));
	const dialog = await screen.findByTestId("cert-apply-confirm");
	fireEvent.click(within(dialog).getByRole("button", { name: "Apply" }));
	await waitFor(() => expect(posted(fetch, "/admin/certificate/jobs")).toHaveLength(1));
	await waitFor(() => expect(heldVariables(client)).not.toContain("fake-typed-token"));
	expect((screen.getByLabelText("API token") as HTMLInputElement).value).toBe("");
});

test("the form starts again from the new settings once an apply or roll back lands", async () => {
	serve(data());
	const client = renderWithQuery(<CertificateTab />);
	const email = (await screen.findByLabelText("Account email")) as HTMLInputElement;
	fireEvent.change(email, { target: { value: "half-typed@example.edu" } });
	client.setQueryData(
		certificateKey,
		data({ settings: { ...SETTINGS, email: "new@example.edu" } }),
	);
	await waitFor(() =>
		expect((screen.getByLabelText("Account email") as HTMLInputElement).value).toBe(
			"new@example.edu",
		),
	);
	client.setQueryData(certificateKey, data({ settings: { source: "internal" } }));
	await waitFor(() =>
		expect(
			(screen.getByTestId("cert-source-internal") as HTMLInputElement).checked,
		).toBe(true),
	);
	expect(screen.queryByLabelText("Account email")).toBeNull();
});

test("the job log keeps polling after a first 404 while the job runs", async () => {
	let detailCalls = 0;
	stubFetch((url) => {
		if (url.startsWith("/admin/certificate/jobs/")) {
			detailCalls += 1;
			return detailCalls === 1
				? json(404, { code: "NOT_FOUND", message: "Not found." })
				: json(200, { job: job(), log: ["solving dns-01"] });
		}
		return json(200, data({ job: job() }));
	});
	renderWithQuery(<CertificateTab />);
	await waitFor(
		() =>
			expect(screen.getByTestId("cert-job-log").textContent).toContain(
				"solving dns-01",
			),
		{ timeout: 5_000 },
	);
});

test("the job's state is read out from a status region that is always there", async () => {
	serve(data());
	const client = renderWithQuery(<CertificateTab />);
	const region = await screen.findByTestId("cert-job-announce");
	expect(region.getAttribute("role")).toBe("status");
	expect(region.textContent).toBe("");
	client.setQueryData(
		certificateKey,
		data({
			job: job({
				state: "failed",
				step: "Put the previous settings back",
				message: "Cloudflare refused the token",
				restored: true,
			}),
		}),
	);
	await waitFor(() =>
		expect(screen.getByTestId("cert-job-announce").textContent).toBe(
			"Apply: Failed. Put the previous settings back. Cloudflare refused the token. The previous certificate settings were put back.",
		),
	);
	// The same node, so assistive technology hears the change.
	expect(screen.getByTestId("cert-job-announce")).toBe(region);
});

test("each source radio is named by its label and described by its sentence", async () => {
	serve(data());
	renderWithQuery(<CertificateTab />);
	const acme = await screen.findByRole("radio", { name: "ACME" });
	expect(
		document.getElementById(acme.getAttribute("aria-describedby") ?? "")?.textContent,
	).toContain("Let's Encrypt, ZeroSSL");
	expect(screen.getByRole("radio", { name: "HTTP-01" })).toBeTruthy();
});

test("the internal authority has no Renew now, since its certificates renew themselves", async () => {
	serve(data({ settings: { source: "internal" } }));
	renderWithQuery(<CertificateTab />);
	await screen.findByTestId("cert-rollback");
	expect(screen.queryByTestId("cert-renew")).toBeNull();
});

test("ZeroSSL says its test gets a real certificate (R11 amendment)", async () => {
	const settings = data().settings;
	serve(
		data({
			settings:
				settings?.source === "acme"
					? { ...settings, directory: ACME_DIRECTORY_PRESETS.zerossl }
					: settings,
		}),
	);
	renderWithQuery(<CertificateTab />);
	expect((await screen.findByTestId("cert-test-note")).textContent).toBe(
		"ZeroSSL has no test service, so Test only gets a real certificate from it. The test certificate is kept apart and never put in use.",
	);
});

test("a missing field stops Apply and takes focus", async () => {
	const fetch = serve(data({ settings: { source: "internal" } }));
	renderWithQuery(<CertificateTab />);
	fireEvent.click(await screen.findByTestId("cert-source-acme"));
	fireEvent.click(screen.getByTestId("cert-apply"));
	const email = screen.getByLabelText("Account email");
	await waitFor(() => expect(document.activeElement).toBe(email));
	expect(email.getAttribute("aria-invalid")).toBe("true");
	expect(screen.getByText("Enter the account email.")).toBeTruthy();
	expect(screen.getByText("Enter the API token.")).toBeTruthy();
	expect(posted(fetch, "/admin/certificate/preflight")).toEqual([]);
});

test("HTTP-01 explains port 80 and sends no DNS fields", async () => {
	const fetch = serve(data());
	renderWithQuery(<CertificateTab />);
	fireEvent.click(await screen.findByTestId("cert-mode-http01"));
	expect(screen.getByTestId("cert-http01-note").textContent).toContain("Port 80");
	expect(screen.queryByTestId("cert-dns")).toBeNull();
	fireEvent.click(screen.getByTestId("cert-apply"));
	const dialog = await screen.findByTestId("cert-apply-confirm");
	expect(posted(fetch, "/admin/certificate/preflight")).toEqual([{ mode: "http01" }]);
	fireEvent.click(within(dialog).getByRole("button", { name: "Apply" }));
	await waitFor(() =>
		expect(posted(fetch, "/admin/certificate/jobs")).toEqual([
			{
				kind: "apply",
				settings: {
					source: "acme",
					directory: ACME_DIRECTORY_PRESETS.letsencrypt,
					email: "it@example.edu",
					challenge: { mode: "http01" },
				},
			},
		]),
	);
});

test("switching to the internal authority asks first and needs no checks", async () => {
	const fetch = serve(data());
	renderWithQuery(<CertificateTab />);
	fireEvent.click(await screen.findByTestId("cert-source-internal"));
	expect(screen.queryByTestId("cert-test")).toBeNull();
	fireEvent.click(screen.getByTestId("cert-apply"));
	const dialog = await screen.findByTestId("cert-apply-confirm");
	expect(dialog.textContent).toContain("Switch to the internal authority?");
	fireEvent.click(within(dialog).getByRole("button", { name: "Apply" }));
	await waitFor(() =>
		expect(posted(fetch, "/admin/certificate/jobs")).toEqual([
			{ kind: "apply", settings: { source: "internal" } },
		]),
	);
	expect(posted(fetch, "/admin/certificate/preflight")).toEqual([]);
});

/** Choose a file in the site certificate's fieldset; the preview one has the same labels. */
function choose(label: string, text: string, name: string) {
	const input = within(screen.getByTestId("cert-upload-site")).getByLabelText(label);
	fireEvent.change(input, { target: { files: [new File([text], name)] } });
	return input;
}

test("an upload the API refuses names the failed check, and the key never leaves the request", async () => {
	const fetch = serve(data({ settings: { source: "internal" } }), {
		post: () =>
			json(400, {
				code: "CERTIFICATE_UPLOAD_REFUSED",
				message:
					"Site certificate: the key-matches check failed. The private key does not match the certificate.",
			}),
	});
	renderWithQuery(<CertificateTab />);
	fireEvent.click(await screen.findByTestId("cert-source-files"));
	choose("Certificate", PEM, "site.crt");
	choose("Private key", KEY, "site.key");
	await waitFor(() =>
		expect(screen.queryByText("Choose the private key file.")).toBeNull(),
	);
	fireEvent.click(screen.getByTestId("cert-apply"));
	const dialog = await screen.findByTestId("cert-apply-confirm");
	fireEvent.click(within(dialog).getByRole("button", { name: "Apply" }));
	expect((await screen.findByTestId("cert-form-error")).textContent).toBe(
		'Site certificate: failed the check "Key matches the certificate". The private key does not match the certificate.',
	);
	// Also under the field the check reads, so it is found where it is fixed.
	const key = within(screen.getByTestId("cert-upload-site")).getByLabelText(
		"Private key",
	);
	expect(key.getAttribute("aria-invalid")).toBe("true");
	expect(document.getElementById("cert-site-key-err")?.textContent).toContain(
		"Key matches the certificate",
	);
	expect(posted(fetch, "/admin/certificate/jobs")).toEqual([
		{
			kind: "apply",
			settings: { source: "files", site: { certificate: PEM, privateKey: KEY } },
		},
	]);
	expect(document.body.textContent).not.toContain("MIIfake");
});

test("a PEM error after a server refusal replaces the paragraph, so it is announced", async () => {
	serve(data({ settings: { source: "internal" } }), {
		post: () =>
			json(400, {
				code: "CERTIFICATE_UPLOAD_REFUSED",
				message:
					"Site certificate: the key-matches check failed. The private key does not match the certificate.",
			}),
	});
	renderWithQuery(<CertificateTab />);
	fireEvent.click(await screen.findByTestId("cert-source-files"));
	choose("Certificate", PEM, "site.crt");
	choose("Private key", KEY, "site.key");
	await waitFor(() =>
		expect(screen.queryByText("Choose the private key file.")).toBeNull(),
	);
	fireEvent.click(screen.getByTestId("cert-apply"));
	const dialog = await screen.findByTestId("cert-apply-confirm");
	fireEvent.click(within(dialog).getByRole("button", { name: "Apply" }));
	await waitFor(() =>
		expect(document.getElementById("cert-site-key-err")).not.toBeNull(),
	);
	const site = screen.getByTestId("cert-upload-site");
	// The server's reason is already in the form's alert, so it is not a second one.
	expect(within(site).queryByRole("alert")).toBeNull();
	choose("Private key", "binary DER bytes", "site.der");
	const alert = await within(site).findByRole("alert");
	expect(alert.textContent).toMatch(/not in PEM format/);
	expect(document.getElementById("cert-site-key-err")?.contains(alert)).toBe(true);
});

test("a file that is not PEM is refused where it was chosen", async () => {
	serve(data({ settings: { source: "internal" } }));
	renderWithQuery(<CertificateTab />);
	fireEvent.click(await screen.findByTestId("cert-source-files"));
	const input = choose("Certificate", "binary DER bytes", "site.der");
	// An alert, so it is read out as soon as the file is picked.
	expect((await screen.findByRole("alert")).textContent).toMatch(/not in PEM format/);
	expect(input.getAttribute("aria-invalid")).toBe("true");
});

test("the multi-line service account key reads its hint, then its error, like every field", async () => {
	serve(
		data({
			settings: {
				...SETTINGS,
				challenge: {
					mode: "dns01",
					provider: "googleclouddns",
					fields: { gcp_project: "portikus-dns" },
					secretsSet: {},
				},
			},
		}),
	);
	renderWithQuery(<CertificateTab />);
	fireEvent.click(await screen.findByTestId("cert-apply"));
	const key = await screen.findByLabelText(/service account/i);
	await waitFor(() => expect(key.getAttribute("aria-invalid")).toBe("true"));
	expect(key.tagName).toBe("TEXTAREA");
	expect(key.getAttribute("aria-describedby")).toBe(
		"cert-dns-service_account_json-hint cert-dns-service_account_json-err",
	);
});

test("a second bad file with the same problem mounts a fresh alert, so it is read out again", async () => {
	serve(data({ settings: { source: "internal" } }));
	renderWithQuery(<CertificateTab />);
	fireEvent.click(await screen.findByTestId("cert-source-files"));
	choose("Certificate", "binary DER bytes", "one.der");
	const first = await screen.findByRole("alert");
	choose("Certificate", "other DER bytes", "two.der");
	await waitFor(() => expect(screen.getByRole("alert")).not.toBe(first));
	expect(first.isConnected).toBe(false);
	expect(screen.getByRole("alert").textContent).toBe(first.textContent);
});

test("the root certificate is offered for download with install steps", async () => {
	serve(data({ settings: { source: "internal" }, rootCertificateAvailable: true }));
	renderWithQuery(<CertificateTab />);
	const link = await screen.findByRole("link", { name: "Download root certificate" });
	expect(link.getAttribute("href")).toBe("/admin/certificate/root.crt");
	expect(link.hasAttribute("download")).toBe(true);
	expect(screen.getByTestId("cert-root").textContent).toContain(
		"update-ca-certificates",
	);
});

test("the install steps are term and step pairs, one per system", async () => {
	serve(data({ settings: { source: "internal" }, rootCertificateAvailable: true }));
	renderWithQuery(<CertificateTab />);
	const steps = await screen.findByTestId("cert-root-steps");
	expect(steps.tagName).toBe("DL");
	const pairs = [...steps.children].map((child) => child.tagName);
	expect(pairs).toEqual(["DT", "DD", "DT", "DD", "DT", "DD", "DT", "DD"]);
	expect([...steps.querySelectorAll("dt")].map((dt) => dt.textContent)).toEqual([
		"Windows",
		"macOS",
		"Linux",
		"Firefox",
	]);
	// A command stays on one line, so it reads and copies as typed; a path has
	// no spaces, so it may break anywhere rather than push a narrow card sideways
	// (WCAG 1.4.10).
	for (const code of steps.querySelectorAll("code")) {
		const command = code.textContent?.includes(" ") ?? false;
		expect(code.className.includes("whitespace-nowrap")).toBe(command);
		expect(code.className.includes("[overflow-wrap:anywhere]")).toBe(!command);
	}
});

test("Roll back's reason sits with the buttons, not above the certificate", async () => {
	serve(data({ settings: { source: "internal" }, previousAvailable: false }));
	renderWithQuery(<CertificateTab />);
	const rollback = await screen.findByTestId("cert-rollback");
	const note = document.getElementById("cert-rollback-note");
	expect(rollback.getAttribute("aria-describedby")).toBe("cert-rollback-note");
	// The note follows the buttons, and comes before the Source pair.
	expect(rollback.compareDocumentPosition(note as Node)).toBe(
		Node.DOCUMENT_POSITION_FOLLOWING,
	);
	expect(note?.compareDocumentPosition(screen.getByTestId("cert-source")) ?? 0).toBe(
		Node.DOCUMENT_POSITION_FOLLOWING,
	);
	expect(rollback.parentElement?.parentElement?.contains(note)).toBe(true);
});

const REACH_ONLY =
	"Warnings do not block: this server cannot reach itself from inside its sandbox, so the reach checks are advisory.";
const DNS_ONLY =
	"Warnings do not block: a DNS-01 certificate does not depend on the names resolving here.";

// The summary gives the reason that matches the checks that warned.
test.each([
	["only reach checks", ["reach-site", "http-port-80"], REACH_ONLY],
	["only a DNS check", ["dns-preview"], DNS_ONLY],
	[
		"both kinds",
		["dns-site", "reach-preview"],
		"Warnings do not block: this server cannot reach itself from inside its sandbox, so the reach checks are advisory, and a DNS-01 certificate does not depend on the names resolving here.",
	],
] as const)("the warning summary with %s", async (_label, names, reason) => {
	serve(data(), {
		preflight: {
			ok: true,
			checks: names.map((name) => ({ name, result: "warning", message: "Odd." })),
		},
	});
	renderWithQuery(<CertificateTab />);
	fireEvent.click(await screen.findByTestId("cert-test"));
	const summary = (await screen.findByTestId("cert-preflight-summary")).textContent;
	expect(summary).toBe(
		`The checks passed with 2 warnings. ${reason}`.replace(
			"2 warnings",
			names.length === 1 ? "1 warning" : "2 warnings",
		),
	);
});

test("a failed job offers Diagnose on that job, and a running one does not", async () => {
	const failed = data({ job: job({ state: "failed", message: "Refused" }) });
	let page = failed;
	stubFetch((url) => {
		if (url === "/auth/me") return json(200, { ...USER, role: "administrator" });
		if (url === "/assistant/status") return json(200, { enabled: true, reason: null });
		if (url.startsWith("/admin/certificate/jobs/"))
			return json(200, { job: page.job, log: [] });
		return json(200, page);
	});
	const ui = (
		<AssistantProvider>
			<CertificateTab />
			<Opened />
		</AssistantProvider>
	);
	renderWithQuery(ui);
	fireEvent.click(
		await screen.findByRole("button", { name: "Diagnose the failed certificate job" }),
	);
	expect(screen.getByTestId("opened").textContent).toBe(
		JSON.stringify({ kind: "job", id: `certificate:${JOB_ID}` }),
	);
	cleanup();
	page = data({ job: job() });
	renderWithQuery(ui);
	await screen.findByTestId("cert-job-state");
	expect(screen.queryByTestId("diagnose-job")).toBeNull();
});

test("a refetch that fails keeps the sections and an open dialog, and says so", async () => {
	let failing = false;
	stubFetch(() =>
		failing
			? json(500, { code: "INTERNAL", message: "Bad gateway." })
			: json(200, data()),
	);
	const client = renderWithQuery(<CertificateTab />);
	fireEvent.click(await screen.findByTestId("cert-rollback"));
	expect(await screen.findByTestId("cert-rollback-confirm")).toBeTruthy();
	failing = true;
	await act(() => client.invalidateQueries({ queryKey: certificateKey, exact: true }));
	expect((await screen.findByRole("alert", { hidden: true })).textContent).toContain(
		"Bad gateway.",
	);
	expect(screen.getByTestId("cert-current")).toBeTruthy();
	expect(screen.getByTestId("cert-rollback-confirm")).toBeTruthy();
	failing = false;
	await act(() => client.invalidateQueries({ queryKey: certificateKey, exact: true }));
	await waitFor(() => expect(screen.queryByRole("alert", { hidden: true })).toBeNull());
});
