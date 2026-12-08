import type { ApiConfig } from "@portikus/config";
import { AGENT_KEY_TARGET } from "@portikus/contracts";

type Mode = ApiConfig["NODE_ENV"];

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

/** The provider keys this process itself holds; none may reach a workspace in production. */
export function sharedProviderKeys(): string[] {
	return Object.values(AGENT_KEY_TARGET)
		.map(({ variable }) => process.env[variable])
		.filter((key): key is string => Boolean(key));
}

/** `key` in the one variable this launcher reads its provider key from (SPEC.md §10.6). */
function keyEnv(agent: "claude" | "codex", key: string): Record<string, string> {
	return { [AGENT_KEY_TARGET[agent].variable]: key };
}

/**
 * The API does not choose the CLI. It forwards the launcher kind and the key
 * that launcher may use: the workspace owner's own per-student key when the
 * caller passes one, which the caller looked up only for the owner (SPEC.md
 * §10.6). Without one, production sends no key, and outside production the
 * matching key this process has is forwarded. No value is stored or logged.
 */
export function launcherFields(
	agent: "claude" | "codex" | undefined,
	nodeEnv: Mode,
	ownerKey?: string,
) {
	let keys: ReturnType<typeof keyEnv> | undefined;
	if (agent !== undefined) {
		const shared = process.env[AGENT_KEY_TARGET[agent].variable];
		if (ownerKey !== undefined) keys = keyEnv(agent, ownerKey);
		else if (nodeEnv !== "production" && shared) keys = keyEnv(agent, shared);
	}
	return {
		...(agent === undefined ? {} : { agent }),
		...(keys === undefined ? {} : { institutionalEnv: keys }),
	};
}

/**
 * The last check before a launch or switch body is sent: in production a body
 * may carry only the owner's own keys, passed as `ownerKeys`, and never a key
 * this process holds itself, whatever built the body (SPEC.md §10.6).
 */
export function refuseInstitutionalKey(
	body: object,
	nodeEnv: Mode,
	ownerKeys: readonly (string | undefined)[] = [],
): void {
	if (nodeEnv !== "production") return;
	const keys = body as {
		institutionalEnv?: Record<string, string>;
		previousInstitutionalEnv?: Record<string, string>;
	};
	const carried = [
		...Object.values(keys.institutionalEnv ?? {}),
		...Object.values(keys.previousInstitutionalEnv ?? {}),
	];
	const shared = sharedProviderKeys();
	if (carried.some((key) => shared.includes(key) || !ownerKeys.includes(key))) {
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
	const names = Object.values(AGENT_KEY_TARGET)
		.map(({ variable }) => variable)
		.filter((name) => process.env[name]);
	if (names.length === 0) return;
	warn(
		`${names.join(" and ")} set in production; no shared provider key reaches a workspace, so ${
			names.length === 1 ? "it is" : "they are"
		} ignored`,
	);
}
