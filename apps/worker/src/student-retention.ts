import { COURSE_CLOSED_PATH } from "@portikus/contracts";
import { type Database, notifyAdministrators, recordNotification } from "@portikus/db";
import {
	errorMessage,
	type Logger,
	type SiteMailDeps,
	sendSiteMail,
} from "@portikus/observability";
import { type Kysely, sql } from "kysely";
import { type ControllerClient, controllerErrorCode } from "./controller-client.js";
import { startLoop } from "./loop.js";

/**
 * Student data retention (SPEC.md sections 24.9 and 25.10): once a day,
 * warn each student whose data is due for deletion within 30 days, then
 * delete those warned at least 30 days ago. Who is due, and whether a
 * deletion may go ahead, is decided by the database functions of
 * migration 0081, which check the rule again whatever this code passes.
 */

/** How often the job runs. */
const RETENTION_INTERVAL_SECONDS = 24 * 60 * 60;
/** The controller's allowance for deleting one instance (INSTANCE_DELETE_WAIT_SECONDS in apps/workspace-controller/src/workspace-delete.ts). */
/** The controller's allowance for deleting one instance (workspace-delete.ts). */
const CONTROLLER_DELETE_SECONDS = 300;
/** Slack on top of the stop and delete allowances. */
const IDLE_MARGIN_SECONDS = 60;

export interface RetentionDeps {
	db: Kysely<Database>;
	controller: ControllerClient;
	logger: Logger;
	mail: SiteMailDeps;
	/** The site's address for the email's link; unset, no warning goes out. */
	publicUrl: string | undefined;
	stopTimeoutSeconds: number;
}

export interface RetentionResult {
	/** Warnings cleared because the student joined an open course. */
	cleared: number;
	warned: number;
	/** Due students the job could not warn by email. */
	unwarned: number;
	deleted: number;
	/** Deletions that failed and wait for tomorrow. */
	failed: number;
}

interface RetentionStudent {
	user_id: string;
	email: string | null;
	/** The date a warning sent now promises, by the database's clock. */
	delete_on: Date;
	needs_warning: boolean;
	deletable: boolean;
}

/** The warning email: the date and the download link, nothing else (STACK.md section 15). */
export function retentionWarningMessage(
	publicUrl: string,
	deleteOn: Date,
): { subject: string; text: string } {
	const date = utcDate(deleteOn);
	return {
		subject: "Your Portikus work will be deleted",
		text: [
			`Your courses on Portikus at ${new URL(publicUrl).host} have ended.`,
			`Your account, workspace and projects will be deleted on or after ${date} (UTC).`,
			"",
			"To keep your work, download your projects before then:",
			new URL(COURSE_CLOSED_PATH, publicUrl).toString(),
			"",
			"If you think this is a mistake, ask your instructor or administrator.",
		].join("\n"),
	};
}

function utcDate(date: Date): string {
	return date.toISOString().slice(0, 10);
}

export async function runStudentRetention(
	deps: RetentionDeps,
): Promise<RetentionResult> {
	const { db } = deps;
	const result: RetentionResult = {
		cleared: 0,
		warned: 0,
		unwarned: 0,
		deleted: 0,
		failed: 0,
	};
	const cleared = await sql<{
		n: number;
	}>`select public.retention_clear_warnings() as n`.execute(db);
	result.cleared = cleared.rows[0]?.n ?? 0;

	const settings = await db
		.selectFrom("settings")
		.select("account_email_enabled")
		.where("id", "=", 1)
		.executeTakeFirst();
	const emailOn = settings?.account_email_enabled ?? false;

	const { rows } = await sql<RetentionStudent>`
		select user_id, email, delete_on, needs_warning, deletable
		from public.retention_students()
		where needs_warning or deletable
	`.execute(db);
	let earliest: Date | null = null;
	for (const student of rows) {
		if (student.needs_warning) {
			const sent = emailOn && (await warn(deps, student));
			if (sent) {
				result.warned++;
				if (!earliest || student.delete_on < earliest) earliest = student.delete_on;
			} else result.unwarned++;
		} else if (await deleteStudent(deps, student.user_id)) {
			result.deleted++;
		} else {
			result.failed++;
		}
	}
	// Administrators hear of each batch before anything is deleted; no names.
	if (earliest) {
		const students =
			result.warned === 1 ? "1 student was" : `${result.warned} students were`;
		await notifyAdministrators(db, {
			tone: "warning",
			title: "Students warned of data deletion",
			body: `${students} warned that their data will be deleted on or after ${utcDate(earliest)} (UTC). A retention hold on an account keeps it.`,
		});
	}
	return result;
}

/**
 * Email the warning; only when the mail server accepts it is the warning
 * recorded, with the in-app notification, so a student who was never told
 * is never deleted.
 */
async function warn(deps: RetentionDeps, student: RetentionStudent): Promise<boolean> {
	if (!deps.publicUrl || !student.email) return false;
	const deleteOn = student.delete_on;
	try {
		const sent = await sendSiteMail(
			deps.mail,
			student.email,
			retentionWarningMessage(deps.publicUrl, deleteOn),
		);
		if (!sent.ok) {
			deps.logger.warn(
				{ userId: student.user_id, reason: sent.reason },
				"retention warning email not sent",
			);
			return false;
		}
		return await deps.db.transaction().execute(async (trx) => {
			const recorded = await sql<{
				ok: boolean;
			}>`select public.retention_record_warning(${student.user_id}) as ok`.execute(trx);
			if (!recorded.rows[0]?.ok) return false;
			await recordNotification(trx, student.user_id, {
				tone: "warning",
				title: "Your work will be deleted",
				body: `Your courses have ended. Your account, workspace and projects will be deleted on or after ${utcDate(deleteOn)} (UTC). Download your projects before then.`,
			});
			return true;
		});
	} catch (e) {
		deps.logger.error(
			{ userId: student.user_id, error: errorMessage(e) },
			"retention warning error",
		);
		return false;
	}
}

/**
 * Remove the workspace through the controller, then the account's rows and
 * the audit row in one transaction. The account and its courses stay locked
 * from the check to the delete, so a course launch or reopen in between waits
 * and then finds no account, rather than an account whose workspace is gone.
 * Any failure rolls back and the next day tries again.
 */
async function deleteStudent(deps: RetentionDeps, userId: string): Promise<boolean> {
	const { controller } = deps;
	try {
		return await deps.db.transaction().execute(async (trx) => {
			// The pool ends a transaction idle for 60 s, which drops the claim's
			// locks; the controller's stop and delete may take much longer.
			const idleSeconds =
				deps.stopTimeoutSeconds + CONTROLLER_DELETE_SECONDS + IDLE_MARGIN_SECONDS;
			await sql`select set_config('idle_in_transaction_session_timeout', ${`${idleSeconds * 1000}`}, true)`.execute(
				trx,
			);
			const claimed = await sql<{
				ok: boolean;
			}>`select public.retention_claim_student(${userId}) as ok`.execute(trx);
			if (!claimed.rows[0]?.ok) return false;
			const workspaces = await trx
				.selectFrom("workspaces")
				.select("incus_instance_name")
				.where("owner_user_id", "=", userId)
				.execute();
			for (const { incus_instance_name: name } of workspaces) {
				if (!name) continue;
				await controller.stop(name, deps.stopTimeoutSeconds).catch((e: unknown) => {
					if (controllerErrorCode(e) !== "NOT_FOUND") throw e;
				});
				await controller.deleteWorkspace(name);
			}
			const deleted = await sql<{
				ok: boolean;
			}>`select public.retention_delete_student(${userId}) as ok`.execute(trx);
			if (!deleted.rows[0]?.ok) throw new Error("the account was no longer deletable");
			deps.logger.info({ userId }, "student data deleted for retention");
			return true;
		});
	} catch (e) {
		deps.logger.error({ userId, error: errorMessage(e) }, "retention delete error");
		return false;
	}
}

/** Run now and once a day on its own timer; errors are logged, never thrown. */
export function startStudentRetention(deps: RetentionDeps): () => void {
	return startLoop(
		"student retention",
		deps.logger,
		async () => {
			const result = await runStudentRetention(deps);
			if (result.unwarned > 0) {
				deps.logger.warn(
					{ unwarned: result.unwarned },
					"due students could not be warned by email",
				);
			}
			if (result.warned + result.deleted + result.failed > 0) {
				deps.logger.info(result, "student retention");
			}
		},
		RETENTION_INTERVAL_SECONDS * 1000,
	);
}
