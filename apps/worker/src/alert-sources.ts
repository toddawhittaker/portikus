import { access, readFile, statfs } from "node:fs/promises";
import { type Database, notifyAdministrators } from "@portikus/db";
import { errorMessage, type Logger } from "@portikus/observability";
import type { Kysely } from "kysely";
import { startLoop } from "./loop.js";

/**
 * Conditions on the VM that need a person, raised as admin notifications
 * (STACK.md section 15), which the alert loop then pushes out. Each is raised
 * once when it starts and again only after it has cleared.
 */

const ALERT_SOURCES_SECONDS = 60;

/** Debian's flag file for an update that needs a reboot (SPEC.md section 24.4). */
const REBOOT_REQUIRED_FILE = "/run/reboot-required";

/** Written daily by the root Incus check; the worker only reads it (SPEC.md section 24.4). */
const INCUS_STATUS_FILE = "/var/lib/portikus/incus-check/status.json";

/** A Debian version as apt prints it; the root check applies the same rule. */
const DEB_VERSION = /^[0-9][A-Za-z0-9.+~:-]{0,99}$/;

/** Failed sign-ins counted over this window... */
export const SIGNIN_WINDOW_MINUTES = 15;
/** ...raise an alert when they reach this many. */
export const SIGNIN_FAILURE_THRESHOLD = 20;

/** The root filesystem raises a danger alert at this percent used. */
export const ROOT_FS_ALERT_PERCENT = 90;

export interface AlertSourceOptions {
	db: Kysely<Database>;
	logger: Logger;
	now?: () => Date;
	rebootFile?: string;
	incusStatusFile?: string;
	/** Percent of the root filesystem in use; replaceable in tests. */
	rootFsPercent?: () => Promise<number>;
}

/** Used share of `/` as `df` counts it: blocks reserved for root are not free. */
export async function rootFsUsedPercent(): Promise<number> {
	const s = await statfs("/");
	const used = s.blocks - s.bfree;
	const total = used + s.bavail;
	return total === 0 ? 0 : (used / total) * 100;
}

/** The installed and candidate Incus versions, or null when the file is missing or not as written. */
async function readIncusStatus(
	path: string,
): Promise<{ installed: string; candidate: string } | null> {
	try {
		const parsed: unknown = JSON.parse(await readFile(path, "utf8"));
		if (typeof parsed !== "object" || parsed === null) return null;
		const { installed, candidate } = parsed as Record<string, unknown>;
		if (typeof installed !== "string" || !DEB_VERSION.test(installed)) return null;
		if (typeof candidate !== "string" || !DEB_VERSION.test(candidate)) return null;
		return { installed, candidate };
	} catch {
		return null;
	}
}

async function fileExists(path: string): Promise<boolean> {
	try {
		await access(path);
		return true;
	} catch {
		return false;
	}
}

/**
 * Failed password sign-ins, failed or denied logins, failed second-factor
 * codes and throttled attempts in the window (SPEC.md section 24.13).
 */
export async function countSignInFailures(
	db: Kysely<Database>,
	now: Date,
): Promise<number> {
	const since = new Date(now.getTime() - SIGNIN_WINDOW_MINUTES * 60_000);
	const row = await db
		.selectFrom("audit_events")
		.select((eb) => eb.fn.countAll<string>().as("n"))
		.where("at", ">", since)
		.where((eb) =>
			eb.or([
				eb("action", "in", [
					"auth.password_failed",
					"auth.second_factor_failed",
					"auth.throttled",
				]),
				eb.and([
					eb("action", "=", "auth.login"),
					eb("result", "in", ["failed", "denied"]),
				]),
			]),
		)
		.executeTakeFirstOrThrow();
	return Number(row.n);
}

type AlertFlag =
	| "alert_reboot_raised"
	| "alert_signin_raised"
	| "alert_root_fs_raised"
	| "alert_incus_raised";

/**
 * Build the tick. Whether each alert is raised is kept in the settings row, so
 * a worker restart does not announce a condition again; it is announced again
 * only after it has cleared (SPEC.md sections 24.4 and 24.13). The flag is
 * written after the notice, so a crash between the two repeats one alert
 * rather than losing it.
 */
export function createAlertSources(options: AlertSourceOptions): () => Promise<void> {
	const { db, logger } = options;
	const now = options.now ?? (() => new Date());
	const rebootFile = options.rebootFile ?? REBOOT_REQUIRED_FILE;
	const rootFsPercent = options.rootFsPercent ?? rootFsUsedPercent;
	const incusStatusFile = options.incusStatusFile ?? INCUS_STATUS_FILE;

	async function raisedFlags(): Promise<Record<AlertFlag, boolean>> {
		// A missing row throws, so the tick logs it instead of re-announcing every time.
		return db
			.selectFrom("settings")
			.select([
				"alert_reboot_raised",
				"alert_signin_raised",
				"alert_root_fs_raised",
				"alert_incus_raised",
			])
			.where("id", "=", 1)
			.executeTakeFirstOrThrow();
	}

	async function saveFlag(flag: AlertFlag, value: boolean): Promise<void> {
		await db
			.updateTable("settings")
			.set({ [flag]: value })
			.where("id", "=", 1)
			.execute();
	}

	/** Raise the alert when its condition starts, and store the condition whenever it changes. */
	async function track(
		flag: AlertFlag,
		active: boolean,
		wasRaised: boolean,
		raise: () => Promise<void>,
	): Promise<void> {
		if (active && !wasRaised) await raise();
		if (active !== wasRaised) await saveFlag(flag, active);
	}

	return async function tick(): Promise<void> {
		try {
			const raised = await raisedFlags();

			const reboot = await fileExists(rebootFile);
			await track(
				"alert_reboot_raised",
				reboot,
				raised.alert_reboot_raised,
				async () => {
					await notifyAdministrators(db, {
						tone: "warning",
						title: "The server needs a reboot to finish a security update",
						body: "Reboot the VM at a quiet time; running workspaces stop while it restarts.",
					});
					logger.info("reboot-required alert raised");
				},
			);

			const failures = await countSignInFailures(db, now());
			const spike = failures >= SIGNIN_FAILURE_THRESHOLD;
			await track(
				"alert_signin_raised",
				spike,
				raised.alert_signin_raised,
				async () => {
					await notifyAdministrators(db, {
						tone: "warning",
						title: `${failures} failed sign-ins in the last ${SIGNIN_WINDOW_MINUTES} minutes`,
						body: "The Audit tab on the admin page lists them.",
					});
					logger.info({ failures }, "sign-in failure alert raised");
				},
			);

			const rootFill = await rootFsPercent();
			const rootFull = rootFill >= ROOT_FS_ALERT_PERCENT;
			await track(
				"alert_root_fs_raised",
				rootFull,
				raised.alert_root_fs_raised,
				async () => {
					await notifyAdministrators(db, {
						tone: "danger",
						title: `The server's system disk is ${Math.floor(rootFill)}% full`,
						body: "Free space on the VM's root filesystem before the database or logs stop writing.",
					});
					logger.info(
						{ fillPercent: Math.floor(rootFill) },
						"root filesystem alert raised",
					);
				},
			);

			// No usable file means no news either way, so the flag keeps its value.
			const incus = await readIncusStatus(incusStatusFile);
			if (incus) {
				await track(
					"alert_incus_raised",
					incus.installed !== incus.candidate,
					raised.alert_incus_raised,
					async () => {
						await notifyAdministrators(db, {
							tone: "warning",
							title: `A newer Incus release is available: ${incus.candidate}`,
							body: `This server runs ${incus.installed}. Incus is the isolation boundary for workspaces, so it is updated by hand; the operator runbook has the steps.`,
						});
						logger.info(incus, "newer Incus release alert raised");
					},
				);
			}
		} catch (e) {
			logger.warn({ error: errorMessage(e) }, "alert source check failed");
		}
	};
}

export function startAlertSources(options: AlertSourceOptions): () => void {
	return startLoop(
		"alert sources",
		options.logger,
		createAlertSources(options),
		ALERT_SOURCES_SECONDS * 1000,
	);
}
