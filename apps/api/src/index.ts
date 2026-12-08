import { createOidcClient, loadDexApi } from "@portikus/auth";
import { ApiConfigSchema, loadConfig } from "@portikus/config";
import { createDb } from "@portikus/db";
import { createLogger } from "@portikus/observability";
import { startLogAlerts } from "./alerts/log-alerts.js";
import { toAuthOptions } from "./auth-options.js";
import { startCertificateNotices } from "./certificate/notices.js";
import { startDailyRosterTimer } from "./courses/daily-roster.js";
import { startDigestTimer } from "./digest/send.js";
import { startDefaultSeed } from "./docker/default-seed.js";
import { startAgentsAutoUpdate } from "./image/agents-auto-update.js";
import { imagesDirOf, startReleaseNotices } from "./image/release-notices.js";
import { startLogLevelSync } from "./log-level.js";
import { JournalReader } from "./logs/journal.js";
import { loadLtiDeps } from "./lti/deps.js";
import { startWeeklyPriceTimer } from "./pricing/weekly.js";
import { copyRestoreMarker } from "./restore-notice.js";
import { buildServer } from "./server.js";
import { closeOnSigterm } from "./shutdown.js";
import { startTriageTimer } from "./triage/run.js";
import { journalErrorLines } from "./triage/snapshot.js";
import { warnProviderKeysInEnv } from "./workspaces/launcher-env.js";

const config = loadConfig(ApiConfigSchema);
const logger = createLogger({
	service: "api",
	level: config.LOG_LEVEL,
	pretty: config.NODE_ENV === "development",
});
warnProviderKeysInEnv(config.NODE_ENV, (message) => logger.warn(message));
const db = createDb(config.DATABASE_URL, undefined, (error) =>
	logger.warn({ err: error }, "database connection lost"),
);
// Migrations ran in ExecStartPre; a failure here only delays the notice to the next start.
await copyRestoreMarker(db, logger).catch((error: unknown) =>
	logger.warn({ err: error }, "restore notice marker not copied"),
);
const oidc = createOidcClient(toAuthOptions(config));
const lti = await loadLtiDeps(config, (message) =>
	logger.warn({ message }, "page-registered LMS platforms skipped"),
);
if (lti) logger.info({ platforms: lti.platforms.length }, "lti enabled");
const dex = await loadDexApi(config);
if (dex) logger.info("dex user management enabled");
const app = buildServer({
	db,
	config,
	logger,
	oidc,
	...(lti ? { lti } : {}),
	...(dex ? { dex } : {}),
});

// Hooks must be added before listen; the first sweep runs after one
// interval, so starting the sync here costs nothing at startup.
const levelSync = startLogLevelSync({
	db,
	logger,
	envLevel: config.LOG_LEVEL,
	agentPort: config.AGENT_PORT,
});
const stopReleaseNotices = config.IMAGE_JOBS_DIR
	? startReleaseNotices({
			db,
			logger,
			imagesDir: imagesDirOf(config.IMAGE_JOBS_DIR),
			intervalSeconds: config.RELEASE_NOTICE_SECONDS,
		})
	: () => {};
const stopAgentsAutoUpdate = config.IMAGE_JOBS_DIR
	? startAgentsAutoUpdate({
			db,
			logger,
			jobsDir: config.IMAGE_JOBS_DIR,
			imagesDir: imagesDirOf(config.IMAGE_JOBS_DIR),
		})
	: () => {};
// The API, not the worker, because only the API is given the image store and registry paths.
const stopDefaultSeed =
	config.IMAGE_JOBS_DIR && config.REGISTRY_JOBS_DIR
		? startDefaultSeed({ db, logger, imagesDir: imagesDirOf(config.IMAGE_JOBS_DIR) })
		: () => {};
const stopCertificateNotices = config.CERTIFICATE_JOBS_DIR
	? startCertificateNotices({
			db,
			logger,
			jobsDir: config.CERTIFICATE_JOBS_DIR,
			intervalSeconds: config.RELEASE_NOTICE_SECONDS,
		})
	: () => {};
const stopWeeklyPrices = startWeeklyPriceTimer({ db, config }, logger);
const stopDigest = startDigestTimer(db, logger);
// The API, not the worker, because only the API can read the LTI tool key (ADR 0058).
const stopDailyRoster = lti
	? startDailyRosterTimer({
			db,
			lti,
			proxyUrl: config.OUTBOUND_PROXY_URL ?? null,
			log: logger,
		})
	: () => {};
const stopTriage = startTriageTimer(
	{
		db,
		config,
		readErrorLines: journalErrorLines(
			new JournalReader({ path: config.JOURNALCTL_PATH }),
		),
	},
	logger,
);
const stopLogAlerts = startLogAlerts({
	db,
	logger,
	reader: new JournalReader({ path: config.JOURNALCTL_PATH }),
});
app.addHook("onClose", async () => {
	await stopLogAlerts();
	levelSync.stop();
	stopReleaseNotices();
	stopAgentsAutoUpdate();
	stopDefaultSeed();
	stopCertificateNotices();
	stopWeeklyPrices();
	stopDigest();
	stopDailyRoster();
	stopTriage();
	dex?.close();
});
closeOnSigterm(app);

await app.listen({ port: config.PORT, host: "127.0.0.1" });
logger.info({ port: config.PORT }, "api listening");
