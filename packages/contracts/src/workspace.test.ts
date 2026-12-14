import { describe, expect, test } from "vitest";
import {
	deriveWorkspaceLabel,
	IdleStopMinutes,
	MAX_WORKSPACE_LABEL_LENGTH,
	Workspace,
} from "./workspace.js";

const HEX = "0a1b2c3d";

describe("deriveWorkspaceLabel", () => {
	test.each([
		["a plain username", "tw7", "tw7"],
		["uppercase", "TWhittaker", "twhittaker"],
		["a dot", "ada.lovelace", "ada-lovelace"],
		["an at sign and domain", "ada@school.edu", "ada-school-edu"],
		["spaces", "Ada  Lovelace", "ada-lovelace"],
		["an underscore", "ada_lovelace", "ada-lovelace"],
		["runs of punctuation", "ada+++lovelace", "ada-lovelace"],
		["existing hyphens kept", "ada-lovelace", "ada-lovelace"],
		["collapsed hyphen runs", "ada---lovelace", "ada-lovelace"],
		["leading and trailing junk", "--ada--", "ada"],
		["accented letters", "adá", "ad"],
		["a non-Latin script", "アダ-lovelace", "lovelace"],
	])("%s", (_name, input, expected) => {
		expect(deriveWorkspaceLabel(input, HEX)).toBe(expected);
	});

	test("falls back when the claim is missing", () => {
		expect(deriveWorkspaceLabel(null, HEX)).toBe("ws-0a1b2c3d");
		expect(deriveWorkspaceLabel(undefined, HEX)).toBe("ws-0a1b2c3d");
	});

	test("falls back when the claim reduces to nothing", () => {
		expect(deriveWorkspaceLabel("", HEX)).toBe("ws-0a1b2c3d");
		expect(deriveWorkspaceLabel("!!!", HEX)).toBe("ws-0a1b2c3d");
		expect(deriveWorkspaceLabel("---", HEX)).toBe("ws-0a1b2c3d");
		expect(deriveWorkspaceLabel("アダ", HEX)).toBe("ws-0a1b2c3d");
	});

	test("a digits-only username cannot be read as a port", () => {
		expect(deriveWorkspaceLabel("5173", HEX)).toBe("u5173");
		expect(deriveWorkspaceLabel("007", HEX)).toBe("u007");
	});

	test("a leading digit gets a letter in front", () => {
		expect(deriveWorkspaceLabel("7ada", HEX)).toBe("u7ada");
	});

	test("is capped at 40 characters", () => {
		const label = deriveWorkspaceLabel("a".repeat(100), HEX);
		expect(label).toHaveLength(MAX_WORKSPACE_LABEL_LENGTH);
		expect(label).toBe("a".repeat(MAX_WORKSPACE_LABEL_LENGTH));
	});

	test("never ends in a hyphen after the cap", () => {
		// The 40th character would be the hyphen if it were not trimmed.
		const label = deriveWorkspaceLabel(`${"a".repeat(39)}.b`, HEX);
		expect(label).toBe("a".repeat(39));
	});

	test("always produces a valid DNS label", () => {
		const inputs = [
			"tw7",
			"ada.lovelace",
			"",
			"---",
			"5173",
			"7ada",
			"a".repeat(100),
			"ADA@SCHOOL.EDU",
			"アダ",
			"a-".repeat(30),
		];
		for (const input of inputs) {
			const label = deriveWorkspaceLabel(input, HEX);
			expect(label).toMatch(/^[a-z0-9]([a-z0-9-]*[a-z0-9])?$/);
			expect(label.length).toBeGreaterThan(0);
			expect(label.length).toBeLessThanOrEqual(MAX_WORKSPACE_LABEL_LENGTH);
		}
	});
});

const SAMPLE_WORKSPACE = {
	id: "22222222-2222-4222-8222-222222222222",
	ownerUserId: "11111111-1111-4111-8111-111111111111",
	label: "tw7",
	state: "running",
	desiredState: "running",
	incusInstanceName: "ws-abc",
	imageVersion: null,
	quotaConfig: { homeGiB: 25, dockerGiB: 20 },
	pendingOperation: null,
	archivedAt: null,
	errorCode: null,
	errorMessage: null,
	activeConnections: 0,
	lastActiveConnectionAt: null,
	shutdownDeadline: null,
	cpuThrottle: null,
	memoryFlag: null,
	idleStopAt: null,
	lastActivityAt: null,
	keepRunningUntil: null,
	keepRunningMaxHours: 12,
	stateVerified: true,
	networkThrottle: null,
	networkUpMbit: 10,
	networkDownMbit: 200,
	createdAt: "2026-09-21T00:00:00.000Z",
	updatedAt: "2026-09-21T00:00:00.000Z",
};

describe("the Workspace contract's resource guard fields", () => {
	const at = "2026-09-25T10:00:00.000Z";
	const throttle = {
		at,
		thresholdPercent: 80,
		windowMinutes: 30,
		sharePercent: 25,
		idleLiftMinutes: 5,
		idleLiftPercent: 10,
	};
	const flag = { at, averagePercent: 93.5, thresholdPercent: 90, windowMinutes: 30 };

	test("a throttle, an idle deadline and the last activity round-trip", () => {
		const workspace = {
			...SAMPLE_WORKSPACE,
			cpuThrottle: throttle,
			memoryFlag: flag,
			idleStopAt: at,
			lastActivityAt: at,
		};
		expect(Workspace.parse(workspace)).toEqual(workspace);
	});

	test("the student's throttle never carries the average or the allowance", () => {
		const parsed = Workspace.parse({
			...SAMPLE_WORKSPACE,
			cpuThrottle: { ...throttle, averagePercent: 99, allowance: "100ms/100ms" },
		});
		expect(parsed.cpuThrottle).toEqual(throttle);
	});

	test("each field is required, and a throttle's numbers are in range", () => {
		for (const key of [
			"cpuThrottle",
			"memoryFlag",
			"idleStopAt",
			"lastActivityAt",
		] as const) {
			const { [key]: _dropped, ...missing } = SAMPLE_WORKSPACE;
			expect(Workspace.safeParse(missing).success, key).toBe(false);
		}
		expect(
			Workspace.safeParse({
				...SAMPLE_WORKSPACE,
				cpuThrottle: { ...throttle, sharePercent: 4 },
			}).success,
		).toBe(false);
		expect(
			Workspace.safeParse({
				...SAMPLE_WORKSPACE,
				cpuThrottle: { ...throttle, idleLiftMinutes: 61 },
			}).success,
		).toBe(false);
		expect(
			Workspace.safeParse({
				...SAMPLE_WORKSPACE,
				cpuThrottle: { ...throttle, idleLiftPercent: 101 },
			}).success,
		).toBe(false);
		expect(
			Workspace.safeParse({ ...SAMPLE_WORKSPACE, idleStopAt: "in five minutes" })
				.success,
		).toBe(false);
	});

	test("with lifting off, the throttle's lift fields are null", () => {
		const off = { ...throttle, idleLiftMinutes: null, idleLiftPercent: null };
		expect(
			Workspace.parse({ ...SAMPLE_WORKSPACE, cpuThrottle: off }).cpuThrottle,
		).toEqual(off);
		const { idleLiftMinutes: _dropped, ...missing } = throttle;
		expect(
			Workspace.safeParse({ ...SAMPLE_WORKSPACE, cpuThrottle: missing }).success,
		).toBe(false);
	});
});

test("IdleStopMinutes is 0 for never, or 10 to 1440", () => {
	for (const ok of [0, 10, 60, 1440])
		expect(IdleStopMinutes.safeParse(ok).success).toBe(true);
	for (const bad of [-1, 1, 9, 1441, 30.5]) {
		expect(IdleStopMinutes.safeParse(bad).success, String(bad)).toBe(false);
	}
});

test("the Workspace contract carries the label", () => {
	expect(Workspace.safeParse(SAMPLE_WORKSPACE).success).toBe(true);
});

test("the Workspace contract carries a pending operation and a recovery quota", () => {
	const workspace = {
		...SAMPLE_WORKSPACE,
		quotaConfig: { homeGiB: 25, dockerGiB: 20, recoveryGiB: 3 },
		pendingOperation: "rebuild-reset-docker",
	};
	expect(Workspace.parse(workspace)).toEqual(workspace);
	expect(
		Workspace.safeParse({ ...SAMPLE_WORKSPACE, pendingOperation: "reinstall" }).success,
	).toBe(false);
	const { pendingOperation: _op, ...withoutOperation } = SAMPLE_WORKSPACE;
	expect(Workspace.safeParse(withoutOperation).success).toBe(false);
});

test("the Workspace contract requires stateVerified (SPEC.md §18.3)", () => {
	expect(
		Workspace.safeParse({ ...SAMPLE_WORKSPACE, stateVerified: false }).success,
	).toBe(true);
	const { stateVerified: _verified, ...without } = SAMPLE_WORKSPACE;
	expect(Workspace.safeParse(without).success).toBe(false);
});
