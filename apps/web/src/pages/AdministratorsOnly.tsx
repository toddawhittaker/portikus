import { Link } from "@tanstack/react-router";
import { useEffect, useRef } from "react";
import { StandalonePage } from "./StandalonePage.js";

/**
 * A signed-in student or instructor opened an administration address (SPEC.md
 * §5.2). They have access to Portikus, so this says the page is not theirs and
 * offers their workspace, with no Sign out and nothing about groups.
 */
export function AdministratorsOnly() {
	const heading = useRef<HTMLHeadingElement>(null);
	useEffect(() => heading.current?.focus(), []);
	return (
		<StandalonePage title="For administrators" testId="page-administrators-only">
			<div className="flex flex-col gap-2">
				<h1 id="page-title" className="pk-text-display" tabIndex={-1} ref={heading}>
					This page is for administrators
				</h1>
				<p className="pk-text-body">
					Your account works in Portikus, but the administration pages are only open to
					administrators.
				</p>
			</div>
			<div className="pk-actions">
				<Link
					to="/"
					data-testid="open-my-workspace"
					className="pk-btn pk-focus-ring inline-flex h-[var(--size-control-lg)] items-center justify-center rounded-sm bg-accent-fill px-5 font-medium text-[15px] text-on-accent-fill no-underline hover:bg-accent-fill-hover active:bg-accent-fill-active"
				>
					Open my workspace
				</Link>
			</div>
		</StandalonePage>
	);
}
