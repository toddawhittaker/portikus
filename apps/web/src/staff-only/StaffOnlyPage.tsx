import { Navigate } from "@tanstack/react-router";
import { useEffect, useRef } from "react";
import { SignOutFooter } from "../pages/SignOutFooter.js";
import { StandalonePage } from "../pages/StandalonePage.js";
import { useMe } from "../useMe.js";

/**
 * What a student meets while an administrator has Portikus open to staff
 * only (SPEC.md sections 5.1 and 24.11): the message and Sign out, nothing
 * else. The server refuses every other student route, so no link leads
 * anywhere. The session is read again when the window regains focus, so
 * the page lets the student back in once the switch is off.
 */
export function StaffOnlyPage() {
	const me = useMe();
	const staffOnly = me.status === "authenticated" && me.user.staffOnly;
	const heading = useRef<HTMLHeadingElement>(null);

	useEffect(() => {
		if (staffOnly) heading.current?.focus();
	}, [staffOnly]);

	if (me.status === "loading") return <div className="pk-root" aria-busy="true" />;
	if (me.status !== "authenticated") return <Navigate to="/" replace />;
	// Open again, or a staff account: back to the full workspace.
	if (!me.user.staffOnly) return <Navigate to="/" replace />;

	return (
		<StandalonePage title="Staff only" testId="page-staff-only">
			<div className="flex flex-col gap-2">
				<h1 id="page-title" className="pk-text-display" tabIndex={-1} ref={heading}>
					Portikus is open to staff only right now
				</h1>
				<p className="pk-text-body m-0">
					Your work is kept. Your workspace and your projects have not been changed.
				</p>
				<p className="pk-text-body m-0">
					Try again later. This page checks again when you return to this window.
				</p>
			</div>
			<p className="pk-text-compact pk-muted m-0">
				If you need to get in sooner, ask your instructor.
			</p>
			<SignOutFooter />
		</StandalonePage>
	);
}
