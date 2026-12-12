/**
 * The student's settings (SPEC.md §13.5).
 * The left pane is the section list and a search box; the
 * right pane is the section that was chosen. Search reads that same list.
 * Every setting, the appearance included, is kept on the server per user
 * and saved the moment it changes; typed values (the auto-save
 * delay and the profile links) when the student leaves the field, presses
 * Enter or closes the dialog. The terminal color scheme is separate
 * from the page appearance. Profile shows the institution sign-in and a few
 * optional links and a picture, none of which is used for authorization.
 */
import {
	EDITOR_SETTINGS_DEFAULTS,
	GithubLink,
	MAX_AUTO_SAVE_DELAY_SECONDS,
	MIN_AUTO_SAVE_DELAY_SECONDS,
	type UpdateProfileRequest,
	WebsiteLink,
} from "@portikus/contracts";
import { Button, Dialog, DialogRoot, TextField } from "@portikus/ui";
import { useEffect, useRef, useState } from "react";
import { useEditorSettings } from "../editor/settingsQueries.js";
import { ChangePasswordForm } from "../password/ChangePasswordForm.js";
import {
	readThemePreference,
	rememberThemePreference,
	type ThemePreference,
} from "../shell/theme.js";
import { useMe } from "../useMe.js";
import { speakingId, stop as stopSpeech } from "../voice/speak.js";
import { useProfile, useUpdateProfile } from "./profileQueries.js";
import { SETTINGS_SECTIONS, settingsHits } from "./sections.js";
import { useSettingsSaves } from "./useSettingsSaves.js";
import "./settings.css";

import { ApiKeysPane } from "./ApiKeysPane.js";
import { NavButton, useShowSetting } from "./controls.js";
import { PREFERENCES, PreferencesPane, TEST_SAMPLE_ID } from "./PreferencesPane.js";
import { checkLink, type LinkDraft, ProfilePane } from "./ProfilePane.js";
import { TwoFactorPane } from "./TwoFactorPane.js";

const PROFILE = SETTINGS_SECTIONS.find((section) => section.id === "profile");
const PASSWORD = SETTINGS_SECTIONS.find((section) => section.id === "password");
const TWO_FACTOR = SETTINGS_SECTIONS.find((section) => section.id === "two-factor");
const API_KEYS = SETTINGS_SECTIONS.find((section) => section.id === "api-keys");

/** The typed auto-save delay as seconds, or why it is refused. */
function parseDelay(delay: string): {
	parsedDelay: number | null;
	delayError: string | null;
} {
	const parsedDelay = /^\d+$/.test(delay.trim()) ? Number(delay.trim()) : null;
	const delayError =
		parsedDelay === null ||
		parsedDelay < MIN_AUTO_SAVE_DELAY_SECONDS ||
		parsedDelay > MAX_AUTO_SAVE_DELAY_SECONDS
			? `Give a whole number of seconds between ${MIN_AUTO_SAVE_DELAY_SECONDS} and ${MAX_AUTO_SAVE_DELAY_SECONDS}.`
			: null;
	return { parsedDelay, delayError };
}

export function SettingsDialog({ onClose }: { onClose: () => void }) {
	const settings = useEditorSettings();
	const profile = useProfile();
	const updateProfile = useUpdateProfile();
	const { draft, enqueue, send, change, savedStatus, saveError } = useSettingsSaves();
	const [links, setLinks] = useState<LinkDraft>({});
	const [appearanceChoice, setAppearanceChoice] = useState<ThemePreference | null>(
		null,
	);
	const preference =
		appearanceChoice ?? settings.data?.appearance ?? readThemePreference();
	// While the settings are still loading the dialog shows the defaults, the
	// same values the editor is using until they arrive.
	const current = settings.data ?? EDITOR_SETTINGS_DEFAULTS;

	const [delayText, setDelayText] = useState<string | null>(null);
	const [sectionId, setSectionId] = useState(PREFERENCES?.id ?? "preferences");
	const [query, setQuery] = useState("");
	const [highlightId, setHighlightId] = useState<string | null>(null);

	// A Test sample must not keep playing after Settings closes; a chat reply may.
	useEffect(
		() => () => {
			if (speakingId() === TEST_SAMPLE_ID) stopSpeech();
		},
		[],
	);

	const delay =
		delayText ?? String(draft.autoSaveDelaySeconds ?? current.autoSaveDelaySeconds);
	const { parsedDelay, delayError } = parseDelay(delay);

	const me = useMe();
	const localPassword = me.status === "authenticated" && me.user.localPassword;
	// Students never hold API keys (SPEC.md section 24.13).
	const keyHolder =
		me.status === "authenticated" &&
		(me.user.role === "administrator" || me.user.role === "instructor");
	const sections = SETTINGS_SECTIONS.filter((section) => {
		if (section.id === PASSWORD?.id || section.id === TWO_FACTOR?.id)
			return localPassword;
		if (section.id === API_KEYS?.id) return keyHolder;
		return true;
	});
	const filtering = query.trim() !== "";
	const hits = settingsHits(sections, query);
	const listed = filtering
		? sections.filter((section) => hits.some((hit) => hit.sectionId === section.id))
		: sections;

	// The delay is typed, so it is saved when the student leaves the field,
	// presses Enter or closes the dialog, not on every keystroke.
	function commitDelay() {
		if (delayError !== null || parsedDelay === null) return;
		if (parsedDelay === (draft.autoSaveDelaySeconds ?? current.autoSaveDelaySeconds)) {
			return;
		}
		change({ autoSaveDelaySeconds: parsedDelay });
	}

	// A link is saved like the delay; one that fails the check keeps its
	// inline error and is not sent. `sentLinks` stops a blur followed by
	// Close from sending the same text twice.
	const sentLinks = useRef<LinkDraft>({});
	// The checked values of link saves still queued, which the server will hold next.
	const queuedLinks = useRef<UpdateProfileRequest>({});
	function commitLinks() {
		const body: UpdateProfileRequest = {};
		const sent: LinkDraft = {};
		for (const [key, schema] of [
			["github", GithubLink],
			["website", WebsiteLink],
		] as const) {
			const text = links[key];
			const checked = checkLink(schema, text);
			if (text === undefined || checked.value === undefined) continue;
			if (text === sentLinks.current[key]) continue;
			// While a save is queued, the server will soon hold what it sent, not
			// what the profile shows now.
			const holds =
				key in queuedLinks.current
					? queuedLinks.current[key]
					: (profile.data?.[key] ?? null);
			if (checked.value === holds) continue;
			body[key] = checked.value;
			sent[key] = text;
		}
		if (Object.keys(body).length === 0) return;
		sentLinks.current = { ...sentLinks.current, ...sent };
		queuedLinks.current = { ...queuedLinks.current, ...body };
		enqueue(
			() => updateProfile.mutateAsync(body),
			() => {
				sentLinks.current = {};
				queuedLinks.current = {};
			},
			() => {
				for (const key of Object.keys(body) as (keyof LinkDraft)[]) {
					if (queuedLinks.current[key] === body[key]) delete queuedLinks.current[key];
				}
				// Drop the draft only where it still holds what was sent.
				setLinks((next) => {
					const kept = { ...next };
					for (const key of Object.keys(sent) as (keyof LinkDraft)[]) {
						if (kept[key] === sent[key]) delete kept[key];
					}
					return kept;
				});
			},
		);
	}

	function close() {
		commitDelay();
		commitLinks();
		onClose();
	}

	function chooseAppearance(value: ThemePreference) {
		setAppearanceChoice(value);
		rememberThemePreference(value);
		send({ appearance: value });
	}

	// The sections share one scrolling pane, so a new one starts at its top.
	const pane = useRef<HTMLDivElement>(null);
	function open(nextSectionId: string, controlId: string | null) {
		if (nextSectionId !== sectionId && pane.current) pane.current.scrollTop = 0;
		setSectionId(nextSectionId);
		setHighlightId(controlId);
	}

	/** The open section's page. */
	function sectionPane() {
		if (sectionId === TWO_FACTOR?.id && localPassword) {
			return <TwoFactorPane highlightId={highlightId} />;
		}
		if (sectionId === API_KEYS?.id && keyHolder) {
			return (
				<ApiKeysPane
					highlightId={highlightId}
					needsSecondFactor={localPassword}
					canUndo={me.status === "authenticated" && me.user.role === "administrator"}
				/>
			);
		}
		if (sectionId === PASSWORD?.id && localPassword) {
			return <PasswordPane highlightId={highlightId} />;
		}
		if (sectionId === PROFILE?.id) {
			return (
				<ProfilePane
					highlightId={highlightId}
					links={links}
					onLinksChange={setLinks}
					onCommitLinks={commitLinks}
				/>
			);
		}
		return (
			<PreferencesPane
				highlightId={highlightId}
				draft={draft}
				change={change}
				appearance={preference}
				onAppearanceChange={chooseAppearance}
				delay={{
					text: delay,
					error: delayError,
					onChange: setDelayText,
					onCommit: commitDelay,
				}}
			/>
		);
	}

	return (
		<DialogRoot open onOpenChange={(open) => !open && close()}>
			<Dialog
				testId="dialog-editor-settings"
				className="pk-dialog--fit pk-settings-dialog"
				size="lg"
				title="Settings"
				description="Changes are saved as you make them and follow you to any browser you sign in from."
				footer={
					<>
						{/* Always there, so a screen reader hears each save. */}
						<p
							role="status"
							className="pk-text-compact m-0 mr-auto self-center text-ink-muted"
							data-testid="settings-saved"
						>
							{savedStatus}
						</p>
						<Button variant="secondary" data-testid="settings-close" onClick={close}>
							Close
						</Button>
					</>
				}
			>
				<div className="-mx-6 mt-2 grid min-h-0 flex-1 grid-cols-[13rem_minmax(0,1fr)] border-y border-line">
					<div className="flex min-h-0 flex-col gap-3 border-r border-line p-3">
						<TextField
							id="settings-search"
							label="Search"
							placeholder="Search settings"
							value={query}
							autoComplete="off"
							onChange={(event) => {
								const next = event.target.value;
								setQuery(next);
								if (next.trim() === "") setHighlightId(null);
							}}
						/>
						<nav
							aria-label="Settings sections"
							className="min-h-0 flex-1 overflow-y-auto"
						>
							{filtering && hits.length === 0 ? (
								<p className="pk-text-compact m-0 text-ink-muted">
									No matching settings.
								</p>
							) : (
								<ul className="m-0 grid list-none gap-1 p-0">
									{listed.map((section) => {
										const controlHits = hits.filter(
											(hit) => hit.sectionId === section.id && hit.controlId !== null,
										);
										return (
											<li key={section.id} className="grid gap-1">
												<NavButton
													current={sectionId === section.id && highlightId === null}
													onClick={() => open(section.id, null)}
												>
													{section.title}
												</NavButton>
												{filtering
													? controlHits.map((hit) => (
															<NavButton
																key={hit.controlId}
																nested
																current={
																	sectionId === section.id &&
																	highlightId === hit.controlId
																}
																onClick={() => open(section.id, hit.controlId)}
															>
																{hit.label}
															</NavButton>
														))
													: null}
											</li>
										);
									})}
								</ul>
							)}
						</nav>
					</div>
					<div className="flex min-h-0 min-w-0 flex-col">
						<div
							ref={pane}
							className="min-h-0 flex-1 overflow-y-auto p-4 [scrollbar-gutter:stable]"
						>
							{sectionPane()}
						</div>
						{saveError !== null ? (
							<p
								role="alert"
								className="pk-text-body px-4 pb-4 text-status-error"
								data-testid="editor-settings-error"
							>
								Your change was not saved. {saveError}
							</p>
						) : null}
					</div>
				</div>
			</Dialog>
		</DialogRoot>
	);
}

/** Settings, Password: change a Dex local password (SPEC.md section 5.3). */
function PasswordPane({ highlightId }: { highlightId: string | null }) {
	const [changed, setChanged] = useState(false);
	useShowSetting(highlightId, true);
	return (
		<section
			className="relative grid gap-4"
			aria-labelledby="settings-section-password"
		>
			{/* The section list already shows which section is open. */}
			<h2 id="settings-section-password" className="sr-only">
				Password
			</h2>
			<p className="pk-text-body m-0 text-ink-muted">
				The password you sign in with on the Portikus sign-in page. Changing it signs
				you out everywhere else.
			</p>
			<div id="settings-control-change-password">
				<ChangePasswordForm
					idPrefix="settings-password"
					onSubmitStart={() => setChanged(false)}
					onChanged={() => setChanged(true)}
				/>
			</div>
			<p
				role="status"
				className="pk-text-body m-0 text-ink"
				data-testid="password-changed"
			>
				{changed ? "Your password has been changed." : ""}
			</p>
		</section>
	);
}
