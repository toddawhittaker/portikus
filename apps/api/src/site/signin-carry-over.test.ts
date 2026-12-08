import { DEX_ACCOUNT_ISSUER, dexSubject } from "@portikus/auth";
import {
	createTestDb,
	dbDescribe,
	insertTestUser,
	type TestDb,
} from "@portikus/db/testing";
import { afterAll, beforeAll, beforeEach, expect, test } from "vitest";
import { afterFirstUnlockedSelect } from "../testing/after-first-select.js";
import { REMOVED_NAMESPACE } from "./removed-namespace.js";
import { carryOverAccounts } from "./signin.js";

/** Carrying accounts to a new namespace never undoes a removal (SPEC.md sections 20.1, 24.13). */

dbDescribe("carryOverAccounts", () => {
	let t: TestDb;

	beforeAll(async () => {
		t = await createTestDb();
	});
	afterAll(async () => {
		await t?.close();
	});
	beforeEach(async () => {
		await t.truncate();
	});

	async function ldapAccount(upstream: string | null): Promise<string> {
		const row = await t.db
			.insertInto("users")
			.values({
				oidc_issuer: DEX_ACCOUNT_ISSUER,
				oidc_subject: dexSubject(`uid=p${Math.random().toString(36).slice(2)}`, "ldap"),
				email: null,
				display_name: "Someone",
				role: "student",
				upstream_issuer: upstream,
			})
			.returning("id")
			.executeTakeFirstOrThrow();
		return row.id;
	}

	async function namespaceOf(id: string): Promise<string | null> {
		const row = await t.db
			.selectFrom("users")
			.select("upstream_issuer")
			.where("id", "=", id)
			.executeTakeFirstOrThrow();
		return row.upstream_issuer;
	}

	test("an account removed after the carry-over read it stays removed", async () => {
		const raced = await ldapAccount("ldap:old");
		const other = await ldapAccount("ldap:old");
		const racing = afterFirstUnlockedSelect(t.db, async () => {
			await t.db
				.updateTable("users")
				.set({ upstream_issuer: REMOVED_NAMESPACE })
				.where("id", "=", raced)
				.execute();
		});

		const moved = await carryOverAccounts(
			racing,
			{ namespace: "ldap:new", connector: "ldap" },
			await insertTestUser(t.db),
			"ldap",
		);

		expect(await namespaceOf(raced)).toBe(REMOVED_NAMESPACE);
		expect(await namespaceOf(other)).toBe("ldap:new");
		expect(moved).toBe(1);
	});

	test("when nothing moves and the caller asks, no audit row is written", async () => {
		await ldapAccount("ldap:new");
		const admin = await insertTestUser(t.db);
		const to = { namespace: "ldap:new", connector: "ldap" };
		const audits = () =>
			t.db
				.selectFrom("audit_events")
				.select("id")
				.where("action", "=", "settings.signin_accounts_carried")
				.execute();

		expect(await carryOverAccounts(t.db, to, admin, "ldap", { skipIfNone: true })).toBe(
			0,
		);
		expect(await audits()).toEqual([]);
		// A kept trial records the choice even when no account moves.
		expect(await carryOverAccounts(t.db, to, admin, "trial-1")).toBe(0);
		expect(await audits()).toHaveLength(1);
	});
});
