import type { FastifyInstance } from "fastify";
import type { FakeAgentState } from "./state.js";

/** The reinstall note, like the agent's packages-route.ts (ADR 0042). */
export function registerPackageRoutes(app: FastifyInstance, s: FakeAgentState): void {
	const { reinstallNotes, keyOf } = s;
	// A failure a test scripts for one key, answered by both routes.
	const failures = new Map<string, { code: string; message: string }>();
	app.get("/packages/reinstall-note", async (request, reply) => {
		const failure = failures.get(keyOf(request));
		if (failure) return reply.status(500).send({ error: failure });
		return { packages: reinstallNotes.get(keyOf(request)) ?? [] };
	});
	app.post("/packages/reinstall-note/dismiss", async (request, reply) => {
		const failure = failures.get(keyOf(request));
		if (failure) return reply.status(500).send({ error: failure });
		reinstallNotes.delete(keyOf(request));
		return reply.status(204).send();
	});
	app.post("/__test/reinstall-note", async (request, reply) => {
		const body = (request.body ?? {}) as {
			key?: string;
			packages: string[];
			fail?: { code: string; message: string };
		};
		reinstallNotes.set(body.key ?? "", body.packages);
		if (body.fail) failures.set(body.key ?? "", body.fail);
		else failures.delete(body.key ?? "");
		return reply.status(204).send();
	});
	app.get("/__test/reinstall-note", async (request) => {
		const key = (request.query as { key?: string }).key ?? "";
		return { packages: reinstallNotes.get(key) ?? [] };
	});
}
