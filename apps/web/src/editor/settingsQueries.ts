import {
	CODE_HELP_LANGUAGE_IDS,
	type CodeHelpLanguage,
	type CourseProfile,
	EDITOR_SETTINGS_DEFAULTS,
	MeSettings,
	type UpdateEditorSettingsRequest,
} from "@portikus/contracts";
import {
	queryOptions,
	useMutation,
	useQuery,
	useQueryClient,
} from "@tanstack/react-query";
import { useEffect, useMemo } from "react";
import { request, sendJson } from "../api/request.js";
import { seedPaneZooms } from "../layout/paneZoomKeeper.js";
import {
	markThemeCarriedOver,
	readThemePreference,
	rememberThemePreference,
	themeCarriedOver,
} from "../shell/theme.js";
import { setSpeechLevels } from "../voice/speak.js";
import { setEditorScheme } from "./schemes/active.js";

/** Reads aloud at the student's saved volume and speed from now on. */
function applyReadAloudLevels(settings: MeSettings): void {
	setSpeechLevels({ volume: settings.readAloudVolume, rate: settings.readAloudRate });
}

export const editorSettingsKey = ["me", "settings"] as const;

/**
 * The signed-in user's settings (editor, appearance, timezone), defaults
 * filled in, with the zone names the server accepts alongside them. The one
 * query on this key, so every reader gets the same fetch.
 */
export const meSettingsQuery = queryOptions({
	queryKey: editorSettingsKey,
	// The saved appearance wins over this browser's copy, and it is applied
	// here, before anything renders with the settings.
	queryFn: async () => {
		let settings = await request(MeSettings, "/me/settings");
		// A theme picked before appearance moved to the server is kept once
		// per browser, so a shared lab machine never hands it to the next account.
		const local = readThemePreference();
		const upload =
			!themeCarriedOver() && settings.appearanceStored === false && local !== "system";
		markThemeCarriedOver();
		if (upload) {
			try {
				settings = await saveEditorSettings({ appearance: local });
			} catch {
				// Keep what was read; the theme still applies in this browser.
			}
		}
		rememberThemePreference(settings.appearance);
		setEditorScheme(settings.editorScheme);
		applyReadAloudLevels(settings);
		seedPaneZooms(settings.paneZooms);
		return settings;
	},
});

/** The settings, fetched when not already cached. */
export function useEditorSettings() {
	return useQuery(meSettingsQuery);
}

function saveEditorSettings(body: UpdateEditorSettingsRequest) {
	return sendJson(MeSettings, "/me/settings", body, "PUT");
}

/** Change some of them; the server merges and returns the whole set. */
export function useUpdateEditorSettings() {
	const client = useQueryClient();
	return useMutation({
		mutationFn: saveEditorSettings,
		onSuccess: (settings) => {
			rememberThemePreference(settings.appearance);
			setEditorScheme(settings.editorScheme);
			applyReadAloudLevels(settings);
			client.setQueryData(editorSettingsKey, settings);
		},
	});
}

/**
 * Keeps `data-terminal-theme` on <html> in step with the student's choice.
 * theme.css does the rest, both for the terminal itself and for
 * the chrome around it that uses the `--terminal-*` tokens.
 */
export function useTerminalThemeAttribute(): void {
	const settings = useEditorSettings();
	const theme = settings.data?.terminalTheme ?? EDITOR_SETTINGS_DEFAULTS.terminalTheme;
	useEffect(() => {
		document.documentElement.setAttribute("data-terminal-theme", theme);
	}, [theme]);
}

/**
 * Whether terminals run in xterm's screen-reader mode. Off until
 * the settings arrive, since the mode has a rendering cost.
 */
export function useScreenReaderMode(): boolean {
	const settings = useEditorSettings();
	return settings.data?.screenReaderMode ?? EDITOR_SETTINGS_DEFAULTS.screenReaderMode;
}

/**
 * The languages the site has code help on for (SPEC.md §13.6). Empty until
 * the settings arrive, so no language-server socket opens on a guess. Ids the
 * browser does not know are dropped.
 */
export function useCodeHelpLanguages(): ReadonlySet<CodeHelpLanguage> {
	const settings = useEditorSettings();
	const stored = settings.data?.codeHelpLanguages;
	return useMemo(
		() => new Set(CODE_HELP_LANGUAGE_IDS.filter((id) => stored?.includes(id))),
		[stored],
	);
}

/** Whether code help is on for any language. */
export function useCodeHelpEnabled(): boolean {
	return useCodeHelpLanguages().size > 0;
}

/**
 * The student's course profile (SPEC.md §8.7). Agentic until the settings
 * arrive, and for a user in no course.
 */
export function useCourseProfile(): CourseProfile {
	const settings = useEditorSettings();
	return settings.data?.courseProfile ?? "agentic";
}
