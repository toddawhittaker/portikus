import { requireRole, requireUser } from "@portikus/auth";
import {
	type AdminLmsPlatforms,
	ISSUER_TAKEN,
	LtiPlatformsUpdate,
	SITE_JOB_STALE_MS,
} from "@portikus/contracts";
import type { FastifyInstance } from "fastify";
import { alertKeyStaffChange } from "../api-keys/staff-changes.js";
import type { ServerDeps } from "../deps.js";
import { parseFieldsOr400, sendError } from "../http.js";
import { currentJob } from "../job-files.js";
import { issuerHolder, repeatsName } from "../lti/deps.js";
import { allSiteJobs, noteSiteJobsFinished } from "../site/jobs.js";
import { readOperatorPlatforms, readPagePlatforms } from "../site/page-files.js";
import { submitSiteJob } from "../site/submit.js";

const adminOnly = { preHandler: requireRole("administrator") };

/**
 * LMS platforms the page registers for LTI launches (SPEC.md 20.1, ADR
 * 0059). The API writes one request file; the root job checks it again,
 * updates Squid and restarts the API. With SITE_JOBS_DIR unset the routes
 * are 404.
 */
export function registerAdminLmsRoutes(
	app: FastifyInstance,
	{ db, config }: ServerDeps,
): void {
	const jobsDir = config.SITE_JOBS_DIR;
	const site = new URL(config.PUBLIC_URL).origin;

	app.get("/admin/lms", adminOnly, async (request, reply) => {
		if (!jobsDir) return sendError(reply, 404, "NOT_FOUND", "Not found.");
		const jobs = await allSiteJobs(jobsDir);
		await noteSiteJobsFinished(db, jobs);
		const out: AdminLmsPlatforms = {
			toolUrls: {
				loginUrl: `${site}/lti/login`,
				launchUrl: `${site}/lti/launch`,
				keysetUrl: `${site}/lti/jwks`,
				deepLinkingUrl: `${site}/lti/launch`,
			},
			operatorPlatforms: await readOperatorPlatforms(
				config.LTI_PLATFORMS_FILE,
				request.log,
			),
			platforms: await readPagePlatforms(config.LTI_ADMIN_PLATFORMS_FILE),
			job: currentJob(jobs, SITE_JOB_STALE_MS),
		};
		return reply.header("cache-control", "no-store").send(out);
	});

	app.put("/admin/lms", adminOnly, async (request, reply) => {
		if (!jobsDir) return sendError(reply, 404, "NOT_FOUND", "Not found.");
		const admin = requireUser(request);
		const body = parseFieldsOr400(LtiPlatformsUpdate, request.body ?? {}, reply);
		if (!body) return reply;
		const operator = await readOperatorPlatforms(
			config.LTI_PLATFORMS_FILE,
			request.log,
		);
		for (const p of body.platforms) {
			const holder = issuerHolder(p, operator);
			if (holder) {
				return sendError(
					reply,
					400,
					"VALIDATION_FAILED",
					`${p.name}: ${ISSUER_TAKEN} (by "${holder.name}" in the operator's file). One registration per issuer.`,
				);
			}
			if (repeatsName(p, operator)) {
				return sendError(
					reply,
					400,
					"VALIDATION_FAILED",
					`${p.name}: the operator's file already registers a platform with this name.`,
				);
			}
		}
		const names = body.platforms.map((p) => p.name).join(", ");
		const job = await submitSiteJob(
			reply,
			db,
			jobsDir,
			`user:${admin.id}`,
			{ kind: "lti-platforms", platforms: body.platforms },
			() =>
				alertKeyStaffChange(db, request, {
					action: "changed the LMS platforms the site trusts to",
					target: names === "" ? "none" : names,
				}),
		);
		if (!job) return reply;
		return reply.status(202).send(job);
	});
}
