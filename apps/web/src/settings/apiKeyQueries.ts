import {
	ApiKey,
	ApiKeyActionResult,
	ApiKeyList,
	type CreateApiKeyRequest,
	CreatedApiKey,
	KeyStaffChangeList,
} from "@portikus/contracts";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { request, sendJson } from "../api/request.js";
import { passkeyAssertion } from "../second-factor/passkey.js";

/** The owner's own API keys (SPEC.md sections 24.8 and 24.13). */

const MY_API_KEYS = ["me", "api-keys"];

/** The fields the create form fills; the second-factor proof is added per path. */
export type NewApiKey = Pick<CreateApiKeyRequest, "name" | "scope" | "periodDays">;

export function useMyApiKeys() {
	return useQuery({
		queryKey: MY_API_KEYS,
		queryFn: () => request(ApiKeyList, "/me/api-keys"),
	});
}

/** Run a key change, then reload the list so every row shows the server's state. */
function useKeyMutation<T, V>(mutationFn: (variables: V) => Promise<T>) {
	const client = useQueryClient();
	return useMutation({
		mutationFn,
		// A create or rotate answer holds the new secret; drop it as soon as nothing watches it.
		gcTime: 0,
		onSettled: () => client.invalidateQueries({ queryKey: MY_API_KEYS, exact: true }),
	});
}

/** Create with an authenticator or recovery code, or none for an account that owes no check. */
export function useCreateApiKey() {
	return useKeyMutation((body: NewApiKey & { code?: string }) =>
		sendJson(CreatedApiKey, "/me/api-keys", body),
	);
}

/** Create after proving one of the account's passkeys (SPEC.md section 24.13). */
export function useCreateApiKeyWithPasskey() {
	return useKeyMutation(async (fields: NewApiKey) =>
		sendJson(CreatedApiKey, "/me/api-keys", {
			...fields,
			credential: await passkeyAssertion("/me/api-keys/passkey/start"),
		}),
	);
}

/** Restart the key's period, keeping its secret. */
export function useRenewApiKey() {
	return useKeyMutation((id: string) =>
		sendJson(ApiKey, `/me/api-keys/${id}/renew`, {}),
	);
}

/**
 * Restart the key's period with a new secret; the old one stops working. A
 * Dex local-password account sends a code, or proves a passkey when
 * `passkey` is set, as it does to create a key.
 */
export function useRotateApiKey() {
	return useKeyMutation(
		async ({ id, code, passkey }: { id: string; code?: string; passkey?: boolean }) => {
			let proof = {};
			if (passkey)
				proof = { credential: await passkeyAssertion("/me/api-keys/passkey/start") };
			else if (code !== undefined) proof = { code };
			return sendJson(CreatedApiKey, `/me/api-keys/${id}/rotate`, proof);
		},
	);
}

/**
 * The staff changes this key made that are still in effect, for the revoke
 * confirm to offer to undo (SPEC.md section 20.4). Asked fresh each time the
 * confirm opens, because the list changes while the key is in use.
 */
export function useMyKeyStaffChanges(id: string, enabled: boolean) {
	return useQuery({
		queryKey: [...MY_API_KEYS, id, "staff-changes"],
		queryFn: () => request(KeyStaffChangeList, `/me/api-keys/${id}/staff-changes`),
		enabled,
		staleTime: 0,
		gcTime: 0,
		retry: false,
	});
}

/** Revoke, and undo the staff changes named in `undo` (an administrator's own keys only). */
export function useRevokeApiKey() {
	return useKeyMutation(({ id, undo }: { id: string; undo: number[] }) =>
		sendJson(ApiKeyActionResult, `/me/api-keys/${id}/revoke`, { undo }),
	);
}
