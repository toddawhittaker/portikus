import { Link } from "@tanstack/react-router";
import { useEffect, useRef } from "react";
import { StandalonePage } from "./StandalonePage.js";

/**
 * Shown when the server says there is no such workspace for this person. It
 * reads the same for another person's workspace and for an address that was
 * never a workspace, so it never reveals which (SPEC.md §5.2).
 */
export function WorkspaceNotFound({ administrator }: { administrator: boolean }) {
	const heading = useRef<HTMLHeadingElement>(null);
	useEffect(() => heading.current?.focus(), []);
	return (
		<StandalonePage title="Workspace not found" testId="page-workspace-not-found">
			<div className="flex flex-col gap-2">
				<h1 id="page-title" className="pk-text-display" tabIndex={-1} ref={heading}>
					Workspace not found
				</h1>
				<p className="pk-text-body">
					This workspace doesn't exist or isn't available to you.
				</p>
			</div>
			<div className="pk-actions">
				{/* An administrator has no workspace of their own until they open one, so "/" would only reach Administration. */}
				<Link
					to={administrator ? "/admin" : "/"}
					data-testid="open-my-workspace"
					className="pk-btn pk-focus-ring inline-flex h-[var(--size-control-lg)] items-center justify-center rounded-sm bg-accent-fill px-5 font-medium text-[15px] text-on-accent-fill no-underline hover:bg-accent-fill-hover active:bg-accent-fill-active"
				>
					{administrator ? "Go to Administration" : "Open my workspace"}
				</Link>
			</div>
		</StandalonePage>
	);
}
