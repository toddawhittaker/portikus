import type { FastifyInstance } from "fastify";
import type { FakeAgentState } from "./state.js";

/**
 * What a terminal typed `sudo apt install -y names…` does to the note: dpkg
 * then shows those names installed, so they leave both lists.
 */
export function installFromInput(s: FakeAgentState, key: string, input: string): void {
	const names = /^sudo apt install -y ([a-z0-9+. -]+)\r$/.exec(input)?.[1]?.split(" ");
	const note = s.reinstallNotes.get(key);
	if (!names || !note) return;
	note.packages = note.packages.filter((name) => !names.includes(name));
	note.missing = note.missing.filter((name) => !names.includes(name));
}

/** The reinstall note, like the agent's packages-route.ts (ADR 0042). */
export function registerPackageRoutes(app: FastifyInstance, s: FakeAgentState): void {
	const { reinstallNotes, keyOf } = s;
	// A failure a test scripts for one key, answered by both routes.
	const failures = new Map<string, { code: string; message: string }>();
	app.get("/packages/reinstall-note", async (request, reply) => {
		const failure = failures.get(keyOf(request));
		if (failure) return reply.status(500).send({ error: failure });
		return reinstallNotes.get(keyOf(request)) ?? { packages: [], missing: [] };
	});
	app.post("/packages/reinstall-note/dismiss", async (request, reply) => {
		const failure = failures.get(keyOf(request));
		if (failure) return reply.status(500).send({ error: failure });
		// A dismissal moves the header only; the list itself stays (SPEC.md §22.3).
		const note = reinstallNotes.get(keyOf(request));
		if (note) note.packages = [];
		return reply.status(204).send();
	});
	app.post("/__test/reinstall-note", async (request, reply) => {
		const body = (request.body ?? {}) as {
			key?: string;
			packages: string[];
			/** What the dialog lists; the notice's packages unless a test says otherwise. */
			missing?: string[];
			fail?: { code: string; message: string };
		};
		reinstallNotes.set(body.key ?? "", {
			packages: body.packages,
			missing: body.missing ?? body.packages,
		});
		if (body.fail) failures.set(body.key ?? "", body.fail);
		else failures.delete(body.key ?? "");
		return reply.status(204).send();
	});
	app.get("/__test/reinstall-note", async (request) => {
		const key = (request.query as { key?: string }).key ?? "";
		return reinstallNotes.get(key) ?? { packages: [], missing: [] };
	});
}
