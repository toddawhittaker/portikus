import { afterEach, expect, test, vi } from "vitest";
import type { ComposerAttachment } from "./composerAttachments.js";
import {
	composerDraft,
	dropComposerDraft,
	forgetComposerDrafts,
} from "./composerDraft.js";

afterEach(() => {
	vi.unstubAllGlobals();
	forgetComposerDrafts();
});

function item(key: string, previewUrl: string | null): ComposerAttachment {
	return {
		key,
		path: `p/${key}`,
		name: key,
		previewUrl,
		size: 1,
		lines: null,
		text: null,
	};
}

test("dropping a chat's draft releases its pictures' preview URLs and starts it empty again", () => {
	const revoke = vi.fn();
	vi.stubGlobal("URL", Object.assign(URL, { revokeObjectURL: revoke }));
	const draft = composerDraft("w", "t");
	draft.setState({
		doc: { type: "doc" },
		items: [item("a", "blob:a"), item("b", null), item("c", "blob:c")],
		pastes: 2,
	});
	dropComposerDraft("w", "t");
	expect(revoke.mock.calls).toEqual([["blob:a"], ["blob:c"]]);
	const fresh = composerDraft("w", "t").getState();
	expect(fresh).toMatchObject({ doc: null, items: [], sending: null, pastes: 0 });
});

test("dropping one chat's draft leaves another's, and an unknown chat is a no-op", () => {
	composerDraft("w", "t").setState({ pastes: 1 });
	composerDraft("w", "u").setState({ pastes: 3 });
	dropComposerDraft("w", "nobody");
	dropComposerDraft("w", "t");
	expect(composerDraft("w", "u").getState().pastes).toBe(3);
	expect(composerDraft("w", "t").getState().pastes).toBe(0);
});
