/**
 * Settings, Preferences: the editor, terminal, notification, read-aloud and
 * appearance controls (SPEC.md §13.5). The dialog owns the drafts and the
 * saves; this page shows them and reports each change.
 */
import {
	EDITOR_SETTINGS_DEFAULTS,
	MAX_AUTO_SAVE_DELAY_SECONDS,
	MAX_READ_ALOUD_RATE,
	MAX_READ_ALOUD_VOLUME,
	MIN_AUTO_SAVE_DELAY_SECONDS,
	MIN_READ_ALOUD_RATE,
	MIN_READ_ALOUD_VOLUME,
	READ_ALOUD_RATE_STEP,
	type UpdateEditorSettingsRequest,
} from "@portikus/contracts";
import {
	Button,
	Checkbox,
	HINT_CLASS,
	LABEL_CLASS,
	Select,
	TextField,
	Toggletip,
} from "@portikus/ui";
import { useEffect, useRef, useState } from "react";
import { useEditorSettings } from "../editor/settingsQueries.js";
import {
	askDesktopPermission,
	desktopPermission,
	desktopSupported,
} from "../notifications/desktopSupport.js";
import type { ThemePreference } from "../shell/theme.js";
import { isSpeechSupported, speak } from "../voice/speak.js";
import { voiceSupported } from "../voice/useSpeechInput.js";
import { ChoiceField, ControlFrame, RangeField, useShowSetting } from "./controls.js";
import { EditorSchemeSelect } from "./EditorSchemeSelect.js";
import { SETTINGS_SECTIONS, type SettingsControl } from "./sections.js";
import { currentZoneOption, timezoneGroups } from "./timezones.js";

/** The id the Test button reads under, so closing Settings can stop only that. */
export const TEST_SAMPLE_ID = "settings-test";

const APPEARANCE_OPTIONS: { value: ThemePreference; label: string }[] = [
	{ value: "system", label: "System" },
	{ value: "light", label: "Light" },
	{ value: "dark", label: "Dark" },
];

const NOTIFICATION_OPTIONS = [
	{ value: "ask", label: "Ask me" },
	{ value: "on", label: "On" },
	{ value: "off", label: "Off" },
];

export const PREFERENCES = SETTINGS_SECTIONS.find(
	(section) => section.id === "preferences",
);

/** The auto-save delay field's text, and what the dialog does with it. */
export interface DelayField {
	text: string;
	error: string | null;
	onChange: (text: string) => void;
	onCommit: () => void;
}

export function PreferencesPane({
	highlightId,
	draft,
	change,
	appearance,
	onAppearanceChange,
	delay,
}: {
	highlightId: string | null;
	draft: UpdateEditorSettingsRequest;
	change: (body: UpdateEditorSettingsRequest) => void;
	appearance: ThemePreference;
	onAppearanceChange: (value: ThemePreference) => void;
	delay: DelayField;
}) {
	const settings = useEditorSettings();
	// While the settings are still loading the page shows the defaults, the
	// same values the editor is using until they arrive.
	const current = settings.data ?? EDITOR_SETTINGS_DEFAULTS;
	// The zone names the server accepts, so the select cannot offer one it
	// would reject. Empty until the settings arrive.
	const zones = settings.data?.timezones ?? [];
	const autoSave = draft.autoSave ?? current.autoSave;
	const wordWrap = draft.wordWrap ?? current.wordWrap;
	const terminalTheme = draft.terminalTheme ?? current.terminalTheme;
	const screenReaderMode = draft.screenReaderMode ?? current.screenReaderMode;
	const timezone = draft.timezone ?? current.timezone;
	const agentNotifications = draft.agentNotifications ?? current.agentNotifications;
	const editorScheme = draft.editorScheme ?? current.editorScheme;
	const readAloudVolume = draft.readAloudVolume ?? current.readAloudVolume;
	const readAloudRate = draft.readAloudRate ?? current.readAloudRate;

	// The browser's answer arrives after render, so the page keeps its own copy.
	const [permission, setPermission] = useState(desktopPermission);
	const [notificationNote, setNotificationNote] = useState("");
	const notificationsField = useRef<HTMLDivElement>(null);

	// The student may allow or block notifications in the browser's own
	// settings while this dialog is open; read the answer again on return.
	useEffect(() => {
		const reread = () => setPermission(desktopPermission());
		window.addEventListener("focus", reread);
		document.addEventListener("visibilitychange", reread);
		return () => {
			window.removeEventListener("focus", reread);
			document.removeEventListener("visibilitychange", reread);
		};
	}, []);

	useShowSetting(highlightId, true);

	// Arrowing through the radios must never open the browser's prompt, so a
	// radio saves only its own value; the prompt is the button's job.
	function chooseNotifications(value: string) {
		if (value === "ask" || value === "on" || value === "off") {
			setNotificationNote("");
			change({ agentNotifications: value });
		}
	}

	async function allowInBrowser() {
		await askDesktopPermission();
		const answer = desktopPermission();
		setPermission(answer);
		// The button goes once the browser has answered; keep focus in the dialog.
		if (answer !== "default") {
			notificationsField.current
				?.querySelector<HTMLInputElement>("input[type=radio]:checked")
				?.focus();
		}
		if (answer === "granted") {
			setNotificationNote("Desktop notifications are allowed in this browser.");
		} else if (answer === "denied") {
			setNotificationNote("Your browser blocked notifications.");
		} else {
			setNotificationNote("Your browser did not allow notifications yet.");
		}
	}

	function notificationsControl(control: SettingsControl) {
		if (!desktopSupported()) {
			return (
				<p className="pk-text-compact m-0 text-ink-muted">
					This browser does not offer desktop notifications.
				</p>
			);
		}
		return (
			<div className="grid gap-2" ref={notificationsField}>
				<ChoiceField
					label={control.label}
					hint="Shows a notification outside the browser when a coding agent needs you or finishes and this page is not in front. It names the agent only."
					name="desktop-notifications"
					options={NOTIFICATION_OPTIONS}
					value={agentNotifications}
					onChange={chooseNotifications}
					alsoDescribedBy={
						permission === "denied" ? "desktop-notifications-blocked" : undefined
					}
				/>
				{agentNotifications === "on" && permission === "default" ? (
					<div>
						<Button
							size="sm"
							variant="secondary"
							data-testid="settings-notifications-allow"
							onClick={() => void allowInBrowser()}
						>
							Allow in this browser
						</Button>
					</div>
				) : null}
				{/* Always mounted, so a screen reader hears the outcome. */}
				<p
					className="sr-only"
					aria-live="polite"
					data-testid="settings-notifications-status"
				>
					{notificationNote}
				</p>
				{permission === "denied" ? (
					<p
						id="desktop-notifications-blocked"
						className="pk-text-compact m-0 text-ink-muted"
						data-testid="settings-notifications-blocked"
					>
						Your browser has blocked notifications for this site. Allow them in the site
						settings next to the address, then choose On.
					</p>
				) : null}
			</div>
		);
	}

	function preferenceControl(control: SettingsControl) {
		switch (control.id) {
			case "auto-save":
				return (
					<Checkbox
						label={control.label}
						description="Write the file a few seconds after you stop typing. Ctrl+S always saves now, whether this is on or off."
						checked={autoSave}
						onChange={(event) => change({ autoSave: event.target.checked })}
						className="pk-setting-autosave"
					/>
				);
			case "auto-save-delay":
				return (
					<TextField
						id="editor-autosave-delay"
						data-testid="editor-settings-delay"
						label={control.label}
						hint={`Seconds, ${MIN_AUTO_SAVE_DELAY_SECONDS} to ${MAX_AUTO_SAVE_DELAY_SECONDS}`}
						help={
							<Toggletip label={control.label}>
								How long Portikus waits after you stop typing before it saves. Ctrl+S
								always saves at once.
							</Toggletip>
						}
						className="w-48"
						inputMode="numeric"
						value={delay.text}
						disabled={!autoSave}
						error={delay.error}
						onChange={(event) => delay.onChange(event.target.value)}
						onBlur={delay.onCommit}
						onKeyDown={(event) => {
							if (event.key === "Enter") delay.onCommit();
						}}
					/>
				);
			case "word-wrap":
				return (
					<Checkbox
						label={control.label}
						description="Wrap long lines instead of scrolling sideways."
						checked={wordWrap}
						onChange={(event) => change({ wordWrap: event.target.checked })}
						className="pk-setting-wordwrap"
					/>
				);
			case "terminal-colours":
				return (
					<div className="grid gap-1.5">
						<div className="flex h-[20px] min-w-0 items-center gap-1">
							<span className={LABEL_CLASS}>{control.label}</span>
							<Toggletip label={control.label}>
								You can switch one terminal from its three-dots menu. A program that is
								already running keeps the colors it started with until you restart it.
							</Toggletip>
						</div>
						<label className="pk-switch">
							<input
								type="checkbox"
								role="switch"
								aria-describedby="terminal-colours-hint"
								aria-checked={terminalTheme === "light"}
								checked={terminalTheme === "light"}
								onChange={(event) =>
									change({ terminalTheme: event.target.checked ? "light" : "dark" })
								}
							/>
							{/* A fixed name, so on and off mean light and dark. */}
							<span>Light terminal</span>
						</label>
						<p className={HINT_CLASS} id="terminal-colours-hint">
							What a new terminal starts with.
						</p>
					</div>
				);
			case "desktop-notifications":
				return notificationsControl(control);
			case "screen-reader-mode":
				return (
					// The tip sits beside the checkbox, not inside its label.
					<div className="flex min-w-0 items-start gap-1">
						<Checkbox
							label={control.label}
							description="Lets a screen reader read terminals, check output and the editor."
							checked={screenReaderMode}
							onChange={(event) => change({ screenReaderMode: event.target.checked })}
						/>
						<Toggletip label={control.label}>
							While it is on, busy terminals are slower, and text from dictation, an
							emoji picker or some on-screen keyboards does not reach a terminal.
						</Toggletip>
					</div>
				);
			case "voice-input":
				// A site switch, not a student choice (SPEC.md §25.10), so this only reports it.
				return (
					<p
						className="pk-text-compact m-0 text-ink-muted"
						data-testid="settings-voice-input"
					>
						{settings.data?.voiceInputEnabled === false
							? "Your administrator turned voice input off for this site."
							: !voiceSupported()
								? "This browser does not offer voice input."
								: "Hold the microphone button in a terminal or file, or Alt+Shift+M, to dictate."}
					</p>
				);
			case "read-aloud-volume":
				return (
					<RangeField
						label={control.label}
						hint="How loud a reply is read aloud, from the Read aloud button in a chat."
						value={readAloudVolume}
						min={MIN_READ_ALOUD_VOLUME}
						max={MAX_READ_ALOUD_VOLUME}
						step={5}
						format={(value) => `${value}%`}
						onCommit={(value) => change({ readAloudVolume: value })}
					>
						{isSpeechSupported() ? null : (
							<p
								className="pk-text-compact m-0 text-ink-muted"
								data-testid="settings-read-aloud-unsupported"
							>
								This browser can't read aloud, so these settings have no effect here.
							</p>
						)}
					</RangeField>
				);
			case "read-aloud-speed":
				return (
					<RangeField
						label={control.label}
						hint="1x is the voice's normal speed."
						value={readAloudRate}
						min={MIN_READ_ALOUD_RATE}
						max={MAX_READ_ALOUD_RATE}
						step={READ_ALOUD_RATE_STEP}
						format={(value) => `${value}x`}
						spoken={(value) => `${value} times normal speed`}
						onCommit={(value) => change({ readAloudRate: value })}
					>
						{isSpeechSupported() ? (
							<Button
								size="sm"
								className="w-fit"
								aria-label="Test read aloud"
								onClick={() =>
									speak(TEST_SAMPLE_ID, "This is how a reply sounds when read aloud.", {
										volume: readAloudVolume,
										rate: readAloudRate,
									})
								}
							>
								Test
							</Button>
						) : null}
					</RangeField>
				);
			case "keyboard-help":
				// The keys and the terminal and editor limits live on the Help page (SPEC.md §25.8).
				return (
					<p className="pk-text-compact m-0 text-ink-muted">
						Keys and screen-reader limits are in{" "}
						<a
							href="/help#student-keyboard"
							target="_blank"
							rel="noopener"
							data-testid="settings-keyboard-help"
							className="pk-focus-ring text-[var(--accent-text)] underline"
						>
							Help
							<span className="sr-only"> (opens in a new tab)</span>
						</a>
						.
					</p>
				);
			case "workspace-timezone":
				return (
					<>
						{/* Until the server's zone list arrives the select shows the zone
						    in use and takes no choice, rather than not being there at
						    all: an empty space where a setting belongs reads as a fault. */}
						<Select
							key={zones.length === 0 ? "waiting" : "loaded"}
							// The select reads its options once, so the arrival of the
							// server's list builds it again rather than leaving it showing
							// the placeholder.
							id="workspace-timezone"
							label={control.label}
							hint="The clock your terminals, logs and Git commits use."
							help={
								<Toggletip label={control.label}>
									New terminals use it at once. A shell that is already running keeps
									its zone until the workspace restarts. Programs in Docker containers
									keep their own clock.
								</Toggletip>
							}
							options={[currentZoneOption(timezone)]}
							groups={timezoneGroups(zones, timezone)}
							value={timezone}
							disabled={zones.length === 0}
							onValueChange={(value) => change({ timezone: value })}
						/>
						{settings.isError ? (
							<p
								className="pk-text-body text-status-error"
								data-testid="editor-settings-zones-error"
							>
								The list of timezones could not be loaded, so the zone cannot be changed
								here yet.
							</p>
						) : null}
					</>
				);
			case "colour-scheme":
				return (
					<ChoiceField
						label={control.label}
						hint="Light, dark, or follow this computer."
						name="page-appearance"
						options={APPEARANCE_OPTIONS}
						value={appearance}
						onChange={(value) => onAppearanceChange(value as ThemePreference)}
					/>
				);
			case "editor-colour-scheme":
				return (
					<EditorSchemeSelect
						label={control.label}
						value={editorScheme}
						onChange={(value) => change({ editorScheme: value })}
					/>
				);
			default:
				return null;
		}
	}

	return (
		<div className="relative grid gap-6">
			{/* The section list already shows which section is open. */}
			<h2 id="settings-section-preferences" className="sr-only">
				Preferences
			</h2>
			{PREFERENCES?.groups.map((group) => (
				<section
					key={group.title}
					className="pk-settings-group grid gap-4"
					aria-labelledby={`settings-${group.title}`}
				>
					<h3 id={`settings-${group.title}`} className="pk-text-heading text-ink">
						{group.title}
					</h3>
					{group.controls.map((control) => (
						<ControlFrame
							key={control.id}
							control={control}
							highlighted={highlightId === control.id}
						>
							{preferenceControl(control)}
						</ControlFrame>
					))}
				</section>
			))}
		</div>
	);
}
