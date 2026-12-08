import {
	loginCookieName,
	loginCookieOptions,
	requireRole,
	requireUser,
} from "@portikus/auth";
import {
	type AdminSignin,
	LdapCarryOver,
	type LdapCarryOverResponse,
	SITE_JOB_STALE_MS,
	SigninKeep,
	SigninSettings,
	type SiteJobView,
	TrialRef,
} from "@portikus/contracts";
import type { FastifyInstance, FastifyReply } from "fastify";
import { alertKeyStaffChange } from "../api-keys/staff-changes.js";
import { toAuthOptions } from "../auth-options.js";
import type { ServerDeps } from "../deps.js";
import { parseFieldsOr400, sendError, sendNoStoreError } from "../http.js";
import { currentJob } from "../job-files.js";
import { allSiteJobs, noteSiteJobsFinished } from "../site/jobs.js";
import {
	bindUnboundAccounts,
	carryOverAccounts,
	latestSigninTest,
	ldapNamespace,
	namespaceUnknown,
	needsGoogleKey,
	needsNewSecret,
	providerConnector,
	providerNamespace,
	type SigninTestMarker,
} from "../site/signin.js";
import { submitSiteJob } from "../site/submit.js";
import { readSiteView } from "../site/view.js";

const adminOnly = { preHandler: requireRole("administrator") };

const UNAVAILABLE =
	"The sign-in provider can be changed here only on a server installed with apt.";
const SETUP_FIRST =
	"The directory settings predate this version. Run sudo portikus setup on the server first, then change the sign-in provider.";
const NO_TRIAL = "That sign-in trial is no longer open.";
const SECRET_REQUIRED =
	"Enter the client secret: a changed provider, tenant, issuer or client ID never gets the old one.";
const TEST_REQUIRED = "Run a test sign-in that passes before keeping this change.";
const NOT_LDAP =
	"Accounts carry over to a new directory only while LDAP is the sign-in provider.";
const NOTHING_TO_MOVE =
	"No LDAP account would move to that directory, for example because it is the directory in force already, so there is nothing to carry over.";
const KEY_REQUIRED =
	"Upload the service account's key: Google group checks need one, and none is stored.";

/** A sign-in trial's job, or a waiting one whose kind is not known yet. */
function signinJobs(jobs: SiteJobView[]): SiteJobView[] {
	return jobs.filter((job) => job.kind === "signin" || job.kind === null);
}

/** Choosing the sign-in provider as a trial, checked by a test sign-in (SPEC.md 20.1, ADR 0059). */
export function registerAdminSigninRoutes(
	app: FastifyInstance,
	{ db, config, oidc }: ServerDeps,
): void {
	const jobsDir = config.SITE_JOBS_DIR;
	const auth = toAuthOptions(config);

	app.get("/admin/signin", adminOnly, async (_request, reply) => {
		if (!jobsDir) return sendError(reply, 404, "NOT_FOUND", "Not found.");
		const view = await readSiteView(config.SITE_VIEW_FILE);
		const jobs = await allSiteJobs(jobsDir);
		await noteSiteJobsFinished(db, jobs);
		const out: AdminSignin = {
			current: view?.apt
				? {
						provider: view.provider,
						entraTenantId: view.entraTenantId,
						googleDomains: view.googleDomains,
						oidcIssuer: view.oidcIssuer,
						clientId: view.clientId,
						clientSecretSet: view.clientSecretSet,
						groupsClaim: view.groupsClaim,
						groups: view.groups,
						...(view.ldapHost === undefined ? {} : { ldapHost: view.ldapHost }),
						...(view.entraRoleSource === undefined
							? {}
							: { entraRoleSource: view.entraRoleSource }),
						...(view.googleAdminEmail === undefined
							? {}
							: { googleAdminEmail: view.googleAdminEmail }),
						...(view.googleKeySet === undefined
							? {}
							: { googleKeySet: view.googleKeySet }),
					}
				: null,
			job: currentJob(signinJobs(jobs), SITE_JOB_STALE_MS),
			lastTest: await latestSigninTest(db),
		};
		return reply.header("cache-control", "no-store").send(out);
	});

	/** The open sign-in trial named by the body, or null after answering. */
	async function openTrial(
		dir: string,
		body: unknown,
		reply: FastifyReply,
		schema: typeof TrialRef | typeof SigninKeep = TrialRef,
	) {
		const ref = schema.safeParse(body ?? {});
		if (!ref.success) {
			sendError(reply, 400, "VALIDATION_FAILED", "Name the trial to end.");
			return null;
		}
		const trial = (await allSiteJobs(dir)).find(
			(job) =>
				job.id === ref.data.trialId && job.kind === "signin" && job.state === "trial",
		);
		if (!trial) sendError(reply, 409, "SITE_NO_OPEN_TRIAL", NO_TRIAL);
		return trial ?? null;
	}

	app.post("/admin/signin", adminOnly, async (request, reply) => {
		if (!jobsDir) return sendError(reply, 404, "NOT_FOUND", "Not found.");
		const admin = requireUser(request);
		const settings = parseFieldsOr400(SigninSettings, request.body ?? {}, reply);
		if (!settings) return reply;
		const view = await readSiteView(config.SITE_VIEW_FILE);
		if (!view?.apt) return sendError(reply, 409, "SITE_UNAVAILABLE", UNAVAILABLE);
		if (namespaceUnknown(view)) {
			return sendError(reply, 409, "SITE_UNAVAILABLE", SETUP_FIRST);
		}
		if (needsNewSecret(view, settings)) {
			return sendError(reply, 400, "SIGNIN_SECRET_REQUIRED", SECRET_REQUIRED);
		}
		if (needsGoogleKey(view, settings)) {
			return sendError(reply, 400, "SIGNIN_KEY_REQUIRED", KEY_REQUIRED);
		}
		// Accounts not yet bound stay with the provider in force before the
		// trial, bound before the root job can start Dex on the new one.
		await bindUnboundAccounts(db, view);
		const job = await submitSiteJob(
			reply,
			db,
			jobsDir,
			`user:${admin.id}`,
			{ kind: "signin", ...settings },
			() =>
				alertKeyStaffChange(db, request, {
					action: "started a trial of the sign-in provider",
					target: settings.provider,
				}),
		);
		if (!job) return reply;
		return reply.status(202).send(job);
	});

	app.post("/admin/signin/keep", adminOnly, async (request, reply) => {
		if (!jobsDir) return sendError(reply, 404, "NOT_FOUND", "Not found.");
		const admin = requireUser(request);
		const trial = await openTrial(jobsDir, request.body, reply, SigninKeep);
		if (!trial) return reply;
		// The view shows the trial's settings once its setup ran.
		const view = await readSiteView(config.SITE_VIEW_FILE);
		if (view?.provider !== "dex") {
			const test = await latestSigninTest(db);
			if (test?.trialId !== trial.id || test.result !== "passed") {
				return sendError(reply, 409, "SIGNIN_TEST_REQUIRED", TEST_REQUIRED);
			}
		}
		const job = await submitSiteJob(
			reply,
			db,
			jobsDir,
			`user:${admin.id}`,
			{ kind: "keep", trialId: trial.id },
			() =>
				alertKeyStaffChange(db, request, {
					action: "kept the trial of the sign-in provider",
					target: view?.provider ?? "on trial",
				}),
		);
		if (!job) return reply;
		const { samePeople } = SigninKeep.parse(request.body);
		const namespace = view ? providerNamespace(view) : null;
		if (samePeople && view && view.provider !== "dex" && namespace !== null) {
			await carryOverAccounts(
				db,
				{ namespace, connector: providerConnector(view.provider) },
				admin.id,
				trial.id,
			);
		}
		return reply.status(202).send(job);
	});

	app.post("/admin/signin/rollback", adminOnly, async (request, reply) => {
		if (!jobsDir) return sendError(reply, 404, "NOT_FOUND", "Not found.");
		const admin = requireUser(request);
		const trial = await openTrial(jobsDir, request.body, reply);
		if (!trial) return reply;
		const job = await submitSiteJob(
			reply,
			db,
			jobsDir,
			`user:${admin.id}`,
			{ kind: "rollback", trialId: trial.id },
			() =>
				alertKeyStaffChange(db, request, {
					action: "rolled back the trial of the sign-in provider",
					target: "on trial",
				}),
		);
		if (!job) return reply;
		return reply.status(202).send(job);
	});

	/**
	 * The administrator says a new LDAP server or user base DN holds the same
	 * people: every LDAP account takes the new directory's namespace now, so
	 * setup's guard passes for exactly that directory. LDAP sign-in is refused
	 * until setup applies it (SPEC.md section 24.13).
	 */
	app.post("/admin/signin/ldap-carry-over", adminOnly, async (request, reply) => {
		if (!jobsDir) return sendError(reply, 404, "NOT_FOUND", "Not found.");
		const admin = requireUser(request);
		const body = parseFieldsOr400(LdapCarryOver, request.body ?? {}, reply);
		if (!body) return reply;
		const view = await readSiteView(config.SITE_VIEW_FILE);
		if (!view?.apt) return sendError(reply, 409, "SITE_UNAVAILABLE", UNAVAILABLE);
		if (view.provider !== "ldap") {
			return sendError(reply, 409, "SITE_UNAVAILABLE", NOT_LDAP);
		}
		const current = providerNamespace(view);
		if (current === null) return sendError(reply, 409, "SITE_UNAVAILABLE", SETUP_FIRST);
		const namespace = ldapNamespace(body.host, body.userBaseDn);
		const accounts = await carryOverAccounts(
			db,
			{ namespace, connector: "ldap" },
			admin.id,
			"ldap",
			{ skipIfNone: true },
		);
		if (accounts === 0) {
			return sendError(reply, 400, "VALIDATION_FAILED", NOTHING_TO_MOVE);
		}
		const out: LdapCarryOverResponse = { accounts };
		return out;
	});

	/**
	 * Start a test sign-in through the provider in force, the trial's while one
	 * is open. The callback sees the marker in the signed login cookie and
	 * signs no one in (ADR 0059). A POST, since it sets the login cookie, and
	 * the CSRF check covers it. It answers the provider's address as JSON
	 * rather than a redirect, because the page policy's form-action 'self'
	 * would stop a form post from following a redirect off the site.
	 */
	app.post("/admin/signin/test", adminOnly, async (request, reply) => {
		if (!jobsDir || !oidc) return sendError(reply, 404, "NOT_FOUND", "Not found.");
		const admin = requireUser(request);
		const view = await readSiteView(config.SITE_VIEW_FILE);
		if (!view?.apt)
			return sendNoStoreError(reply, 409, "SITE_UNAVAILABLE", UNAVAILABLE);
		const jobs = await allSiteJobs(jobsDir);
		const trial = jobs.find((job) => job.kind === "signin" && job.state === "trial");
		const connector = providerConnector(view.provider);
		const { url, state } = await oidc.buildLoginRedirect({
			prompt: "login",
			connectorId: connector,
		});
		const marker: SigninTestMarker = {
			adminId: admin.id,
			trialId: trial?.id ?? null,
			connector,
		};
		reply.setCookie(
			loginCookieName(auth),
			JSON.stringify({ ...state, signinTest: marker }),
			{
				...loginCookieOptions(auth),
				signed: true,
			},
		);
		return reply.header("cache-control", "no-store").send({ location: url });
	});
}
