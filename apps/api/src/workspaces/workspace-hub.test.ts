import { expect, test } from "vitest";
import { createWorkspaceHub, type LayoutListener } from "./workspace-hub.js";

function fakeListener(): LayoutListener & { heard: [string, number][] } {
	const heard: [string, number][] = [];
	const listener = (projectId: string, version: number) => {
		heard.push([projectId, version]);
	};
	return Object.assign(listener, { heard });
}

test("a layout announcement reaches every added socket of that workspace only", () => {
	const hub = createWorkspaceHub();
	const a = fakeListener();
	const b = fakeListener();
	const other = fakeListener();
	hub.add("w1", a);
	hub.add("w1", b);
	hub.add("w2", other);
	hub.announceLayout("w1", "p1", 3);
	expect(a.heard).toEqual([["p1", 3]]);
	expect(b.heard).toEqual(a.heard);
	expect(other.heard).toEqual([]);
});

test("a removed socket gets nothing", () => {
	const hub = createWorkspaceHub();
	const gone = fakeListener();
	const remove = hub.add("w1", gone);
	remove();
	hub.announceLayout("w1", "p1", 1);
	expect(gone.heard).toEqual([]);
});
