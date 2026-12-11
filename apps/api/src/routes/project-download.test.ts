import type { AddressInfo } from "node:net";
import Fastify from "fastify";
import { expect, test } from "vitest";
import type { AgentClient } from "../agent-client.js";
import { registerProjectDownloadRoute } from "./project-download.js";

/**
 * A browser that leaves while the request is still being authorised must
 * cancel the size walk at the agent at once: the walk otherwise runs to its
 * own timeout with nobody to answer (SPEC.md §11.2).
 */
test("a size check whose browser left before the walk started is cancelled", async () => {
	const walks: AbortSignal[] = [];
	const agent = {
		forDirectory: () => agent,
		// Like the real fetch: never answers, and rejects once cancelled.
		fetchRaw: (_method: string, _path: string, options: { signal?: AbortSignal }) =>
			new Promise<Response>((_resolve, reject) => {
				const signal = options.signal as AbortSignal;
				walks.push(signal);
				signal.addEventListener("abort", () => reject(new Error("aborted")));
			}),
	} as unknown as AgentClient;

	let entered: () => void = () => {};
	const reached = new Promise<void>((resolve) => {
		entered = resolve;
	});
	let release: () => void = () => {};
	const gate = new Promise<void>((resolve) => {
		release = resolve;
	});
	let authorised: () => void = () => {};
	const done = new Promise<void>((resolve) => {
		authorised = resolve;
	});
	let socketGone: Promise<void> = Promise.resolve();

	const app = Fastify();
	registerProjectDownloadRoute(
		app,
		{} as never,
		async (request) => {
			entered();
			socketGone = new Promise<void>((resolve) =>
				request.raw.socket.once("close", () => resolve()),
			);
			await gate;
			await socketGone;
			return { workspaceId: "w", running: true, agent, errorAgent: null };
		},
		async () => {
			authorised();
			return { slug: "alpha", directory_id: null } as never;
		},
	);
	await app.listen({ port: 0, host: "127.0.0.1" });
	try {
		const { port } = app.server.address() as AddressInfo;
		const controller = new AbortController();
		const pending = fetch(
			`http://127.0.0.1:${port}/workspaces/00000000-0000-4000-8000-000000000001/projects/00000000-0000-4000-8000-000000000000/download?check=1`,
			{ signal: controller.signal },
		);
		pending.catch(() => {});
		await reached;
		controller.abort();
		release();

		await done;
		await new Promise((resolve) => setTimeout(resolve, 100));
		// The walk, if it started, started already cancelled.
		for (const signal of walks) expect(signal.aborted).toBe(true);
		expect(walks).toHaveLength(1);
	} finally {
		app.server.closeAllConnections();
		await app.close();
	}
});
