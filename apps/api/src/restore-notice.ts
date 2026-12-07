import { readFile } from "node:fs/promises";
import type { RestoreNotice, RestoreNoticeAccount } from "@portikus/contracts";
import { type Database, notifyAdministrators, recordAudit } from "@portikus/db";
import { errorMessage, type Logger } from "@portikus/observability";
import type { Kysely, Selectable } from "kysely";
import { z } from "zod";

/** Written by root during a whole-server restore, before any service starts (SPEC.md 24.9). */
const RESTORE_NOTICE_MARKER = "/var/lib/portikus/restore/notice.json";

/** The marker is one short line; anything longer is not the restore's. */
const MARKER_MAX_BYTES = 1024;

const UtcSecond = z
	.string()
	.regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/)
	.refine((value) => new Date(value).toISOString() === value.replace("Z", ".000Z"));

const Marker = z
	.object({
		restore_id: z.string().uuid(),
		backup_date: UtcSecond,
		restored_at: UtcSecond,
	})
	.strict();
type Marker = z.infer<typeof Marker>;

/** The marker's fields, or null when the text is not exactly one valid marker line. */
export function parseRestoreMarker(text: string): Marker | null {
	if (text.length > MARKER_MAX_BYTES) return null;
	const line = text.endsWith("\n") ? text.slice(0, -1) : text;
	if (line.includes("\n")) return null;
	let value: unknown;
	try {
		value = JSON.parse(line);
	} catch {
		return null;
	}
	const parsed = Marker.safeParse(value);
	return parsed.success ? parsed.data : null;
}

/**
 * On start, after migrations: take a restore marker the settings row has not
 * seen yet, which raises the notice again. A missing marker is the usual
 * case; a malformed one is logged and raises nothing. A newly raised notice
 * also alerts every administrator once. The file is root's and is never
 * changed here.
 */
export async function copyRestoreMarker(
	db: Kysely<Database>,
	logger: Logger,
	path: string = RESTORE_NOTICE_MARKER,
): Promise<void> {
	let text: string;
	try {
		text = await readFile(path, "utf8");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
			logger.warn({ error: errorMessage(error) }, "restore notice marker unreadable");
		}
		return;
	}
	const marker = parseRestoreMarker(text);
	if (!marker) {
		logger.warn("restore notice marker malformed; no notice raised");
		return;
	}
	const updated = await db
		.updateTable("settings")
		.set({
			restore_id: marker.restore_id,
			restore_backup_date: marker.backup_date,
			restored_at: marker.restored_at,
			restore_dismissed_at: null,
			restore_dismissed_by: null,
		})
		.where("id", "=", 1)
		.where((eb) =>
			eb.or([eb("restore_id", "is", null), eb("restore_id", "!=", marker.restore_id)]),
		)
		.executeTakeFirst();
	if (updated.numUpdatedRows > 0n) {
		logger.info({ restoreId: marker.restore_id }, "restore notice raised");
		// Once per restore: only the start that copied this marker gets here.
		const taken = `${marker.backup_date.slice(0, 10)} ${marker.backup_date.slice(11, 16)} UTC`;
		await notifyAdministrators(db, {
			tone: "warning",
			title: "Server restored from a backup",
			body: `The server was restored from a backup taken ${taken}. Review the notice on the admin pages.`,
		});
	}
}

function toAccount(
	row: Pick<
		Selectable<Database["users"]>,
		"id" | "display_name" | "email" | "role" | "disabled_at"
	>,
): RestoreNoticeAccount {
	return {
		id: row.id,
		displayName: row.display_name,
		email: row.email,
		role: row.role,
		disabledAt: row.disabled_at?.toISOString() ?? null,
	};
}

/** The notice an administrator has not dismissed, with its accounts as they are now. */
export async function readRestoreNotice(
	db: Kysely<Database>,
): Promise<RestoreNotice | null> {
	const settings = await db
		.selectFrom("settings")
		.select([
			"restore_id",
			"restore_backup_date",
			"restored_at",
			"restore_dismissed_at",
		])
		.where("id", "=", 1)
		.executeTakeFirst();
	if (
		!settings?.restore_id ||
		!settings.restore_backup_date ||
		!settings.restored_at ||
		settings.restore_dismissed_at
	) {
		return null;
	}
	const accounts = db
		.selectFrom("users")
		.select(["id", "display_name", "email", "role", "disabled_at"])
		.orderBy("display_name")
		.orderBy("id");
	const staff = await accounts
		.where("role", "in", ["administrator", "instructor"])
		.execute();
	const disabled = await accounts.where("disabled_at", "is not", null).execute();
	return {
		restoreId: settings.restore_id,
		backupDate: settings.restore_backup_date.toISOString(),
		restoredAt: settings.restored_at.toISOString(),
		staff: staff.map(toAccount),
		disabled: disabled.map(toAccount),
	};
}

/** Hide the notice for every administrator; audited. False when none was showing. */
export async function dismissRestoreNotice(
	db: Kysely<Database>,
	adminId: string,
): Promise<boolean> {
	return db.transaction().execute(async (trx) => {
		const row = await trx
			.updateTable("settings")
			.set({
				restore_dismissed_at: new Date().toISOString(),
				restore_dismissed_by: adminId,
			})
			.where("id", "=", 1)
			.where("restore_id", "is not", null)
			.where("restore_dismissed_at", "is", null)
			.returning(["restore_id", "restore_backup_date"])
			.executeTakeFirst();
		if (!row) return false;
		await recordAudit(trx, {
			actor: `user:${adminId}`,
			target: "settings",
			action: "restore.notice_dismissed",
			result: "ok",
			metadata: {
				restoreId: row.restore_id,
				backupDate: row.restore_backup_date?.toISOString() ?? null,
			},
		});
		return true;
	});
}
