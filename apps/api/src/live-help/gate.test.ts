import { createSession, hashSessionToken } from "@portikus/auth";
import type { ApiConfig } from "@portikus/config";
import {
	createTestDb,
	dbDescribe,
	insertTestLtiMembership,
	insertTestUser,
	type TestDb,
} from "@portikus/db/testing";
import { afterAll, beforeAll, beforeEach, expect, test } from "vitest";
import type { BridgeForwards } from "../preview/bridge.js";
import {
	createPreviewLookupCache,
	createPreviewSession,
	loadPreviewLookupsByIds,
	previewAccess,
} from "../preview/store.js";
import { helperSocketRefusal } from "./gate.js";

/**
 * Who may see a student's workspace through live help is decided in three
 * places: the helper socket gate, the preview authorize lookup, and the
 * preview relay's batch re-check. All three must agree on every case
 * (SPEC.md §5.2, §24.7; ADR 0063).
 */

const config = { PRESENCE_TTL_SECONDS: 60, AGENT_PORT: 7681 } as ApiConfig;

const bridge: BridgeForwards = {
	ensure: async () => {},
	relay: async () => "",
	full: () => false,
	closeForSession: async () => {},
	closeForWorkspace: async () => {},
	close: async () => {},
};

let t: TestDb;

beforeAll(async () => {
	t = await createTestDb();
});

afterAll(async () => {
	await t?.close();
});

beforeEach(async () => {
	await t?.truncate();
});

/**
 * Ivy teaches CS 101, where Sam studies; Olga teaches CS 202, where Pat
 * studies. Sam's workspace has an open live help session with `helper` in
 * `course`, and the helper holds a live preview session on it.
 */
async function world(options: {
	helper: "ivy" | "olga" | "admin";
	course: "cs101" | "cs202";
}) {
	const db = t.db;
	const ivy = await insertTestUser(db, { role: "instructor" });
	const olga = await insertTestUser(db, { role: "instructor" });
	const admin = await insertTestUser(db, { role: "administrator" });
	const sam = await insertTestUser(db);
	const pat = await insertTestUser(db);
	const cs101 = await insertTestLtiMembership(db, ivy, {
		contextId: "cs101",
		role: "instructor",
	});
	await insertTestLtiMembership(db, admin, { contextId: "cs101", role: "instructor" });
	await insertTestLtiMembership(db, sam, { contextId: "cs101" });
	const cs202 = await insertTestLtiMembership(db, olga, {
		contextId: "cs202",
		role: "instructor",
	});
	await insertTestLtiMembership(db, pat, { contextId: "cs202" });
	const helperId = { ivy, olga, admin }[options.helper];
	const courseId = { cs101, cs202 }[options.course];

	const workspace = await db
		.insertInto("workspaces")
		.values({ owner_user_id: sam, label: "sam-ws", state: "running" })
		.returning("id")
		.executeTakeFirstOrThrow();
	const project = await db
		.insertInto("projects")
		.values({
			workspace_id: workspace.id,
			slug: "demo",
			name: "Demo",
			path: "/home/student/demo",
			source: "new",
			directory_id: null,
			layout: null,
		})
		.returning("id")
		.executeTakeFirstOrThrow();
	const session = await db
		.insertInto("live_help_sessions")
		.values({
			workspace_id: workspace.id,
			project_id: project.id,
			helper_user_id: helperId,
			course_id: courseId,
			ends_at: new Date(Date.now() + 3_600_000).toISOString(),
		})
		.returning("id")
		.executeTakeFirstOrThrow();
	const { token: mainToken } = await createSession(db, helperId, 600, {
		method: "oidc",
		courseUserId: null,
	});
	const previewToken = await createPreviewSession(db, {
		userId: helperId,
		sessionId: hashSessionToken(mainToken),
		workspaceId: workspace.id,
		port: 5173,
		previewHost: "x-5173.preview.localhost",
		liveHelpSessionId: session.id,
	});
	const preview = await db
		.selectFrom("preview_sessions")
		.select("id")
		.where("live_help_session_id", "=", session.id)
		.executeTakeFirstOrThrow();
	return {
		sam,
		cs101,
		helperId,
		courseId,
		workspaceId: workspace.id,
		sessionId: session.id,
		previewToken,
		previewId: preview.id,
	};
}

type World = Awaited<ReturnType<typeof world>>;

async function studentPresent(w: World): Promise<void> {
	await t.db
		.insertInto("workspace_connections")
		.values({ workspace_id: w.workspaceId })
		.execute();
}

/**
 * The verdict of each path. The preview paths run first because the gate
 * ends a session whose course link broke.
 */
async function verdicts(w: World) {
	const lookup = await createPreviewLookupCache(t.db, config).get(w.previewToken);
	const batch = await loadPreviewLookupsByIds(t.db, config, [w.previewId]);
	const relayLookup = batch.get(w.previewId);
	const refusal = await helperSocketRefusal(
		t.db,
		config,
		{
			sessionId: w.sessionId,
			helperId: w.helperId,
			courseId: w.courseId,
			workspaceId: w.workspaceId,
		},
		"view",
		bridge,
	);
	return {
		authorize: previewAccess(lookup) === "helper",
		relay: relayLookup !== undefined && previewAccess(relayLookup) === "helper",
		gate: refusal === null,
	};
}

function all(allowed: boolean) {
	return { authorize: allowed, relay: allowed, gate: allowed };
}

dbDescribe("the live help access rule, through the gate and both preview paths", () => {
	test("lets in the course's instructor while the student is present", async () => {
		const w = await world({ helper: "ivy", course: "cs101" });
		await studentPresent(w);
		expect(await verdicts(w)).toEqual(all(true));
	});

	test("refuses the instructor while the student is not present", async () => {
		const w = await world({ helper: "ivy", course: "cs101" });
		expect(await verdicts(w)).toEqual(all(false));
	});

	test("refuses the instructor once the student's presence is past its TTL", async () => {
		const w = await world({ helper: "ivy", course: "cs101" });
		await t.db
			.insertInto("workspace_connections")
			.values({
				workspace_id: w.workspaceId,
				last_seen_at: new Date(Date.now() - 120_000).toISOString(),
			})
			.execute();
		expect(await verdicts(w)).toEqual(all(false));
	});

	test("refuses the instructor of another course the student is not in", async () => {
		const w = await world({ helper: "olga", course: "cs202" });
		await studentPresent(w);
		expect(await verdicts(w)).toEqual(all(false));
	});

	test("refuses an instructor named with a course they do not teach", async () => {
		const w = await world({ helper: "olga", course: "cs101" });
		await studentPresent(w);
		expect(await verdicts(w)).toEqual(all(false));
	});

	test("refuses an administrator who keeps a teaching membership", async () => {
		const w = await world({ helper: "admin", course: "cs101" });
		await studentPresent(w);
		expect(await verdicts(w)).toEqual(all(false));
	});

	test("refuses once the student is removed from the course", async () => {
		const w = await world({ helper: "ivy", course: "cs101" });
		await studentPresent(w);
		await t.db
			.deleteFrom("lti_memberships")
			.where("context_id", "=", w.cs101)
			.where("user_id", "=", w.sam)
			.execute();
		expect(await verdicts(w)).toEqual(all(false));
	});

	test("refuses once the instructor is removed from the course", async () => {
		const w = await world({ helper: "ivy", course: "cs101" });
		await studentPresent(w);
		await t.db
			.deleteFrom("lti_memberships")
			.where("context_id", "=", w.cs101)
			.where("user_id", "=", w.helperId)
			.execute();
		expect(await verdicts(w)).toEqual(all(false));
	});

	test("refuses once the instructor is demoted to a student in the course", async () => {
		const w = await world({ helper: "ivy", course: "cs101" });
		await studentPresent(w);
		await t.db
			.updateTable("lti_memberships")
			.set({ role: "student" })
			.where("context_id", "=", w.cs101)
			.where("user_id", "=", w.helperId)
			.execute();
		expect(await verdicts(w)).toEqual(all(false));
	});

	// The course link alone does not look at `closed_at`; closing a course
	// ends its sessions instead (courses/close.ts).
	test("treats a closed course's still-open session the same on every path", async () => {
		const w = await world({ helper: "ivy", course: "cs101" });
		await studentPresent(w);
		await t.db
			.updateTable("lti_contexts")
			.set({ closed_at: new Date().toISOString() })
			.where("id", "=", w.cs101)
			.execute();
		expect(await verdicts(w)).toEqual(all(true));
	});
});
