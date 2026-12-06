import { createOidcClient } from "@portikus/auth";
import { createTestDb, dbDescribe, type TestDb } from "@portikus/db/testing";
import { collectingLogger } from "@portikus/observability/testing";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, beforeEach, expect, test } from "vitest";
import { toAuthOptions } from "../auth-options.js";
import { buildServer } from "../server.js";
import {
	type FakeLms,
	LTI_ISSUER,
	ltiLaunch,
	resourceLinkClaims,
	sessionCookieOf,
	startFakeLms,
} from "../testing/lti-launch.js";
import { testConfig } from "../testing/test-support.js";

/**
 * What a launch does to the course it comes from: the stored roster URL,
 * a removal that sticks, and a closed course (SPEC.md 5.2, ADR 0058).
 */

const NRPS_CLAIM = "https://purl.imsglobal.org/spec/lti-nrps/claim/namesroleservice";
const ROSTER_URL = `${LTI_ISSUER}/nrps/ctx-1/memberships`;
const TEMPLATE = { name: "Starter", url: "https://example.com/starter.git" };
const STARTER = { portikus_project: "Lab One", portikus_template: "Starter" };

let testDb: TestDb;
let lms: FakeLms;
let app: FastifyInstance;

beforeAll(async () => {
	lms = await startFakeLms();
	testDb = await createTestDb();
});

afterAll(async () => {
	await lms.close();
	await testDb.close();
});

beforeEach(async () => {
	await testDb.truncate();
	const config = testConfig("http://127.0.0.1:1/unused", {
		PROJECT_TEMPLATES: `${TEMPLATE.name}=${TEMPLATE.url}`,
		projectTemplates: [TEMPLATE],
	});
	app = buildServer({
		db: testDb.db,
		config,
		logger: collectingLogger("debug").logger,
		oidc: createOidcClient(toAuthOptions(config)),
		lti: { platforms: [lms.platform], toolKeyPem: null },
	});
	await app.ready();
	return () => app.close();
});

interface LaunchAs {
	sub?: string;
	rosterUrl?: string;
	custom?: Record<string, string>;
}

function launch({ sub = "sam-1", rosterUrl, custom }: LaunchAs = {}) {
	return ltiLaunch(app, lms, (nonce) => {
		const claims = resourceLinkClaims({ sub, ...(custom ? { custom } : {}) }, nonce);
		if (rosterUrl) claims[NRPS_CLAIM] = { context_memberships_url: rosterUrl };
		return claims;
	});
}

async function course() {
	return testDb.db
		.selectFrom("lti_contexts")
		.select(["id", "nrps_url", "updated_at"])
		.executeTakeFirstOrThrow();
}

async function membershipOf(sub: string) {
	return testDb.db
		.selectFrom("lti_memberships as m")
		.innerJoin("users as u", "u.id", "m.user_id")
		.select(["m.user_id", "m.role", "m.last_launch_at"])
		.where("u.oidc_subject", "=", sub)
		.executeTakeFirst();
}

async function userIdOf(sub: string): Promise<string> {
	const row = await testDb.db
		.selectFrom("users")
		.select("id")
		.where("oidc_subject", "=", sub)
		.executeTakeFirstOrThrow();
	return row.id;
}

dbDescribe("the stored roster URL", () => {
	test("a launch without the roster claim keeps the URL an earlier launch stored", async () => {
		await launch({ sub: "ivy-1", rosterUrl: ROSTER_URL });
		expect((await course()).nrps_url).toBe(ROSTER_URL);
		const res = await launch({ sub: "sam-1" });
		expect(res.statusCode).toBe(303);
		expect((await course()).nrps_url).toBe(ROSTER_URL);
	});

	test("a launch with the claim replaces the URL", async () => {
		await launch({ sub: "ivy-1", rosterUrl: ROSTER_URL });
		const moved = `${LTI_ISSUER}/nrps/ctx-1/v2/memberships`;
		await launch({ sub: "sam-1", rosterUrl: moved });
		expect((await course()).nrps_url).toBe(moved);
	});

	test("every launch moves the course's updated_at, which a roster sync checks", async () => {
		await launch({ sub: "ivy-1" });
		const first = (await course()).updated_at;
		await new Promise((resolve) => setTimeout(resolve, 5));
		await launch({ sub: "sam-1" });
		expect((await course()).updated_at.getTime()).toBeGreaterThan(first.getTime());
	});
});

dbDescribe("a member removed from the course", () => {
	async function removeSam(): Promise<string> {
		await launch({ sub: "sam-1" });
		const { id: courseId } = await course();
		const sam = await userIdOf("sam-1");
		await testDb.db.transaction().execute(async (trx) => {
			await trx
				.deleteFrom("lti_memberships")
				.where("context_id", "=", courseId)
				.where("user_id", "=", sam)
				.execute();
			await trx
				.insertInto("lti_membership_removals")
				.values({ context_id: courseId, user_id: sam })
				.execute();
		});
		return sam;
	}

	test("is signed in by a relaunch but not made a member again", async () => {
		const sam = await removeSam();
		const res = await launch({ sub: "sam-1" });
		expect(res.statusCode).toBe(303);
		expect(res.headers.location).toBe("/");
		const cookie = sessionCookieOf(res);
		expect(cookie).toBeTruthy();
		const me = await app.inject({
			url: "/auth/me",
			headers: { cookie: `portikus_session=${cookie}` },
		});
		expect(me.json()).toMatchObject({ id: sam });
		expect(await membershipOf("sam-1")).toBeUndefined();
	});

	test("a relaunch from a starter link does not create the project", async () => {
		await removeSam();
		const res = await launch({ sub: "sam-1", custom: STARTER });
		expect(res.headers.location).toBe("/");
		expect(
			await testDb.db.selectFrom("lti_starter_launches").selectAll().execute(),
		).toEqual([]);
	});

	test("another member's launch is unaffected", async () => {
		await removeSam();
		await launch({ sub: "lee-1" });
		expect(await membershipOf("lee-1")).toMatchObject({ role: "student" });
	});
});

dbDescribe("a launch into a closed course", () => {
	async function closeCourse(): Promise<void> {
		await testDb.db
			.updateTable("lti_contexts")
			.set({ closed_at: new Date().toISOString() })
			.execute();
	}

	test("signs in, refreshes the membership and ignores the starter link", async () => {
		await launch({ sub: "sam-1" });
		const before = await membershipOf("sam-1");
		await closeCourse();
		await new Promise((resolve) => setTimeout(resolve, 5));
		const res = await launch({ sub: "sam-1", custom: STARTER });
		expect(res.statusCode).toBe(303);
		expect(res.headers.location).toBe("/");
		expect(sessionCookieOf(res)).toBeTruthy();
		const after = await membershipOf("sam-1");
		expect(after?.last_launch_at.getTime()).toBeGreaterThan(
			before?.last_launch_at.getTime() ?? Number.POSITIVE_INFINITY,
		);
		expect(
			await testDb.db.selectFrom("lti_starter_launches").selectAll().execute(),
		).toEqual([]);
	});

	test("a first launch into a closed course still records the membership", async () => {
		await launch({ sub: "ivy-1" });
		await closeCourse();
		const res = await launch({ sub: "new-1" });
		expect(res.headers.location).toBe("/");
		expect(await membershipOf("new-1")).toMatchObject({ role: "student" });
	});

	test("an open course's starter link still opens the project", async () => {
		const res = await launch({ sub: "sam-1", custom: STARTER });
		expect(res.headers.location).toMatch(/^\/\?starter=/);
	});
});
