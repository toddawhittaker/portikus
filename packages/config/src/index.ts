import {
	LogLevel,
	PRESENCE_HEARTBEAT_MS,
	parseProjectTemplates,
} from "@portikus/contracts";
import { z } from "zod";

/** Positive integer coerced from a string environment variable. */
const positiveInt = z.coerce.number().int().positive();

/** Non-negative integer coerced from a string environment variable. */
const nonNegativeInt = z.coerce.number().int().nonnegative();

const DEV_TOKEN = "dev-controller-token-not-for-production";
const DEV_SESSION_SECRET = "dev-session-secret-not-for-production";
const DEV_CLIENT_SECRET = "portikus-dev-secret";
const DEV_SECOND_FACTOR_KEY = "0".repeat(64);

/**
 * Fields shared by all service configurations (STACK.md §5, §9).
 */
const BaseConfig = z.object({
	NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
	PORT: positiveInt.default(3000),
	/** How much this service logs; the admin setting can override it at runtime. */
	LOG_LEVEL: LogLevel.default("info"),
});

/**
 * In production a secret must be set explicitly, be at least 32 characters,
 * and never be a published development default (SPEC.md §24).
 */
function requireProductionSecret<F extends string>(
	field: F,
	devDefault: string,
): (data: { NODE_ENV: string } & Record<F, string>) => boolean {
	return (data) => {
		if (data.NODE_ENV !== "production") return true;
		const value = data[field];
		if (value === devDefault) return false;
		return value.length >= 32;
	};
}

function productionSecretMessage(field: string): string {
	return (
		`${field} must be set in production, be at least 32 characters, ` +
		"and must not be the development default"
	);
}

/**
 * In production browser-facing and issuer URLs must use TLS (SPEC.md §5.3).
 */
function requireProductionHttps<F extends string>(
	field: F,
): (data: { NODE_ENV: string } & Record<F, string>) => boolean {
	return (data) => data.NODE_ENV !== "production" || data[field].startsWith("https://");
}

function productionHttpsMessage(field: string): string {
	return `${field} must use https in production`;
}

/** The development preview suffix; production must set its own. */
const DEV_PREVIEW_SUFFIX = "preview.localhost";

/**
 * A valid, fully lowercase DNS name of at least two labels, each 1-63
 * characters, with no leading or trailing hyphen (BROWSER-HANDLING.md §23).
 */
const DNS_NAME =
	/^(?=.{1,253}$)[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)+$/;

/** Parse a comma-separated port list, rejecting anything that is not a port. */
function parsePorts(value: string): number[] {
	const ports: number[] = [];
	for (const part of value.split(",")) {
		const text = part.trim();
		if (text === "") continue;
		if (!/^[1-9][0-9]{0,4}$/.test(text)) {
			throw new Error(`"${text}" is not a port number`);
		}
		const port = Number(text);
		if (port > 65535) throw new Error(`"${text}" is not a port number`);
		ports.push(port);
	}
	return ports;
}

/**
 * Fields the API and worker read with the same meaning (the controller takes
 * AGENT_PORT). One copy keeps their defaults and checks from drifting.
 */
const SharedWorkspaceFields = {
	/** Longer than the heartbeat, or an open browser drops out between beats. */
	PRESENCE_TTL_SECONDS: positiveInt.gt(PRESENCE_HEARTBEAT_MS / 1000).default(60),
	WORKSPACE_HOME_SIZE_GIB: positiveInt.default(25),
	WORKSPACE_DOCKER_SIZE_GIB: positiveInt.default(20),
	/** Recovery allowance per workspace (SPEC.md §19.1, ADR 0020). */
	WORKSPACE_RECOVERY_SIZE_GIB: positiveInt.default(3),
	/** How long a recovery point is kept before retention may remove it (SPEC.md §15.7). */
	RECOVERY_RETENTION_DAYS: positiveInt.default(14),
	/**
	 * DNS suffix every preview host sits under, as
	 * `<workspace-label>-<port>.<suffix>` (BROWSER-HANDLING.md §8, §23).
	 * The worker hands it to the controller, which writes it into every
	 * workspace. Production must set its own; the default is for development only.
	 */
	PREVIEW_SUFFIX: z.string().min(1).default(DEV_PREVIEW_SUFFIX),
	/** The port every workspace agent listens on. */
	AGENT_PORT: positiveInt.default(7400),
};

/** Workspace state counts as verified while the controller answered the worker this recently (SPEC.md §18.3). */
export const STATE_VERIFIED_WITHIN_MS = 2 * 60 * 1000;

/** How often the worker samples the host for the Health tab. */
export const HEALTH_SAMPLE_SECONDS = 60;

/** A newest health sample older than two intervals means the worker stopped. */
export const WORKER_STALE_AFTER_MS = 2 * HEALTH_SAMPLE_SECONDS * 1000;

/**
 * Where administrator alerts are pushed (STACK.md section 15). The API reads
 * it for the test button and the settings page, the worker to send.
 */
export const DEFAULT_NOTIFY_FILE = "/etc/portikus/notify.json";

const NotifyFields = {
	/** The notification settings file (ADR 0052); a missing file reads as all off. */
	NOTIFY_FILE: z
		.string()
		.regex(/^\/./, "NOTIFY_FILE must be an absolute path")
		.default(DEFAULT_NOTIFY_FILE),
};

/**
 * The egress proxy every request leaving the site goes through (SPEC.md
 * section 24.1, "Outbound requests"; ADR 0027). Production must set it;
 * unset sends directly, for development and tests.
 */
const OutboundFields = {
	OUTBOUND_PROXY_URL: z.string().url().optional(),
};

function requireProductionProxy(config: {
	NODE_ENV: string;
	OUTBOUND_PROXY_URL?: string | undefined;
}): boolean {
	return config.NODE_ENV !== "production" || config.OUTBOUND_PROXY_URL !== undefined;
}

const PRODUCTION_PROXY_REFINE = {
	message:
		"OUTBOUND_PROXY_URL must be set in production: every outbound call goes through the forward proxy",
	path: ["OUTBOUND_PROXY_URL"],
};

function previewSuffixIsDnsName(config: { PREVIEW_SUFFIX: string }): boolean {
	return DNS_NAME.test(config.PREVIEW_SUFFIX);
}

const PREVIEW_SUFFIX_DNS_MESSAGE =
	"PREVIEW_SUFFIX must be a lowercase DNS name of at least two labels, " +
	"with no scheme, port, or trailing dot";

/**
 * Environment contract for the API process (STACK.md §5, §9).
 */
export const ApiConfigSchema = BaseConfig.extend({
	DATABASE_URL: z.string().min(1),
	...SharedWorkspaceFields,
	...NotifyFields,
	...OutboundFields,
	PUBLIC_URL: z.string().url().default("http://127.0.0.1:5173"),
	OIDC_ISSUER_URL: z.string().url().default("http://127.0.0.1:3002"),
	OIDC_CLIENT_ID: z.string().min(1).default("portikus-dev"),
	OIDC_CLIENT_SECRET: z.string().min(1).default(DEV_CLIENT_SECRET),
	OIDC_SCOPES: z.string().min(1).default("openid profile email"),
	/** Empty means no claim carries roles (Dex's Google upstream sends no groups). */
	OIDC_GROUPS_CLAIM: z.string().default("groups"),
	OIDC_STUDENT_GROUP: z.string().min(1).default("portikus-students"),
	OIDC_ADMIN_GROUP: z.string().min(1).default("portikus-administrators"),
	/** The group whose members are instructors (SPEC.md section 5.2). */
	OIDC_INSTRUCTOR_GROUP: z.string().min(1).default("portikus-instructors"),
	/** What a signed-in person gets when no group matches (SPEC.md section 5.1). */
	OIDC_DEFAULT_ROLE: z.enum(["none", "student"]).default("none"),
	/** Dex gRPC API address and mutual TLS files; unset turns the Dex user routes off. */
	DEX_GRPC_ADDR: z.string().min(1).optional(),
	DEX_GRPC_CA: z.string().min(1).optional(),
	DEX_GRPC_CERT: z.string().min(1).optional(),
	DEX_GRPC_KEY: z.string().min(1).optional(),
	/** Dex's own HTTP address on loopback, where the API relays password posts; unset turns the relay off. */
	DEX_HTTP_URL: z.string().url().optional(),
	/** The LTI platforms file (ADR 0025); unset means LTI is off. */
	LTI_PLATFORMS_FILE: z.string().min(1).optional(),
	/** The tool's RSA key, whose public half `/lti/jwks` serves. */
	LTI_TOOL_KEY_FILE: z.string().min(1).optional(),
	SESSION_COOKIE_SECRET: z.string().min(1).default(DEV_SESSION_SECRET),
	/**
	 * Seals TOTP secrets (SPEC.md section 24.13): 32 bytes as hex, from
	 * /etc/portikus/second-factor.key, which backups carry so a restore
	 * can still open them.
	 */
	SECOND_FACTOR_KEY: z
		.string()
		.regex(
			/^[0-9a-f]{64}$/i,
			"SECOND_FACTOR_KEY must be 64 hexadecimal characters (32 bytes)",
		)
		.default(DEV_SECOND_FACTOR_KEY),
	SESSION_TTL_SECONDS: positiveInt.default(43200),
	/** `name=url,name=url` (SPEC.md §7.2); parsed once in the transform below. */
	PROJECT_TEMPLATES: z.string().default(""),
	/** Lowest port a preview may target (BROWSER-HANDLING.md §8, §23). */
	PREVIEW_PORT_MIN: positiveInt.default(1024),
	/** Highest port a preview may target (BROWSER-HANDLING.md §8, §23). */
	PREVIEW_PORT_MAX: positiveInt.default(65535),
	/**
	 * Comma-separated ports a preview may never reach, even when something
	 * is listening: SSH, the Docker API, and PostgreSQL by default. The
	 * workspace agent's own port is always added (BROWSER-HANDLING.md §8).
	 */
	PREVIEW_DENIED_PORTS: z.string().default("22,2375,2376,5432"),
	/** How long a single-use bootstrap ticket lives (BROWSER-HANDLING.md §9.1). */
	PREVIEW_TICKET_TTL_SECONDS: positiveInt.default(30),
	/** How often the API sends release notices (SPEC.md 22.4); the e2e run shortens it. */
	RELEASE_NOTICE_SECONDS: positiveInt.default(3600),
	/** Sign-in starts per address per minute: 150 lets a lab of 30 behind one address sign in, at five starts each. */
	SIGNIN_START_LIMIT_PER_MINUTE: positiveInt.default(150),
	/**
	 * Requests per address per minute on routes that need no session (SPEC.md
	 * 24.13). One sign-in makes about five, so 600 covers a class of 100.
	 */
	ANONYMOUS_REQUEST_LIMIT_PER_MINUTE: positiveInt.default(600),
	/** Dex password posts per address per ten minutes; ten times this overall. */
	PASSWORD_ATTEMPT_LIMIT_PER_10_MINUTES: positiveInt.default(30),
	/** The journal reader behind the Logs tab (docs/adr/0036); e2e points it at a fake. */
	JOURNALCTL_PATH: z.string().min(1).default("/usr/bin/journalctl"),
	/** Where the API drops workspace image job requests (ADR 0030); unset turns the Workspace image section off. */
	IMAGE_JOBS_DIR: z
		.string()
		.regex(/^\/./, "IMAGE_JOBS_DIR must be an absolute path")
		.optional(),
	/** Where the API drops certificate job requests (SPEC.md 20.1); the status directory sits beside it. Unset turns the certificate routes off. */
	CERTIFICATE_JOBS_DIR: z
		.string()
		.regex(/^\/./, "CERTIFICATE_JOBS_DIR must be an absolute path")
		.optional(),
	/** Where the API drops notification settings requests for the root alerts job (ADR 0052); unset turns the settings routes off. */
	ALERTS_JOBS_DIR: z
		.string()
		.regex(/^\/./, "ALERTS_JOBS_DIR must be an absolute path")
		.optional(),
	/** Where the API drops root site job requests and reads their status (ADR 0059); unset turns the site routes off. */
	SITE_JOBS_DIR: z
		.string()
		.regex(/^\/./, "SITE_JOBS_DIR must be an absolute path")
		.optional(),
	/** The secret-free view of the install settings that setup writes (ADR 0059); a missing file reads as not set up. */
	SITE_VIEW_FILE: z
		.string()
		.regex(/^\/./, "SITE_VIEW_FILE must be an absolute path")
		.default("/etc/portikus/site-view.json"),
	/** The page-owned list of hosts the API may reach through the egress proxy (ADR 0059). */
	PROXY_HOSTS_FILE: z
		.string()
		.regex(/^\/./, "PROXY_HOSTS_FILE must be an absolute path")
		.default("/etc/portikus/proxy-hosts.json"),
	/** The operator's allowed hosts, written by Ansible in the PROXY_HOSTS_FILE shape and shown read-only (ADR 0059). */
	OPERATOR_PROXY_HOSTS_FILE: z
		.string()
		.regex(/^\/./, "OPERATOR_PROXY_HOSTS_FILE must be an absolute path")
		.default("/etc/portikus/operator-proxy-hosts.json"),
	/** The page-owned LMS platforms, read beside LTI_PLATFORMS_FILE (ADR 0059). */
	LTI_ADMIN_PLATFORMS_FILE: z
		.string()
		.regex(/^\/./, "LTI_ADMIN_PLATFORMS_FILE must be an absolute path")
		.default("/etc/portikus/lti-platforms-admin.json"),
	/** Where the API drops Docker cache helper requests and reads its status; unset turns the Docker admin routes off. */
	REGISTRY_JOBS_DIR: z
		.string()
		.regex(/^\/./, "REGISTRY_JOBS_DIR must be an absolute path")
		.optional(),
	/** The root backup key helper's socket on an apt-installed server (ADR 0044); unset turns the key routes off. */
	BACKUP_KEY_SOCKET: z
		.string()
		.regex(/^\/./, "BACKUP_KEY_SOCKET must be an absolute path")
		.optional(),
	/** The root-shell helper's socket (ADR 0051); empty or unset turns root shells off. */
	ROOT_SHELL_SOCKET: z
		.union([
			z.literal(""),
			z.string().regex(/^\/./, "ROOT_SHELL_SOCKET must be an absolute path"),
		])
		.default(""),
	/** Workspace start, stop and restart requests per user per minute (ADR 0034). */
	WORKSPACE_LIFECYCLE_LIMIT_PER_MINUTE: positiveInt.default(20),
	/** File and project writes per user per minute (ADR 0034). */
	FILE_WRITE_LIMIT_PER_MINUTE: positiveInt.default(600),
	/** Development only: account email is appended here as JSON instead of sent, for the e2e run. */
	MAIL_CAPTURE_FILE: z
		.string()
		.regex(/^\/./, "MAIL_CAPTURE_FILE must be an absolute path")
		.optional(),
	/** Development only: model requests go here instead of the saved base address, without the proxy, for the e2e run. */
	AI_TEST_BASE_URL: z.string().url().optional(),
})
	.refine(
		(config) =>
			config.NODE_ENV !== "production" || config.MAIL_CAPTURE_FILE === undefined,
		{
			message: "MAIL_CAPTURE_FILE must not be set in production",
			path: ["MAIL_CAPTURE_FILE"],
		},
	)
	.refine(
		(config) =>
			config.NODE_ENV !== "production" || config.AI_TEST_BASE_URL === undefined,
		{
			message: "AI_TEST_BASE_URL must not be set in production",
			path: ["AI_TEST_BASE_URL"],
		},
	)
	.refine(requireProductionProxy, PRODUCTION_PROXY_REFINE)
	.refine(requireProductionHttps("PUBLIC_URL"), {
		message: productionHttpsMessage("PUBLIC_URL"),
		path: ["PUBLIC_URL"],
	})
	.refine(requireProductionHttps("OIDC_ISSUER_URL"), {
		message: productionHttpsMessage("OIDC_ISSUER_URL"),
		path: ["OIDC_ISSUER_URL"],
	})
	.refine(
		(config) => {
			const set = [
				config.DEX_GRPC_ADDR,
				config.DEX_GRPC_CA,
				config.DEX_GRPC_CERT,
				config.DEX_GRPC_KEY,
			].filter((value) => value !== undefined).length;
			return set === 0 || set === 4;
		},
		{
			message:
				"DEX_GRPC_ADDR, DEX_GRPC_CA, DEX_GRPC_CERT and DEX_GRPC_KEY are set together",
			path: ["DEX_GRPC_ADDR"],
		},
	)
	.refine(requireProductionSecret("OIDC_CLIENT_SECRET", DEV_CLIENT_SECRET), {
		message: productionSecretMessage("OIDC_CLIENT_SECRET"),
		path: ["OIDC_CLIENT_SECRET"],
	})
	.refine(requireProductionSecret("SESSION_COOKIE_SECRET", DEV_SESSION_SECRET), {
		message: productionSecretMessage("SESSION_COOKIE_SECRET"),
		path: ["SESSION_COOKIE_SECRET"],
	})
	.refine(
		(config) =>
			config.NODE_ENV !== "production" ||
			config.SECOND_FACTOR_KEY !== DEV_SECOND_FACTOR_KEY,
		{
			message: "SECOND_FACTOR_KEY must be set in production",
			path: ["SECOND_FACTOR_KEY"],
		},
	)
	.refine(
		(config) =>
			config.NODE_ENV !== "production" || config.PREVIEW_SUFFIX !== DEV_PREVIEW_SUFFIX,
		{
			message: "PREVIEW_SUFFIX must be set in production",
			path: ["PREVIEW_SUFFIX"],
		},
	)
	.refine(previewSuffixIsDnsName, {
		message: PREVIEW_SUFFIX_DNS_MESSAGE,
		path: ["PREVIEW_SUFFIX"],
	})
	// A preview must never share the application's host, and wildcard
	// routing under the suffix must never cover it (BROWSER-HANDLING.md §23).
	.refine(
		(config) => {
			let appHost: string;
			try {
				appHost = new URL(config.PUBLIC_URL).hostname.toLowerCase();
			} catch {
				return true;
			}
			const suffix = config.PREVIEW_SUFFIX.toLowerCase();
			return appHost !== suffix && !appHost.endsWith(`.${suffix}`);
		},
		{
			message:
				"PREVIEW_SUFFIX must not equal or contain the PUBLIC_URL host: " +
				"previews must be a separate browser origin",
			path: ["PREVIEW_SUFFIX"],
		},
	)
	.refine((config) => config.PREVIEW_PORT_MIN <= config.PREVIEW_PORT_MAX, {
		message: "PREVIEW_PORT_MIN must not be greater than PREVIEW_PORT_MAX",
		path: ["PREVIEW_PORT_MIN"],
	})
	.refine((config) => config.PREVIEW_PORT_MAX <= 65535, {
		message: "PREVIEW_PORT_MAX must not be greater than 65535",
		path: ["PREVIEW_PORT_MAX"],
	})
	// A typo must stop the API at startup, not when a student opens the
	// create dialog, so the list is parsed here and reported like any other
	// bad environment variable.
	.transform((config, ctx) => {
		let projectTemplates: ReturnType<typeof parseProjectTemplates>;
		try {
			projectTemplates = parseProjectTemplates(config.PROJECT_TEMPLATES);
		} catch (error) {
			ctx.addIssue({
				code: "custom",
				path: ["PROJECT_TEMPLATES"],
				message: error instanceof Error ? error.message : String(error),
			});
			return z.NEVER;
		}

		let denied: number[];
		try {
			denied = parsePorts(config.PREVIEW_DENIED_PORTS);
		} catch (error) {
			ctx.addIssue({
				code: "custom",
				path: ["PREVIEW_DENIED_PORTS"],
				message: error instanceof Error ? error.message : String(error),
			});
			return z.NEVER;
		}

		return {
			...config,
			projectTemplates,
			// The agent port is never a student's to reach, whatever the list says.
			previewDeniedPorts: [...new Set([...denied, config.AGENT_PORT])].sort(
				(a, b) => a - b,
			),
		};
	});
export type ApiConfig = z.infer<typeof ApiConfigSchema>;

/**
 * Environment contract for the worker process (STACK.md §5, §9).
 */
export const WorkerConfigSchema = BaseConfig.extend({
	DATABASE_URL: z.string().min(1),
	CONTROLLER_URL: z.string().url().default("http://127.0.0.1:3001"),
	CONTROLLER_TOKEN: z.string().default(DEV_TOKEN),
	...SharedWorkspaceFields,
	...NotifyFields,
	...OutboundFields,
	/**
	 * Seeds the `settings` row on the worker's first start. After that the
	 * admin page owns the value and this variable is ignored (SPEC.md §6.4).
	 * Zero means a disconnected workspace keeps running indefinitely.
	 */
	SHUTDOWN_GRACE_SECONDS: nonNegativeInt.default(600),
	SWEEP_INTERVAL_SECONDS: positiveInt.default(1),
	START_TIMEOUT_SECONDS: positiveInt.default(60),
	STOP_TIMEOUT_SECONDS: positiveInt.default(30),
	// Half the verified window, so a slow list() call cannot let state flap to unconfirmed.
	STATUS_REFRESH_SECONDS: positiveInt.max(STATE_VERIFIED_WITHIN_MS / 2000).default(15),
	/** A project is due a periodic point after this long (SPEC.md §15.6). */
	RECOVERY_INTERVAL_SECONDS: positiveInt.default(900),
	/** How often the recovery loop looks for due projects (ADR 0020). */
	RECOVERY_SWEEP_SECONDS: positiveInt.default(60),
	/** The registry notification webhook, on 127.0.0.1 only. */
	REGISTRY_EVENTS_PORT: positiveInt.default(8792),
	/**
	 * The site's address, for the link in the retention warning email
	 * (SPEC.md section 25.10). Unset, no warning goes out, so no student's
	 * data is deleted.
	 */
	PUBLIC_URL: z.string().url().optional(),
})
	.refine(
		requireProductionSecret("CONTROLLER_TOKEN", DEV_TOKEN),
		productionSecretMessage("CONTROLLER_TOKEN"),
	)
	.refine(requireProductionProxy, PRODUCTION_PROXY_REFINE)
	.refine(previewSuffixIsDnsName, {
		message: PREVIEW_SUFFIX_DNS_MESSAGE,
		path: ["PREVIEW_SUFFIX"],
	});
export type WorkerConfig = z.infer<typeof WorkerConfigSchema>;

/** The workspace bridge the infra creates; its ACL is named `<bridge>-acl`. */
export const DEFAULT_INCUS_NETWORK = "portikus-ws";

/** site.yml's `workspace_disk_io_limit`, for a controller run without Ansible. */
export const DEFAULT_WORKSPACE_DISK_IO_LIMIT = "50MB";

/**
 * Environment contract for the workspace controller process
 * (STACK.md §5, §9).
 */
export const ControllerConfigSchema = BaseConfig.extend({
	PORT: positiveInt.default(3001),
	CONTROLLER_TOKEN: z.string().default(DEV_TOKEN),
	INCUS_SOCKET: z.string().min(1).default("/var/lib/incus/unix.socket"),
	INCUS_PROJECT: z.string().min(1).default("portikus"),
	INCUS_POOL: z.string().min(1).default("workspace-data"),
	INCUS_PROFILE: z.string().min(1).default("workspace"),
	INCUS_NETWORK: z.string().min(1).default(DEFAULT_INCUS_NETWORK),
	INCUS_IMAGE_ALIAS: z.string().min(1).default("portikus"),
	AGENT_PORT: SharedWorkspaceFields.AGENT_PORT,
	// Incus's form for a disk limit: bytes per second, or IOPS (SPEC.md 25.2).
	WORKSPACE_DISK_IO_LIMIT: z
		.string()
		.regex(/^[1-9][0-9]*(kB|MB|GB|KiB|MiB|GiB|iops)$/)
		.default(DEFAULT_WORKSPACE_DISK_IO_LIMIT),
}).refine(
	requireProductionSecret("CONTROLLER_TOKEN", DEV_TOKEN),
	productionSecretMessage("CONTROLLER_TOKEN"),
);
export type ControllerConfig = z.infer<typeof ControllerConfigSchema>;

/**
 * Environment contract for the workspace agent, which runs inside the
 * student container (STACK.md §10; SPEC.md §23.5).
 */
export const AgentConfigSchema = BaseConfig.extend({
	PORT: positiveInt.default(7400),
	TOKEN_PATH: z.string().min(1).default("/etc/portikus/agent.token"),
	HOME_DIR: z.string().min(1).default("/home/student"),
	/** Mount point of the recovery volume (ADR 0020). */
	RECOVERY_ROOT: z.string().min(1).default("/var/lib/portikus/recovery"),
	/** The private tmux socket, /tmp/tmux-<uid>/portikus (SPEC.md §9.7). */
	TMUX_SOCKET_NAME: z.string().min(1).default("portikus"),
	/**
	 * True when the terminals unit runs the tmux server and the agent must
	 * never start one; the workspace image sets it (SPEC.md §9.7).
	 */
	TMUX_EXTERNAL_SERVER: z
		.enum(["true", "false"])
		.default("false")
		.transform((value) => value === "true"),
});
export type AgentConfig = z.infer<typeof AgentConfigSchema>;

/** Thrown when the environment does not satisfy the config schema. */
export class ConfigError extends Error {
	readonly issues: readonly string[];

	constructor(issues: readonly string[]) {
		super(
			`Invalid configuration:\n${issues.map((issue) => `  - ${issue}`).join("\n")}`,
		);
		this.name = "ConfigError";
		this.issues = issues;
	}
}

/**
 * Parse `env` (by default `process.env`) against `schema`. Throws a
 * {@link ConfigError} naming every variable that is missing or wrong.
 */
export function loadConfig<T extends z.ZodType>(
	schema: T,
	env: NodeJS.ProcessEnv = process.env,
): z.infer<T> {
	const result = schema.safeParse(env);
	if (result.success) {
		return result.data;
	}

	const issues = (result.error as z.ZodError).issues.map((issue) => {
		const name = issue.path.join(".") || "(root)";
		const missing =
			issue.code === "invalid_type" &&
			env[name as keyof NodeJS.ProcessEnv] === undefined
				? "is missing"
				: issue.message;
		return `${name} ${missing}`;
	});

	throw new ConfigError(issues);
}
