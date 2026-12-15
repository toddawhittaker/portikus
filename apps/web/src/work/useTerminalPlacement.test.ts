import type { Terminal } from "@portikus/contracts";
import { renderHook } from "@testing-library/react";
import { afterEach, expect, test, vi } from "vitest";
import { composerDraft, forgetComposerDrafts } from "../chat/composerDraft.js";
import { createLayoutStore } from "../layout/store.js";
import type { Terminals } from "../terminal/useTerminals.js";
import { useTerminalPlacement } from "./useTerminalPlacement.js";

const OLD = "11111111-1111-4111-8111-111111111111";
const NEW = "22222222-2222-4222-8222-222222222222";

afterEach(() => forgetComposerDrafts());

function placement(close: Terminals["close"] = async () => {}) {
	const store = createLayoutStore();
	store.getState().addTab(OLD);
	const terminals = {
		create: async () => ({ id: NEW }) as Terminal,
		close,
		refetch: () => {},
	} as unknown as Terminals;
	return renderHook(() => useTerminalPlacement("w", store, terminals, new Map())).result
		.current;
}

/** Gives the old chat a draft, and says later whether it is still there. */
function typedDraft() {
	composerDraft("w", OLD).setState({ pastes: 1 });
	return () => composerDraft("w", OLD).getState().pastes === 1;
}

test("closing a chat forgets its unsent draft once the close succeeds", async () => {
	const kept = typedDraft();
	placement().closeTerminal(OLD);
	await vi.waitFor(() => expect(kept()).toBe(false));
});

test("a close that fails keeps the chat's draft", async () => {
	const kept = typedDraft();
	placement(async () => {
		throw new Error("refused");
	}).closeTerminal(OLD);
	await new Promise((resolve) => setTimeout(resolve, 0));
	expect(kept()).toBe(true);
});

test.each(["resume", "newChat", "replace"] as const)(
	"%s forgets the ended chat's draft as its pane is taken",
	async (how) => {
		const kept = typedDraft();
		await placement()[how](OLD);
		await vi.waitFor(() => expect(kept()).toBe(false));
	},
);
