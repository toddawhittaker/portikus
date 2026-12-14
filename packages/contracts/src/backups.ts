import { z } from "zod";
import { Role } from "./auth.js";
import {
	KeptHomeVolumeName,
	PreChangeSnapshotName,
	WorkspaceVolumeName,
} from "./controller.js";
import { WORKSPACE_INSTANCE_PATTERN } from "./workspace-names.js";

/**
 * Backups run from the admin page (SPEC.md §24.9, §24.11; ADR 0024). The API
 * records a request row; a host timer pulls it over SSH, runs it, and reports
 * the result and a fresh status. The VM never writes to the host, and the host
 * checks every value below again before it reaches a command or a path.
 */

/** A set's directory name: its UTC start time, as `backup.sh` writes it. */
export const BACKUP_STAMP_PATTERN = /^[0-9]{8}T[0-9]{6}Z$/;
/** A pre-change database dump in the VM's `dumps/` directory on the host. */
export const BACKUP_DUMP_PATTERN = /^portikus-pre-[a-z0-9][a-z0-9-]{0,62}\.dump$/;
/** The side-copy folder in `/home/student`, derived from the set's stamp. */
export const BACKUP_RESTORE_DIR_PATTERN =
	/^restored-[0-9]{4}-[0-9]{2}-[0-9]{2}-[0-9]{4}$/;

/** A host status older than this is stale, and Back up now waits. */
export const BACKUP_HOST_STALE_SECONDS = 180;
/** The largest report document the VM accepts from the host. */
export const BACKUP_REPORT_MAX_BYTES = 256 * 1024;

export const BackupStamp = z.string().regex(BACKUP_STAMP_PATTERN);
export const BackupDumpFile = z.string().regex(BACKUP_DUMP_PATTERN);
export const BackupInstance = z.string().regex(WORKSPACE_INSTANCE_PATTERN);
export const BackupRestoreDir = z.string().regex(BACKUP_RESTORE_DIR_PATTERN);
/** The controller's own names, so the API and the controller check the same forms. */
export const BackupSnapshotVolume = WorkspaceVolumeName;
export const BackupSnapshotName = PreChangeSnapshotName;
export const BackupKeptHome = KeptHomeVolumeName;

/** `20260924T023000Z` becomes `restored-2026-09-24-0230`. */
export function restoreDirFor(stamp: string): string {
	if (!BACKUP_STAMP_PATTERN.test(stamp)) throw new Error("not a backup stamp");
	const d = stamp;
	return `restored-${d.slice(0, 4)}-${d.slice(4, 6)}-${d.slice(6, 8)}-${d.slice(9, 13)}`;
}

/** The kinds the host runs; the last two are VM work the worker does. */
export const BackupHostKind = z.enum([
	"backup",
	"delete_set",
	"delete_dump",
	"restore_copy",
	"import_home",
]);
export type BackupHostKind = z.infer<typeof BackupHostKind>;

export const BackupRequestKind = z.enum([
	...BackupHostKind.options,
	"delete_snapshot",
	"delete_kept_home",
]);
export type BackupRequestKind = z.infer<typeof BackupRequestKind>;

export const BackupRequestState = z.enum(["pending", "claimed", "done", "failed"]);
export type BackupRequestState = z.infer<typeof BackupRequestState>;

const BackupArgs = z.object({}).strict();
const DeleteSetArgs = z.object({ stamp: BackupStamp }).strict();
const DeleteDumpArgs = z.object({ file: BackupDumpFile }).strict();
const RestoreCopyArgs = z
	.object({ stamp: BackupStamp, instance: BackupInstance, dir: BackupRestoreDir })
	.strict()
	.refine((a) => a.dir === restoreDirFor(a.stamp), {
		message: "dir does not match stamp",
	});
const ImportHomeArgs = z
	.object({ stamp: BackupStamp, instance: BackupInstance })
	.strict();
const DeleteSnapshotArgs = z
	.object({ volume: BackupSnapshotVolume, snapshot: BackupSnapshotName })
	.strict();
const DeleteKeptHomeArgs = z.object({ volume: BackupKeptHome }).strict();

/**
 * The one JSON line `portikus backup-channel pull` prints: a claimed request
 * the host runs. Only the five host kinds are ever handed out.
 */
export const BackupChannelRequest = z.discriminatedUnion("kind", [
	z
		.object({ id: z.string().uuid(), kind: z.literal("backup"), args: BackupArgs })
		.strict(),
	z
		.object({
			id: z.string().uuid(),
			kind: z.literal("delete_set"),
			args: DeleteSetArgs,
		})
		.strict(),
	z
		.object({
			id: z.string().uuid(),
			kind: z.literal("delete_dump"),
			args: DeleteDumpArgs,
		})
		.strict(),
	z
		.object({
			id: z.string().uuid(),
			kind: z.literal("restore_copy"),
			args: RestoreCopyArgs,
		})
		.strict(),
	z
		.object({
			id: z.string().uuid(),
			kind: z.literal("import_home"),
			args: ImportHomeArgs,
		})
		.strict(),
]);
export type BackupChannelRequest = z.infer<typeof BackupChannelRequest>;

/** What a pending `replace-home` keeps in `workspaces.pending_operation_args`. */
export const ReplaceHomeArgs = z.object({
	restoreRequestId: z.string().optional(),
	importRequestId: z.string().optional(),
});
export type ReplaceHomeArgs = z.infer<typeof ReplaceHomeArgs>;

/** The arguments each kind stores in `backup_requests.args`. */
export const BackupRequestArgs = {
	backup: BackupArgs,
	delete_set: DeleteSetArgs,
	delete_dump: DeleteDumpArgs,
	restore_copy: RestoreCopyArgs,
	import_home: ImportHomeArgs,
	delete_snapshot: DeleteSnapshotArgs,
	delete_kept_home: DeleteKeptHomeArgs,
} as const;

const Timestamp = z.string().datetime({ offset: true });

export const HostBackupSet = z
	.object({
		stamp: BackupStamp,
		complete: z.boolean(),
		sizeBytes: z.number().int().nonnegative(),
		/** Instances whose volume files the set holds, from the file names. */
		instances: z.array(BackupInstance).max(2000),
		/** The names in the set's plain FAILED file. */
		failedVolumes: z.array(z.string().regex(/^[a-z0-9][a-z0-9-]{0,80}$/)).max(4000),
		/** Volumes of no listed instance that the run skipped; absent from older hosts. */
		skippedVolumes: z.number().int().nonnegative().max(9_999_999).optional(),
		/**
		 * Whether the set's MAC shows the host's key made it (ADR 0044). A set
		 * that is not verified is never restored; absent from older hosts.
		 */
		verified: z.boolean().optional(),
		/**
		 * Whether the channel made the set on request; such sets do not count
		 * toward the retention floor (ADR 0039). Absent from older hosts.
		 */
		requested: z.boolean().optional(),
	})
	.strict();
export type HostBackupSet = z.infer<typeof HostBackupSet>;

export const HostBackupDump = z
	.object({
		file: BackupDumpFile,
		sizeBytes: z.number().int().nonnegative(),
		modifiedAt: Timestamp,
	})
	.strict();
export type HostBackupDump = z.infer<typeof HostBackupDump>;

/** The off-site target's host name, as backup-offsite.sh accepts it. */
export const OFFSITE_HOST_PATTERN = /^[A-Za-z0-9]([A-Za-z0-9.-]{0,252}[A-Za-z0-9])?$/;

/**
 * The off-site copy of a server that backs itself up (SPEC.md §24.9, ADR
 * 0050), read-only: whether a target is set and how the last push went. No
 * user, path, key or error text; the reason for a failure stays in the
 * server's journal (STACK.md §15).
 */
export const HostOffsiteStatus = z
	.object({
		setUp: z.boolean(),
		/** Null until a push sends a set or fails, and while not set up. */
		lastPush: z
			.object({
				result: z.enum(["success", "failed"]),
				finishedAt: Timestamp,
				/** The newest set the target holds, as far as the server knows. */
				newestSet: BackupStamp.nullable(),
				host: z.string().regex(OFFSITE_HOST_PATTERN).nullable(),
			})
			.strict()
			.nullable(),
	})
	.strict();
export type HostOffsiteStatus = z.infer<typeof HostOffsiteStatus>;

/** The status the host writes back on every channel run. */
export const HostBackupStatus = z
	.object({
		/** The VM's state name, the directory its sets live under. */
		vm: z.string().regex(/^[a-z0-9][a-z0-9-]{0,62}$/),
		reportedAt: Timestamp,
		nextRunAt: Timestamp.nullable(),
		lastRun: z
			.object({
				startedAt: Timestamp,
				endedAt: Timestamp.nullable(),
				result: z.enum(["success", "failed"]),
			})
			.strict()
			.nullable(),
		lastFailure: z
			.object({ at: Timestamp, reason: z.string().max(300) })
			.strict()
			.nullable(),
		/** A request id, `nightly`, or null when nothing runs. */
		running: z.union([z.string().uuid(), z.literal("nightly")]).nullable(),
		keyInstalled: z.boolean(),
		/** Newest first. */
		sets: z.array(HostBackupSet).max(60),
		dumps: z.array(HostBackupDump).max(200),
		/**
		 * The host unit's retention floor, the newest `keepComplete` nightly
		 * sets, so the page can mark sets a delete
		 * would be refused for. Advisory: the host enforces it (ADR 0039).
		 * `keep` is how many complete sets the nightly run keeps, which the
		 * page shows; older hosts send neither. The bounds match
		 * portikus-backup-lib.sh's checks.
		 */
		floor: z
			.object({
				keepComplete: z.number().int().min(0).max(999),
				keep: z.number().int().min(0).max(999).optional(),
			})
			.strict()
			.optional(),
		/** Absent from a VM whose sets a separate host takes, and from older hosts. */
		offsite: HostOffsiteStatus.optional(),
	})
	.strict();
export type HostBackupStatus = z.infer<typeof HostBackupStatus>;

/**
 * The sets a hand delete is refused for, newest first, by backup-channel.sh's
 * rule: the newest `floor.keepComplete` complete sets not made on request, and
 * at least the newest one (SPEC.md section 24, "Host-side bounds"). With no
 * complete nightly set, the newest complete set of any kind is kept. A host
 * that reports no floor gets only the newest complete set.
 */
export function keptSetStamps(status: HostBackupStatus): string[] {
	const keep = Math.max(status.floor?.keepComplete ?? 1, 1);
	const newestFirst = (sets: HostBackupSet[]) =>
		sets
			.map((set) => set.stamp)
			.sort()
			.reverse();
	const complete = status.sets.filter((set) => set.complete);
	const nightly = newestFirst(complete.filter((set) => set.requested !== true));
	if (nightly.length > 0) return nightly.slice(0, keep);
	return newestFirst(complete).slice(0, 1);
}

/**
 * The document the host sends `portikus backup-channel report` on standard
 * input: the finished request, if any, and the fresh status.
 */
export const BackupChannelReport = z
	.object({
		request: z
			.object({
				id: z.string().uuid(),
				state: z.enum(["done", "failed"]),
				/** One line, shown to the administrator. */
				error: z.string().max(500).nullable(),
				/** For a `backup`, the stamp of the set it made. */
				stamp: BackupStamp.nullable(),
			})
			.strict()
			.nullable(),
		status: HostBackupStatus,
	})
	.strict();
export type BackupChannelReport = z.infer<typeof BackupChannelReport>;

/** What the worker lists from the controller's `GET /volumes/kept`. */
export const BackupVmListing = z
	.object({
		snapshots: z.array(
			z
				.object({
					volume: BackupSnapshotVolume,
					name: BackupSnapshotName,
					createdAt: Timestamp,
				})
				.strict(),
		),
		keptHomes: z.array(
			z
				.object({
					volume: BackupKeptHome,
					instance: BackupInstance,
					createdAt: Timestamp,
				})
				.strict(),
		),
	})
	.strict();
export type BackupVmListing = z.infer<typeof BackupVmListing>;

/** One request row as the admin page sees it. */
export const BackupRequestView = z
	.object({
		id: z.string().uuid(),
		kind: BackupRequestKind,
		args: z.record(z.string(), z.string()),
		state: BackupRequestState,
		requestedAt: Timestamp,
		claimedAt: Timestamp.nullable(),
		finishedAt: Timestamp.nullable(),
		error: z.string().nullable(),
		workspaceId: z.string().uuid().nullable(),
		result: z.unknown().nullable(),
	})
	.strict();
export type BackupRequestView = z.infer<typeof BackupRequestView>;

/** A workspace a set covers, so the page can name it and restore into it. */
export const BackupWorkspace = z
	.object({
		id: z.string().uuid(),
		instance: BackupInstance,
		label: z.string(),
		ownerName: z.string(),
		state: z.string(),
	})
	.strict();
export type BackupWorkspace = z.infer<typeof BackupWorkspace>;

/** `GET /admin/backups`. */
export const AdminBackups = z
	.object({
		/** Null until the host first reports: backups are not connected. */
		host: HostBackupStatus.nullable(),
		hostReportedAt: Timestamp.nullable(),
		hostStale: z.boolean(),
		vm: BackupVmListing.nullable(),
		vmListedAt: Timestamp.nullable(),
		/** Newest first, at most 50. */
		requests: z.array(BackupRequestView),
		workspaces: z.array(BackupWorkspace),
	})
	.strict();
export type AdminBackups = z.infer<typeof AdminBackups>;

/** `POST /admin/backups/restores`. */
export const BackupRestoreRequest = z
	.object({ stamp: BackupStamp, workspaceId: z.string().uuid() })
	.strict();
export type BackupRestoreRequest = z.infer<typeof BackupRestoreRequest>;

/**
 * The backup key on an apt-installed server, where backups run on the server
 * itself and its root helper holds the key (ADR 0044). The admin page can
 * download it, to keep off the server, and upload one, to rebuild a server
 * from an off-site copy. The routes are off (404) on a VM whose backups a
 * separate host takes.
 */
export const BACKUP_KEY_FILE_NAME = "portikus-backup-key.txt";
/** A real age identity file is under 200 bytes. */
export const BACKUP_KEY_MAX_BYTES = 4096;
/** An age recipient: the public half, safe to show and to audit. */
export const BackupRecipient = z.string().regex(/^age1[0-9a-z]{58}$/);

/** `GET /admin/backups/key`. */
export const BackupKeyStatus = z
	.object({
		installed: z.boolean(),
		recipient: BackupRecipient.nullable(),
		/** Whether the installed key was downloaded or uploaded here: false shows the reminder. */
		downloaded: z.boolean(),
		downloadedAt: Timestamp.nullable(),
	})
	.strict();
export type BackupKeyStatus = z.infer<typeof BackupKeyStatus>;

/** `POST /admin/backups/key`: the file's text, and consent to replace a different key. */
export const BackupKeyUpload = z
	.object({
		key: z.string().min(1).max(BACKUP_KEY_MAX_BYTES),
		replace: z.boolean(),
	})
	.strict();
export type BackupKeyUpload = z.infer<typeof BackupKeyUpload>;

/** The upload's answer: the key now installed, and the one it replaced, if any. */
export const BackupKeyUploadResult = z
	.object({
		outcome: z.enum(["installed", "unchanged"]),
		replacedRecipient: BackupRecipient.nullable(),
		key: BackupKeyStatus,
	})
	.strict();
export type BackupKeyUploadResult = z.infer<typeof BackupKeyUploadResult>;

/** One account the restore notice lists. */
export const RestoreNoticeAccount = z
	.object({
		id: z.string().uuid(),
		displayName: z.string(),
		email: z.string().nullable(),
		role: Role,
		disabledAt: Timestamp.nullable(),
	})
	.strict();
export type RestoreNoticeAccount = z.infer<typeof RestoreNoticeAccount>;

/**
 * The notice after a whole-server restore (SPEC.md 24.9): the backup's date,
 * and the accounts whose roles and state may have changed since, read now.
 */
export const RestoreNotice = z
	.object({
		restoreId: z.string().uuid(),
		backupDate: Timestamp,
		restoredAt: Timestamp,
		staff: z.array(RestoreNoticeAccount),
		disabled: z.array(RestoreNoticeAccount),
	})
	.strict();
export type RestoreNotice = z.infer<typeof RestoreNotice>;

/** `GET /admin/restore-notice`: null when there is none, or it was dismissed. */
export const RestoreNoticeResponse = z
	.object({ notice: RestoreNotice.nullable() })
	.strict();
export type RestoreNoticeResponse = z.infer<typeof RestoreNoticeResponse>;
