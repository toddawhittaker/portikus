/**
 * A file counts as unsaved for as long as its edits are not on disk, whatever
 * the last save did: a failed or refused save leaves the text in the editor,
 * so the tab keeps its dot and closing it still asks (SPEC.md §7.5, §8.3).
 */
import type { EditorSettings } from "@portikus/contracts";
import { act, renderHook } from "@testing-library/react";
import { beforeEach, expect, it, vi } from "vitest";
import { useFileBuffer } from "./useFileBuffer.js";

const mocks = vi.hoisted(() => {
	class FileConflictError extends Error {
		constructor(readonly etag: string) {
			super("conflict");
		}
	}
	return { mutateAsync: vi.fn(), refetch: vi.fn(), FileConflictError };
});

vi.mock("../files/queries.js", () => ({
	FileConflictError: mocks.FileConflictError,
	flushWrite: vi.fn(),
	useFile: () => ({
		data: { text: "a", etag: "v1", size: 1 },
		error: null,
		refetch: mocks.refetch,
	}),
	useSaveFile: () => ({ mutateAsync: mocks.mutateAsync }),
}));

const settings = { autoSave: false, autoSaveDelaySeconds: 1 } as EditorSettings;

beforeEach(() => {
	mocks.mutateAsync.mockReset();
	mocks.refetch.mockReset();
});

async function editAndMount() {
	const onUnsavedChange = vi.fn();
	const hook = renderHook(() =>
		useFileBuffer({
			workspaceId: "w",
			projectId: "p",
			path: "a.txt",
			settings,
			onUnsavedChange,
		}),
	);
	await act(async () => {});
	act(() => hook.result.current.onChange("ab"));
	return { hook, unsaved: () => onUnsavedChange.mock.lastCall?.[0] };
}

it("reports unsaved while the edits are only in the editor", async () => {
	const { hook, unsaved } = await editAndMount();
	expect(hook.result.current.state.status).toBe("unsaved");
	expect(unsaved()).toBe(true);
});

it("reports unsaved while the save is in flight", async () => {
	mocks.mutateAsync.mockReturnValue(new Promise(() => {}));
	const { hook, unsaved } = await editAndMount();
	await act(async () => hook.result.current.saveNow());
	expect(hook.result.current.state.status).toBe("saving");
	expect(unsaved()).toBe(true);
});

it("stays unsaved after a failed save", async () => {
	mocks.mutateAsync.mockRejectedValue(new Error("The disk is full."));
	const { hook, unsaved } = await editAndMount();
	await act(async () => hook.result.current.saveNow());
	expect(hook.result.current.state.status).toBe("failed");
	expect(unsaved()).toBe(true);
});

it("stays unsaved after a save meets someone else's change", async () => {
	mocks.mutateAsync.mockRejectedValue(new mocks.FileConflictError("v2"));
	mocks.refetch.mockResolvedValue({ data: { text: "theirs", etag: "v2", size: 6 } });
	const { hook, unsaved } = await editAndMount();
	await act(async () => hook.result.current.saveNow());
	expect(hook.result.current.state.status).toBe("conflict");
	expect(unsaved()).toBe(true);
});

it("reports saved once the edits are on disk", async () => {
	mocks.mutateAsync.mockResolvedValue({ etag: "v2" });
	const { hook, unsaved } = await editAndMount();
	await act(async () => hook.result.current.saveNow());
	expect(hook.result.current.state.status).toBe("saved");
	expect(unsaved()).toBe(false);
});

it("reports saved after the student takes the disk's version in a conflict", async () => {
	mocks.mutateAsync.mockRejectedValue(new mocks.FileConflictError("v2"));
	mocks.refetch.mockResolvedValue({ data: { text: "theirs", etag: "v2", size: 6 } });
	const { hook, unsaved } = await editAndMount();
	await act(async () => hook.result.current.saveNow());
	await act(async () => hook.result.current.takeDisk());
	expect(unsaved()).toBe(false);
});
