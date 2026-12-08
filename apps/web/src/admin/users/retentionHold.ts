import { AdminUser, type SetRetentionHoldRequest } from "@portikus/contracts";
import { useToast } from "@portikus/ui";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { errorText, request } from "../../api/request.js";

/**
 * Whether the row menu offers the retention hold (SPEC.md section 25.10):
 * retention only ever deletes students, so only a student gets one; an
 * account that still carries a hold can always have it cleared.
 */
export function holdApplies(user: Pick<AdminUser, "role" | "retentionHold">): boolean {
	return user.role === "student" || user.retentionHold;
}

export function holdMenuText(held: boolean): string {
	return held ? "Release data hold" : "Hold student data";
}

/**
 * Set or clear one account's retention hold, then refresh the list so the
 * row's tag follows, and say how it went in a toast.
 */
export function useRetentionHold() {
	const client = useQueryClient();
	const toast = useToast();
	const mutation = useMutation({
		mutationFn: ({ userId, hold }: { userId: string; hold: boolean }) =>
			request(AdminUser, `/admin/users/${userId}/retention-hold`, {
				method: "PUT",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ hold } satisfies SetRetentionHoldRequest),
			}),
		onSettled: () => client.invalidateQueries({ queryKey: ["admin"] }),
	});

	function set(user: Pick<AdminUser, "id" | "displayName">, hold: boolean) {
		if (mutation.isPending) return;
		mutation.mutate(
			{ userId: user.id, hold },
			{
				onSuccess: () =>
					toast.show({
						tone: "success",
						title: hold
							? `${user.displayName}'s data is held`
							: `Released the hold on ${user.displayName}'s data`,
						children: hold
							? "Retention will not delete this account until the hold is released."
							: "Retention applies again, starting with a fresh 30-day email notice.",
					}),
				onError: (error) =>
					toast.show({
						tone: "danger",
						title: hold ? "Could not hold the data" : "Could not release the hold",
						children: errorText(error),
					}),
			},
		);
	}

	return { set, pending: mutation.isPending };
}
