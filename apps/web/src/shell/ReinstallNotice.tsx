import { ReinstallNote, reinstallCommand, reinstallRunLine } from "@portikus/contracts";
import { Button, Icon, IconButton, useToast } from "@portikus/ui";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Fragment, type RefObject, useState } from "react";
import { z } from "zod";
import { request } from "../api/request.js";
import { useFocusFallback } from "./useFocusFallback.js";
import { useRunReinstall } from "./useRunReinstall.js";

export const REINSTALL_LEAD =
	"Packages you had installed with sudo apt were removed when your workspace was rebuilt";

function noteKey(workspaceId: string) {
	return ["workspaces", workspaceId, "reinstall-note"];
}

/** How often the list is asked again while packages are still missing. */
const MISSING_REFETCH_MS = 15_000;

/** Ask again every 15 s while dpkg still lacks something; stop once nothing is missing. */
export function missingRefetchInterval(
	note: ReinstallNote | undefined,
): number | false {
	return note && note.missing.length > 0 ? MISSING_REFETCH_MS : false;
}

/**
 * What the workspace says about the student's apt list: `packages`, the
 * notice's, and `missing`, everything on the list that dpkg lacks, which
 * stays after a dismissal. The notice, the page's always-mounted status
 * region and the workspace dialog share one cached query.
 */
export function useReinstallNote(workspaceId: string, running: boolean): ReinstallNote {
	const note = useQuery({
		queryKey: noteKey(workspaceId),
		queryFn: () => request(ReinstallNote, `/workspaces/${workspaceId}/reinstall-note`),
		enabled: running,
		// Asked again each time the workspace starts, which is when a rebuild shows.
		refetchOnWindowFocus: false,
		// While something is missing, so the lists empty once dpkg shows it installed.
		refetchInterval: (query) => missingRefetchInterval(query.state.data),
		// The agent may still be starting when the workspace first reads running.
		retry: 4,
	});
	return note.data ?? { packages: [], missing: [] };
}

/** The packages a rebuild removed, which the notice lists until it is dismissed. */
export function useReinstallPackages(workspaceId: string, running: boolean): string[] {
	return useReinstallNote(workspaceId, running).packages;
}

/** The words for the page's always-mounted status region. */
export function reinstallAnnouncement(packages: string[]): string {
	if (packages.length === 0) return "";
	return `${REINSTALL_LEAD}: ${packages.join(", ")}.`;
}

/**
 * After a rebuild, lists the packages the student had added with apt that
 * are gone now, with the line that puts them back (SPEC.md §22.3, ADR 0042).
 * Dismissing it asks the workspace to forget the list's old image, so it
 * stays gone.
 */
export function ReinstallNotice({
	workspaceId,
	projectId,
	running,
	fallbackFocus,
}: {
	workspaceId: string;
	/** The open project, where Run now opens its terminal. */
	projectId: string | undefined;
	running: boolean;
	/** Takes focus once the notice is dismissed. */
	fallbackFocus?: RefObject<HTMLElement | null>;
}) {
	const queryClient = useQueryClient();
	const toast = useToast();
	const ref = useFocusFallback<HTMLDivElement>(fallbackFocus);
	const packages = useReinstallPackages(workspaceId, running);
	const dismiss = useMutation({
		mutationFn: () =>
			request(z.unknown(), `/workspaces/${workspaceId}/reinstall-note/dismiss`, {
				method: "POST",
			}),
		onSuccess: () => {
			// The notice goes; the dialog's list of what dpkg lacks stays.
			queryClient.setQueryData<ReinstallNote>(noteKey(workspaceId), (old) => ({
				packages: [],
				missing: old?.missing ?? [],
			}));
			fallbackFocus?.current?.focus();
		},
		onError: () => {
			toast.show({ tone: "danger", title: "The notice could not be dismissed." });
		},
	});

	if (!running || packages.length === 0) return null;
	return (
		<div ref={ref} className="pk-notice" data-testid="reinstall-notice">
			<span className="pk-notice-icon">
				<Icon name="info" size="md" />
			</span>
			<div className="pk-notice-main">
				<p
					className="pk-notice-title [overflow-wrap:anywhere]"
					data-testid="reinstall-title"
				>
					{REINSTALL_LEAD}:{" "}
					{packages.map((name, index) => (
						<Fragment key={name}>
							{index > 0 ? ", " : null}
							<code className="font-mono text-sm">{name}</code>
						</Fragment>
					))}
					.
				</p>
				<p className="pk-notice-body">Reinstall them with:</p>
				<ReinstallCommand packages={packages} testIdPrefix="reinstall" />
				<RunNowButton
					packages={packages}
					workspaceId={workspaceId}
					projectId={projectId}
					testId="reinstall-run"
				/>
			</div>
			<div className="pk-notice-actions">
				<IconButton
					icon="x"
					size="sm"
					label="Dismiss the reinstall notice"
					data-testid="reinstall-dismiss"
					onClick={() => {
						if (!dismiss.isPending) dismiss.mutate();
					}}
				/>
			</div>
		</div>
	);
}

/**
 * The `sudo apt install …` line in a block with a copy icon button, shown on
 * hover, on keyboard focus and on any touch pointer (SPEC.md §22.3, §25.8).
 * The notice and the workspace dialog each use it, with their own test ids.
 */
export function ReinstallCommand({
	packages,
	testIdPrefix,
}: {
	packages: string[];
	testIdPrefix: string;
}) {
	const toast = useToast();
	const command = reinstallCommand(packages);

	async function copy() {
		try {
			await navigator.clipboard.writeText(command);
			toast.show({ tone: "success", title: "Command copied" });
		} catch {
			toast.show({
				tone: "danger",
				title: "Could not copy. Select the command instead.",
			});
		}
	}

	return (
		<div className="group relative">
			<code
				className="pk-techdetail select-all block [overflow-wrap:anywhere]"
				// Room for the copy button; .pk-techdetail sets padding outside the utility layer.
				style={{
					paddingInlineEnd: "calc(var(--size-control-sm) + var(--space-3))",
				}}
				data-testid={`${testIdPrefix}-command`}
			>
				{command}
			</code>
			{/* Shown on hover and focus, and always on a device with no hover or any touch pointer. */}
			<span
				className="absolute end-1 top-1 opacity-0 transition-opacity duration-[var(--duration-fast)] group-hover:opacity-100 group-focus-within:opacity-100 [@media(hover:none),(any-pointer:coarse)]:opacity-100"
				data-testid={`${testIdPrefix}-copy-wrap`}
			>
				<IconButton
					icon="copy"
					size="sm"
					label="Copy command"
					data-testid={`${testIdPrefix}-copy`}
					onClick={() => void copy()}
				/>
			</span>
		</div>
	);
}

/**
 * **Run now**: opens a terminal in the current project and types the same
 * line with `-y`, so the student watches it run and sees any error
 * (SPEC.md §22.3). Offered only when a project is open and every name is a
 * Debian package name.
 * `beforeRun` lets a dialog close first, so focus lands in the terminal.
 */
export function RunNowButton({
	packages,
	workspaceId,
	projectId,
	testId,
	beforeRun,
}: {
	packages: string[];
	workspaceId: string;
	projectId: string | undefined;
	testId: string;
	beforeRun?: () => void;
}) {
	const run = useRunReinstall(workspaceId, projectId);
	const [busy, setBusy] = useState(false);
	const line = reinstallRunLine(packages);
	// A terminal belongs to a project, so with none open there is nowhere to run it.
	if (line === null || projectId === undefined) return null;
	return (
		<Button
			size="sm"
			className="self-start justify-self-start"
			data-testid={testId}
			aria-disabled={busy || undefined}
			onClick={() => {
				if (busy) return;
				setBusy(true);
				beforeRun?.();
				void run(packages).finally(() => setBusy(false));
			}}
		>
			Run now
		</Button>
	);
}
