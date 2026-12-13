import { PRESENCE_HEARTBEAT_MS } from "@portikus/contracts";
import { expect, test } from "vitest";
import {
	AgentConfigSchema,
	ApiConfigSchema,
	ConfigError,
	ControllerConfigSchema,
	HEALTH_SAMPLE_SECONDS,
	loadConfig,
	STATE_VERIFIED_WITHIN_MS,
	WORKER_STALE_AFTER_MS,
	WorkerConfigSchema,
} from "./index.js";

// --- loadConfig error reporting (using the API schema) ---

test("applies defaults and coerces PORT", () => {
	const config = loadConfig(ApiConfigSchema, {
		DATABASE_URL: "postgres://localhost/portikus",
		PORT: "8080",
	});
	expect(config.NODE_ENV).toBe("development");
	expect(config.PORT).toBe(8080);
	expect(config.DATABASE_URL).toBe("postgres://localhost/portikus");
});

test("LOG_LEVEL defaults to info on every service", () => {
	expect(
		loadConfig(ApiConfigSchema, { DATABASE_URL: "postgres://localhost/portikus" })
			.LOG_LEVEL,
	).toBe("info");
	expect(loadConfig(AgentConfigSchema, {}).LOG_LEVEL).toBe("info");
});

test("an unknown LOG_LEVEL is a config error naming the variable", () => {
	try {
		loadConfig(ApiConfigSchema, {
			DATABASE_URL: "postgres://localhost/portikus",
			LOG_LEVEL: "verbose",
		});
		expect.unreachable("loadConfig should have thrown");
	} catch (error) {
		expect(error).toBeInstanceOf(ConfigError);
		expect((error as ConfigError).issues[0]).toContain("LOG_LEVEL");
	}
});

test("PROJECT_TEMPLATES defaults to no templates", () => {
	const config = loadConfig(ApiConfigSchema, {
		DATABASE_URL: "postgres://localhost/portikus",
	});
	expect(config.projectTemplates).toEqual([]);
});

test("PROJECT_TEMPLATES is parsed into a list", () => {
	const config = loadConfig(ApiConfigSchema, {
		DATABASE_URL: "postgres://localhost/portikus",
		PROJECT_TEMPLATES:
			"Java=https://git.example/java.git,Py=https://git.example/py.git",
	});
	expect(config.projectTemplates).toEqual([
		{ name: "Java", url: "https://git.example/java.git" },
		{ name: "Py", url: "https://git.example/py.git" },
	]);
});

test("a malformed PROJECT_TEMPLATES entry is a config error", () => {
	try {
		loadConfig(ApiConfigSchema, {
			DATABASE_URL: "postgres://localhost/portikus",
			PROJECT_TEMPLATES: "Local=file:///tmp/x",
		});
		expect.unreachable("loadConfig should have thrown");
	} catch (error) {
		expect(error).toBeInstanceOf(ConfigError);
		expect((error as ConfigError).issues[0]).toContain("PROJECT_TEMPLATES");
	}
});

test("lists every missing variable in the error message", () => {
	try {
		loadConfig(ApiConfigSchema, {});
		expect.unreachable("loadConfig should have thrown");
	} catch (error) {
		expect(error).toBeInstanceOf(ConfigError);
		expect((error as ConfigError).issues).toEqual(["DATABASE_URL is missing"]);
		expect((error as ConfigError).message).toContain("DATABASE_URL is missing");
	}
});

test("reports a value that is present but invalid", () => {
	try {
		loadConfig(ApiConfigSchema, {
			DATABASE_URL: "postgres://localhost/portikus",
			PORT: "-1",
		});
		expect.unreachable("loadConfig should have thrown");
	} catch (error) {
		expect((error as ConfigError).issues[0]).toContain("PORT");
	}
});

test("names every failing variable when more than one is wrong", () => {
	try {
		loadConfig(ApiConfigSchema, { PORT: "not-a-number" });
		expect.unreachable("loadConfig should have thrown");
	} catch (error) {
		const message = (error as ConfigError).message;
		expect(message).toContain("PORT");
		expect(message).toContain("DATABASE_URL");
		expect((error as ConfigError).issues).toHaveLength(2);
	}
});

test("reports an invalid value by name rather than by position", () => {
	try {
		loadConfig(ApiConfigSchema, {
			DATABASE_URL: "postgres://localhost/portikus",
			PORT: "abc",
		});
		expect.unreachable("loadConfig should have thrown");
	} catch (error) {
		const issues = (error as ConfigError).issues;
		expect(issues).toHaveLength(1);
		expect(issues[0]).toMatch(/^PORT /);
		expect(issues[0]).not.toContain("is missing");
	}
});

test("reads only the variables in the schema", () => {
	const config = loadConfig(ApiConfigSchema, {
		DATABASE_URL: "postgres://localhost/portikus",
		SECRET_TOKEN: "do-not-leak",
		HOME: "/home/someone",
	});
	expect(config.DATABASE_URL).toBe("postgres://localhost/portikus");
	expect(config.NODE_ENV).toBe("development");
	expect("SECRET_TOKEN" in config).toBe(false);
});

test("ignores process.env when an explicit environment is passed", () => {
	const previous = process.env.DATABASE_URL;
	process.env.DATABASE_URL = "postgres://localhost/from-process-env";
	try {
		const config = loadConfig(ApiConfigSchema, {
			DATABASE_URL: "postgres://localhost/explicit",
		});
		expect(config.DATABASE_URL).toBe("postgres://localhost/explicit");
	} finally {
		if (previous === undefined) {
			delete process.env.DATABASE_URL;
		} else {
			process.env.DATABASE_URL = previous;
		}
	}
});

// --- per-service config schemas ---

test("ApiConfig applies presence and quota defaults", () => {
	const config = loadConfig(ApiConfigSchema, {
		DATABASE_URL: "postgres://localhost/portikus",
	});
	expect(config.PRESENCE_TTL_SECONDS).toBe(60);
	expect(config.WORKSPACE_HOME_SIZE_GIB).toBe(25);
	expect(config.WORKSPACE_DOCKER_SIZE_GIB).toBe(20);
});

test("PRESENCE_TTL_SECONDS must outlast the presence heartbeat", () => {
	const env = { DATABASE_URL: "postgres://localhost/portikus" };
	const atHeartbeat = String(PRESENCE_HEARTBEAT_MS / 1000);
	for (const schema of [ApiConfigSchema, WorkerConfigSchema]) {
		expect(() =>
			loadConfig(schema, { ...env, PRESENCE_TTL_SECONDS: atHeartbeat }),
		).toThrow(/PRESENCE_TTL_SECONDS/);
		expect(
			loadConfig(schema, {
				...env,
				PRESENCE_TTL_SECONDS: String(PRESENCE_HEARTBEAT_MS / 1000 + 1),
			}).PRESENCE_TTL_SECONDS,
		).toBe(PRESENCE_HEARTBEAT_MS / 1000 + 1);
	}
});

test("WorkerConfig lists missing DATABASE_URL", () => {
	try {
		loadConfig(WorkerConfigSchema, {});
		expect.unreachable("should have thrown");
	} catch (error) {
		expect(error).toBeInstanceOf(ConfigError);
		expect((error as ConfigError).message).toContain("DATABASE_URL is missing");
	}
});

test("WorkerConfig applies all timer defaults", () => {
	const config = loadConfig(WorkerConfigSchema, {
		DATABASE_URL: "postgres://localhost/portikus",
	});
	expect(config.SHUTDOWN_GRACE_SECONDS).toBe(600);
	expect(config.SWEEP_INTERVAL_SECONDS).toBe(1);
	expect(config.START_TIMEOUT_SECONDS).toBe(60);
	expect(config.STOP_TIMEOUT_SECONDS).toBe(30);
	expect(config.STATUS_REFRESH_SECONDS).toBe(15);
	expect(config.PRESENCE_TTL_SECONDS).toBe(60);
});

test("WorkerConfig caps STATUS_REFRESH_SECONDS below the verified window", () => {
	const env = { DATABASE_URL: "postgres://localhost/portikus" };
	expect(
		loadConfig(WorkerConfigSchema, { ...env, STATUS_REFRESH_SECONDS: "60" })
			.STATUS_REFRESH_SECONDS,
	).toBe(60);
	expect(() =>
		loadConfig(WorkerConfigSchema, { ...env, STATUS_REFRESH_SECONDS: "61" }),
	).toThrow(ConfigError);
	expect(STATE_VERIFIED_WITHIN_MS).toBe(120_000);
});

test("the worker samples health every minute and counts as stopped after two", () => {
	expect(HEALTH_SAMPLE_SECONDS).toBe(60);
	expect(WORKER_STALE_AFTER_MS).toBe(120_000);
});

test("ControllerConfig applies Incus defaults", () => {
	const config = loadConfig(ControllerConfigSchema, {});
	expect(config.PORT).toBe(3001);
	expect(config.INCUS_SOCKET).toBe("/var/lib/incus/unix.socket");
	expect(config.INCUS_PROJECT).toBe("portikus");
	expect(config.INCUS_POOL).toBe("workspace-data");
	expect(config.INCUS_PROFILE).toBe("workspace");
	expect(config.INCUS_NETWORK).toBe("portikus-ws");
	expect(config.INCUS_IMAGE_ALIAS).toBe("portikus");
	expect(config.WORKSPACE_DISK_IO_LIMIT).toBe("50MB");
});

// SPEC.md 25.2: the per-volume disk limit is written into Incus as given.
test("ControllerConfig takes a disk limit in bytes or IOPS and refuses anything else", () => {
	for (const value of ["50MB", "500kB", "2GB", "300iops", "50MiB", "2GiB"]) {
		expect(
			loadConfig(ControllerConfigSchema, { WORKSPACE_DISK_IO_LIMIT: value })
				.WORKSPACE_DISK_IO_LIMIT,
		).toBe(value);
	}
	for (const value of ["", "fast", "0MB", "50 MB", "50MB; x", "-1iops"]) {
		expect(() =>
			loadConfig(ControllerConfigSchema, { WORKSPACE_DISK_IO_LIMIT: value }),
		).toThrow(ConfigError);
	}
});

test("ControllerConfig rejects a short token in production", () => {
	try {
		loadConfig(ControllerConfigSchema, {
			NODE_ENV: "production",
			CONTROLLER_TOKEN: "short",
		});
		expect.unreachable("should have thrown");
	} catch (error) {
		expect(error).toBeInstanceOf(ConfigError);
		expect((error as ConfigError).message).toContain("CONTROLLER_TOKEN");
	}
});

test("ControllerConfig accepts a long token in production", () => {
	const config = loadConfig(ControllerConfigSchema, {
		NODE_ENV: "production",
		CONTROLLER_TOKEN: "a".repeat(64),
	});
	expect(config.CONTROLLER_TOKEN).toBe("a".repeat(64));
});

test("ControllerConfig rejects the dev default token in production", () => {
	try {
		loadConfig(ControllerConfigSchema, { NODE_ENV: "production" });
		expect.unreachable("should have thrown");
	} catch (error) {
		expect(error).toBeInstanceOf(ConfigError);
		expect((error as ConfigError).message).toContain("CONTROLLER_TOKEN");
	}
});

test("ControllerConfig rejects the dev token given explicitly in production", () => {
	try {
		loadConfig(ControllerConfigSchema, {
			NODE_ENV: "production",
			CONTROLLER_TOKEN: "dev-controller-token-not-for-production",
		});
		expect.unreachable("should have thrown");
	} catch (error) {
		expect(error).toBeInstanceOf(ConfigError);
		expect((error as ConfigError).message).toContain("CONTROLLER_TOKEN");
	}
});

test("WorkerConfig rejects the dev default token in production", () => {
	try {
		loadConfig(WorkerConfigSchema, {
			NODE_ENV: "production",
			DATABASE_URL: "postgres://localhost/portikus",
		});
		expect.unreachable("should have thrown");
	} catch (error) {
		expect(error).toBeInstanceOf(ConfigError);
		expect((error as ConfigError).message).toContain("CONTROLLER_TOKEN");
	}
});

test("WorkerConfig accepts a long non-default token in production", () => {
	const config = loadConfig(WorkerConfigSchema, {
		NODE_ENV: "production",
		DATABASE_URL: "postgres://localhost/portikus",
		CONTROLLER_TOKEN: "b".repeat(48),
		OUTBOUND_PROXY_URL: "http://127.0.0.1:3128",
	});
	expect(config.CONTROLLER_TOKEN).toBe("b".repeat(48));
});

// Every outbound call goes through the forward proxy in production (SPEC.md 24.1).
test("WorkerConfig refuses production without the outbound proxy", () => {
	const env = {
		NODE_ENV: "production",
		DATABASE_URL: "postgres://localhost/portikus",
		CONTROLLER_TOKEN: "b".repeat(48),
	};
	expect(() => loadConfig(WorkerConfigSchema, env)).toThrow(
		/OUTBOUND_PROXY_URL must be set in production/,
	);
	expect(
		loadConfig(WorkerConfigSchema, { ...env, NODE_ENV: "development" })
			.OUTBOUND_PROXY_URL,
	).toBeUndefined();
});

test("ControllerConfig accepts the dev default token outside production", () => {
	const config = loadConfig(ControllerConfigSchema, {});
	expect(config.CONTROLLER_TOKEN).toBe("dev-controller-token-not-for-production");
});

test("timer seconds are coerced from strings", () => {
	const config = loadConfig(WorkerConfigSchema, {
		DATABASE_URL: "postgres://localhost/portikus",
		SHUTDOWN_GRACE_SECONDS: "120",
		SWEEP_INTERVAL_SECONDS: "2",
	});
	expect(config.SHUTDOWN_GRACE_SECONDS).toBe(120);
	expect(config.SWEEP_INTERVAL_SECONDS).toBe(2);
});

test("SHUTDOWN_GRACE_SECONDS accepts zero, which means no shutdown", () => {
	const config = loadConfig(WorkerConfigSchema, {
		DATABASE_URL: "postgres://localhost/portikus",
		SHUTDOWN_GRACE_SECONDS: "0",
	});
	expect(config.SHUTDOWN_GRACE_SECONDS).toBe(0);
});

test("SHUTDOWN_GRACE_SECONDS rejects a negative value", () => {
	expect(() =>
		loadConfig(WorkerConfigSchema, {
			DATABASE_URL: "postgres://localhost/portikus",
			SHUTDOWN_GRACE_SECONDS: "-1",
		}),
	).toThrow();
});

// --- API auth and session configuration (SPEC.md §5.1, §5.3, §24) ---

const apiProdBase = {
	NODE_ENV: "production",
	DATABASE_URL: "postgres://localhost/portikus",
	PUBLIC_URL: "https://portikus.example.edu",
	OIDC_ISSUER_URL: "https://idp.example.edu",
	OIDC_CLIENT_SECRET: "c".repeat(48),
	SESSION_COOKIE_SECRET: "d".repeat(48),
	SECOND_FACTOR_KEY: "ab".repeat(32),
	PREVIEW_SUFFIX: "preview.portikus.example.edu",
	OUTBOUND_PROXY_URL: "http://127.0.0.1:3128",
};

function expectConfigError(env: Record<string, string>, field: string): void {
	try {
		loadConfig(ApiConfigSchema, env);
		expect.unreachable("should have thrown");
	} catch (error) {
		expect(error).toBeInstanceOf(ConfigError);
		expect((error as ConfigError).message).toContain(field);
	}
}

test("ApiConfig applies the auth and session defaults", () => {
	const config = loadConfig(ApiConfigSchema, {
		DATABASE_URL: "postgres://localhost/portikus",
	});
	expect(config.PUBLIC_URL).toBe("http://127.0.0.1:5173");
	expect(config.OIDC_ISSUER_URL).toBe("http://127.0.0.1:3002");
	expect(config.OIDC_CLIENT_ID).toBe("portikus-dev");
	expect(config.OIDC_CLIENT_SECRET).toBe("portikus-dev-secret");
	expect(config.OIDC_SCOPES).toBe("openid profile email");
	expect(config.OIDC_GROUPS_CLAIM).toBe("groups");
	expect(config.OIDC_STUDENT_GROUP).toBe("portikus-students");
	expect(config.OIDC_ADMIN_GROUP).toBe("portikus-administrators");
	expect(config.OIDC_INSTRUCTOR_GROUP).toBe("portikus-instructors");
	expect(config.SESSION_COOKIE_SECRET).toBe("dev-session-secret-not-for-production");
	expect(config.SESSION_TTL_SECONDS).toBe(43200);
});

test("ApiConfig accepts an empty OIDC_GROUPS_CLAIM, meaning no groups claim", () => {
	const config = loadConfig(ApiConfigSchema, {
		DATABASE_URL: "postgres://localhost/portikus",
		OIDC_GROUPS_CLAIM: "",
	});
	expect(config.OIDC_GROUPS_CLAIM).toBe("");
});

test("ApiConfig rejects a PUBLIC_URL that is not a URL", () => {
	expectConfigError(
		{ DATABASE_URL: "postgres://localhost/portikus", PUBLIC_URL: "not-a-url" },
		"PUBLIC_URL",
	);
});

test("ApiConfig rejects an OIDC_ISSUER_URL that is not a URL", () => {
	expectConfigError(
		{
			DATABASE_URL: "postgres://localhost/portikus",
			OIDC_ISSUER_URL: "not-a-url",
		},
		"OIDC_ISSUER_URL",
	);
});

test("ApiConfig accepts a complete production environment", () => {
	const config = loadConfig(ApiConfigSchema, apiProdBase);
	expect(config.PUBLIC_URL).toBe("https://portikus.example.edu");
	expect(config.SESSION_TTL_SECONDS).toBe(43200);
});

test("ApiConfig refuses production without the outbound proxy (SPEC.md 24.1)", () => {
	const { OUTBOUND_PROXY_URL: _, ...noProxy } = apiProdBase;
	expect(() => loadConfig(ApiConfigSchema, noProxy)).toThrow(
		/OUTBOUND_PROXY_URL must be set in production/,
	);
});

test("ApiConfig requires https for PUBLIC_URL in production", () => {
	expectConfigError(
		{ ...apiProdBase, PUBLIC_URL: "http://portikus.example.edu" },
		"PUBLIC_URL",
	);
});

test("ApiConfig requires https for OIDC_ISSUER_URL in production", () => {
	expectConfigError(
		{ ...apiProdBase, OIDC_ISSUER_URL: "http://idp.example.edu" },
		"OIDC_ISSUER_URL",
	);
});

test("ApiConfig rejects the dev client secret in production", () => {
	expectConfigError(
		{ ...apiProdBase, OIDC_CLIENT_SECRET: "portikus-dev-secret" },
		"OIDC_CLIENT_SECRET",
	);
});

test("ApiConfig rejects a short client secret in production", () => {
	expectConfigError(
		{ ...apiProdBase, OIDC_CLIENT_SECRET: "short" },
		"OIDC_CLIENT_SECRET",
	);
});

test("ApiConfig rejects the dev session secret in production", () => {
	expectConfigError(
		{
			...apiProdBase,
			SESSION_COOKIE_SECRET: "dev-session-secret-not-for-production",
		},
		"SESSION_COOKIE_SECRET",
	);
});

test("ApiConfig rejects a short session secret in production", () => {
	expectConfigError(
		{ ...apiProdBase, SESSION_COOKIE_SECRET: "short" },
		"SESSION_COOKIE_SECRET",
	);
});

test("ApiConfig requires the second-factor key in production", () => {
	const { SECOND_FACTOR_KEY: _unset, ...withoutKey } = apiProdBase;
	expectConfigError(withoutKey, "SECOND_FACTOR_KEY");
});

test("ApiConfig refuses a second-factor key that is not 32 bytes of hex", () => {
	expectConfigError(
		{ ...apiProdBase, SECOND_FACTOR_KEY: "ab".repeat(31) },
		"SECOND_FACTOR_KEY",
	);
	expectConfigError(
		{ ...apiProdBase, SECOND_FACTOR_KEY: "zz".repeat(32) },
		"SECOND_FACTOR_KEY",
	);
	expectConfigError(
		{ DATABASE_URL: "postgres://localhost/portikus", SECOND_FACTOR_KEY: "short" },
		"SECOND_FACTOR_KEY",
	);
});

test("ApiConfig accepts a 32-byte hex second-factor key in production", () => {
	expect(loadConfig(ApiConfigSchema, apiProdBase).SECOND_FACTOR_KEY).toBe(
		"ab".repeat(32),
	);
});

test("ApiConfig allows the dev secrets outside production", () => {
	const config = loadConfig(ApiConfigSchema, {
		DATABASE_URL: "postgres://localhost/portikus",
		NODE_ENV: "development",
	});
	expect(config.OIDC_CLIENT_SECRET).toBe("portikus-dev-secret");
});

test("ApiConfig coerces SESSION_TTL_SECONDS and rejects zero", () => {
	const config = loadConfig(ApiConfigSchema, {
		DATABASE_URL: "postgres://localhost/portikus",
		SESSION_TTL_SECONDS: "900",
	});
	expect(config.SESSION_TTL_SECONDS).toBe(900);
	expectConfigError(
		{ DATABASE_URL: "postgres://localhost/portikus", SESSION_TTL_SECONDS: "0" },
		"SESSION_TTL_SECONDS",
	);
});

test("AgentConfigSchema applies the workspace agent defaults", () => {
	const config = loadConfig(AgentConfigSchema, {});
	expect(config.PORT).toBe(7400);
	expect(config.TOKEN_PATH).toBe("/etc/portikus/agent.token");
	expect(config.HOME_DIR).toBe("/home/student");
	expect(config.TMUX_SOCKET_NAME).toBe("portikus");
	expect(config.TMUX_EXTERNAL_SERVER).toBe(false);
});

test("AgentConfigSchema reads TMUX_EXTERNAL_SERVER and refuses other values", () => {
	expect(
		loadConfig(AgentConfigSchema, { TMUX_EXTERNAL_SERVER: "true" })
			.TMUX_EXTERNAL_SERVER,
	).toBe(true);
	expect(() =>
		loadConfig(AgentConfigSchema, { TMUX_EXTERNAL_SERVER: "yes" }),
	).toThrow();
});

test("AgentConfigSchema coerces an overridden PORT", () => {
	expect(loadConfig(AgentConfigSchema, { PORT: "7500" }).PORT).toBe(7500);
});

test("AGENT_PORT defaults to 7400 for the API, the worker, and the controller", () => {
	expect(
		loadConfig(ApiConfigSchema, { DATABASE_URL: "postgres://localhost/portikus" })
			.AGENT_PORT,
	).toBe(7400);
	expect(loadConfig(ControllerConfigSchema, {}).AGENT_PORT).toBe(7400);
	expect(
		loadConfig(WorkerConfigSchema, { DATABASE_URL: "postgres://localhost/portikus" })
			.AGENT_PORT,
	).toBe(7400);
});

// --- preview settings (BROWSER-HANDLING.md sections 8, 23) ---

const DB = { DATABASE_URL: "postgres://localhost/portikus" };

/** The environment a production API needs before the preview keys are added. */
const PROD = {
	...DB,
	NODE_ENV: "production",
	PUBLIC_URL: "https://portikus.school.edu",
	OIDC_ISSUER_URL: "https://idp.school.edu",
	OIDC_CLIENT_SECRET: "x".repeat(40),
	SESSION_COOKIE_SECRET: "y".repeat(40),
	SECOND_FACTOR_KEY: "7e".repeat(32),
	OUTBOUND_PROXY_URL: "http://127.0.0.1:3128",
};

function issuesFor(env: Record<string, string>): readonly string[] {
	try {
		loadConfig(ApiConfigSchema, env);
		expect.unreachable("loadConfig should have thrown");
	} catch (error) {
		expect(error).toBeInstanceOf(ConfigError);
		return (error as ConfigError).issues;
	}
	return [];
}

test("the preview settings have development defaults", () => {
	const config = loadConfig(ApiConfigSchema, DB);
	expect(config.PREVIEW_SUFFIX).toBe("preview.localhost");
	expect(config.PREVIEW_PORT_MIN).toBe(1024);
	expect(config.PREVIEW_PORT_MAX).toBe(65535);
	expect(config.PREVIEW_TICKET_TTL_SECONDS).toBe(30);
	expect(config.RELEASE_NOTICE_SECONDS).toBe(3600);
});

test("the denied preview ports always include the workspace agent port", () => {
	expect(loadConfig(ApiConfigSchema, DB).previewDeniedPorts).toEqual([
		22, 2375, 2376, 5432, 7400,
	]);
	expect(
		loadConfig(ApiConfigSchema, {
			...DB,
			PREVIEW_DENIED_PORTS: "9000, 9001",
			AGENT_PORT: "7500",
		}).previewDeniedPorts,
	).toEqual([7500, 9000, 9001]);
});

test("a denied port list that is not a port list is a config error", () => {
	expect(issuesFor({ ...DB, PREVIEW_DENIED_PORTS: "22,http" })[0]).toContain(
		"PREVIEW_DENIED_PORTS",
	);
	expect(issuesFor({ ...DB, PREVIEW_DENIED_PORTS: "70000" })[0]).toContain(
		"PREVIEW_DENIED_PORTS",
	);
});

test("production requires an explicit preview suffix", () => {
	expect(issuesFor(PROD)[0]).toContain("PREVIEW_SUFFIX");
	expect(
		loadConfig(ApiConfigSchema, {
			...PROD,
			PREVIEW_SUFFIX: "preview.portikus.school.edu",
		}).PREVIEW_SUFFIX,
	).toBe("preview.portikus.school.edu");
});

test("a malformed preview suffix is a config error", () => {
	for (const suffix of [
		"preview",
		"https://preview.school.edu",
		"preview.school.edu.",
		"preview.school.edu:8443",
		"-preview.school.edu",
		"preview..school.edu",
		"Preview.School.Edu",
		"preview.school.edu/x",
	]) {
		expect(issuesFor({ ...DB, PREVIEW_SUFFIX: suffix })[0]).toContain("PREVIEW_SUFFIX");
	}
});

test("the preview suffix must not cover the application host", () => {
	// Identical hosts share a browser origin, which the design forbids.
	expect(
		issuesFor({
			...DB,
			PUBLIC_URL: "https://preview.school.edu",
			PREVIEW_SUFFIX: "preview.school.edu",
		})[0],
	).toContain("PREVIEW_SUFFIX");

	// Wildcard routing under the suffix would otherwise accept the app host.
	expect(
		issuesFor({
			...DB,
			PUBLIC_URL: "https://portikus.preview.school.edu",
			PREVIEW_SUFFIX: "preview.school.edu",
		})[0],
	).toContain("PREVIEW_SUFFIX");

	// A sibling host under the same parent is fine.
	expect(
		loadConfig(ApiConfigSchema, {
			...DB,
			PUBLIC_URL: "https://portikus.school.edu",
			PREVIEW_SUFFIX: "preview.portikus.school.edu",
		}).PREVIEW_SUFFIX,
	).toBe("preview.portikus.school.edu");
});

test("the preview port range must be ordered and within 65535", () => {
	expect(
		issuesFor({ ...DB, PREVIEW_PORT_MIN: "9000", PREVIEW_PORT_MAX: "8000" })[0],
	).toContain("PREVIEW_PORT_MIN");
	expect(issuesFor({ ...DB, PREVIEW_PORT_MAX: "70000" })[0]).toContain(
		"PREVIEW_PORT_MAX",
	);
});

test("the worker config carries the preview suffix and checks its shape", () => {
	// The worker hands this to the controller, which writes it into every
	// workspace.
	expect(
		loadConfig(WorkerConfigSchema, { DATABASE_URL: "postgres://x" }).PREVIEW_SUFFIX,
	).toBe("preview.localhost");
	expect(
		loadConfig(WorkerConfigSchema, {
			DATABASE_URL: "postgres://x",
			PREVIEW_SUFFIX: "preview.portikus.school.edu",
		}).PREVIEW_SUFFIX,
	).toBe("preview.portikus.school.edu");
	expect(() =>
		loadConfig(WorkerConfigSchema, {
			DATABASE_URL: "postgres://x",
			PREVIEW_SUFFIX: "https://preview.school.edu",
		}),
	).toThrow(/PREVIEW_SUFFIX/);
});

// --- recovery points (SPEC.md §15, §19.1; ADR 0020) ---

test("WorkerConfig applies the recovery defaults", () => {
	const config = loadConfig(WorkerConfigSchema, {
		DATABASE_URL: "postgres://localhost/portikus",
	});
	expect(config.WORKSPACE_RECOVERY_SIZE_GIB).toBe(3);
	expect(config.RECOVERY_INTERVAL_SECONDS).toBe(900);
	expect(config.RECOVERY_RETENTION_DAYS).toBe(14);
	expect(config.RECOVERY_SWEEP_SECONDS).toBe(60);
});

test("ApiConfig applies the recovery defaults", () => {
	const config = loadConfig(ApiConfigSchema, {
		DATABASE_URL: "postgres://localhost/portikus",
	});
	expect(config.WORKSPACE_RECOVERY_SIZE_GIB).toBe(3);
	expect(config.RECOVERY_RETENTION_DAYS).toBe(14);
});

test("ApiConfig's sign-in limits let a lab of 30 behind one address sign in within a minute", () => {
	const config = loadConfig(ApiConfigSchema, {
		DATABASE_URL: "postgres://localhost/portikus",
	});
	// One sign-in takes five starts: /auth/login, three /dex/auth pages, /auth/callback.
	expect(config.SIGNIN_START_LIMIT_PER_MINUTE).toBe(150);
	expect(config.PASSWORD_ATTEMPT_LIMIT_PER_10_MINUTES).toBe(30);
	// Per-user lifecycle and file-write limits.
	expect(config.WORKSPACE_LIFECYCLE_LIMIT_PER_MINUTE).toBe(20);
	expect(config.FILE_WRITE_LIMIT_PER_MINUTE).toBe(600);
});

test("AgentConfig defaults RECOVERY_ROOT to the recovery volume mount", () => {
	const config = loadConfig(AgentConfigSchema, {});
	expect(config.RECOVERY_ROOT).toBe("/var/lib/portikus/recovery");
});

test("a zero recovery interval is a config error", () => {
	expect(() =>
		loadConfig(WorkerConfigSchema, {
			DATABASE_URL: "postgres://localhost/portikus",
			RECOVERY_INTERVAL_SECONDS: "0",
		}),
	).toThrow(/RECOVERY_INTERVAL_SECONDS/);
});

// --- Sign-in provider settings (SPEC.md section 5.1) ---

const apiDevBase = { DATABASE_URL: "postgres://localhost/portikus" };

test("ApiConfig defaults to no default role, no proxy, no Dex gRPC", () => {
	const config = loadConfig(ApiConfigSchema, apiDevBase);
	expect(config.OIDC_DEFAULT_ROLE).toBe("none");
	expect(config.OUTBOUND_PROXY_URL).toBeUndefined();
	expect(config.DEX_GRPC_ADDR).toBeUndefined();
});

test("ApiConfig takes none and student as the default role", () => {
	for (const role of ["none", "student"] as const) {
		const config = loadConfig(ApiConfigSchema, {
			...apiDevBase,
			OIDC_DEFAULT_ROLE: role,
		});
		expect(config.OIDC_DEFAULT_ROLE).toBe(role);
	}
});

test("ApiConfig refuses an unknown default role", () => {
	expectConfigError(
		{ ...apiDevBase, OIDC_DEFAULT_ROLE: "instructor" },
		"OIDC_DEFAULT_ROLE",
	);
});

test("ApiConfig accepts a proxy URL and refuses one that is not a URL", () => {
	const config = loadConfig(ApiConfigSchema, {
		...apiDevBase,
		OUTBOUND_PROXY_URL: "http://127.0.0.1:3128",
	});
	expect(config.OUTBOUND_PROXY_URL).toBe("http://127.0.0.1:3128");
	expectConfigError(
		{ ...apiDevBase, OUTBOUND_PROXY_URL: "squid" },
		"OUTBOUND_PROXY_URL",
	);
});

test("ApiConfig requires the Dex gRPC settings together", () => {
	expectConfigError(
		{ ...apiDevBase, DEX_GRPC_ADDR: "127.0.0.1:5557" },
		"DEX_GRPC_ADDR",
	);
	const config = loadConfig(ApiConfigSchema, {
		...apiDevBase,
		DEX_GRPC_ADDR: "127.0.0.1:5557",
		DEX_GRPC_CA: "/etc/portikus/dex-grpc/ca.crt",
		DEX_GRPC_CERT: "/etc/portikus/dex-grpc/client.crt",
		DEX_GRPC_KEY: "/etc/portikus/dex-grpc/client.key",
	});
	expect(config.DEX_GRPC_ADDR).toBe("127.0.0.1:5557");
});

test("JOURNALCTL_PATH defaults to the system journalctl and can be overridden", () => {
	const base = { DATABASE_URL: "postgres://localhost/portikus" };
	expect(loadConfig(ApiConfigSchema, base).JOURNALCTL_PATH).toBe("/usr/bin/journalctl");
	expect(
		loadConfig(ApiConfigSchema, { ...base, JOURNALCTL_PATH: "/opt/fake-journalctl" })
			.JOURNALCTL_PATH,
	).toBe("/opt/fake-journalctl");
});

test("IMAGE_JOBS_DIR is off when unset and must be an absolute path", () => {
	const base = { DATABASE_URL: "postgres://localhost/portikus" };
	expect(loadConfig(ApiConfigSchema, base).IMAGE_JOBS_DIR).toBeUndefined();
	expect(
		loadConfig(ApiConfigSchema, {
			...base,
			IMAGE_JOBS_DIR: "/var/lib/portikus/image-jobs",
		}).IMAGE_JOBS_DIR,
	).toBe("/var/lib/portikus/image-jobs");
	expect(() =>
		loadConfig(ApiConfigSchema, { ...base, IMAGE_JOBS_DIR: "image-jobs" }),
	).toThrow(ConfigError);
});

test("the API and the worker read alert settings from notify.json, an absolute path (ADR 0052)", () => {
	const base = { DATABASE_URL: "postgres://localhost/portikus" };
	expect(loadConfig(WorkerConfigSchema, base).NOTIFY_FILE).toBe(
		"/etc/portikus/notify.json",
	);
	expect(loadConfig(ApiConfigSchema, base).NOTIFY_FILE).toBe(
		"/etc/portikus/notify.json",
	);
	expect(() =>
		loadConfig(WorkerConfigSchema, { ...base, NOTIFY_FILE: "notify.json" }),
	).toThrow(/NOTIFY_FILE/);
	expect(loadConfig(ApiConfigSchema, base).ALERTS_JOBS_DIR).toBeUndefined();
	expect(() =>
		loadConfig(ApiConfigSchema, { ...base, ALERTS_JOBS_DIR: "alerts-jobs" }),
	).toThrow(/ALERTS_JOBS_DIR/);
});

// The root site job's paths (ADR 0059): unset SITE_JOBS_DIR turns the site routes off.
test("the site job settings default to /etc/portikus and must be absolute", () => {
	const base = { DATABASE_URL: "postgres://localhost/portikus" };
	const config = loadConfig(ApiConfigSchema, base);
	expect(config.SITE_JOBS_DIR).toBeUndefined();
	expect(config.SITE_VIEW_FILE).toBe("/etc/portikus/site-view.json");
	expect(config.PROXY_HOSTS_FILE).toBe("/etc/portikus/proxy-hosts.json");
	expect(config.OPERATOR_PROXY_HOSTS_FILE).toBe(
		"/etc/portikus/operator-proxy-hosts.json",
	);
	expect(config.LTI_ADMIN_PLATFORMS_FILE).toBe(
		"/etc/portikus/lti-platforms-admin.json",
	);
	for (const key of [
		"SITE_JOBS_DIR",
		"SITE_VIEW_FILE",
		"PROXY_HOSTS_FILE",
		"LTI_ADMIN_PLATFORMS_FILE",
		"OPERATOR_PROXY_HOSTS_FILE",
	]) {
		expect(() => loadConfig(ApiConfigSchema, { ...base, [key]: "relative" })).toThrow(
			new RegExp(key),
		);
	}
});

// The worker unit reaches nothing outside but the egress proxy (ADR 0027).
test("the worker reads the egress proxy for its alerts, and unset means none", () => {
	const base = { DATABASE_URL: "postgres://localhost/portikus" };
	expect(loadConfig(WorkerConfigSchema, base).OUTBOUND_PROXY_URL).toBeUndefined();
	expect(
		loadConfig(WorkerConfigSchema, {
			...base,
			OUTBOUND_PROXY_URL: "http://127.0.0.1:3128",
		}).OUTBOUND_PROXY_URL,
	).toBe("http://127.0.0.1:3128");
	expect(() =>
		loadConfig(WorkerConfigSchema, { ...base, OUTBOUND_PROXY_URL: "not a url" }),
	).toThrow(/OUTBOUND_PROXY_URL/);
});

// --- mail capture (SPEC.md section 5.3) ---

test("the mail capture file works in development and is refused in production", () => {
	expect(
		loadConfig(ApiConfigSchema, { ...DB, MAIL_CAPTURE_FILE: "/tmp/mail.jsonl" })
			.MAIL_CAPTURE_FILE,
	).toBe("/tmp/mail.jsonl");
	expect(
		issuesFor({
			...PROD,
			PREVIEW_SUFFIX: "preview.school.edu",
			MAIL_CAPTURE_FILE: "/tmp/mail.jsonl",
		}).some((issue) =>
			issue.includes("MAIL_CAPTURE_FILE must not be set in production"),
		),
	).toBe(true);
	expect(issuesFor({ ...DB, MAIL_CAPTURE_FILE: "mail.jsonl" })[0]).toContain(
		"MAIL_CAPTURE_FILE",
	);
});

// --- built-in AI test address (SPEC.md section 20.4) ---

test("the AI test address works in development and is refused in production", () => {
	expect(
		loadConfig(ApiConfigSchema, { ...DB, AI_TEST_BASE_URL: "http://127.0.0.1:9/v1" })
			.AI_TEST_BASE_URL,
	).toBe("http://127.0.0.1:9/v1");
	expect(loadConfig(ApiConfigSchema, DB).AI_TEST_BASE_URL).toBeUndefined();
	expect(
		issuesFor({
			...PROD,
			PREVIEW_SUFFIX: "preview.school.edu",
			AI_TEST_BASE_URL: "http://127.0.0.1:9/v1",
		}).some((issue) =>
			issue.includes("AI_TEST_BASE_URL must not be set in production"),
		),
	).toBe(true);
	expect(issuesFor({ ...DB, AI_TEST_BASE_URL: "not a url" })[0]).toContain(
		"AI_TEST_BASE_URL",
	);
});
