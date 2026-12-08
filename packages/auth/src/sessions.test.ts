import {
	createTestDb,
	dbTest,
	hasTestDb,
	insertTestLtiMembership,
	type TestDb,
} from "@portikus/db/testing";
import {
	afterAll,
	afterEach,
	beforeAll,
	beforeEach,
	describe,
	expect,
	test,
	vi,
} from "vitest";
import { DEX_ACCOUNT_ISSUER, dexLocalSubject } from "./dex-subject.js";
import { precreateDexAccount } from "./links.js";
import {
	createSession,
	deleteSession,
	ELEVATED_SESSION_MAX_SECONDS,
	hashSessionToken,
	loadSession,
	type OidcIdentity,
	replaceSessionToken,
	roleFromProvider,
	SESSION_IDLE_SECONDS,
	sessionOrigin,
	upsertUser,
} from "./sessions.js";

const identity: OidcIdentity = {
	issuer: "https://idp.example.edu",
	subject: "alice",
	email: "alice@example.edu",
	displayName: "Alice Student",
	preferredUsername: "alice",
};

describe("users and sessions", () => {
	let t: TestDb;

	beforeAll(async () => {
		if (hasTestDb()) {
			t = await createTestDb();
		}
	});

	afterAll(async () => {
		await t?.close();
	});

	beforeEach(async () => {
		if (hasTestDb()) {
			await t.truncate();
		}
	});

	async function roles(id: string) {
		return t.db
			.selectFrom("users")
			.select(["role", "provider_role", "granted_role"])
			.where("id", "=", id)
			.executeTakeFirstOrThrow();
	}

	/** Store a grant as promote does: the grant and the effective role together. */
	async function grant(id: string, role: "instructor" | "administrator") {
		const row = await roles(id);
		const effective = row.provider_role === "administrator" ? "administrator" : role;
		await t.db
			.updateTable("users")
			.set({ granted_role: role, role: effective })
			.where("id", "=", id)
			.execute();
	}

	dbTest("upsertUser creates then updates the same user", async () => {
		const created = await upsertUser(t.db, identity, "student");
		expect(created.displayName).toBe("Alice Student");
		expect(created.role).toBe("student");
		expect(created.previousRole).toBeNull();

		const updated = await upsertUser(
			t.db,
			{ ...identity, displayName: "Alice Admin", email: "alice@new.example.edu" },
			"administrator",
		);
		expect(updated.id).toBe(created.id);
		expect(updated.displayName).toBe("Alice Admin");
		expect(updated.email).toBe("alice@new.example.edu");
		expect(updated.role).toBe("administrator");
		expect(updated.previousRole).toBe("student");

		const rows = await t.db
			.selectFrom("users")
			.select(["id", "last_login_at"])
			.execute();
		expect(rows).toHaveLength(1);
		expect(rows[0]?.last_login_at).toBeInstanceOf(Date);
	});

	async function usernameOf(id: string) {
		const row = await t.db
			.selectFrom("users")
			.select("preferred_username")
			.where("id", "=", id)
			.executeTakeFirstOrThrow();
		return row.preferred_username;
	}

	dbTest("a sign-in without a username keeps the stored one", async () => {
		const user = await upsertUser(
			t.db,
			{ ...identity, preferredUsername: "alice" },
			"student",
		);
		await upsertUser(t.db, { ...identity, preferredUsername: null }, "student");
		expect(await usernameOf(user.id)).toBe("alice");
	});

	dbTest(
		"the first Dex sign-in keeps the name Add user stored (SPEC.md section 5.1)",
		async () => {
			const userId = "2f6c1f0e-5b1a-4c55-9d11-000000000547";
			const id = await precreateDexAccount(t.db, {
				userId,
				email: "erin@example.edu",
				username: "erin",
				displayName: "Erin Example",
				role: "student",
			});
			expect(await usernameOf(id)).toBe("erin");
			// Dex sends the username as the name and as preferred_username.
			const user = await upsertUser(
				t.db,
				{
					issuer: DEX_ACCOUNT_ISSUER,
					subject: dexLocalSubject(userId),
					email: "erin@example.edu",
					displayName: "erin",
					preferredUsername: "erin",
				},
				"student",
			);
			expect(user.id).toBe(id);
			expect(user.displayName).toBe("Erin Example");
		},
	);

	dbTest(
		"a sign-in whose name is only the stored username keeps the stored display name",
		async () => {
			// A Dex password sign-in: name is the username, no preferred_username.
			const user = await upsertUser(t.db, identity, "student");
			const again = await upsertUser(
				t.db,
				{ ...identity, displayName: "alice", preferredUsername: null },
				"student",
			);
			expect(again.id).toBe(user.id);
			expect(again.displayName).toBe("Alice Student");
		},
	);

	dbTest("a sign-in with a username replaces the stored one", async () => {
		const user = await upsertUser(
			t.db,
			{ ...identity, preferredUsername: "alice" },
			"student",
		);
		await upsertUser(t.db, { ...identity, preferredUsername: "alice2" }, "student");
		expect(await usernameOf(user.id)).toBe("alice2");
	});

	dbTest("the same subject at another issuer is another user", async () => {
		const first = await upsertUser(t.db, identity, "student");
		const second = await upsertUser(
			t.db,
			{ ...identity, issuer: "https://other.example.edu" },
			"student",
		);
		expect(second.id).not.toBe(first.id);
	});

	dbTest("a session round trips and stores only a hash", async () => {
		const user = await upsertUser(t.db, identity, "student");
		const { token, expiresAt } = await createSession(t.db, user.id, 3600, {
			method: "oidc",
			courseUserId: null,
		});

		expect(expiresAt.getTime()).toBeGreaterThan(Date.now());
		const stored = await t.db
			.selectFrom("sessions")
			.select("id")
			.executeTakeFirstOrThrow();
		expect(stored.id).not.toBe(token);
		expect(stored.id).toMatch(/^[0-9a-f]{64}$/);

		const { disabledAt: _disabledAt, previousRole: _previousRole, ...expected } = user;
		const loaded = await loadSession(t.db, token);
		// Test users have accepted (packages/db testing).
		expect(loaded).toEqual({
			...expected,
			mustAcceptUse: false,
			secondFactor: null,
			secondFactorApplies: false,
			postCourse: false,
			staffOnly: false,
		});
	});

	dbTest(
		"mustAcceptUse compares the accepted version with the current one (SPEC.md section 5.1)",
		async () => {
			const user = await upsertUser(t.db, identity, "student");
			const { token } = await createSession(t.db, user.id, 3600, {
				method: "oidc",
				courseUserId: null,
			});
			const setAccepted = (version: number | null) =>
				t.db
					.updateTable("users")
					.set({ acceptable_use_version: version })
					.where("id", "=", user.id)
					.execute();

			// With no settings row the current version is 1, the column default.
			await t.db.deleteFrom("settings").execute();
			await setAccepted(null);
			expect((await loadSession(t.db, token))?.mustAcceptUse).toBe(true);
			await setAccepted(1);
			expect((await loadSession(t.db, token))?.mustAcceptUse).toBe(false);

			await t.db
				.insertInto("settings")
				.values({ id: 1, shutdown_grace_seconds: 900, acceptable_use_version: 2 })
				.execute();
			expect((await loadSession(t.db, token))?.mustAcceptUse).toBe(true);
			await setAccepted(2);
			expect((await loadSession(t.db, token))?.mustAcceptUse).toBe(false);
			await t.db.deleteFrom("settings").execute();
		},
	);

	dbTest("an unknown token loads nothing", async () => {
		expect(await loadSession(t.db, "not-a-token")).toBeNull();
	});

	dbTest("an expired session is refused and removed", async () => {
		const user = await upsertUser(t.db, identity, "student");
		const { token } = await createSession(t.db, user.id, -1, {
			method: "oidc",
			courseUserId: null,
		});

		expect(await loadSession(t.db, token)).toBeNull();
		const rows = await t.db.selectFrom("sessions").select("id").execute();
		expect(rows).toHaveLength(0);
	});

	dbTest("a disabled user is refused immediately", async () => {
		const user = await upsertUser(t.db, identity, "student");
		const { token } = await createSession(t.db, user.id, 3600, {
			method: "oidc",
			courseUserId: null,
		});
		expect(await loadSession(t.db, token)).not.toBeNull();

		await t.db
			.updateTable("users")
			.set({ disabled_at: new Date().toISOString() })
			.where("id", "=", user.id)
			.execute();

		expect(await loadSession(t.db, token)).toBeNull();
	});

	dbTest(
		"sign-in with no grant: role and provider_role are the provider's role",
		async () => {
			const user = await upsertUser(t.db, identity, "instructor");
			expect(user.role).toBe("instructor");
			expect(await roles(user.id)).toEqual({
				role: "instructor",
				provider_role: "instructor",
				granted_role: null,
			});
			const again = await upsertUser(t.db, identity, "student");
			expect(again.role).toBe("student");
			expect(again.previousRole).toBe("instructor");
		},
	);

	dbTest("an instructor grant lifts a student but not an administrator", async () => {
		const user = await upsertUser(t.db, identity, "student");
		await grant(user.id, "instructor");

		const asStudent = await upsertUser(t.db, identity, "student");
		expect(asStudent.role).toBe("instructor");
		expect(await roles(user.id)).toEqual({
			role: "instructor",
			provider_role: "student",
			granted_role: "instructor",
		});

		const asAdmin = await upsertUser(t.db, identity, "administrator");
		expect(asAdmin.role).toBe("administrator");
		expect(await roles(user.id)).toEqual({
			role: "administrator",
			provider_role: "administrator",
			granted_role: "instructor",
		});
	});

	dbTest(
		"an administrator grant survives a sign-in whose groups say student",
		async () => {
			const user = await upsertUser(t.db, identity, "student");
			await grant(user.id, "administrator");
			const signedIn = await upsertUser(t.db, identity, "student");
			expect(signedIn.role).toBe("administrator");
			expect(signedIn.previousRole).toBe("administrator");
			expect(await roles(user.id)).toEqual({
				role: "administrator",
				provider_role: "student",
				granted_role: "administrator",
			});
		},
	);

	dbTest("a course account retired by a link cannot load a session", async () => {
		const sso = await upsertUser(t.db, identity, "student");
		const course = await upsertUser(
			t.db,
			{ ...identity, issuer: "lti:https://lms.example.edu", subject: "c-1" },
			"student",
		);
		const { token } = await createSession(t.db, course.id, 3600, {
			method: "oidc",
			courseUserId: null,
		});
		const { token: ssoToken } = await createSession(t.db, sso.id, 3600, {
			method: "oidc",
			courseUserId: null,
		});
		expect(await loadSession(t.db, token)).not.toBeNull();

		await t.db
			.insertInto("account_links")
			.values({
				course_user_id: course.id,
				user_id: sso.id,
				platform_issuer: "https://lms.example.edu",
				archived_at: null,
			})
			.execute();

		expect(await loadSession(t.db, token)).toBeNull();
		expect((await loadSession(t.db, ssoToken))?.id).toBe(sso.id);
	});

	dbTest(
		"a linked launch session ends once its course account is disabled, and SSO sign-in stays",
		async () => {
			const sso = await upsertUser(t.db, identity, "student");
			const course = await upsertUser(
				t.db,
				{ ...identity, issuer: "lti:https://lms.example.edu", subject: "c-1" },
				"student",
			);
			await t.db
				.insertInto("account_links")
				.values({
					course_user_id: course.id,
					user_id: sso.id,
					platform_issuer: "https://lms.example.edu",
					archived_at: null,
				})
				.execute();
			const launch = await createSession(t.db, sso.id, 3600, {
				method: "lti",
				courseUserId: course.id,
			});
			const own = await createSession(t.db, sso.id, 3600, {
				method: "oidc",
				courseUserId: null,
			});
			expect((await loadSession(t.db, launch.token))?.id).toBe(sso.id);
			await t.db
				.updateTable("users")
				.set({ disabled_at: new Date().toISOString() })
				.where("id", "=", course.id)
				.execute();
			expect(await loadSession(t.db, launch.token)).toBeNull();
			expect((await loadSession(t.db, own.token))?.id).toBe(sso.id);
		},
	);

	test("hashSessionToken gives the stored session id", () => {
		expect(hashSessionToken("abc")).toBe(
			"ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
		);
	});

	dbTest("createSession records how the session started", async () => {
		const sso = await upsertUser(t.db, identity, "student");
		const course = await upsertUser(
			t.db,
			{ ...identity, issuer: "lti:https://lms.example.edu", subject: "c-1" },
			"student",
		);
		const { token } = await createSession(t.db, sso.id, 3600, {
			method: "lti",
			courseUserId: course.id,
		});
		expect(await sessionOrigin(t.db, hashSessionToken(token))).toEqual({
			method: "lti",
			courseUserId: course.id,
		});
		expect(await sessionOrigin(t.db, "missing")).toBeNull();
	});

	dbTest(
		"a launch session dies once its account is promoted to administrator",
		async () => {
			const user = await upsertUser(t.db, identity, "student");
			const lti = await createSession(t.db, user.id, 3600, {
				method: "lti",
				courseUserId: null,
			});
			const sso = await createSession(t.db, user.id, 3600, {
				method: "oidc",
				courseUserId: null,
			});
			expect(await loadSession(t.db, lti.token)).not.toBeNull();
			await grant(user.id, "administrator");
			expect(await loadSession(t.db, lti.token)).toBeNull();
			expect((await loadSession(t.db, sso.token))?.role).toBe("administrator");
		},
	);

	dbTest(
		"a provider-group promotion at sign-in also kills launch sessions",
		async () => {
			const user = await upsertUser(t.db, identity, "student");
			const lti = await createSession(t.db, user.id, 3600, {
				method: "lti",
				courseUserId: null,
			});
			const link = await createSession(t.db, user.id, 3600, {
				method: "link",
				courseUserId: null,
			});
			await upsertUser(t.db, identity, "administrator");
			expect(await loadSession(t.db, lti.token)).toBeNull();
			expect((await loadSession(t.db, link.token))?.role).toBe("administrator");
		},
	);

	dbTest("deleteSession logs the user out", async () => {
		const user = await upsertUser(t.db, identity, "student");
		const { token } = await createSession(t.db, user.id, 3600, {
			method: "oidc",
			courseUserId: null,
		});

		await deleteSession(t.db, token);

		expect(await loadSession(t.db, token)).toBeNull();
		expect(await t.db.selectFrom("sessions").select("id").execute()).toHaveLength(0);
	});

	dbTest("creating a session sweeps expired rows", async () => {
		const user = await upsertUser(t.db, identity, "student");
		const { token: stale } = await createSession(t.db, user.id, -1, {
			method: "oidc",
			courseUserId: null,
		});
		await createSession(t.db, user.id, 3600, { method: "oidc", courseUserId: null });

		expect(await loadSession(t.db, stale)).toBeNull();
		expect(await t.db.selectFrom("sessions").select("id").execute()).toHaveLength(1);
	});

	describe("an elevated role from the provider (SPEC.md section 24.13)", () => {
		const oidc = { method: "oidc" as const, courseUserId: null };

		/** A session created `ageSeconds` ago, with the normal twelve-hour expiry ahead. */
		async function sessionAged(userId: string, ageSeconds: number, method = oidc) {
			const { token } = await createSession(t.db, userId, 43200, method);
			await t.db
				.updateTable("sessions")
				.set({
					created_at: new Date(Date.now() - ageSeconds * 1000).toISOString(),
				} as never)
				.where("id", "=", hashSessionToken(token))
				.execute();
			return token;
		}

		dbTest(
			"a provider administrator's session ends at the limit and is removed",
			async () => {
				const user = await upsertUser(t.db, identity, "administrator");
				const young = await sessionAged(user.id, ELEVATED_SESSION_MAX_SECONDS - 60);
				const old = await sessionAged(user.id, ELEVATED_SESSION_MAX_SECONDS);
				expect((await loadSession(t.db, young))?.role).toBe("administrator");
				expect(await loadSession(t.db, old)).toBeNull();
				const ids = await t.db.selectFrom("sessions").select("id").execute();
				expect(ids.map((r) => r.id)).toEqual([hashSessionToken(young)]);
			},
		);

		dbTest("a provider instructor's session ends too", async () => {
			const user = await upsertUser(t.db, identity, "instructor");
			const old = await sessionAged(user.id, ELEVATED_SESSION_MAX_SECONDS + 1);
			expect(await loadSession(t.db, old)).toBeNull();
		});

		dbTest("granted administrators and students keep the full session", async () => {
			const admin = await upsertUser(t.db, identity, "student");
			await grant(admin.id, "administrator");
			const student = await upsertUser(
				t.db,
				{ ...identity, subject: "bob", email: "bob@example.edu" },
				"student",
			);
			const age = ELEVATED_SESSION_MAX_SECONDS * 5;
			expect((await loadSession(t.db, await sessionAged(admin.id, age)))?.role).toBe(
				"administrator",
			);
			expect((await loadSession(t.db, await sessionAged(student.id, age)))?.role).toBe(
				"student",
			);
		});

		describe("with a 24-hour general session lifetime", () => {
			const day = 24 * 3600;
			const lms = "https://lms.example.edu";

			/** A launch session `ageSeconds` old under a 24-hour lifetime. */
			async function launchAged(
				userId: string,
				ageSeconds: number,
				courseUserId: string | null,
			) {
				const { token } = await createSession(t.db, userId, day, {
					method: "lti",
					courseUserId,
				});
				await t.db
					.updateTable("sessions")
					.set({
						created_at: new Date(Date.now() - ageSeconds * 1000).toISOString(),
					} as never)
					.where("id", "=", hashSessionToken(token))
					.execute();
				return token;
			}

			async function teach(userId: string) {
				await insertTestLtiMembership(t.db, userId, {
					issuer: lms,
					role: "instructor",
				});
			}

			dbTest("an LMS instructor's launch session ends after twelve hours", async () => {
				const course = await upsertUser(
					t.db,
					{ ...identity, issuer: `lti:${lms}`, subject: "teacher-1" },
					"instructor",
				);
				await teach(course.id);
				const young = await launchAged(
					course.id,
					ELEVATED_SESSION_MAX_SECONDS - 60,
					null,
				);
				const old = await launchAged(course.id, ELEVATED_SESSION_MAX_SECONDS, null);
				expect((await loadSession(t.db, young))?.role).toBe("instructor");
				expect(await loadSession(t.db, old)).toBeNull();
			});

			dbTest(
				"a linked launch session relying on a course's instructor role ends after twelve hours",
				async () => {
					// A Dex local account keeps its own role, so only the course gives it authority.
					const sso = await upsertUser(
						t.db,
						{
							...identity,
							issuer: DEX_ACCOUNT_ISSUER,
							subject: dexLocalSubject("2f6c1f0e-5b1a-4c55-9d11-000000000999"),
						},
						"student",
					);
					const course = await upsertUser(
						t.db,
						{ ...identity, issuer: `lti:${lms}`, subject: "teacher-2" },
						"instructor",
					);
					await t.db
						.insertInto("account_links")
						.values({
							course_user_id: course.id,
							user_id: sso.id,
							platform_issuer: lms,
							archived_at: null,
						})
						.execute();
					await teach(sso.id);
					const young = await launchAged(
						sso.id,
						ELEVATED_SESSION_MAX_SECONDS - 60,
						course.id,
					);
					const old = await launchAged(sso.id, ELEVATED_SESSION_MAX_SECONDS, course.id);
					expect((await loadSession(t.db, young))?.id).toBe(sso.id);
					expect(await loadSession(t.db, old)).toBeNull();
				},
			);

			/** A session of another method, `ageSeconds` old under the 24-hour lifetime. */
			async function ssoAged(userId: string, ageSeconds: number) {
				const { token } = await createSession(t.db, userId, day, {
					method: "oidc",
					courseUserId: null,
				});
				await t.db
					.updateTable("sessions")
					.set({
						created_at: new Date(Date.now() - ageSeconds * 1000).toISOString(),
					} as never)
					.where("id", "=", hashSessionToken(token))
					.execute();
				return token;
			}

			dbTest(
				"an SSO session whose account holds an instructor membership ends after twelve hours",
				async () => {
					// Linking moves the membership to the SSO account, whatever way the session began.
					const sso = await upsertUser(
						t.db,
						{
							...identity,
							issuer: DEX_ACCOUNT_ISSUER,
							subject: dexLocalSubject("2f6c1f0e-5b1a-4c55-9d11-000000000998"),
						},
						"student",
					);
					await teach(sso.id);
					const young = await ssoAged(sso.id, ELEVATED_SESSION_MAX_SECONDS - 60);
					const old = await ssoAged(sso.id, ELEVATED_SESSION_MAX_SECONDS);
					expect((await loadSession(t.db, young))?.id).toBe(sso.id);
					expect(await loadSession(t.db, old)).toBeNull();
				},
			);

			dbTest(
				"an SSO session with only student memberships, or none, keeps the full lifetime",
				async () => {
					const sso = await upsertUser(t.db, identity, "student");
					const learner = await upsertUser(
						t.db,
						{ ...identity, subject: "learner-2", email: "learner-2@example.edu" },
						"student",
					);
					await insertTestLtiMembership(t.db, learner.id, { issuer: lms });
					for (const id of [sso.id, learner.id]) {
						const old = await ssoAged(id, ELEVATED_SESSION_MAX_SECONDS * 1.5);
						expect((await loadSession(t.db, old))?.id).toBe(id);
					}
				},
			);

			dbTest("a student's launch session keeps the full lifetime", async () => {
				const course = await upsertUser(
					t.db,
					{ ...identity, issuer: `lti:${lms}`, subject: "learner-1" },
					"student",
				);
				await insertTestLtiMembership(t.db, course.id, { issuer: lms });
				const old = await launchAged(
					course.id,
					ELEVATED_SESSION_MAX_SECONDS * 1.5,
					null,
				);
				expect((await loadSession(t.db, old))?.role).toBe("student");
			});
		});

		test("roleFromProvider covers only provider-given elevated roles", () => {
			const base = {
				role: "administrator",
				granted_role: null,
				method: "oidc",
				oidc_subject: "alice",
				lms_instructor: false,
			};
			expect(roleFromProvider(base)).toBe(true);
			expect(roleFromProvider({ ...base, method: "link" })).toBe(true);
			expect(roleFromProvider({ ...base, role: "student" })).toBe(false);
			expect(roleFromProvider({ ...base, granted_role: "administrator" })).toBe(false);
			expect(roleFromProvider({ ...base, granted_role: "instructor" })).toBe(true);
			expect(
				roleFromProvider({ ...base, role: "instructor", granted_role: "instructor" }),
			).toBe(false);
			// A launch's role comes from the LMS, a provider too (SPEC.md section 24.13).
			expect(roleFromProvider({ ...base, method: "lti", role: "instructor" })).toBe(
				true,
			);
			// A linked launch session relies on the course's instructor membership.
			expect(
				roleFromProvider({
					...base,
					method: "lti",
					role: "student",
					oidc_subject: dexLocalSubject("local-teacher"),
					lms_instructor: true,
				}),
			).toBe(true);
			// Linking moves the membership to the SSO account, so any method relies on it.
			expect(roleFromProvider({ ...base, role: "student", lms_instructor: true })).toBe(
				true,
			);
			expect(roleFromProvider({ ...base, role: "student" })).toBe(false);
			expect(
				roleFromProvider({ ...base, oidc_subject: dexLocalSubject("local-admin") }),
			).toBe(false);
		});
	});
	describe("the idle and absolute limits (SPEC.md section 5.3)", () => {
		const oidc = { method: "oidc" as const, courseUserId: null };
		const start = new Date("2026-12-03T09:00:00.000Z").getTime();
		const minutes = (n: number) => n * 60_000;

		beforeEach(() => {
			vi.useFakeTimers({ toFake: ["Date"] });
			vi.setSystemTime(start);
		});
		afterEach(() => {
			vi.useRealTimers();
		});

		async function lastSeen(token: string): Promise<number> {
			const row = await t.db
				.selectFrom("sessions")
				.select("last_seen_at")
				.where("id", "=", hashSessionToken(token))
				.executeTakeFirstOrThrow();
			return new Date(row.last_seen_at).getTime();
		}

		async function newSession(): Promise<string> {
			const user = await upsertUser(t.db, identity, "student");
			return (await createSession(t.db, user.id, 12 * 3600, oidc)).token;
		}

		test("the idle limit is thirty minutes", () => {
			expect(SESSION_IDLE_SECONDS).toBe(30 * 60);
		});

		dbTest(
			"a session with no request for thirty minutes ends and is removed",
			async () => {
				const token = await newSession();
				// A request just inside the limit counts, so the limit starts again from it.
				const seen = start + minutes(30) - 1000;
				vi.setSystemTime(seen);
				expect(await loadSession(t.db, token)).not.toBeNull();
				vi.setSystemTime(seen + minutes(30) - 1000);
				expect(await loadSession(t.db, token)).not.toBeNull();
				vi.setSystemTime(seen + minutes(30) - 1000 + minutes(30));
				expect(await loadSession(t.db, token)).toBeNull();
				const ids = await t.db.selectFrom("sessions").select("id").execute();
				expect(ids).toHaveLength(0);
			},
		);

		dbTest("the first idle request after thirty minutes is refused", async () => {
			const token = await newSession();
			vi.setSystemTime(start + minutes(30));
			expect(await loadSession(t.db, token)).toBeNull();
		});

		dbTest("a request is recorded at most once a minute", async () => {
			const token = await newSession();
			expect(await lastSeen(token)).toBe(start);
			vi.setSystemTime(start + 59_000);
			await loadSession(t.db, token);
			expect(await lastSeen(token)).toBe(start);
			vi.setSystemTime(start + 60_000);
			await loadSession(t.db, token);
			expect(await lastSeen(token)).toBe(start + 60_000);
			vi.setSystemTime(start + 90_000);
			await loadSession(t.db, token);
			expect(await lastSeen(token)).toBe(start + 60_000);
		});

		dbTest(
			"steady traffic keeps a session alive until twelve hours after sign-in",
			async () => {
				const token = await newSession();
				// One request inside every 30-minute idle window is enough.
				for (let at = minutes(29); at < minutes(12 * 60); at += minutes(29)) {
					vi.setSystemTime(start + at);
					expect(await loadSession(t.db, token)).not.toBeNull();
				}
				vi.setSystemTime(start + minutes(12 * 60 - 1));
				expect(await loadSession(t.db, token)).not.toBeNull();
				vi.setSystemTime(start + minutes(12 * 60));
				expect(await loadSession(t.db, token)).toBeNull();
			},
		);

		dbTest("a disabled account's lookup does not count as activity", async () => {
			const user = await upsertUser(t.db, identity, "student");
			const { token } = await createSession(t.db, user.id, 3600, oidc);
			await t.db
				.updateTable("users")
				.set({ disabled_at: new Date().toISOString() })
				.where("id", "=", user.id)
				.execute();
			vi.setSystemTime(start + minutes(5));
			expect(await loadSession(t.db, token)).toBeNull();
			expect(await lastSeen(token)).toBe(start);
		});
	});

	describe("replacing a session's token (SPEC.md section 5.3)", () => {
		dbTest(
			"the new token finds the same session and the old finds nothing",
			async () => {
				const user = await upsertUser(t.db, identity, "student");
				const old = await createSession(t.db, user.id, 3600, {
					method: "link",
					courseUserId: null,
				});
				await t.db
					.updateTable("sessions")
					.set({ second_factor_at: new Date().toISOString() })
					.execute();
				const replaced = await replaceSessionToken(t.db, old.token);
				expect(replaced).not.toBeNull();
				const next = replaced?.token as string;
				expect(next).not.toBe(old.token);
				expect(replaced?.expiresAt.getTime()).toBe(old.expiresAt.getTime());
				expect(await loadSession(t.db, old.token)).toBeNull();
				expect((await loadSession(t.db, next))?.id).toBe(user.id);
				expect(await sessionOrigin(t.db, hashSessionToken(next))).toEqual({
					method: "link",
					courseUserId: null,
				});
				const row = await t.db
					.selectFrom("sessions")
					.select("second_factor_at")
					.executeTakeFirstOrThrow();
				expect(row.second_factor_at).not.toBeNull();
			},
		);

		dbTest("an unknown token is not replaced", async () => {
			expect(await replaceSessionToken(t.db, "nope")).toBeNull();
		});

		dbTest(
			"a proof is recorded with the new ID, and not at all when another request took the ID first",
			async () => {
				const user = await upsertUser(t.db, identity, "student");
				const old = await createSession(t.db, user.id, 3600, {
					method: "oidc",
					courseUserId: null,
				});
				const proofAt = async () =>
					(
						await t.db
							.selectFrom("sessions")
							.select("second_factor_at")
							.executeTakeFirstOrThrow()
					).second_factor_at;
				const [first, second] = await Promise.all([
					replaceSessionToken(t.db, old.token, { secondFactorPassed: true }),
					replaceSessionToken(t.db, old.token, { secondFactorPassed: true }),
				]);
				expect([first, second].filter((one) => one === null)).toHaveLength(1);
				expect(await proofAt()).not.toBeNull();

				await t.db.updateTable("sessions").set({ second_factor_at: null }).execute();
				expect(
					await replaceSessionToken(t.db, old.token, { secondFactorPassed: true }),
				).toBeNull();
				expect(await proofAt()).toBeNull();
			},
		);
	});

	describe("staff only (SPEC.md sections 5.1 and 24.11)", () => {
		async function setStaffOnly(on: boolean) {
			await t.db
				.insertInto("settings")
				.values({ id: 1, shutdown_grace_seconds: 30, staff_only: on })
				.onConflict((oc) => oc.column("id").doUpdateSet({ staff_only: on }))
				.execute();
		}

		async function signIn(userId: string) {
			const { token } = await createSession(t.db, userId, 3600, {
				method: "oidc",
				courseUserId: null,
			});
			return async () => (await loadSession(t.db, token))?.staffOnly;
		}

		dbTest(
			"a student is held while the switch is on, and freed when it goes off",
			async () => {
				const student = await upsertUser(t.db, identity, "student");
				const staffOnly = await signIn(student.id);
				expect(await staffOnly()).toBe(false);
				await setStaffOnly(true);
				expect(await staffOnly()).toBe(true);
				await setStaffOnly(false);
				expect(await staffOnly()).toBe(false);
			},
		);

		dbTest("no settings row means the switch is off", async () => {
			const student = await upsertUser(t.db, identity, "student");
			expect(await (await signIn(student.id))()).toBe(false);
		});

		dbTest(
			"staff are never held, whether the role came from the provider or a grant",
			async () => {
				await setStaffOnly(true);
				const instructor = await upsertUser(t.db, identity, "instructor");
				expect(await (await signIn(instructor.id))()).toBe(false);
				const admin = await upsertUser(
					t.db,
					{ ...identity, subject: "admin" },
					"administrator",
				);
				expect(await (await signIn(admin.id))()).toBe(false);
				const granted = await upsertUser(
					t.db,
					{ ...identity, subject: "granted" },
					"student",
				);
				await grant(granted.id, "instructor");
				expect(await (await signIn(granted.id))()).toBe(false);
			},
		);
	});

	describe("the post-course view (SPEC.md section 5.2)", () => {
		const lms = "https://lms.example.edu";

		async function closeCourse(courseId: string, closed: boolean) {
			await t.db
				.updateTable("lti_contexts")
				.set({ closed_at: closed ? new Date().toISOString() : null })
				.where("id", "=", courseId)
				.execute();
		}

		async function signIn(userId: string, courseUserId: string | null = null) {
			const { token } = await createSession(t.db, userId, 3600, {
				method: courseUserId === null ? "oidc" : "lti",
				courseUserId,
			});
			return async () => (await loadSession(t.db, token))?.postCourse;
		}

		dbTest("a student whose only course is closed is post-course", async () => {
			const student = await upsertUser(t.db, identity, "student");
			const courseId = await insertTestLtiMembership(t.db, student.id, { issuer: lms });
			const postCourse = await signIn(student.id);
			expect(await postCourse()).toBe(false);
			await closeCourse(courseId, true);
			expect(await postCourse()).toBe(true);
		});

		dbTest("reopening the course lifts it on the next request", async () => {
			const student = await upsertUser(t.db, identity, "student");
			const courseId = await insertTestLtiMembership(t.db, student.id, { issuer: lms });
			await closeCourse(courseId, true);
			const postCourse = await signIn(student.id);
			expect(await postCourse()).toBe(true);
			await closeCourse(courseId, false);
			expect(await postCourse()).toBe(false);
		});

		dbTest("a student also in an open course is not post-course", async () => {
			const student = await upsertUser(t.db, identity, "student");
			const closed = await insertTestLtiMembership(t.db, student.id, {
				issuer: lms,
				contextId: "closed",
			});
			await insertTestLtiMembership(t.db, student.id, {
				issuer: lms,
				contextId: "open",
			});
			await closeCourse(closed, true);
			expect(await (await signIn(student.id))()).toBe(false);
		});

		dbTest(
			"a student-role account whose only membership is an instructor one in a closed course is not post-course",
			async () => {
				const teacher = await upsertUser(t.db, identity, "student");
				const courseId = await insertTestLtiMembership(t.db, teacher.id, {
					issuer: lms,
					role: "instructor",
				});
				await closeCourse(courseId, true);
				expect(await (await signIn(teacher.id))()).toBe(false);
			},
		);

		dbTest(
			"a student-role account that teaches one closed course is not post-course though it studies another",
			async () => {
				const mixed = await upsertUser(t.db, identity, "student");
				const studied = await insertTestLtiMembership(t.db, mixed.id, {
					issuer: lms,
					contextId: "studied",
				});
				const taught = await insertTestLtiMembership(t.db, mixed.id, {
					issuer: lms,
					contextId: "taught",
					role: "instructor",
				});
				await closeCourse(studied, true);
				await closeCourse(taught, true);
				expect(await (await signIn(mixed.id))()).toBe(false);
			},
		);

		dbTest("an account with no course membership is never post-course", async () => {
			const student = await upsertUser(t.db, identity, "student");
			expect(await (await signIn(student.id))()).toBe(false);
		});

		dbTest("staff are never post-course, however they got the role", async () => {
			const instructor = await upsertUser(t.db, identity, "instructor");
			const courseId = await insertTestLtiMembership(t.db, instructor.id, {
				issuer: lms,
				role: "instructor",
			});
			await closeCourse(courseId, true);
			expect(await (await signIn(instructor.id))()).toBe(false);

			const granted = await upsertUser(
				t.db,
				{ ...identity, subject: "granted" },
				"student",
			);
			await grant(granted.id, "administrator");
			await insertTestLtiMembership(t.db, granted.id, { issuer: lms });
			expect(await (await signIn(granted.id))()).toBe(false);
		});

		dbTest(
			"a linked SSO student whose only membership is closed is post-course, signed in or launched",
			async () => {
				const sso = await upsertUser(t.db, identity, "student");
				const course = await upsertUser(
					t.db,
					{ ...identity, issuer: `lti:${lms}`, subject: "learner-9" },
					"student",
				);
				await t.db
					.insertInto("account_links")
					.values({
						course_user_id: course.id,
						user_id: sso.id,
						platform_issuer: lms,
						archived_at: null,
					})
					.execute();
				// Linking moves memberships onto the SSO account, which every sign-in sees (ADR 0026).
				const courseId = await insertTestLtiMembership(t.db, sso.id, {
					issuer: lms,
				});
				await closeCourse(courseId, true);
				expect(await (await signIn(sso.id))()).toBe(true);
				expect(await (await signIn(sso.id, course.id))()).toBe(true);
			},
		);
	});
});
