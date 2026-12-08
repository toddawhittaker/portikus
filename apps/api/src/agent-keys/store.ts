import { aiKeySealKey, openSecret, sealSecret } from "@portikus/auth";
import type { ApiConfig } from "@portikus/config";
import { AGENT_KEY_TARGET, type AgentKeyProvider } from "@portikus/contracts";
import type { Database } from "@portikus/db";
import type { Kysely } from "kysely";

/**
 * Per-student coding-agent provider keys (SPEC.md sections 10.6 and 24.8).
 * A key is sealed under the AI key's sealing key and bound to its owner and
 * provider, so a sealed value copied to another row never opens.
 */

type SealConfig = Pick<ApiConfig, "SECOND_FACTOR_KEY">;

function context(userId: string, provider: AgentKeyProvider): string {
	return `agent-key:${userId}:${provider}`;
}

export function sealAgentKey(
	config: SealConfig,
	userId: string,
	provider: AgentKeyProvider,
	key: string,
): string {
	return sealSecret(
		aiKeySealKey(config.SECOND_FACTOR_KEY),
		Buffer.from(key, "utf8"),
		context(userId, provider),
	);
}

/** The key, or null when the seal does not open (such as after a restore without the key file). */
export function openAgentKey(
	config: SealConfig,
	userId: string,
	provider: AgentKeyProvider,
	sealed: string,
): string | null {
	return (
		openSecret(
			aiKeySealKey(config.SECOND_FACTOR_KEY),
			sealed,
			context(userId, provider),
		)?.toString("utf8") ?? null
	);
}

/** The person's stored key for a provider, or null. */
export async function keyFor(
	db: Kysely<Database>,
	config: SealConfig,
	userId: string,
	provider: AgentKeyProvider,
): Promise<string | null> {
	const row = await db
		.selectFrom("agent_provider_keys")
		.select("key_sealed")
		.where("user_id", "=", userId)
		.where("provider", "=", provider)
		.executeTakeFirst();
	return row ? openAgentKey(config, userId, provider, row.key_sealed) : null;
}

/**
 * The key a launch or switch of `agent` may carry: the workspace owner's,
 * only when the caller is that owner, and only while the owner is a student
 * (keys are for students alone). Anyone else acting in the workspace never
 * causes a key to be sent, and the workspace never chooses.
 */
export async function ownerAgentKey(
	db: Kysely<Database>,
	config: SealConfig,
	workspace: { owner_user_id: string },
	callerId: string,
	agent: keyof typeof AGENT_KEY_TARGET,
): Promise<string | undefined> {
	if (workspace.owner_user_id !== callerId) return undefined;
	const owner = await db
		.selectFrom("users")
		.select("role")
		.where("id", "=", workspace.owner_user_id)
		.executeTakeFirst();
	if (owner?.role !== "student") return undefined;
	const key = await keyFor(
		db,
		config,
		workspace.owner_user_id,
		AGENT_KEY_TARGET[agent].provider,
	);
	return key ?? undefined;
}
