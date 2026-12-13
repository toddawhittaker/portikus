import {
	open,
	readdir,
	readFile,
	rename,
	rm,
	stat,
	unlink,
	writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import { isJobActive, type JobTimes, jobStaleAt } from "@portikus/contracts";
import { type AuditEvent, type Database, recordAudit } from "@portikus/db";
import type { Kysely } from "kysely";
import type { ZodType } from "zod";

/** log.txt can grow to megabytes during a build; only its tail is read. */
const LOG_TAIL_BYTES = 256 * 1024;

/** Parse a JSON file through `schema`; a missing or malformed file is null. */
export async function readJson<T>(path: string, schema: ZodType<T>): Promise<T | null> {
	let text: string;
	try {
		text = await readFile(path, "utf8");
	} catch {
		return null;
	}
	try {
		const parsed = schema.safeParse(JSON.parse(text));
		return parsed.success ? parsed.data : null;
	} catch {
		return null;
	}
}

/** A request file's age is its queue time; its body may hold secrets, so it is not read. */
export async function fileTime(path: string): Promise<string | null> {
	return stat(path).then(
		(s) => s.mtime.toISOString(),
		() => null,
	);
}

/** Queued or running past `staleMs`: its unit died. */
function isDead(job: JobTimes, staleMs: number, now: number): boolean {
	return jobStaleAt(job, staleMs) !== null && !isJobActive(job, staleMs, now);
}

/**
 * The job a page should show: the newest by request or start time, with a
 * dead queued or running job ranked below every live or finished one, so a
 * job killed mid-run never hides the ones after it.
 */
export function currentJob<T extends JobTimes>(
	jobs: T[],
	staleMs: number,
	now: number = Date.now(),
): T | null {
	const dead = (j: T) => Number(isDead(j, staleMs, now));
	const at = (j: T) => j.requestedAt ?? j.startedAt ?? "";
	const ranked = [...jobs].sort(
		(a, b) => dead(a) - dead(b) || at(b).localeCompare(at(a)),
	);
	return ranked[0] ?? null;
}

export async function listDir(path: string): Promise<string[]> {
	try {
		return await readdir(path);
	} catch {
		return [];
	}
}

/** A root helper's request file; the id is checked by each caller's own schema. */
const REQUEST_FILE = /^request-([0-9a-f-]{36})\.json$/;

/** The request files waiting in `dir`, by id and path. */
export async function requestFiles(
	dir: string,
): Promise<{ id: string; path: string }[]> {
	const files: { id: string; path: string }[] = [];
	for (const name of await listDir(dir)) {
		const id = REQUEST_FILE.exec(name)?.[1];
		if (id) files.push({ id, path: join(dir, name) });
	}
	return files;
}

/**
 * The requests waiting in `dir` whose id `idSchema` accepts, queued at their
 * file's age. A request may hold secrets, so its body is never read.
 */
export async function queuedRequests(
	dir: string,
	idSchema: ZodType,
): Promise<{ id: string; requestedAt: string | null }[]> {
	const queued: { id: string; requestedAt: string | null }[] = [];
	for (const { id, path } of await requestFiles(dir)) {
		if (!idSchema.safeParse(id).success) continue;
		queued.push({ id, requestedAt: await fileTime(path) });
	}
	return queued;
}

/** The last `count` lines of a file, reading at most its last LOG_TAIL_BYTES. */
export async function tailLines(path: string, count: number): Promise<string[]> {
	let data: Buffer;
	try {
		const file = await open(path, "r");
		try {
			const { size } = await file.stat();
			const length = Math.min(size, LOG_TAIL_BYTES);
			data = Buffer.alloc(length);
			const { bytesRead } = await file.read(data, 0, length, size - length);
			data = data.subarray(0, bytesRead);
		} finally {
			await file.close();
		}
	} catch {
		return [];
	}
	const lines = data.toString("utf8").split("\n");
	if (lines.at(-1) === "") lines.pop();
	return lines.slice(-count);
}

/**
 * Write a root helper's request file aside, then rename it, so the helper's
 * path unit never reads half a file. The temp file is removed on failure.
 */
export async function writeRequestFile(
	dir: string,
	file: { id: string },
	mode: number,
): Promise<void> {
	const temp = join(dir, `.request-${file.id}.tmp`);
	try {
		await writeFile(temp, `${JSON.stringify(file)}\n`, { flag: "wx", mode });
		await rename(temp, join(dir, `request-${file.id}.json`));
	} catch (e) {
		await rm(temp, { force: true });
		throw e;
	}
}

/**
 * Remove temp request files a crash left behind; they may hold secrets.
 * Called under the write lock, so no write of ours is in flight.
 */
async function sweepTempRequests(dir: string): Promise<void> {
	for (const name of await listDir(dir)) {
		if (name.startsWith(".request-") && name.endsWith(".tmp")) {
			await unlink(join(dir, name)).catch(() => {});
		}
	}
}

/**
 * Remove the request files of stale queued jobs before a new request is
 * written: the root job takes requests oldest first, so a dead one left in
 * place would run instead of the new one. The API wrote these files.
 */
export async function removeStaleRequests(
	dir: string,
	jobs: Array<JobTimes & { id: string }>,
	staleMs: number,
	now: number = Date.now(),
): Promise<void> {
	for (const job of jobs) {
		if (job.state === "queued" && isDead(job, staleMs, now)) {
			await rm(join(dir, `request-${job.id}.json`), { force: true });
		}
	}
}

/**
 * Held from a root job's busy check until its request file is written, so
 * two requests never both pass the check. The API is one process.
 */
export interface WriteLock {
	held: boolean;
}

/** A root helper's request file and the audit rows around it. */
export interface RootJobRequest {
	file: { id: string };
	/** 0600 where the request may hold a secret. */
	mode: number;
	/** The row written before the file. */
	audit: AuditEvent;
	/** The metadata of the failed row, which keeps the actor, target and action above. */
	failedMetadata: Record<string, unknown>;
	/** Logs a failed row that could not be written; the write's error is the one thrown. */
	logFailedAudit: (error: unknown) => void;
}

/** An answer given instead of writing a request. */
type Stop<R> = { stop: R };

export interface RootJobSubmit<R, Q extends RootJobRequest, J> {
	db: Kysely<Database>;
	dir: string;
	lock: WriteLock;
	/** The answer while another request holds the lock. */
	locked: () => R;
	/**
	 * The jobs already queued or running: `busy` may stop the request,
	 * and once it passes, stale queued requests are removed. Absent where the
	 * helper keeps no queue.
	 */
	queue?: {
		jobs: () => Promise<J[]>;
		staleMs: number;
		busy: (jobs: J[]) => Stop<R> | null | Promise<Stop<R> | null>;
	};
	/** The caller's own checks, then the request; `stop` answers without writing. */
	prepare: () => Promise<Q | Stop<R>>;
	/** Runs once the first row is written, before the file. */
	afterAudit?: (request: Q) => void;
	/** Runs under the lock when the row or the file could not be written; the error is then thrown. */
	onError?: () => Promise<void>;
	/** The answer once the file is written, still under the lock. */
	done: (request: Q) => R | Promise<R>;
}

/**
 * Queue one request for a root helper. The audit row comes before the
 * file: the helper may pick the file up at once, so no request it can run
 * is ever without one (SPEC.md section 24.11). A file that cannot be
 * written gets a failed row under the same target, so the first row is not
 * read as a request that ran.
 */
export async function submitRootJob<
	R,
	Q extends RootJobRequest,
	J extends JobTimes & { id: string },
>(job: RootJobSubmit<R, Q, J>): Promise<R> {
	if (job.lock.held) return job.locked();
	job.lock.held = true;
	try {
		if (job.queue) {
			const jobs = await job.queue.jobs();
			const busy = await job.queue.busy(jobs);
			if (busy) return busy.stop;
			await removeStaleRequests(job.dir, jobs, job.queue.staleMs);
		}
		const request = await job.prepare();
		if ("stop" in request) return request.stop;
		try {
			await recordAudit(job.db, request.audit);
			job.afterAudit?.(request);
			try {
				// Under the lock, so no write of ours is in flight.
				await sweepTempRequests(job.dir);
				await writeRequestFile(job.dir, request.file, request.mode);
			} catch (error) {
				await recordAudit(job.db, {
					...request.audit,
					result: "failed",
					metadata: request.failedMetadata,
				}).catch(request.logFailedAudit);
				throw error;
			}
		} catch (error) {
			await job.onError?.();
			throw error;
		}
		return await job.done(request);
	} finally {
		job.lock.held = false;
	}
}
