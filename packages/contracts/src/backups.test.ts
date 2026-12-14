/**
 * The backup channel's shapes (SPEC.md §24.9; ADR 0024). Everything the VM
 * hands the host is a strict pattern, so a lying value never reaches a path.
 */
import { describe, expect, test } from "vitest";
import {
	BACKUP_REPORT_MAX_BYTES,
	BackupChannelReport,
	BackupChannelRequest,
	BackupDumpFile,
	BackupKeptHome,
	BackupRequestArgs,
	BackupSnapshotName,
	BackupSnapshotVolume,
	BackupStamp,
	type HostBackupStatus,
	keptSetStamps,
	restoreDirFor,
} from "./backups.js";

const ID = "550e8400-e29b-41d4-a716-446655440000";
const INSTANCE = `ws-${"a".repeat(24)}`;

const status: HostBackupStatus = {
	vm: "portikus-pilot",
	reportedAt: "2026-09-27T10:00:00Z",
	nextRunAt: "2026-09-28T02:30:00Z",
	lastRun: {
		startedAt: "2026-09-27T02:30:00Z",
		endedAt: "2026-09-27T02:41:00Z",
		result: "success",
	},
	lastFailure: null,
	running: null,
	keyInstalled: true,
	sets: [
		{
			stamp: "20260927T023000Z",
			complete: true,
			sizeBytes: 123,
			instances: [INSTANCE],
			failedVolumes: [],
		},
	],
	dumps: [
		{
			file: "portikus-pre-upgrade.dump",
			sizeBytes: 9,
			modifiedAt: "2026-09-26T12:00:00Z",
		},
	],
};

describe("patterns", () => {
	test.each(["20260924T023000Z"])("accepts the stamp %s", (s) =>
		expect(BackupStamp.safeParse(s).success).toBe(true),
	);

	test.each([
		"../20260924T023000Z",
		"20260924T023000Z/..",
		"20260924T023000Z\n",
		"2026-09-24T02:30:00Z",
		"",
	])("refuses the stamp %j", (s) =>
		expect(BackupStamp.safeParse(s).success).toBe(false),
	);

	test.each([
		"portikus-pre-../x.dump",
		"portikus-pre-a/b.dump",
		"portikus-pre-.dump",
		"portikus-pre-A.dump",
		"portikus-pre-x.dump\n",
		"other.dump",
	])("refuses the dump %j", (s) =>
		expect(BackupDumpFile.safeParse(s).success).toBe(false),
	);

	test("accepts a pre-change dump", () => {
		expect(BackupDumpFile.safeParse("portikus-pre-epic-24.dump").success).toBe(true);
	});

	test("only pre-* snapshots on workspace volumes, never the backup's own", () => {
		expect(BackupSnapshotName.safeParse("pre-upgrade").success).toBe(true);
		expect(BackupSnapshotName.safeParse("portikus-backup").success).toBe(false);
		expect(BackupSnapshotVolume.safeParse(`${INSTANCE}-docker`).success).toBe(true);
		expect(BackupSnapshotVolume.safeParse(`${INSTANCE}-root`).success).toBe(false);
	});

	test("only kept homes", () => {
		expect(
			BackupKeptHome.safeParse(`${INSTANCE}-home-replaced-1790000000`).success,
		).toBe(true);
		expect(BackupKeptHome.safeParse(`${INSTANCE}-home`).success).toBe(false);
	});
});

test("the side-copy folder comes from the set's UTC time", () => {
	expect(restoreDirFor("20260924T023000Z")).toBe("restored-2026-09-24-0230");
	expect(() => restoreDirFor("../etc")).toThrow();
});

describe("the pulled request", () => {
	test("accepts each host kind", () => {
		for (const line of [
			{ id: ID, kind: "backup", args: {} },
			{ id: ID, kind: "delete_set", args: { stamp: "20260924T023000Z" } },
			{ id: ID, kind: "delete_dump", args: { file: "portikus-pre-x.dump" } },
			{
				id: ID,
				kind: "restore_copy",
				args: {
					stamp: "20260924T023000Z",
					instance: INSTANCE,
					dir: "restored-2026-09-24-0230",
				},
			},
			{
				id: ID,
				kind: "import_home",
				args: { stamp: "20260924T023000Z", instance: INSTANCE },
			},
		]) {
			expect(BackupChannelRequest.safeParse(line).success, line.kind).toBe(true);
		}
	});

	test("refuses VM work, unknown kinds, extra fields and a mismatched folder", () => {
		for (const line of [
			{ id: ID, kind: "delete_snapshot", args: { volume: "x", snapshot: "pre-x" } },
			{ id: ID, kind: "rm", args: {} },
			{ id: ID, kind: "backup", args: { extra: "1" } },
			{
				id: ID,
				kind: "restore_copy",
				args: {
					stamp: "20260924T023000Z",
					instance: INSTANCE,
					dir: "restored-2026-09-24-0231",
				},
			},
		]) {
			expect(BackupChannelRequest.safeParse(line).success).toBe(false);
		}
	});

	test("every stored kind has an argument schema", () => {
		expect(Object.keys(BackupRequestArgs).sort()).toEqual(
			[
				"backup",
				"delete_dump",
				"delete_kept_home",
				"delete_set",
				"delete_snapshot",
				"import_home",
				"restore_copy",
			].sort(),
		);
	});
});

describe("the report", () => {
	test("accepts a status with and without a finished request", () => {
		expect(BackupChannelReport.safeParse({ request: null, status }).success).toBe(true);
		expect(
			BackupChannelReport.safeParse({
				request: { id: ID, state: "done", error: null, stamp: "20260927T023000Z" },
				status,
			}).success,
		).toBe(true);
	});

	test("refuses more than 60 sets and an unknown field", () => {
		const many = { ...status, sets: Array(61).fill(status.sets[0]) };
		expect(BackupChannelReport.safeParse({ request: null, status: many }).success).toBe(
			false,
		);
		expect(
			BackupChannelReport.safeParse({ request: null, status: { ...status, key: "x" } })
				.success,
		).toBe(false);
	});

	test("the host's retention floor is optional, whole, and inside the shell's bound", () => {
		const withFloor = (floor: unknown) =>
			BackupChannelReport.safeParse({ request: null, status: { ...status, floor } })
				.success;
		expect(withFloor({ keepComplete: 3 })).toBe(true);
		expect(withFloor({ keepComplete: 0 })).toBe(true);
		expect(withFloor({ keepComplete: 999 })).toBe(true);
		expect(withFloor({ keepComplete: 1000 })).toBe(false);
		expect(withFloor({ keepComplete: -1 })).toBe(false);
		expect(withFloor({ keepComplete: 2.5 })).toBe(false);
		expect(withFloor({})).toBe(false);
		expect(withFloor({ keepComplete: 3, minAgeDays: 14 })).toBe(false);
		expect(withFloor({ keepComplete: 3, extra: 1 })).toBe(false);
		expect(withFloor({ keepComplete: 3, keep: 30 })).toBe(true);
		expect(withFloor({ keepComplete: 3, keep: 1000 })).toBe(false);
		expect(withFloor({ keepComplete: 3, keep: 1.5 })).toBe(false);
		// An older host sends none.
		expect(BackupChannelReport.safeParse({ request: null, status }).success).toBe(true);
	});

	test("the off-site copy's status is optional, and holds only the result, time, newest set and host", () => {
		const withOffsite = (offsite: unknown) =>
			BackupChannelReport.safeParse({ request: null, status: { ...status, offsite } })
				.success;
		const push = {
			result: "success",
			finishedAt: "2026-09-27T03:00:00+00:00",
			newestSet: "20260927T023000Z",
			host: "backup.example.org",
		};
		expect(withOffsite({ setUp: false, lastPush: null })).toBe(true);
		expect(withOffsite({ setUp: true, lastPush: null })).toBe(true);
		expect(withOffsite({ setUp: true, lastPush: push })).toBe(true);
		expect(withOffsite({ setUp: true, lastPush: { ...push, result: "failed" } })).toBe(
			true,
		);
		expect(
			withOffsite({ setUp: true, lastPush: { ...push, newestSet: null, host: null } }),
		).toBe(true);
		expect(withOffsite({ setUp: true, lastPush: { ...push, host: "10.0.0.5" } })).toBe(
			true,
		);
		// Never a user, a path, a reason or anything out of form.
		for (const host of ["copies@backup.example.org", "backup:/srv", "-x", "a b", ""]) {
			expect(withOffsite({ setUp: true, lastPush: { ...push, host } })).toBe(false);
		}
		expect(
			withOffsite({ setUp: true, lastPush: { ...push, host: "a".repeat(256) } }),
		).toBe(false);
		expect(withOffsite({ setUp: true, lastPush: { ...push, newestSet: "../x" } })).toBe(
			false,
		);
		expect(withOffsite({ setUp: true, lastPush: { ...push, result: "partial" } })).toBe(
			false,
		);
		expect(
			withOffsite({ setUp: true, lastPush: { ...push, finishedAt: "soon" } }),
		).toBe(false);
		expect(
			withOffsite({ setUp: true, lastPush: { ...push, error: "rsync failed" } }),
		).toBe(false);
		expect(withOffsite({ setUp: true, lastPush: push, target: "x@y:/z" })).toBe(false);
		expect(withOffsite({ lastPush: null })).toBe(false);
		// A VM's host, or an older one, sends none.
		expect(BackupChannelReport.safeParse({ request: null, status }).success).toBe(true);
	});

	test("a set says whether it was made on request; older hosts leave it out", () => {
		const set = status.sets[0];
		const withSet = (extra: object) =>
			BackupChannelReport.safeParse({
				request: null,
				status: { ...status, sets: [{ ...set, ...extra }] },
			}).success;
		expect(withSet({ requested: true })).toBe(true);
		expect(withSet({ requested: false })).toBe(true);
		expect(withSet({ requested: "yes" })).toBe(false);
	});

	test("the kept sets are the newest nightly complete ones, at least one", () => {
		const set = (stamp: string, extra: object = {}) => ({
			stamp,
			complete: true,
			sizeBytes: 1,
			instances: [],
			failedVolumes: [],
			...extra,
		});
		const sets = [
			set("20260930T000000Z", { requested: true }),
			set("20260929T000000Z", { complete: false }),
			set("20260928T000000Z"),
			set("20260927T000000Z"),
			set("20260926T000000Z"),
		];
		expect(keptSetStamps({ ...status, sets, floor: { keepComplete: 2 } })).toEqual([
			"20260928T000000Z",
			"20260927T000000Z",
		]);
		expect(keptSetStamps({ ...status, sets, floor: { keepComplete: 0 } })).toEqual([
			"20260928T000000Z",
		]);
		// An older host sends neither the floor nor the marker.
		// With no complete nightly set, the newest complete set of any kind is kept.
		const asked = [
			set("20260930T000000Z", { requested: true }),
			set("20260929T000000Z", { complete: false }),
			set("20260928T000000Z", { requested: true }),
		];
		expect(
			keptSetStamps({ ...status, sets: asked, floor: { keepComplete: 3 } }),
		).toEqual(["20260930T000000Z"]);
		const old = [set("20260930T000000Z"), set("20260928T000000Z")];
		expect(keptSetStamps({ ...status, sets: old })).toEqual(["20260930T000000Z"]);
	});

	test("the size cap is 256 KiB", () => {
		expect(BACKUP_REPORT_MAX_BYTES).toBe(262144);
	});
});
