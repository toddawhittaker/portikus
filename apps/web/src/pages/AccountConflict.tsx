import { useEffect, useRef } from "react";
import { StandalonePage } from "./StandalonePage.js";

/**
 * A sign-in whose ID an account of the site's earlier sign-in provider
 * already has lands here, invitation or not (SPEC.md section 24.13). The
 * administrators are told; the binding is never loosened.
 */
export function AccountConflict() {
	const heading = useRef<HTMLHeadingElement>(null);
	useEffect(() => heading.current?.focus(), []);
	return (
		<StandalonePage title="Sign-in conflict" testId="page-account-conflict">
			<h1 id="page-title" className="pk-text-display" tabIndex={-1} ref={heading}>
				An older account uses this sign-in
			</h1>
			<p className="pk-text-body">
				This site changed its sign-in provider, and an account made under the earlier
				one has the same ID as you. You are not signed in. Ask your administrator for
				help; they have been told.
			</p>
			<p className="pk-text-body pk-muted">
				If you have an invitation, it will work once they have sorted this out. Then
				sign in again.
			</p>
			<div className="pk-actions">
				<a className="pk-link" href="/">
					Back to sign in
				</a>
			</div>
		</StandalonePage>
	);
}
