import { Button } from "@portikus/ui";
import { useRef } from "react";

/**
 * The foot of a standalone page that holds a signed-in account: a rule and a
 * Sign out button, which posts the logout form so the session cookie clears.
 */
export function SignOutFooter() {
	const form = useRef<HTMLFormElement>(null);
	return (
		<>
			<hr className="pk-divider" />
			<div className="pk-actions">
				<Button
					variant="secondary"
					iconStart="sign-out"
					onClick={() => form.current?.requestSubmit()}
				>
					Sign out
				</Button>
			</div>
			<form ref={form} method="post" action="/auth/logout" className="hidden" />
		</>
	);
}
