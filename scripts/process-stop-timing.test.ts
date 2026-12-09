/**
 * An administrator's stop, from the worker's real controller client through
 * the controller's real signal route (ADR 0087; SPEC.md 20.1, 24.11): a stop
 * whose host-observed end comes only after the controller's own deadline is
 * still answered by the controller, not abandoned by the worker, so the
 * outcome arrives and is written to the request row. This file is the one
 * place that joins the two apps, so it lives under scripts/.
 */
import {
	type InstanceSignalRequest,
	type InstanceSignalResponse,
	PROCESS_SIGNAL_BUDGET_MS,
} from "@portikus/contracts";
import {
	createTestDb,
	hasTestDb,
	insertTestUser,
	type TestDb,
} from "@portikus/db/testing";
import { collectingLogger } from "@portikus/observability/testing";
import { afterAll, afterEach, beforeAll, beforeEach, expect, test, vi } from "vitest";
import { HttpControllerClient } from "../apps/worker/src/controller-client.js";
import { serveProcessStops } from "../apps/worker/src/process-stops.js";
import { FakeWorkspaceProvider } from "../apps/workspace-controller/src/fake-provider.js";
import { buildServer } from "../apps/workspace-controller/src/server.js";

const TOKEN = "timing-test-token";
const skip = !hasTestDb();

/**
 * The host sees the process end only after the controller's budget has run
 * out, as for a slow SIGTERM: the provider answers what the host shows when
 * the controller abandons the wait (`signalInstanceProcess` does the same).
 */
class SlowStopProvider extends FakeWorkspaceProvider {
	entered: Promise<void>;
	private enter: () => void = () => {};
	constructor() {
		super();
		this.entered = new Promise((resolve) => {
			this.enter = resolve;
		});
	}
	override async signalProcess(
		_name: string,
		_pid: number,
		_req: InstanceSignalRequest,
		signal?: AbortSignal,
	): Promise<InstanceSignalResponse> {
		this.enter();
		await new Promise<void>((resolve) =>
			signal?.addEventListener("abort", () => resolve(), { once: true }),
		);
		return { outcome: "exited" };
	}
}

let tdb: TestDb;
let provider: SlowStopProvider;
let app: ReturnType<typeof buildServer>;

beforeAll(async () => {
	if (skip) return;
	tdb = await createTestDb();
});

afterAll(async () => {
	if (skip) return;
	await tdb.close();
});

beforeEach(async () => {
	if (skip) return;
	await tdb.truncate();
	provider = new SlowStopProvider();
	app = buildServer({ provider, seedHost: provider, token: TOKEN });
});

afterEach(async () => {
	vi.useRealTimers();
	await app?.close();
});

test.skipIf(skip)(
	"a stop the host sees end only after the controller's budget is answered and recorded",
	async () => {
		const base = await app.listen({ port: 0, host: "127.0.0.1" });
		const instance = "ws-timing0123456789abcdef";
		const ws = await tdb.db
			.insertInto("workspaces")
			.values({
				label: "timing",
				owner_user_id: await insertTestUser(tdb.db),
				incus_instance_name: instance,
				agent_address: "10.0.0.9",
				agent_token: "tok",
				state: "running",
			})
			.returning("id")
			.executeTakeFirstOrThrow();
		const { id } = await tdb.db
			.insertInto("workspace_process_stops")
			.values({
				workspace_id: ws.id,
				pid: 4242,
				start_ticks: 90_000,
				signal: "SIGTERM",
			})
			.returning("id")
			.executeTakeFirstOrThrow();

		// Only timers move by hand: the sockets and the database stay real.
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		const { logger } = collectingLogger("debug");
		const served = serveProcessStops(
			tdb.db,
			new HttpControllerClient(base, TOKEN),
			logger,
		);
		await provider.entered;
		// The controller's deadline passes, with the worker still waiting.
		await vi.advanceTimersByTimeAsync(PROCESS_SIGNAL_BUDGET_MS);
		expect(await served).toBe(1);

		const row = await tdb.db
			.selectFrom("workspace_process_stops")
			.select(["outcome", "done_at"])
			.where("id", "=", id)
			.executeTakeFirstOrThrow();
		expect(row.outcome).toBe("exited");
		expect(row.done_at).toBeInstanceOf(Date);
	},
);
