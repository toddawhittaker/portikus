import { Writable } from "node:stream";
import { dbDescribe } from "@portikus/db/testing";
import { createLogger } from "@portikus/observability";
import { expect, test } from "vitest";
import {
	buildMatrixWorld,
	buildTestServer,
	MATRIX_MOCK_USERS,
	useApiWorld,
} from "../testing/test-support.js";

/** HEAD on a browser socket route is a clean 4xx, never a 500. */

const AGENT_TOKEN = "socket-head-agent-token";

const apiWorld = useApiWorld({
	agent: AGENT_TOKEN,
	users: MATRIX_MOCK_USERS,
	server: false,
});

dbDescribe("HEAD on a socket route", () => {
	test("answers a 4xx with the error shape and logs no error", async () => {
		const lines: string[] = [];
		const logger = createLogger({
			service: "api",
			level: "debug",
			destination: new Writable({
				write(chunk, _encoding, callback) {
					lines.push(String(chunk));
					callback();
				},
			}),
		});
		const app = buildTestServer(
			apiWorld.db,
			apiWorld.mock.issuer,
			{ AGENT_PORT: apiWorld.agent.port },
			logger,
		);
		await app.ready();
		try {
			const world = await buildMatrixWorld(app, apiWorld.db, AGENT_TOKEN);
			const { workspaceId: id, projectId: pid, terminalId: tid } = world.a;
			const urls = [
				`/workspaces/${id}/ws`,
				`/workspaces/${id}/terminals/${tid}/ws`,
				`/workspaces/${id}/projects/${pid}/events`,
				`/workspaces/${id}/projects/${pid}/checks/lint/runs/current`,
			];
			const callers = [
				{ name: "owner", headers: { cookie: world.a.jar.cookieHeader() }, status: 404 },
				{ name: "signed out", headers: {}, status: 401 },
			];
			for (const url of urls) {
				for (const caller of callers) {
					const why = `HEAD ${url} for ${caller.name}`;
					const head = await app.inject({
						method: "HEAD",
						url,
						headers: caller.headers,
					});
					expect(head.statusCode, why).toBe(caller.status);
					// A real HEAD answer drops the body on the wire; inject keeps it.
					const body = head.json() as { code?: unknown; message?: unknown };
					expect(typeof body.code, why).toBe("string");
					expect(typeof body.message, why).toBe("string");
				}
			}
			const errors = lines
				.map((line) => JSON.parse(line))
				.filter((l) => l.level === "error");
			expect(errors).toEqual([]);
		} finally {
			await app.close();
		}
	});
});
