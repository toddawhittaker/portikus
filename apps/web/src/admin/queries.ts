import {
	AccountImportPreview,
	type AccountImportRequest,
	AccountImportResult,
	AdminUser,
	AdminUserList,
	AdminWorkspaceDetail,
	type CreateDexUserRequest,
	CreateDexUserResponse,
	type CreateInvitationRequest,
	CreateInvitationResponse,
	DexPasswordResponse,
	Invitation,
	InvitationList,
	PlatformSettings,
	type QuotaConfig,
	type UpdateAdminUserSettingsRequest,
	type UpdateDexUserRequest,
	type UpdateGuardRequest,
	type UpdateLimitsRequest,
	type UpdatePlatformSettingsRequest,
} from "@portikus/contracts";
import {
	keepPreviousData,
	useMutation,
	useQuery,
	useQueryClient,
} from "@tanstack/react-query";
import { useEffect, useRef } from "react";
import { z } from "zod";
import { request } from "../api/request.js";
import type { SortState } from "../table/sort.js";
import { type AccountFilters, usersQueryString } from "./users/filters.js";
import type { AccountColumn } from "./users/sort.js";

/** The admin caches' query keys, also used by writes elsewhere that change them. */
export const adminKeys = {
	settings: ["admin", "settings"] as const,
	users: ["admin", "users"] as const,
	workspace: (id: string) => ["admin", "workspace", id] as const,
};

/** The list and the detail panel refresh this often. */
export const ADMIN_REFRESH_MS = 5000;

function json(method: string, body: unknown): RequestInit {
	return {
		method,
		headers: { "content-type": "application/json" },
		body: JSON.stringify(body),
	};
}

/** The platform-wide settings an administrator can change (SPEC.md §6.4). */
export function usePlatformSettings() {
	return useQuery({
		queryKey: adminKeys.settings,
		queryFn: () => request(PlatformSettings, "/admin/settings"),
	});
}

/** Whether account email is on, so the Users view offers emailed links (SPEC.md section 5.3). */
export function useAccountEmail(): boolean {
	return usePlatformSettings().data?.accountEmailEnabled ?? false;
}

/** Every account (the person pickers), and whether the site manages Dex users (ADR 0028). */
export function useAdminUsers({
	poll = true,
	enabled = true,
}: {
	poll?: boolean;
	enabled?: boolean;
} = {}) {
	return useQuery({
		queryKey: [...adminKeys.users, "all"],
		queryFn: () => request(AdminUserList, "/admin/users"),
		enabled,
		// A Person list needs no 5-second refresh.
		refetchInterval: poll ? ADMIN_REFRESH_MS : false,
	});
}

/**
 * One page of the Users table, or with no `page` every account the filters
 * leave. The server filters, sorts and pages (SPEC.md section 20.1).
 */
export function useAdminUsersPage(
	filters: AccountFilters,
	sort: SortState<AccountColumn>,
	page: { offset: number; limit: number } | undefined,
	{ enabled = true }: { enabled?: boolean } = {},
) {
	const query = usersQueryString(filters, sort, page);
	return useQuery({
		queryKey: [...adminKeys.users, "page", query],
		queryFn: () => request(AdminUserList, `/admin/users?${query}`),
		enabled,
		refetchInterval: ADMIN_REFRESH_MS,
		// The old page stays up while the next loads, so the table does not blink.
		placeholderData: keepPreviousData,
	});
}

/**
 * Only the accounts with an operation pending, refreshed while there are
 * any, so every admin tab can hear one end without polling all the time.
 */
export function useAdminUsersWhilePending() {
	return useQuery({
		queryKey: [...adminKeys.users, "pending"],
		queryFn: () => request(AdminUserList, "/admin/users?pending=1"),
		refetchInterval: (query) =>
			query.state.data?.users.length ? ADMIN_REFRESH_MS : false,
	});
}

/** One workspace's detail panel (SPEC.md §20.1). */
export function useAdminWorkspace(id: string | null) {
	return useQuery({
		queryKey: adminKeys.workspace(id ?? ""),
		queryFn: () => request(AdminWorkspaceDetail, `/admin/workspaces/${id}`),
		enabled: id !== null,
		refetchInterval: ADMIN_REFRESH_MS,
	});
}

/**
 * Refetch the Users list the moment the detail panel sees a rebuild or
 * reset finish, so its Old image tag goes without waiting a poll.
 */
export function useRefreshUsersWhenDone(pendingOperation: string | null) {
	const client = useQueryClient();
	const previous = useRef(pendingOperation);
	useEffect(() => {
		if (previous.current !== null && pendingOperation === null) {
			void client.invalidateQueries({ queryKey: adminKeys.users });
		}
		previous.current = pendingOperation;
	}, [client, pendingOperation]);
}

export function useUpdatePlatformSettings() {
	const client = useQueryClient();
	return useMutation({
		mutationFn: (body: UpdatePlatformSettingsRequest) =>
			request(PlatformSettings, "/admin/settings", json("PUT", body)),
		onSuccess: () => {
			void client.invalidateQueries({ queryKey: ["admin"] });
		},
	});
}

export function useUpdateUserSettings() {
	const client = useQueryClient();
	return useMutation({
		mutationFn: ({
			userId,
			body,
		}: {
			userId: string;
			body: UpdateAdminUserSettingsRequest;
		}) => request(AdminUser, `/admin/users/${userId}/settings`, json("PUT", body)),
		onSuccess: () => {
			void client.invalidateQueries({ queryKey: ["admin"] });
		},
	});
}

/**
 * Every admin action is a POST or PUT whose answer the page does not read:
 * it refetches the list and the detail instead.
 */
function useAdminWrite<T>(toRequest: (input: T) => { url: string; init: RequestInit }) {
	const client = useQueryClient();
	return useMutation({
		mutationFn: (input: T) => {
			const { url, init } = toRequest(input);
			return request(z.unknown(), url, init);
		},
		onSettled: () => {
			void client.invalidateQueries({ queryKey: ["admin"] });
		},
	});
}

/** Start, stop and restart use the student routes, which accept an administrator. */
export function useLifecycleAction() {
	return useAdminWrite(
		({
			workspaceId,
			action,
		}: {
			workspaceId: string;
			action: "start" | "stop" | "restart";
		}) => ({
			url: `/workspaces/${workspaceId}/${action}`,
			init: { method: "POST" },
		}),
	);
}

/** The single-row admin route for one account or workspace action. */
export function adminActionUrl(
	resource: "users" | "workspaces",
	id: string,
	action: "disable" | "enable" | "archive" | "unarchive",
): string {
	return `/admin/${resource}/${id}/${action}`;
}

export function useSetDisabled() {
	return useAdminWrite(
		({ userId, disabled }: { userId: string; disabled: boolean }) => ({
			url: adminActionUrl("users", userId, disabled ? "disable" : "enable"),
			init: { method: "POST" },
		}),
	);
}

export function useSetArchived() {
	return useAdminWrite(
		({ workspaceId, archived }: { workspaceId: string; archived: boolean }) => ({
			url: adminActionUrl(
				"workspaces",
				workspaceId,
				archived ? "archive" : "unarchive",
			),
			init: { method: "POST" },
		}),
	);
}

/** Promote grants administrator; demote clears the grant (ADR 0026). */
export function useSetGrantedAdmin() {
	return useAdminWrite(({ userId, admin }: { userId: string; admin: boolean }) => ({
		url: `/admin/users/${userId}/${admin ? "promote" : "demote"}`,
		init: { method: "POST" },
	}));
}

/** Make instructor sets the grant; remove instructor clears it (ADR 0026). */
export function useSetGrantedInstructor() {
	return useAdminWrite(
		({ userId, instructor }: { userId: string; instructor: boolean }) => ({
			url: `/admin/users/${userId}/${instructor ? "make-instructor" : "remove-instructor"}`,
			init: { method: "POST" },
		}),
	);
}

/**
 * The Dex user writes (ADR 0028). Each waits for the
 * list to refetch before its caller hears of success, so the caller can move
 * focus knowing which buttons are still on the page.
 */
function useDexWrite<T, R>(run: (input: T) => Promise<R>) {
	const client = useQueryClient();
	return useMutation({
		mutationFn: run,
		onSuccess: () => client.invalidateQueries({ queryKey: ["admin"] }),
	});
}

export function useAddDexUser() {
	return useDexWrite((body: CreateDexUserRequest) =>
		request(CreateDexUserResponse, "/admin/dex-users", json("POST", body)),
	);
}

/** Invitations nobody has claimed yet (SPEC.md section 24.13). */
export function useInvitations() {
	return useQuery({
		queryKey: ["admin", "invitations"],
		queryFn: () => request(InvitationList, "/admin/invitations"),
	});
}

export function useCreateInvitation() {
	return useDexWrite((body: CreateInvitationRequest) =>
		request(CreateInvitationResponse, "/admin/invitations", json("POST", body)),
	);
}

/** Email a waiting invitation again (SPEC.md section 5.3). */
export function useResendInvitation() {
	return useMutation({
		mutationFn: ({ id }: { id: string }) =>
			request(z.undefined(), `/admin/invitations/${id}/send`, { method: "POST" }),
	});
}

export function useRevokeInvitation() {
	return useDexWrite(({ id }: { id: string }) =>
		request(Invitation, `/admin/invitations/${id}/revoke`, { method: "POST" }),
	);
}

/** Check an import file; nothing is created (SPEC.md section 5.1). */
export function usePreviewImport() {
	return useMutation({
		mutationFn: (body: AccountImportRequest) =>
			request(
				AccountImportPreview,
				"/admin/accounts/import/preview",
				json("POST", body),
			),
	});
}

/** Create the valid rows of the same file, checked again by the server. */
export function useConfirmImport() {
	return useDexWrite((body: AccountImportRequest) =>
		request(AccountImportResult, "/admin/accounts/import", json("POST", body)),
	);
}

export function useResetDexPassword() {
	return useDexWrite(({ userId }: { userId: string }) =>
		request(DexPasswordResponse, `/admin/dex-users/${userId}/reset-password`, {
			method: "POST",
		}),
	);
}

export function useResetSecondFactor() {
	return useDexWrite(({ userId }: { userId: string }) =>
		request(AdminUser, `/admin/dex-users/${userId}/reset-second-factor`, {
			method: "POST",
		}),
	);
}

/** Email a 30-minute reset link to the address Dex holds (SPEC.md section 5.3). */
export function useSendResetLink() {
	return useMutation({
		mutationFn: ({ userId }: { userId: string }) =>
			request(z.undefined(), `/admin/dex-users/${userId}/send-reset-link`, {
				method: "POST",
			}),
	});
}

/** A new email or username for a Dex user, keeping the account (SPEC.md section 5.1). */
export function useEditDexUser() {
	return useDexWrite(
		({ userId, body }: { userId: string; body: UpdateDexUserRequest }) =>
			request(CreateDexUserResponse, `/admin/dex-users/${userId}`, json("PATCH", body)),
	);
}

export function useRemoveDexUser() {
	return useDexWrite(({ userId }: { userId: string }) =>
		request(AdminUser, `/admin/dex-users/${userId}/remove`, { method: "POST" }),
	);
}

/** Remove a single sign-on or LDAP account for good (SPEC.md section 24.13). */
export function useRemoveSsoUser() {
	return useDexWrite(({ userId }: { userId: string }) =>
		request(AdminUser, `/admin/users/${userId}/remove`, { method: "POST" }),
	);
}

export function useUpdateQuota() {
	return useAdminWrite(
		({ workspaceId, quota }: { workspaceId: string; quota: QuotaConfig }) => ({
			url: `/admin/workspaces/${workspaceId}/quota`,
			init: json("PUT", quota),
		}),
	);
}

/** The rebuild and reset operations; the buttons follow `capabilities`. */
export function useRebuild() {
	return useAdminWrite(
		({ workspaceId, resetDocker }: { workspaceId: string; resetDocker: boolean }) => ({
			url: `/admin/workspaces/${workspaceId}/rebuild`,
			init: json("POST", { resetDocker }),
		}),
	);
}

/** Per-workspace resource guard overrides; null removes one (ADR 0032). */
export function useUpdateGuard() {
	return useAdminWrite(
		({ workspaceId, body }: { workspaceId: string; body: UpdateGuardRequest }) => ({
			url: `/admin/workspaces/${workspaceId}/guard`,
			init: json("PUT", body),
		}),
	);
}

/** Lift a CPU or network throttle, or clear a memory flag (ADR 0032, ADR 0089). */
export function useGuardClear() {
	return useAdminWrite(
		({
			workspaceId,
			action,
		}: {
			workspaceId: string;
			action: "lift-throttle" | "lift-network-throttle" | "clear-memory-flag";
		}) => ({
			url: `/admin/workspaces/${workspaceId}/${action}`,
			init: { method: "POST" },
		}),
	);
}

/** One workspace's CPU, memory and process limits; null uses the profile (SPEC.md section 20.1). */
export function useUpdateLimits() {
	return useAdminWrite(
		({ workspaceId, body }: { workspaceId: string; body: UpdateLimitsRequest }) => ({
			url: `/admin/workspaces/${workspaceId}/limits`,
			init: json("PUT", body),
		}),
	);
}

/** Send a workspace in error back to provisioning (SPEC.md section 20.1). */
export function useReprovision() {
	return useAdminWrite(({ workspaceId }: { workspaceId: string }) => ({
		url: `/admin/workspaces/${workspaceId}/reprovision`,
		init: { method: "POST" },
	}));
}

export function useResetDocker() {
	return useAdminWrite(({ workspaceId }: { workspaceId: string }) => ({
		url: `/workspaces/${workspaceId}/reset-docker`,
		init: { method: "POST" },
	}));
}
