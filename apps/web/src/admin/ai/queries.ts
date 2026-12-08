import {
	AgentKeyList,
	type AgentKeyProvider,
	type AgentKeyUploadRequest,
	AgentKeyUploadResult,
	AiSettingsView,
	ModelListResponse,
	TestAiResult,
	TestSiteAlertResponse,
	type UpdateAiSettingsRequest,
} from "@portikus/contracts";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { z } from "zod";
import { request, sendJson } from "../../api/request.js";
import { notificationsKey } from "../../notifications/queries.js";

const aiKey = ["admin", "ai"] as const;

export function useAiSettings() {
	return useQuery({
		queryKey: aiKey,
		queryFn: () => request(AiSettingsView, "/admin/ai"),
		retry: false,
	});
}

/** The provider's model names; asked only once a provider and key are saved. */
export function useAiModels(enabled: boolean, savedFor: string) {
	return useQuery({
		queryKey: [...aiKey, "models", savedFor],
		queryFn: () => request(ModelListResponse, "/admin/ai/models"),
		enabled,
		retry: false,
		staleTime: 5 * 60_000,
	});
}

function useSetView() {
	const client = useQueryClient();
	return (view: AiSettingsView) => client.setQueryData(aiKey, view);
}

export function useUpdateAi() {
	const setView = useSetView();
	return useMutation({
		mutationFn: (body: UpdateAiSettingsRequest) =>
			sendJson(AiSettingsView, "/admin/ai", body, "PUT"),
		onSuccess: setView,
	});
}

export function useAcceptNotice() {
	const setView = useSetView();
	return useMutation({
		mutationFn: (noticeVersion: number) =>
			sendJson(AiSettingsView, "/admin/ai/notice", { noticeVersion }),
		onSuccess: setView,
	});
}

export function useTestAi() {
	return useMutation({
		mutationFn: () => sendJson(TestAiResult, "/admin/ai/test", {}),
	});
}

/** One test alert written as a real site alert; the bell shows it at once. */
export function useTestSiteAlert() {
	const client = useQueryClient();
	return useMutation({
		mutationFn: () =>
			sendJson(TestSiteAlertResponse, "/admin/alerts/test-site-alert", {}),
		onSuccess: () => client.invalidateQueries({ queryKey: notificationsKey }),
	});
}

const agentKeysKey = ["admin", "agent-keys"] as const;

/** Students' coding-agent provider keys, by hint only (SPEC.md section 10.6). */
export function useAgentKeys() {
	return useQuery({
		queryKey: agentKeysKey,
		queryFn: () => request(AgentKeyList, "/admin/agent-keys"),
		retry: false,
	});
}

export function useUploadAgentKeys() {
	const client = useQueryClient();
	return useMutation({
		mutationFn: (body: AgentKeyUploadRequest) =>
			sendJson(AgentKeyUploadResult, "/admin/agent-keys/upload", body),
		// The body holds every key in the file; drop it as soon as nothing watches it.
		gcTime: 0,
		onSettled: () => client.invalidateQueries({ queryKey: agentKeysKey }),
	});
}

export function useRevokeAgentKey() {
	const client = useQueryClient();
	return useMutation({
		mutationFn: ({
			userId,
			provider,
		}: {
			userId: string;
			provider: AgentKeyProvider;
		}) =>
			request(
				z.undefined(),
				`/admin/agent-keys/${encodeURIComponent(userId)}/${provider}`,
				{ method: "DELETE" },
			),
		onSettled: () => client.invalidateQueries({ queryKey: agentKeysKey }),
	});
}
