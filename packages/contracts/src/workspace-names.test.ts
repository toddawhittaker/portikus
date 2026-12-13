import { describe, expect, test } from "vitest";
import {
	KEPT_HOME_VOLUME_PATTERN,
	keptHomePrefix,
	keptHomeVolumeName,
	WORKSPACE_INSTANCE_PATTERN,
	WORKSPACE_VOLUME_PATTERN,
	workspaceInstanceName,
	workspaceVolumeName,
} from "./workspace-names.js";

const ID = "01234567-89ab-cdef-0123-456789abcdef";
const WS = "ws-0123456789abcdef01234567";

describe("workspace Incus names", () => {
	test("the instance is ws- and the id's first 24 hex digits", () => {
		expect(workspaceInstanceName(ID)).toBe(WS);
		expect(WORKSPACE_INSTANCE_PATTERN.test(WS)).toBe(true);
		for (const bad of ["ws-abc", `${WS}0`, `${WS}-home`, WS.toUpperCase()]) {
			expect(WORKSPACE_INSTANCE_PATTERN.test(bad), bad).toBe(false);
		}
	});

	test("each volume is the instance name and its kind", () => {
		expect(workspaceVolumeName(WS, "home")).toBe(`${WS}-home`);
		expect(workspaceVolumeName(WS, "docker")).toBe(`${WS}-docker`);
		expect(workspaceVolumeName(WS, "recovery")).toBe(`${WS}-recovery`);
		expect(workspaceVolumeName(WS, "home-import")).toBe(`${WS}-home-import`);
		for (const kind of ["home", "docker", "recovery"] as const) {
			expect(WORKSPACE_VOLUME_PATTERN.test(workspaceVolumeName(WS, kind))).toBe(true);
		}
		expect(WORKSPACE_VOLUME_PATTERN.test(workspaceVolumeName(WS, "home-import"))).toBe(
			false,
		);
	});

	test("a kept home carries its time in whole seconds", () => {
		const kept = keptHomeVolumeName(WS, 1_790_000_000_999);
		expect(kept).toBe(`${WS}-home-replaced-1790000000`);
		expect(kept.startsWith(keptHomePrefix(WS))).toBe(true);
		expect(KEPT_HOME_VOLUME_PATTERN.test(kept)).toBe(true);
		expect(KEPT_HOME_VOLUME_PATTERN.test(keptHomePrefix(WS))).toBe(false);
	});
});
