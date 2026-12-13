import { randomUUID } from "node:crypto";
import type { Database } from "@portikus/db";
import type { FastifyBaseLogger } from "fastify";
import type { Kysely } from "kysely";
import { recordActivity } from "../activity.js";
import {
	dropPresence,
	openPresence,
	PRESENCE_INTERVAL_MS,
	touchPresence,
} from "./presence.js";

/** One open presence row and the one way to give it back (SPEC.md §6.4). */
export interface PresenceHold {
	connectionId: string;
	/** Drops the row once; a failure is logged, never thrown, so every close path can call it. */
	release: () => Promise<void>;
}

interface HoldOptions {
	/** False when the caller refreshes the row itself, as the workspace socket does on each heartbeat. */
	refreshOnTimer?: boolean;
	/** Count the hold and each refresh as the owner's activity, as a download does. */
	countsAsActivity?: boolean;
}

/**
 * Open a presence row for a browser connection and keep it fresh until
 * released. A failed open throws, with nothing left to release.
 */
export async function holdPresence(
	db: Kysely<Database>,
	workspaceId: string,
	log: FastifyBaseLogger,
	options: HoldOptions = {},
): Promise<PresenceHold> {
	const { refreshOnTimer = true, countsAsActivity = false } = options;
	const connectionId = randomUUID();
	await openPresence(db, workspaceId, connectionId);
	let timer: NodeJS.Timeout | undefined;
	let released: Promise<void> | null = null;
	const release = (): Promise<void> => {
		if (released) return released;
		clearInterval(timer);
		released = dropPresence(db, connectionId).catch((error: unknown) => {
			log.error({ err: error, connectionId }, "failed to delete workspace connection");
		});
		return released;
	};
	try {
		if (countsAsActivity) await recordActivity(db, workspaceId);
	} catch (error) {
		await release();
		throw error;
	}
	if (refreshOnTimer) {
		timer = setInterval(() => {
			void touchPresence(db, connectionId).catch(() => {});
			if (countsAsActivity) void recordActivity(db, workspaceId).catch(() => {});
		}, PRESENCE_INTERVAL_MS);
		timer.unref();
	}
	return { connectionId, release };
}

/**
 * Hold presence while `stream` is open: a zip download streaming with no page
 * open must not be cut off by the disconnect timer or the idle stop (SPEC.md
 * §6.4, §11.2). Only the owner can start a download, so each refresh also
 * counts as their activity; presence alone never holds off the idle stop, or
 * a forgotten tab would.
 */
export async function holdPresenceWhile(
	db: Kysely<Database>,
	workspaceId: string,
	stream: NodeJS.EventEmitter,
	log: FastifyBaseLogger,
): Promise<void> {
	let hold: PresenceHold | null = null;
	let ended = false;
	const end = () => {
		ended = true;
		void hold?.release();
	};
	// Listened for before the insert, so an end during it is not missed.
	stream.once("close", end);
	stream.once("error", end);
	hold = await holdPresence(db, workspaceId, log, { countsAsActivity: true });
	if (ended) await hold.release();
}
