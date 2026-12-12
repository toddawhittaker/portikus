import {
	SITE_JOB_STALE_MS,
	type SiteJobBody,
	type SiteJobView,
} from "@portikus/contracts";
import type { Database } from "@portikus/db";
import type { FastifyReply } from "fastify";
import type { Kysely } from "kysely";
import { sendError } from "../http.js";
import { submitRootJob, type WriteLock } from "../job-files.js";
import { allSiteJobs, siteJobBlock, siteJobRequest } from "./jobs.js";

const lock: WriteLock = { held: false };

const SITE_BUSY_MESSAGE = "A site change is already waiting or running.";
const SITE_TRIAL_MESSAGE = "A trial is open. Keep it or put it back first.";

/**
 * Write a request for the root site job unless another is waiting, running
 * or (for an address or sign-in change) on trial. Returns the job, or null
 * after answering 409 SITE_JOB_BUSY with why not.
 *
 * `beforeWrite` runs once the job is allowed and before anything is
 * written, so a key staff-change alert that fails stops the job (SPEC.md
 * section 20.4).
 */
export async function submitSiteJob(
	reply: FastifyReply,
	db: Kysely<Database>,
	dir: string,
	actor: string,
	body: SiteJobBody,
	beforeWrite?: () => Promise<void>,
): Promise<SiteJobView | null> {
	const refused = (message: string) => {
		sendError(reply, 409, "SITE_JOB_BUSY", message);
		return null;
	};
	return submitRootJob({
		db,
		dir,
		lock,
		locked: () => refused(SITE_BUSY_MESSAGE),
		queue: {
			jobs: () => allSiteJobs(dir),
			staleMs: SITE_JOB_STALE_MS,
			busy: (jobs) => {
				const block = siteJobBlock(body.kind, jobs);
				if (!block) return null;
				return {
					stop: refused(
						block === "trial_open" ? SITE_TRIAL_MESSAGE : SITE_BUSY_MESSAGE,
					),
				};
			},
		},
		prepare: async () => {
			await beforeWrite?.();
			return siteJobRequest(actor, reply.log, body);
		},
		done: ({ view }) => view,
	});
}
