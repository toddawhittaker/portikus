/**
 * The namespace each provider's accounts are bound to, and the connector
 * inside a Dex subject, pinned by the table packaging/site/write-settings is
 * checked against too, so setup's guard and the API agree (SPEC.md 24.13).
 */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { DEX_ACCOUNT_ISSUER, dexConnectorId, dexSubject } from "@portikus/auth";
import type { SiteView } from "@portikus/contracts";
import { describe, expect, it } from "vitest";
import { providerConnector, upstreamIssuerOf } from "./signin.js";

const FIXTURE = fileURLToPath(
	new URL(
		"../../../../packaging/site/tests/fixtures/upstream-namespaces.json",
		import.meta.url,
	),
);

interface Table {
	namespaces: {
		view: Partial<SiteView> & Pick<SiteView, "provider">;
		namespace: string;
	}[];
	subjects: { subject: string; connector: string | null }[];
}

const table = JSON.parse(readFileSync(FIXTURE, "utf8")) as Table;

describe("the upstream namespace table shared with setup", () => {
	it.each(table.namespaces)(
		"$view.provider $view → $namespace",
		({ view, namespace }) => {
			const subject = dexSubject("someone", providerConnector(view.provider));
			expect(
				upstreamIssuerOf(view as SiteView, { issuer: DEX_ACCOUNT_ISSUER, subject }),
			).toBe(namespace);
		},
	);

	it.each(table.subjects)(
		"the connector in $subject is $connector",
		({ subject, connector }) => {
			expect(dexConnectorId(subject)).toBe(connector);
		},
	);
});
