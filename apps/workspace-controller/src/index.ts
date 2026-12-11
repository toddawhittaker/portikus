import { stat } from "node:fs/promises";
import { ControllerConfigSchema, loadConfig } from "@portikus/config";
import { createLogger, errorMessage } from "@portikus/observability";
import { AGENT_ENTRY_PATH, restartOutdatedAgents } from "./agent-restart.js";
import { IncusClient } from "./incus.js";
import { IncusWorkspaceProvider } from "./provider.js";
import { IncusSeedBuilder } from "./seed-builder.js";
import { buildServer } from "./server.js";

const config = loadConfig(ControllerConfigSchema);
const logger = createLogger({
	service: "workspace-controller",
	level: config.LOG_LEVEL,
	pretty: config.NODE_ENV === "development",
});
const client = new IncusClient({
	socketPath: config.INCUS_SOCKET,
	project: config.INCUS_PROJECT,
});
const provider = new IncusWorkspaceProvider({
	client,
	pool: config.INCUS_POOL,
	profile: config.INCUS_PROFILE,
	network: config.INCUS_NETWORK,
	imageAlias: config.INCUS_IMAGE_ALIAS,
	agentPort: config.AGENT_PORT,
	diskIoLimit: config.WORKSPACE_DISK_IO_LIMIT,
	logger,
});
const seedHost = new IncusSeedBuilder({
	client,
	pool: config.INCUS_POOL,
	profile: config.INCUS_PROFILE,
	imageAlias: config.INCUS_IMAGE_ALIAS,
	logger,
	stopInstance: (name, timeoutSeconds) => provider.stop(name, { timeoutSeconds }),
});

const app = buildServer({
	provider,
	seedHost,
	token: config.CONTROLLER_TOKEN,
	logger,
});

app.listen({ host: "127.0.0.1", port: config.PORT }, (err, address) => {
	if (err) {
		logger.error({ error: err.message }, "workspace-controller failed to listen");
		process.exit(1);
	}
	logger.info({ address }, "workspace-controller listening");
	// Running workspaces pick up an upgraded agent without blocking anything else.
	void restartAgentsAfterUpgrade();
	void discardForgottenSeedBuild();
});

/** A seed build the last controller process was running is gone with it. */
async function discardForgottenSeedBuild(): Promise<void> {
	try {
		await seedHost.discardSeedBuild();
	} catch (err) {
		logger.warn({ err: errorMessage(err) }, "could not remove a leftover seed builder");
	}
}

async function restartAgentsAfterUpgrade(): Promise<void> {
	try {
		const { ctime } = await stat(AGENT_ENTRY_PATH);
		await restartOutdatedAgents({ restarter: provider, agentChangedAt: ctime, logger });
	} catch (err) {
		logger.warn(
			{ err: errorMessage(err) },
			"could not check running workspaces for an outdated agent",
		);
	}
}
