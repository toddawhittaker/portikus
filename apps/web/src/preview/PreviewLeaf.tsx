/**
 * One Preview tab (SPEC.md §14.6, §14.8, BROWSER-HANDLING.md §12).
 *
 * This page spends the bootstrap ticket the API mints with a fetch of its
 * own, which sets the preview session cookie on the preview host, and then
 * points the frame at the ticket-free wrapper page, so the student's
 * application is what the frame ends up showing. Nothing about the
 * application is rewritten, stripped or proxied here.
 */

import type { PreviewEmbeddableResponse } from "@portikus/contracts";
import {
	Button,
	ConfirmDialog,
	ConfirmDialogRoot,
	EmptyState,
	IconButton,
	Menu,
	MenuItem,
	MenuLabel,
	MenuRadioGroup,
	MenuRadioItem,
	MenuRoot,
	MenuSeparator,
	MenuTrigger,
	Toggletip,
	useToast,
} from "@portikus/ui";
import { useNavigate } from "@tanstack/react-router";
import { useCallback, useEffect, useRef, useState } from "react";
import { ApiError, errorText } from "../api/request.js";
import { PORT_REFUSED_TEXT } from "../links.js";
import { useListening } from "../running/services.js";
import {
	bootstrapEmbedded,
	clearPreviewOriginData,
	type Grant,
	openPreviewInNewTab,
	probeEmbeddable,
	requestGrant,
	resetPreviewData,
	UntrustedPreviewError,
} from "./grants.js";
import { attachPreviewHistory, type PreviewHistory } from "./history.js";
import { focusAgentInput } from "./pick/focusAgent.js";
import { PickControl } from "./pick/PickControl.js";
import { usePickMode } from "./pick/usePickMode.js";
import { PREVIEW_FRAME_ALLOW } from "./previewAllow.js";
import "./preview.css";

/**
 * How long the frame has to report that it loaded before the tab assumes
 * the application refused to be embedded. This is the fallback: the control
 * plane's framing probe is what normally catches a refusal, and this catches
 * a frame that goes nowhere for some other reason. Because a very slow
 * application (a first `next dev` compile) can be guessed wrong, the frame
 * stays mounted behind the notice and a late load clears it.
 */
const LOAD_TIMEOUT_MS = 8_000;

/**
 * How long a listening port may be missing from the list before an open
 * preview gives up on it. The registry reports an empty list for up to two
 * seconds after the API restarts, and that must not reload a running
 * application (SPEC.md §14.8).
 */
const LISTENING_GRACE_MS = 3_000;

/** The viewport widths the toolbar offers (BROWSER-HANDLING.md §12). */
const WIDTHS = ["fit", "375", "768", "1024", "1440"] as const;
type Width = (typeof WIDTHS)[number];

/** A spent embedded grant and the ticket-free address its frame opens. */
type FramedGrant = Grant & { frameUrl: string };

type State =
	| { status: "connecting" }
	| { status: "available"; grant: FramedGrant }
	| { status: "inactive" }
	| { status: "unauthorized" }
	/**
	 * `probed` is true when the control plane asked the application and it
	 * refused framing. A load event must not clear that: the browser fires one
	 * for a refused navigation too.
	 */
	| { status: "blocked"; grant: FramedGrant; probed: boolean }
	/**
	 * The application answered, but its development server refuses the
	 * preview host and says which setting would allow it.
	 */
	| {
			status: "host-refused";
			grant: FramedGrant;
			refusedHost: string;
			server: RefusedServer;
	  }
	/** The preview policy does not allow this port (PREVIEW_PORT_NOT_ALLOWED). */
	| { status: "port-refused" }
	| { status: "error"; message: string };

/** The development servers whose refusal the control plane recognises. */
type RefusedServer = NonNullable<PreviewEmbeddableResponse["refusedServer"]>;

/** What each server calls the setting, and where it lives. */
const ALLOWED_HOSTS_SETTING: Record<
	RefusedServer,
	{ name: string; file: string; line: (suffix: string) => string }
> = {
	// Vite 6.0.9 and later (also 5.4.12 and 4.5.6) read the workspace's
	// allow-list variable, so only an older Vite or a server started without
	// it gets here.
	vite: {
		name: "Vite",
		file: "vite.config.js",
		line: (suffix) => `server: { allowedHosts: ["${suffix}"] }`,
	},
	// Port 0 makes the hot-reload socket use the page's own address.
	"webpack-dev-server": {
		name: "webpack-dev-server",
		file: "webpack.config.js, or vue.config.js for Vue CLI",
		line: (suffix) =>
			`devServer: { allowedHosts: ["${suffix}"], client: { webSocketURL: "auto://0.0.0.0:0/ws" } }`,
	},
	// Without the trusted origin every form, the admin login included, fails
	// Django's CSRF check behind https.
	django: {
		name: "Django",
		file: "settings.py",
		line: (suffix) =>
			`ALLOWED_HOSTS += ["${suffix}"]; CSRF_TRUSTED_ORIGINS = ["https://*${suffix}"]`,
	},
	rails: {
		name: "Rails",
		file: "config/environments/development.rb",
		line: (suffix) => `config.hosts << "${suffix}"`,
	},
};

/** The grant a state is showing, if it has one. */
function grantOf(state: State): FramedGrant | null {
	switch (state.status) {
		case "available":
		case "blocked":
		case "host-refused":
			return state.grant;
		default:
			return null;
	}
}

/**
 * The preview suffix as an allow-list entry: the refused host without its
 * workspace label, so one line covers every port and every project.
 */
function suffixOf(refusedHost: string): string {
	const dot = refusedHost.indexOf(".");
	return dot === -1 ? refusedHost : refusedHost.slice(dot);
}

/** The one line that lets this server accept every preview host. */
function allowedHostsLine(server: RefusedServer, refusedHost: string): string {
	return ALLOWED_HOSTS_SETTING[server].line(suffixOf(refusedHost));
}

/** What a screen reader hears as the preview changes state. */
function announcement(state: State, port: number): string {
	switch (state.status) {
		case "connecting":
			return `Connecting to port ${port}`;
		case "available":
			return `Showing port ${port}`;
		case "inactive":
			return `Nothing is running on port ${port}`;
		case "unauthorized":
			return "You cannot preview this workspace";
		case "port-refused":
			return `Port ${port} cannot be previewed`;
		case "error":
			return "That preview did not open";
		case "host-refused":
			return "Your dev server is refusing the preview host";
		case "blocked":
			return "This application cannot be embedded";
	}
}

export interface PreviewLeafProps {
	workspaceId: string;
	port: number;
	visible: boolean;
	/** Bring the Running surface into view (BROWSER-HANDLING.md §12). */
	onShowRunning: () => void;
	/** Open the port picker in place of this tab, for a port that is refused. */
	onChoosePort: () => void;
}

export function PreviewLeaf({
	workspaceId,
	port,
	visible,
	onShowRunning,
	onChoosePort,
}: PreviewLeafProps) {
	const toast = useToast();
	const listening = useListening();
	const [state, setState] = useState<State>({ status: "connecting" });
	const [width, setWidth] = useState<Width>("fit");
	/** The frame address that has reported a load, if any. */
	const [loadedUrl, setLoadedUrl] = useState<string | null>(null);
	const frame = useRef<HTMLIFrameElement | null>(null);
	const statusRef = useRef<State["status"]>("connecting");
	/** True while a grant request is out, so a flickering list cannot start a second. */
	const granting = useRef(false);
	const history = useRef<PreviewHistory | null>(null);
	/** Shown on Back once a press found nothing to go back to. */
	const [backHint, setBackHint] = useState<string | undefined>(undefined);

	// The anchor entry that keeps Back away from the Portikus document goes in
	// as soon as the tab exists (BROWSER-HANDLING.md §12). The guard itself
	// belongs to the document, not to this tab, so closing the tab lets go of
	// nothing but the reference.
	useEffect(() => {
		history.current = attachPreviewHistory(`${workspaceId}:${port}`, window);
		return () => {
			history.current = null;
		};
	}, [workspaceId, port]);

	function goBack() {
		setBackHint(history.current?.back() ? undefined : "Nothing to go back to");
	}

	function goForward() {
		setBackHint(undefined);
		history.current?.forward();
	}

	/** Whether the API says something is listening on this port. */
	const isListening = listening.services.some((service) => service.port === port);

	const connect = useCallback(async () => {
		setState({ status: "connecting" });
		try {
			granting.current = true;
			let grant: FramedGrant;
			try {
				const granted = await requestGrant(workspaceId, port, "embedded");
				grant = { ...granted, frameUrl: await bootstrapEmbedded(granted) };
			} finally {
				granting.current = false;
			}
			setState({ status: "available", grant });
			// Ask whether the application allows framing. The browser gives the
			// parent page no way to see a refusal for itself: Chromium fires the
			// frame's load event even for a navigation it refused, which is why
			// the timeout below cannot be the only signal.
			let verdict: Awaited<ReturnType<typeof probeEmbeddable>>;
			try {
				verdict = await probeEmbeddable(workspaceId, port);
			} catch {
				// A failed probe is not a refusal; the timeout still applies.
				return;
			}
			// An application that did not answer may simply be starting up, so
			// only a real refusal short-circuits the timeout.
			if (verdict.embeddable || verdict.reason === "unreachable") return;
			// A development server that refuses the preview host is a
			// different problem, with a setting the student can fix.
			const refused =
				verdict.reason === "host-refused" &&
				verdict.refusedHost &&
				verdict.refusedServer
					? { host: verdict.refusedHost, server: verdict.refusedServer }
					: null;
			// The grant this probe was made for must still be the one on
			// screen; a later connect replaced it otherwise.
			setState((current) => {
				if (current.status !== "available" || current.grant !== grant) return current;
				if (refused) {
					return {
						status: "host-refused",
						grant,
						refusedHost: refused.host,
						server: refused.server,
					};
				}
				return { status: "blocked", grant, probed: true };
			});
		} catch (error) {
			// A refused port is about the port, not about the student, so it
			// gets its own state instead of the sign-in wording.
			if (error instanceof ApiError && error.code === "PREVIEW_PORT_NOT_ALLOWED") {
				setState({ status: "port-refused" });
				return;
			}
			if (error instanceof ApiError && error.status === 403) {
				setState({ status: "unauthorized" });
				return;
			}
			setState({
				status: "error",
				// An address that failed the destination check is never opened.
				message:
					error instanceof UntrustedPreviewError ? error.message : errorText(error),
			});
		}
	}, [workspaceId, port]);

	// The reconnect effect below reads the status without depending on it, so
	// that a change in the listening list is the only thing that can run it.
	useEffect(() => {
		statusRef.current = state.status;
	}, [state.status]);

	// Ask for a grant when the tab opens, and again when the port starts
	// listening after it was not (SPEC.md §14.8).
	// Until the first list is in, the tab says it is connecting rather than
	// guessing: a saved preview must not ask for a grant for a port that
	// stopped listening while the workspace was away (SPEC.md §14.8).
	useEffect(() => {
		if (!listening.loaded) return;
		// A refused port stays refused whether or not it is listening.
		if (statusRef.current === "port-refused") return;
		const showing =
			statusRef.current === "available" ||
			statusRef.current === "blocked" ||
			statusRef.current === "host-refused";
		if (isListening) {
			// An open preview is already pointed at this port; re-granting here
			// would reload the application for nothing.
			if (showing || statusRef.current === "unauthorized") return;
			if (granting.current) return;
			void connect();
			return;
		}
		if (!showing) {
			setState({ status: "inactive" });
			return;
		}
		const timer = setTimeout(
			() => setState({ status: "inactive" }),
			LISTENING_GRACE_MS,
		);
		return () => clearTimeout(timer);
	}, [listening.loaded, isListening, connect]);

	// A frame that never loads while the port is listening is taken to have
	// been refused embedding; see LOAD_TIMEOUT_MS. The guess is not made twice
	// for a frame that has already reported a load.
	useEffect(() => {
		if (state.status !== "available") return;
		const grant = state.grant;
		if (loadedUrl === grant.frameUrl) return;
		const timer = setTimeout(() => {
			setState({ status: "blocked", grant, probed: false });
		}, LOAD_TIMEOUT_MS);
		return () => clearTimeout(timer);
	}, [state, loadedUrl]);

	function onFrameLoad() {
		// A load can be a late echo of an earlier Back, so the hint goes only
		// when there really is something to go back to again.
		if (history.current?.canGoBack()) setBackHint(undefined);
		// Any pick in progress belongs to the old page.
		pick.stop();
		// The wrapper page's own load waits for the app's frame inside it, so
		// this event means the app loaded whether or not it is shown through
		// the wrapper.
		if (state.status !== "available" && state.status !== "blocked") return;
		setLoadedUrl(state.grant.frameUrl);
		// A slow application that finally loaded was not refusing to be
		// embedded after all. An application the control plane asked directly
		// is another matter: the browser fires this event for the refused
		// navigation as well, so that verdict stands.
		if (state.status === "blocked" && !state.probed)
			setState({ status: "available", grant: state.grant });
	}

	function onFrameError() {
		if (state.status === "available") {
			setState({ status: "blocked", grant: state.grant, probed: false });
		}
	}

	/**
	 * Open the preview as a browser tab. The blank tab is opened from the
	 * click itself, because a popup blocker only allows a window a user
	 * gesture opened, and the grant arrives too late for that. No window
	 * feature is asked for: both `noopener` and `noreferrer` (which implies
	 * `noopener`) make Chromium return null, which orphans the blank tab and
	 * leaves the student with two tabs once the grant arrives. Clearing
	 * `opener` on the handle cuts the back-reference instead.
	 */
	async function openInNewTab() {
		if (await openPreviewInNewTab(workspaceId, port)) return;
		toast.show({
			tone: "danger",
			title: "That preview could not be opened",
			children: "Check that your application is still running, then try again.",
		});
	}

	/** Copy the allow-list line, so the student can paste it into the config. */
	async function copyAllowedHosts() {
		if (state.status !== "host-refused") return;
		try {
			await navigator.clipboard.writeText(
				allowedHostsLine(state.server, state.refusedHost),
			);
			toast.show({ tone: "neutral", title: "Setting copied" });
		} catch {
			toast.show({ tone: "danger", title: "That setting could not be copied" });
		}
	}

	async function copyUrl() {
		const origin = grantOf(state)?.previewOrigin ?? null;
		if (!origin) return;
		try {
			await navigator.clipboard.writeText(origin);
			toast.show({
				tone: "neutral",
				title: "Preview link copied",
				children: "This link only works while you are signed in.",
			});
		} catch {
			toast.show({ tone: "danger", title: "That link could not be copied" });
		}
	}

	/**
	 * Reset in three steps (BROWSER-HANDLING.md §16.4): revoke the workspace's
	 * preview sessions, ask the preview origin to clear the browser data it
	 * holds, then take a fresh grant and re-bootstrap the frame.
	 */
	async function resetData() {
		const origin = grantOf(state)?.previewOrigin ?? null;
		try {
			await resetPreviewData(workspaceId);
			if (origin) await clearPreviewOriginData(origin);
		} catch {
			toast.show({ tone: "danger", title: "The preview data could not be reset" });
			return;
		}
		toast.show({ tone: "success", title: "Preview data reset" });
		void connect();
	}

	const [confirmingReset, setConfirmingReset] = useState(false);
	const showingGrant = grantOf(state);
	const framed = state.status === "available" || state.status === "blocked";
	const navigate = useNavigate();
	const pick = usePickMode({
		frame,
		previewOrigin: framed ? state.grant.previewOrigin : null,
		frameKey: framed ? state.grant.frameUrl : null,
		port,
		// Show the agent that got the pick, the way its row in the left pane
		// does, and give it the keyboard. The toast is announced outside this
		// pane, which the switch hides (SPEC.md §25.8).
		onDelivered: (target, label) => {
			toast.show({ tone: "success", title: `Picked element sent to ${label}` });
			void Promise.resolve(
				navigate({
					to: ".",
					search: (previous: Record<string, unknown>) => ({
						...previous,
						tab: target.terminalId,
					}),
				}),
			).then(() => focusAgentInput(target.terminalId));
		},
		onError: (error) =>
			toast.show({
				tone: "danger",
				title: "That element could not be sent",
				children: errorText(error),
			}),
	});
	const host = showingGrant ? new URL(showingGrant.previewOrigin).host : `port ${port}`;

	return (
		<div
			className="pk-preview"
			data-testid={`preview-pane-${port}`}
			data-state={state.status}
			data-picking={pick.state === "picking" ? "" : undefined}
			hidden={!visible}
		>
			<div className="pk-preview-bar">
				<span className="pk-preview-where">
					<span className="pk-preview-host" data-testid="preview-host" title={host}>
						{host}
					</span>
					{/* Grants go only to the workspace owner (routes/preview.ts). */}
					{showingGrant ? (
						<Toggletip label="the preview address">
							Your preview's own address. Only you can open it, after signing in to
							Portikus. It does not work for anyone else.
						</Toggletip>
					) : null}
				</span>
				{/* Always enabled: the frame is cross-origin, so whether it has
				    somewhere to go back to cannot be read. A press
				    with nothing behind it does nothing and says so. */}
				<PickControl pick={pick} ready={state.status === "available"} />
				<IconButton
					icon="arrow-left"
					label="Back"
					size="sm"
					data-testid="preview-back"
					title={backHint}
					onClick={goBack}
				/>
				<IconButton
					icon="arrow-right"
					label="Forward"
					size="sm"
					data-testid="preview-forward"
					onClick={goForward}
				/>
				<IconButton
					icon="restart"
					label="Reload preview"
					size="sm"
					data-testid="preview-reload"
					onClick={() => void connect()}
				/>
				<IconButton
					icon="external"
					label="Open preview in a new tab"
					size="sm"
					data-testid="preview-new-tab"
					onClick={() => void openInNewTab()}
				/>
				<MenuRoot>
					<MenuTrigger asChild>
						<IconButton
							icon="more"
							label="More preview actions"
							size="sm"
							data-testid="preview-more"
						/>
					</MenuTrigger>
					<Menu label="More preview actions">
						<MenuItem testId="preview-copy" onSelect={() => void copyUrl()}>
							Copy URL
						</MenuItem>
						<MenuSeparator />
						<MenuLabel>Width</MenuLabel>
						<MenuRadioGroup
							label="Width"
							value={width}
							onValueChange={(value) => setWidth(value as Width)}
						>
							{WIDTHS.map((option) => (
								<MenuRadioItem
									key={option}
									value={option}
									testId={`preview-width-${option}`}
								>
									{option === "fit" ? "Fit width" : `${option} px wide`}
								</MenuRadioItem>
							))}
						</MenuRadioGroup>
						<MenuSeparator />
						<MenuItem testId="preview-reset" onSelect={() => setConfirmingReset(true)}>
							Reset preview data…
						</MenuItem>
						<MenuItem testId="preview-running-link" onSelect={onShowRunning}>
							Show in Running
						</MenuItem>
					</Menu>
				</MenuRoot>
			</div>

			{/* Always rendered, so each change is announced rather than missed. */}
			<p className="pk-visually-hidden" role="status" data-testid="preview-status">
				{pick.state === "picking"
					? pick.hoverLabel || "Picking an element. Press Escape to stop."
					: pick.notice || announcement(state, port)}
			</p>

			<div className="pk-preview-body">
				{/* Every state but the frame itself is one compact stack, centred
				    in the pane rather than spread down it. */}
				{state.status === "connecting" ? (
					<div className="pk-preview-state">
						<p className="pk-preview-note" data-testid="preview-connecting">
							Connecting to port {port}…
						</p>
					</div>
				) : null}

				{state.status === "inactive" ? (
					<div className="pk-preview-state">
						<EmptyState
							icon="preview"
							title={`Nothing is running on port ${port}`}
							actions={
								<Button
									size="sm"
									variant="secondary"
									data-testid="preview-retry"
									onClick={() => void connect()}
								>
									Retry
								</Button>
							}
						>
							<span data-testid="preview-inactive">
								Nothing is currently listening on port {port}. Start your application to
								reconnect this preview.
							</span>
						</EmptyState>
					</div>
				) : null}

				{state.status === "unauthorized" ? (
					<div className="pk-preview-state">
						<EmptyState icon="lock" title="You cannot preview this workspace">
							<span data-testid="preview-unauthorized">
								Ask your instructor if you think you should have access.
							</span>
						</EmptyState>
					</div>
				) : null}

				{/* No Try again: the port will be refused every time. The
				    sentence follows the API defaults (PREVIEW_PORT_MIN 1024,
				    PREVIEW_DENIED_PORTS 22, 2375, 2376 and 5432, plus the agent's port). */}
				{state.status === "port-refused" ? (
					<div className="pk-preview-state">
						<EmptyState
							icon="alert"
							title={`Port ${port} cannot be previewed`}
							actions={
								<Button
									size="sm"
									variant="secondary"
									data-testid="preview-choose-port"
									onClick={onChoosePort}
								>
									Choose another port…
								</Button>
							}
						>
							<span data-testid="preview-port-refused">{PORT_REFUSED_TEXT}</span>
						</EmptyState>
					</div>
				) : null}

				{state.status === "error" ? (
					<div className="pk-preview-state">
						<EmptyState
							icon="alert"
							title="That preview did not open"
							actions={
								<Button
									size="sm"
									variant="secondary"
									data-testid="preview-retry"
									onClick={() => void connect()}
								>
									Try again
								</Button>
							}
						>
							<span data-testid="preview-error">{state.message}</span>
						</EmptyState>
					</div>
				) : null}

				{/* The development server answered, but it refuses the preview
				    host. The student can allow it in one line. */}
				{state.status === "host-refused" ? (
					<div className="pk-preview-state">
						<EmptyState
							icon="alert"
							title="Your dev server is refusing the preview host"
							actions={
								<>
									<Button
										size="sm"
										variant="secondary"
										data-testid="preview-refused-copy"
										onClick={() => void copyAllowedHosts()}
									>
										Copy
									</Button>
									<Button
										size="sm"
										variant="secondary"
										data-testid="preview-retry"
										onClick={() => void connect()}
									>
										Retry
									</Button>
								</>
							}
						>
							<span data-testid="preview-refused">
								{ALLOWED_HOSTS_SETTING[state.server].name} turned away{" "}
								{state.refusedHost} because that host is not in its allow-list. Add this
								line to {ALLOWED_HOSTS_SETTING[state.server].file}, restart the server,
								then retry.
							</span>
							<code className="pk-preview-config" data-testid="preview-refused-line">
								{allowedHostsLine(state.server, state.refusedHost)}
							</code>
						</EmptyState>
					</div>
				) : null}

				{/* An overlay, not a replacement: the frame underneath keeps the
				    load it started, so a slow application can still arrive. */}
				{state.status === "blocked" ? (
					<div className="pk-preview-overlay">
						<div className="pk-preview-state">
							<EmptyState
								icon="alert"
								title="This application cannot be embedded"
								actions={
									<Button
										size="sm"
										variant="secondary"
										data-testid="preview-blocked-new-tab"
										onClick={() => void openInNewTab()}
									>
										Open in new tab
									</Button>
								}
							>
								<span data-testid="preview-blocked">
									Your application asks browsers not to show it inside another page.
									Open it in a new tab instead.
								</span>
							</EmptyState>
						</div>
					</div>
				) : null}

				{state.status === "available" || state.status === "blocked" ? (
					<iframe
						ref={frame}
						key={state.grant.frameUrl}
						className="pk-preview-frame"
						data-testid="preview-frame"
						title={`Preview of port ${port}`}
						src={state.grant.frameUrl}
						style={width === "fit" ? undefined : { maxWidth: `${width}px` }}
						onLoad={onFrameLoad}
						onError={onFrameError}
						sandbox="allow-scripts allow-same-origin allow-forms allow-modals allow-popups allow-downloads allow-pointer-lock"
						referrerPolicy="no-referrer"
						allow={PREVIEW_FRAME_ALLOW}
					/>
				) : null}
			</div>

			<ConfirmDialogRoot open={confirmingReset} onOpenChange={setConfirmingReset}>
				<ConfirmDialog
					testId="dialog-preview-reset"
					title="Reset preview data?"
					description="The preview signs in again with a fresh session."
					lost={["the cookies, storage and service workers this preview holds"]}
					survives={["your application and its files"]}
					confirmLabel="Reset preview data"
					destructive={false}
					onConfirm={() => {
						setConfirmingReset(false);
						void resetData();
					}}
				/>
			</ConfirmDialogRoot>
		</div>
	);
}
