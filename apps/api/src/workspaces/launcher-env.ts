import type { ApiConfig } from "@portikus/config";

type Mode = ApiConfig["NODE_ENV"];

/** The API's own provider-key variables, by the launcher that would use each (SPEC.md §10.6). */
const PROVIDER_KEY_VARIABLES = {
	claude: "ANTHROPIC_API_KEY",
	codex: "OPENAI_API_KEY",
} as const;

/** A production launch or switch body that would carry a shared provider key. */
export class InstitutionalKeyRefused extends Error {
	readonly code = "INSTITUTIONAL_KEY_REFUSED";
	constructor() {
		super(
			"A shared institutional provider key may not reach a workspace in production.",
		);
		this.name = "InstitutionalKeyRefused";
	}
}

/**
 * The one institutional key this agent kind may receive outside production
 * (SPEC.md §10.6). Only a variable this process actually has is forwarded,
 * and only for the launcher that uses it. The value is never stored or logged.
 */
function institutionalEnv(
	agent: "claude" | "codex" | undefined,
): { ANTHROPIC_API_KEY: string } | { OPENAI_API_KEY: string } | undefined {
	if (agent === "claude") {
		const key = process.env.ANTHROPIC_API_KEY;
		if (key) return { ANTHROPIC_API_KEY: key };
	}
	if (agent === "codex") {
		const key = process.env.OPENAI_API_KEY;
		if (key) return { OPENAI_API_KEY: key };
	}
	return undefined;
}

/**
 * The API does not choose the CLI. It forwards the launcher kind and, outside
 * production, the matching institutional key. In production it never builds a
 * key into a launch or chat-switch contract (SPEC.md §10.2, §10.6, §24.8).
 */
export function launcherFields(agent: "claude" | "codex" | undefined, nodeEnv: Mode) {
	const keys = nodeEnv === "production" ? undefined : institutionalEnv(agent);
	return {
		...(agent === undefined ? {} : { agent }),
		...(keys === undefined ? {} : { institutionalEnv: keys }),
	};
}

/**
 * The last check before a launch or switch body is sent: in production a body
 * that carries a key is refused whatever built it (SPEC.md §10.6).
 */
export function refuseInstitutionalKey(body: object, nodeEnv: Mode): void {
	const keys = body as {
		institutionalEnv?: unknown;
		previousInstitutionalEnv?: unknown;
	};
	if (
		nodeEnv === "production" &&
		(keys.institutionalEnv !== undefined || keys.previousInstitutionalEnv !== undefined)
	) {
		throw new InstitutionalKeyRefused();
	}
}

/**
 * At API start in production, one warning naming each provider-key variable
 * that is set, so an operator learns it is ignored. It never carries a value,
 * and the API still starts (SPEC.md §10.6).
 */
export function warnProviderKeysInEnv(
	nodeEnv: Mode,
	warn: (message: string) => void,
): void {
	if (nodeEnv !== "production") return;
	const names = Object.values(PROVIDER_KEY_VARIABLES).filter(
		(name) => process.env[name],
	);
	if (names.length === 0) return;
	warn(
		`${names.join(" and ")} set in production; no shared provider key reaches a workspace, so ${
			names.length === 1 ? "it is" : "they are"
		} ignored`,
	);
}
