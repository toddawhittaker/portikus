import { type RestoreNoticeAccount, RestoreNoticeResponse } from "@portikus/contracts";
import { Button, Icon, useToast } from "@portikus/ui";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useId } from "react";
import { z } from "zod";
import { request } from "../api/request.js";
import { focusAdminHeading } from "./AdminSection.js";

const NOTICE_KEY = ["admin", "restore-notice"] as const;

const WHEN = new Intl.DateTimeFormat(undefined, {
	dateStyle: "medium",
	timeStyle: "short",
});
const DAY = new Intl.DateTimeFormat(undefined, { dateStyle: "medium" });

const ROLE_LABEL: Record<RestoreNoticeAccount["role"], string> = {
	administrator: "Administrator",
	instructor: "Instructor",
	student: "Student",
};

function AccountList({
	title,
	accounts,
	testId,
	showRole,
}: {
	title: string;
	accounts: RestoreNoticeAccount[];
	testId: string;
	showRole: boolean;
}) {
	return (
		<details className="group min-w-0" data-testid={testId}>
			<summary className="inline-flex cursor-pointer list-none items-center gap-1 text-sm font-semibold [&::-webkit-details-marker]:hidden">
				<Icon name="chevron-right" size="sm" className="group-open:rotate-90" />
				{title} ({accounts.length})
			</summary>
			{accounts.length === 0 ? (
				<p className="m-0 mt-1 text-sm text-ink-muted">None.</p>
			) : (
				<ul className="m-0 mt-1 grid list-none gap-0.5 p-0 text-sm">
					{accounts.map((account) => (
						<li key={account.id} className="[overflow-wrap:anywhere]">
							<span className="font-medium">{account.displayName}</span>
							{account.email ? (
								<span className="text-ink-muted">, {account.email}</span>
							) : null}
							<span className="text-ink-muted">
								{showRole ? `, ${ROLE_LABEL[account.role]}` : null}
								{account.disabledAt
									? `, disabled ${DAY.format(new Date(account.disabledAt))}`
									: null}
							</span>
						</li>
					))}
				</ul>
			)}
		</details>
	);
}

/**
 * After a whole-server restore, tells every administrator which backup the
 * site came from and which accounts to re-check, until one of them dismisses
 * it (SPEC.md 24.9).
 */
export function RestoreNotice() {
	const titleId = useId();
	const queryClient = useQueryClient();
	const toast = useToast();
	const notice = useQuery({
		queryKey: NOTICE_KEY,
		queryFn: () => request(RestoreNoticeResponse, "/admin/restore-notice"),
		refetchOnWindowFocus: false,
	}).data?.notice;
	const dismiss = useMutation({
		mutationFn: () =>
			request(z.unknown(), "/admin/restore-notice/dismiss", { method: "POST" }),
		onSuccess: () => {
			queryClient.setQueryData(NOTICE_KEY, { notice: null });
			focusAdminHeading();
		},
		onError: () => {
			toast.show({
				tone: "danger",
				title: "The restore notice could not be dismissed.",
			});
		},
	});

	if (!notice) return null;
	return (
		<section
			aria-labelledby={titleId}
			className="pk-notice pk-notice--warning mb-4 rounded-sm"
			data-testid="restore-notice"
		>
			<span className="pk-notice-icon">
				<Icon name="alert" size="md" />
			</span>
			<div className="pk-notice-main gap-2">
				<h2 id={titleId} className="pk-notice-title">
					Restored from a backup of {WHEN.format(new Date(notice.backupDate))}
				</h2>
				<p className="pk-notice-body">
					Changes made after that date are not on this server. Re-check these accounts,
					and re-apply role changes and disabled accounts from the old server's audit
					log. Every API key, invitation and reset link was cancelled by the restore.
				</p>
				<div className="grid gap-2 [grid-template-columns:repeat(auto-fit,minmax(min(16rem,100%),1fr))]">
					<AccountList
						title="Staff accounts"
						accounts={notice.staff}
						testId="restore-notice-staff"
						showRole
					/>
					<AccountList
						title="Disabled accounts"
						accounts={notice.disabled}
						testId="restore-notice-disabled"
						showRole={false}
					/>
				</div>
			</div>
			<div className="pk-notice-actions">
				<Button
					size="sm"
					aria-disabled={dismiss.isPending || undefined}
					data-testid="restore-notice-dismiss"
					onClick={() => {
						if (!dismiss.isPending) dismiss.mutate();
					}}
				>
					{dismiss.isPending ? "Dismissing…" : "Dismiss"}
				</Button>
			</div>
		</section>
	);
}
