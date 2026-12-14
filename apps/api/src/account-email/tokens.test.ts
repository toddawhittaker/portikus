import { dbDescribe } from "@portikus/db/testing";
import { beforeEach, expect, test } from "vitest";
import { useApiWorld } from "../testing/test-support.js";
import {
	consumeAccountEmailToken,
	hashAccountEmailToken,
	issueAccountEmailToken,
	markAccountEmailTokenSent,
	pruneEndedAccountEmailTokens,
	revokeAccountEmailToken,
	revokeAccountEmailTokens,
	SEND_WINDOW_MS,
	supersedeAccountEmailTokens,
	TOKEN_LIFETIME_MS,
	unendedAccountEmailToken,
} from "./tokens.js";

/** Emailed links work once, expire, and are stored only as hashes (SPEC.md section 5.3). */

test("a reset link lasts 30 minutes and an invitation 7 days", () => {
	expect(TOKEN_LIFETIME_MS.reset).toBe(30 * 60_000);
	expect(TOKEN_LIFETIME_MS.invite).toBe(7 * 24 * 60 * 60_000);
});

dbDescribe("account email tokens", () => {
	const world = useApiWorld({ mock: false, server: false });
	let userId: string;
	const now = new Date("2026-10-12T12:00:00Z");

	beforeEach(async () => {
		const row = await world.db
			.insertInto("users")
			.values({
				oidc_issuer: "urn:portikus:dex",
				oidc_subject: "token-owner",
				email: "owner@example.test",
				display_name: "Owner",
				role: "student",
			})
			.returning("id")
			.executeTakeFirstOrThrow();
		userId = row.id;
	});

	const issue = (purpose: "reset" | "invite" = "reset", at = now) =>
		issueAccountEmailToken(world.db, { userId, purpose, createdBy: null, now: at });
	const later = (seconds: number) => new Date(now.getTime() + seconds * 1000);

	test("a token is 32 random bytes in base64url and only its SHA-256 is stored", async () => {
		const issued = await issue();
		expect(issued.token).toMatch(/^[A-Za-z0-9_-]{43}$/);
		expect(Buffer.from(issued.token, "base64url")).toHaveLength(32);
		expect(issued.expiresAt).toEqual(new Date(now.getTime() + TOKEN_LIFETIME_MS.reset));
		const rows = await world.db
			.selectFrom("account_email_tokens")
			.selectAll()
			.execute();
		expect(rows).toHaveLength(1);
		expect(rows[0]?.token_hash).toBe(hashAccountEmailToken(issued.token));
		expect(JSON.stringify(rows)).not.toContain(issued.token);
	});

	test("a token works once", async () => {
		const { id, token } = await issue();
		expect(await consumeAccountEmailToken(world.db, token, "reset", now)).toEqual({
			id,
			userId,
		});
		expect(await consumeAccountEmailToken(world.db, token, "reset", now)).toBeNull();
	});

	test("a token stops working when it expires", async () => {
		const { token } = await issue();
		const end = new Date(now.getTime() + TOKEN_LIFETIME_MS.reset);
		expect(await consumeAccountEmailToken(world.db, token, "reset", end)).toBeNull();
		const before = new Date(end.getTime() - 1000);
		expect(
			await consumeAccountEmailToken(world.db, token, "reset", before),
		).not.toBeNull();
	});

	test("an invitation token is no reset token, and a malformed or unknown token is refused", async () => {
		const { token } = await issue("invite");
		expect(await consumeAccountEmailToken(world.db, token, "reset", now)).toBeNull();
		expect(await consumeAccountEmailToken(world.db, "short", "invite", now)).toBeNull();
		expect(
			await consumeAccountEmailToken(world.db, "A".repeat(43), "invite", now),
		).toBeNull();
		expect(
			await consumeAccountEmailToken(world.db, token, "invite", now),
		).not.toBeNull();
	});

	test("issuing alone revokes nothing; superseding a reset ends older resets and keeps invitations", async () => {
		const firstReset = await issue("reset");
		const invite = await issue("invite", later(1));
		const secondReset = await issue("reset", later(2));
		const check = async (token: string, purpose: "reset" | "invite") =>
			world.db
				.selectFrom("account_email_tokens")
				.select("revoked_at")
				.where("token_hash", "=", hashAccountEmailToken(token))
				.where("purpose", "=", purpose)
				.executeTakeFirstOrThrow();
		expect((await check(firstReset.token, "reset")).revoked_at).toBeNull();
		await supersedeAccountEmailTokens(world.db, {
			userId,
			purpose: "reset",
			keepId: secondReset.id,
			now,
		});
		expect(
			await consumeAccountEmailToken(world.db, firstReset.token, "reset", now),
		).toBeNull();
		// A reset request never cancels a pending invitation (SPEC.md section 5.3).
		expect(
			await consumeAccountEmailToken(world.db, invite.token, "invite", now),
		).not.toBeNull();
		expect(
			await consumeAccountEmailToken(world.db, secondReset.token, "reset", now),
		).not.toBeNull();
	});

	test("racing uses of one link: exactly one wins", async () => {
		const issued = await issue("reset");
		const results = await Promise.all(
			Array.from({ length: 5 }, () =>
				consumeAccountEmailToken(world.db, issued.token, "reset", now),
			),
		);
		expect(results.filter((r) => r !== null)).toHaveLength(1);
	});

	test("revoking an issued link ends that one only, and leaves older and used links as they were", async () => {
		const older = await issue("reset");
		const used = await issue("reset", later(1));
		expect(
			await consumeAccountEmailToken(world.db, used.token, "reset", now),
		).not.toBeNull();
		const failed = await issue("reset", later(2));
		await revokeAccountEmailToken(world.db, failed.id, later(3));
		expect(
			await consumeAccountEmailToken(world.db, failed.token, "reset", now),
		).toBeNull();
		expect(
			await consumeAccountEmailToken(world.db, older.token, "reset", now),
		).not.toBeNull();
		const rows = await world.db
			.selectFrom("account_email_tokens")
			.select(["id", "revoked_at", "used_at"])
			.execute();
		// The used link keeps no revocation mark: only a live link is revoked.
		expect(rows.find((r) => r.id === used.id)?.revoked_at).toBeNull();
		expect(rows.find((r) => r.id === failed.id)?.revoked_at).toEqual(later(3));
	});

	test("an older send's supersede leaves a newer link working", async () => {
		const older = await issue("reset");
		const newer = await issue("reset", later(1));
		// The newer send finishes first, then the older one supersedes.
		await supersedeAccountEmailTokens(world.db, {
			userId,
			purpose: "reset",
			keepId: newer.id,
			now,
		});
		await supersedeAccountEmailTokens(world.db, {
			userId,
			purpose: "reset",
			keepId: older.id,
			now,
		});
		expect(
			await consumeAccountEmailToken(world.db, newer.token, "reset", now),
		).not.toBeNull();
	});

	test.each([
		["the higher id supersedes first", true],
		["the lower id supersedes first", false],
	])(
		"of two links made in the same instant exactly one works when %s",
		async (_name, highFirst) => {
			const a = await issue("reset");
			const b = await issue("reset");
			const [low, high] = a.id < b.id ? [a, b] : [b, a];
			const order = highFirst ? [high, low] : [low, high];
			for (const kept of order) {
				await supersedeAccountEmailTokens(world.db, {
					userId,
					purpose: "reset",
					keepId: kept.id,
					now,
				});
			}
			// The highest id is the one that stays, whichever supersede ran first.
			expect(
				await consumeAccountEmailToken(world.db, low.token, "reset", now),
			).toBeNull();
			expect(
				await consumeAccountEmailToken(world.db, high.token, "reset", now),
			).not.toBeNull();
		},
	);

	test("superseding an invitation leaves reset links alone", async () => {
		const reset = await issue("reset");
		const first = await issue("invite", later(1));
		const second = await issue("invite", later(2));
		await supersedeAccountEmailTokens(world.db, {
			userId,
			purpose: "invite",
			keepId: second.id,
			now,
		});
		expect(
			await consumeAccountEmailToken(world.db, first.token, "invite", now),
		).toBeNull();
		expect(
			await consumeAccountEmailToken(world.db, reset.token, "reset", now),
		).not.toBeNull();
	});

	test("revoking an account's links ends every live one", async () => {
		const reset = await issue("reset");
		const invite = await issue("invite");
		await revokeAccountEmailTokens(world.db, userId, now);
		expect(
			await consumeAccountEmailToken(world.db, reset.token, "reset", now),
		).toBeNull();
		expect(
			await consumeAccountEmailToken(world.db, invite.token, "invite", now),
		).toBeNull();
	});

	test("only a link whose mail was sent counts as live for reuse", async () => {
		const issued = await issueAccountEmailToken(world.db, {
			userId,
			purpose: "reset",
			createdBy: null,
			unsent: true,
			now,
		});
		// Issued for a send still under way: usable, but not live for reuse.
		expect(issued.expiresAt).toEqual(new Date(now.getTime() + TOKEN_LIFETIME_MS.reset));
		expect(await unendedAccountEmailToken(world.db, userId, "reset", now)).toEqual({
			id: issued.id,
			sent: false,
		});
		await markAccountEmailTokenSent(world.db, issued);
		expect(await unendedAccountEmailToken(world.db, userId, "reset", now)).toEqual({
			id: issued.id,
			sent: true,
		});
		// A sent link records when, and lasts its full lifetime.
		const row = await world.db
			.selectFrom("account_email_tokens")
			.select(["expires_at", "sent_at"])
			.where("id", "=", issued.id)
			.executeTakeFirstOrThrow();
		expect(row.expires_at).toEqual(issued.expiresAt);
		expect(row.sent_at).not.toBeNull();
	});

	test("an unsent link ends with the send window; a link issued without the flag counts as sent", async () => {
		const unsent = await issueAccountEmailToken(world.db, {
			userId,
			purpose: "reset",
			createdBy: null,
			unsent: true,
			now,
		});
		const atEnd = new Date(now.getTime() + SEND_WINDOW_MS);
		expect(await unendedAccountEmailToken(world.db, userId, "reset", atEnd)).toBeNull();
		expect(
			await consumeAccountEmailToken(world.db, unsent.token, "reset", atEnd),
		).toBeNull();
		const sent = await issue("reset", later(1));
		expect(await unendedAccountEmailToken(world.db, userId, "reset", later(2))).toEqual(
			{
				id: sent.id,
				sent: true,
			},
		);
	});

	test("a sent link is reported ahead of one still being sent", async () => {
		const sent = await issue("reset", now);
		await issueAccountEmailToken(world.db, {
			userId,
			purpose: "reset",
			createdBy: null,
			unsent: true,
			now: later(1),
		});
		expect(await unendedAccountEmailToken(world.db, userId, "reset", later(2))).toEqual(
			{
				id: sent.id,
				sent: true,
			},
		);
	});

	test("a revoked or used unsent link is not reported, and cannot be marked sent", async () => {
		const revoked = await issueAccountEmailToken(world.db, {
			userId,
			purpose: "reset",
			createdBy: null,
			unsent: true,
			now,
		});
		await revokeAccountEmailToken(world.db, revoked.id, now);
		await markAccountEmailTokenSent(world.db, revoked);
		expect(await unendedAccountEmailToken(world.db, userId, "reset", now)).toBeNull();
		expect(
			await consumeAccountEmailToken(world.db, revoked.token, "reset", now),
		).toBeNull();
	});

	test("the prune deletes used, revoked and expired links and keeps live ones", async () => {
		const row = (hash: string, ended: Record<string, Date>) => ({
			user_id: userId,
			purpose: "reset" as const,
			token_hash: hash,
			expires_at: new Date(now.getTime() + 60_000),
			...ended,
		});
		await world.db
			.insertInto("account_email_tokens")
			.values([
				row("used", { used_at: now }),
				row("revoked", { revoked_at: now }),
				row("expired", { expires_at: now }),
				row("live", {}),
			])
			.execute();
		expect(await pruneEndedAccountEmailTokens(world.db, now)).toBe(3);
		const left = await world.db
			.selectFrom("account_email_tokens")
			.select("token_hash")
			.execute();
		expect(left).toEqual([{ token_hash: "live" }]);
	});
});
