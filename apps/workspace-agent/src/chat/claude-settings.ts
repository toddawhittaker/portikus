import {
	type ChatEffort,
	type ChatModelInfo,
	type ChatPermissionMode,
	chatStartMode,
} from "@portikus/contracts";
import type { ChatSettingsChange } from "./agent.js";
import { CLAUDE_MODES } from "./claude-adapter.js";
import { effortForModel } from "./model-effort.js";
import { toSdkEffort } from "./sdk-settings.js";

/** The model, effort and permission mode a Claude chat runs with (SPEC.md §10.8). */
export interface ClaudeSettings {
	model: string;
	effort: ChatEffort;
	mode: ChatPermissionMode;
}

/**
 * The settings a change sends to the SDK, in the order the host applies
 * them: model, then effort, then mode. A field left out is not sent.
 */
export interface ClaudeSettingsSteps {
	model?: string;
	effort?: ChatEffort;
	mode?: ChatPermissionMode;
}

/**
 * What a student's change sends to Claude, or an error saying why it is
 * refused, before anything is stored, broadcast or passed to the SDK.
 */
export function nextClaudeSettings(
	settings: ClaudeSettings,
	change: ChatSettingsChange,
	models: readonly ChatModelInfo[] | null,
): ClaudeSettingsSteps {
	if (
		change.mode !== undefined &&
		!CLAUDE_MODES.some((mode) => mode.id === change.mode)
	) {
		throw new Error("Claude has no such permission mode.");
	}
	if (change.effort !== undefined) {
		const model = change.model ?? settings.model;
		const efforts = models?.find((row) => row.value === model)?.efforts;
		if (
			toSdkEffort(change.effort) === undefined ||
			(efforts && !efforts.includes(change.effort))
		) {
			throw new Error("This model does not offer that effort.");
		}
	}
	const steps: ClaudeSettingsSteps = {};
	if (change.model !== undefined) steps.model = change.model;
	// A new model that lacks the current effort moves it to its default, unless
	// the same change names the effort.
	if (change.effort !== undefined) {
		steps.effort = change.effort;
	} else if (change.model !== undefined) {
		const effort = effortForModel(
			settings.effort,
			models?.find((row) => row.value === change.model),
		);
		if (effort !== settings.effort) steps.effort = effort;
	}
	// A model without Auto takes the chat to Ask, as a new chat on it starts.
	if (change.mode !== undefined) {
		steps.mode = change.mode;
	} else if (change.model !== undefined && settings.mode === "auto") {
		const mode = chatStartMode(models ?? [], change.model);
		if (mode !== settings.mode) steps.mode = mode;
	}
	return steps;
}
