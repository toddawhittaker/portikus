import type { AddressInfo } from "node:net";
import { csrfHeaders } from "@portikus/auth/testing";
import { CloseCode, LiveHelpStatus } from "@portikus/contracts";
import { dbDescribe } from "@portikus/db/testing";
import { beforeEach, expect, test } from "vitest";
import WebSocket from "ws";
import { clearPreviewLookups } from "../preview/store.js";
import {
	buildMatrixWorld,
	MATRIX_MOCK_USERS,
	type MatrixWorld,
	PUBLIC_URL,
	useApiWorld,
} from "../testing/test-support.js";

/**
 * An instructor promoted to administrator keeps their teaching membership,
 * but every share and live help gate leaves them out with a 404 (SPEC.md
 * sections 5.2, 14.4 and 24.7). In the matrix world Ivy teaches the course
 * student A is in.
 */

const AGENT_TOKEN = "staff-authority-agent-token";
const ORIGIN = new URL(PUBLIC_URL).origin;
const SUFFIX = "preview.localhost";
const PREVIEW_COOKIE = "portikus-preview";
const PORT = 5173;

let world: MatrixWorld;
let ivyId: string;

const apiWorld = useApiWorld({ agent: AGENT_TOKEN, users: MATRIX_MOCK_USERS });

beforeEach(async () => {
	await apiWorld.app.listen({ port: 0, host: "127.0.0.1" });
	world = await buildMatrixWorld(apiWorld.app, apiWorld.db, AGENT_TOKEN);
	ivyId = (
		await apiWorld.db
			.selectFrom("users")
			.select("id")
			.where("oidc_subject", "=", "ivy")
			.executeTakeFirstOrThrow()
	).id;
});

/** Promote Ivy as a grant does; the teaching membership stays. */
async function promoteIvy(): Promise<void> {
	await apiWorld.db
		.updateTable("users")
		.set({ role: "administrator", granted_role: "administrator" })
		.where("id", "=", ivyId)
		.execute();
}

function asIvy(url: string) {
	return apiWorld.app.inject({
		url,
		headers: { cookie: world.instructor.cookieHeader() },
	});
}

function startLiveHelp() {
	return apiWorld.app.inject({
		method: "POST",
		url: `/workspaces/${world.a.workspaceId}/projects/${world.a.projectId}/live-help`,
		headers: csrfHeaders(world.a.jar, PUBLIC_URL),
		payload: { helperUserId: ivyId, courseId: world.courseId },
	});
}

async function startedId(): Promise<string> {
	const res = await startLiveHelp();
	expect(res.statusCode, res.body).toBe(200);
	// The helper's socket and previews need the student there.
	await apiWorld.db
		.insertInto("workspace_connections")
		.values({ workspace_id: world.a.workspaceId })
		.execute();
	return LiveHelpStatus.parse(res.json()).session?.id ?? "";
}

async function studentStatus(query = "") {
	const res = await apiWorld.app.inject({
		url: `/workspaces/${world.a.workspaceId}/live-help${query}`,
		headers: { cookie: world.a.jar.cookieHeader() },
	});
	expect(res.statusCode, res.body).toBe(200);
	return LiveHelpStatus.parse(res.json());
}

function base(sid: string): string {
	return `/courses/${world.courseId}/live-help/${sid}`;
}

function grantPreview(sid: string) {
	return apiWorld.app.inject({
		method: "POST",
		url: `${base(sid)}/preview-grants`,
		headers: csrfHeaders(world.instructor, PUBLIC_URL),
		payload: { port: PORT, presentation: "embedded" },
	});
}

/** The HTTP status an upgrade was refused with, or 101. */
async function upgradeStatus(path: string): Promise<number> {
	const { port } = apiWorld.app.server.address() as AddressInfo;
	const socket = new WebSocket(`ws://127.0.0.1:${port}${path}`, {
		headers: { cookie: world.instructor.cookieHeader(), origin: ORIGIN },
	});
	return new Promise<number>((resolve) => {
		socket.once("open", () => {
			socket.close();
			resolve(101);
		});
		socket.once("unexpected-response", (_request, response) => {
			resolve(response.statusCode ?? 0);
			socket.terminate();
		});
		socket.once("error", () => resolve(0));
	});
}

dbDescribe("an administrator with a teaching membership", () => {
	test("cannot read a project shared with the course", async () => {
		const shared = await apiWorld.app.inject({
			method: "POST",
			url: `/workspaces/${world.a.workspaceId}/projects/${world.a.projectId}/share`,
			headers: csrfHeaders(world.a.jar, PUBLIC_URL),
			payload: {},
		});
		expect(shared.statusCode, shared.body).toBeLessThan(300);
		const tree = `/courses/${world.courseId}/shares/${world.a.projectId}/tree`;
		expect((await asIvy(tree)).statusCode).toBe(200);
		await promoteIvy();
		expect((await asIvy(tree)).statusCode).toBe(404);
	});

	test("cannot be invited, and is not offered as a helper", async () => {
		await promoteIvy();
		const res = await startLiveHelp();
		expect(res.statusCode).toBe(400);
		const { audience } = await studentStatus("?audience=1");
		expect(audience).toEqual([
			{ courseId: world.courseId, courseTitle: expect.any(String), instructors: [] },
		]);
	});

	test("loses an earlier invitation on every live help route and socket", async () => {
		const sid = await startedId();
		expect((await asIvy(`/courses/${world.courseId}/live-help`)).statusCode).toBe(200);
		await promoteIvy();
		expect((await asIvy(`/courses/${world.courseId}/live-help`)).statusCode).toBe(404);
		expect((await asIvy(base(sid))).statusCode).toBe(404);
		expect((await asIvy(`${base(sid)}/listening`)).statusCode).toBe(404);
		expect((await grantPreview(sid)).statusCode).toBe(404);
		expect(await upgradeStatus(`${base(sid)}/terminals/${world.a.terminalId}/ws`)).toBe(
			404,
		);
		// The student's view ends the session for the same reason.
		expect((await studentStatus()).session).toBeNull();
	});

	test("an open terminal socket closes within two seconds of the promotion", async () => {
		const sid = await startedId();
		const { port } = apiWorld.app.server.address() as AddressInfo;
		const socket = new WebSocket(
			`ws://127.0.0.1:${port}${base(sid)}/terminals/${world.a.terminalId}/ws?cols=100&rows=30`,
			{ headers: { cookie: world.instructor.cookieHeader(), origin: ORIGIN } },
		);
		const closed = new Promise<number>((resolve) => socket.once("close", resolve));
		await new Promise<void>((resolve, reject) => {
			socket.once("open", () => resolve());
			socket.once("unexpected-response", (_r, response) =>
				reject(new Error(`upgrade answered ${response.statusCode}`)),
			);
		});
		await promoteIvy();
		const began = Date.now();
		expect(await closed).toBe(CloseCode.LIVE_HELP_ENDED);
		expect(Date.now() - began).toBeLessThan(2500);
	});

	test("the preview gateway refuses the helper's preview", async () => {
		const key = world.a.agentToken.slice(AGENT_TOKEN.length + 1);
		const seeded = await fetch(
			`http://127.0.0.1:${apiWorld.agent.port}/__test/listening`,
			{
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({
					key,
					services: [{ port: PORT, process: { pid: 7, command: "node" } }],
				}),
			},
		);
		expect(seeded.status).toBe(204);
		const sid = await startedId();
		await expect.poll(async () => (await grantPreview(sid)).statusCode).toBe(201);
		const created = await grantPreview(sid);
		const ticket = new URL(created.json().bootstrapUrl).searchParams.get("t") ?? "";
		const host = `${world.a.label}-${PORT}.${SUFFIX}`;
		const done = await apiWorld.app.inject({
			url: `/__portikus/bootstrap?t=${encodeURIComponent(ticket)}`,
			headers: { "x-forwarded-host": host },
		});
		const token =
			(done.cookies as { name: string; value: string }[]).find(
				(one) => one.name === PREVIEW_COOKIE,
			)?.value ?? "";
		const authorize = () =>
			apiWorld.app.inject({
				url: "/preview/authorize",
				remoteAddress: "127.0.0.1",
				headers: {
					"x-forwarded-host": host,
					"x-forwarded-method": "GET",
					"x-forwarded-uri": "/",
					"x-forwarded-proto": "https",
					cookie: `${PREVIEW_COOKIE}=${token}`,
				},
			});
		expect((await authorize()).statusCode).toBe(200);
		await promoteIvy();
		clearPreviewLookups();
		expect((await authorize()).statusCode).toBe(403);
	});
});
