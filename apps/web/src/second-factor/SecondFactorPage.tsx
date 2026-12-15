import { Button } from "@portikus/ui";
import { useQueryClient } from "@tanstack/react-query";
import { Navigate, useNavigate } from "@tanstack/react-router";
import { useEffect, useRef, useState } from "react";
import { StandalonePage } from "../pages/StandalonePage.js";
import { signOut } from "../signOut.js";
import { gatePath, type MeState, useMe } from "../useMe.js";
import { EnrolTotp } from "./EnrolTotp.js";
import { PasskeyButton } from "./PasskeyButton.js";
import { passkeysSupported, registerPasskey } from "./passkey.js";
import { RecoveryCodes } from "./RecoveryCodes.js";
import { VerifyCode } from "./VerifyCode.js";

/**
 * Two-step sign-in for an account with a Portikus password (SPEC.md
 * section 24.13): set up an authenticator app, or enter a code from it.
 * The router sends every page here while the gate holds.
 */
export function SecondFactorPage() {
	const me = useMe();
	const client = useQueryClient();
	const navigate = useNavigate();
	const signOutForm = useRef<HTMLFormElement>(null);
	const heading = useRef<HTMLHeadingElement>(null);
	// Kept here, so a refetch of the session cannot hide them before they are saved.
	const [codes, setCodes] = useState<string[] | null>(null);
	const mode = me.status === "authenticated" ? me.user.secondFactor : null;
	// The heading renders once the session loads, and changes after enrolment.
	useEffect(() => {
		if (mode !== null || codes !== null) heading.current?.focus();
	}, [mode, codes]);

	async function done() {
		// The gate is clear now; refetch so the router stops sending pages here.
		await client.refetchQueries({ queryKey: ["me"] });
		// Go to the next gate the account owes, not "/": the router would send
		// "/" there anyway, but through a loop with this page (SPEC.md sections 5.1, 24.13).
		const fresh = client.getQueryData<MeState>(["me"]);
		await navigate({ to: (fresh && gatePath(fresh)) ?? "/", replace: true });
	}

	if (me.status === "loading") return <div className="pk-root" aria-busy="true" />;
	if (me.status !== "authenticated") return <Navigate to="/" replace />;
	if (codes === null && mode === null) {
		return <Navigate to={gatePath(me) ?? "/"} replace />;
	}

	const title =
		codes !== null
			? "Save your recovery codes"
			: mode === "verify"
				? "Two-step sign-in"
				: "Set up two-step sign-in";

	return (
		<StandalonePage title={title} testId="page-second-factor">
			<div className="flex flex-col gap-2">
				<h1 id="page-title" className="pk-text-display" tabIndex={-1} ref={heading}>
					{title}
				</h1>
				<p className="pk-text-body">
					{codes !== null
						? "Each code signs you in once if you lose your phone. Keep them somewhere safe; they are not shown again."
						: mode === "verify"
							? "Enter the code from your authenticator app to finish signing in."
							: "Your Portikus password needs a second step. Set up an authenticator app on your phone, such as Google Authenticator, Microsoft Authenticator or 1Password."}
				</p>
			</div>
			{codes !== null ? (
				<RecoveryCodes codes={codes} onDone={done} />
			) : mode === "verify" ? (
				<VerifyCode onVerified={done} />
			) : (
				<>
					<EnrolTotp onEnrolled={setCodes} />
					{passkeysSupported() ? (
						<section className="grid gap-2" aria-labelledby="enrol-passkey-title">
							<h2 id="enrol-passkey-title" className="pk-text-heading">
								Or use a passkey
							</h2>
							<p className="pk-text-body m-0">
								A passkey uses this device's screen lock, or a security key, instead of
								a code.
							</p>
							<PasskeyButton
								label="Use a passkey"
								testId="enrol-passkey"
								action={async () => setCodes(await registerPasskey())}
							/>
						</section>
					) : null}
				</>
			)}
			{codes === null ? (
				<>
					<hr className="pk-divider" />
					<div className="pk-actions">
						<Button
							variant="secondary"
							iconStart="sign-out"
							onClick={() => signOut(signOutForm.current)}
						>
							Sign out
						</Button>
					</div>
					<form
						ref={signOutForm}
						method="post"
						action="/auth/logout"
						className="hidden"
					/>
				</>
			) : null}
		</StandalonePage>
	);
}
