import { courseIssuer, resolveIdentity, signDeepLinkingResponse } from "@portikus/auth";
import { type Database, recordAudit } from "@portikus/db";
import type { FastifyInstance, FastifyReply } from "fastify";
import type { Kysely } from "kysely";
import type { ServerDeps } from "../deps.js";
import { sendError } from "../http.js";
import {
	deepLinkPage,
	expiredPage,
	findDeepLinkRequest,
	handlePresentation,
	type PickerValues,
	pickerPage,
	registrationGonePage,
	returnPage,
	takeDeepLinkRequest,
	templateChoice,
} from "../lti/deep-link.js";
import { ltiCsp } from "../lti/page.js";
import { parseStarterChoice, starterCustomParameters } from "../lti/starter.js";
import { requestMetadata } from "../sessions/start-session.js";

/** The CSP of a picker or return page; a form may post only to `formAction`. */
function cspFor(formAction: string): string {
	return ltiCsp({ formAction, frameAncestors: "'none'" });
}

/**
 * The picker has no session, so the audit actor is the account the LTI
 * identity signs into, or its subject when it has never launched
 * (SPEC.md §24.11).
 */
async function deepLinkActor(
	db: Kysely<Database>,
	platformIssuer: string,
	subject: string | null,
): Promise<string> {
	if (!subject) return "unknown";
	const account = await resolveIdentity(db, courseIssuer(platformIssuer), subject);
	return account ? `user:${account.userId}` : `subject:${subject}`;
}

/** What the picker form chose, read as a starter choice's input. */
function choiceInput(values: PickerValues): {
	projectName: string;
	template?: string;
	repositoryUrl?: string;
} {
	const prefix = templateChoice("");
	if (values.choice.startsWith(prefix)) {
		return {
			projectName: values.projectName,
			template: values.choice.slice(prefix.length),
		};
	}
	if (values.choice === "repository") {
		return { projectName: values.projectName, repositoryUrl: values.repositoryUrl };
	}
	return { projectName: values.projectName };
}

/**
 * The Deep Linking picker's submit (ADR 0058, SPEC.md §24): sign the
 * response for the stored request and hand it back through a button.
 * The return URL is only ever the one the platform signed.
 */
export function registerLtiDeepLinkRoutes(
	app: FastifyInstance,
	{ db, config, lti }: ServerDeps,
): void {
	function html(reply: FastifyReply, status: number, body: string) {
		return reply
			.status(status)
			.header("cache-control", "no-store")
			.type("text/html; charset=utf-8")
			.send(body);
	}

	app.post("/lti/deep-link", async (request, reply) => {
		reply.header("content-security-policy", cspFor("'self'"));
		if (!lti) return sendError(reply, 404, "NOT_FOUND", "Not found.");
		const form = (request.body ?? {}) as Record<string, unknown>;
		const field = (name: string) => {
			const value = form[name];
			return typeof value === "string" ? value : "";
		};
		const handle = field("handle");
		const expired = () => {
			request.log.info({ reason: "deep_link_expired" }, "lti deep link refused");
			return html(reply, 400, expiredPage());
		};

		const pending = handle === "" ? undefined : await findDeepLinkRequest(db, handle);
		if (!pending) return expired();
		if (!lti.toolKeyPem) {
			request.log.warn({ reason: "no_tool_key" }, "lti deep link refused");
			return html(
				reply,
				503,
				deepLinkPage(
					"Portikus cannot finish this link",
					"<p>Portikus has no tool key to sign the link with. Ask your Portikus administrator.</p>\n",
				),
			);
		}

		const values: PickerValues = {
			choice: field("choice"),
			repositoryUrl: field("repository"),
			projectName: field("project"),
		};
		const choice = parseStarterChoice(choiceInput(values), config.projectTemplates);
		if (typeof choice === "string") {
			return html(
				reply,
				400,
				pickerPage(handle, config.projectTemplates, values, choice),
			);
		}

		// Checked last before taking the row and signing, so a registration or
		// deployment removed while the picker was open signs nothing (SPEC.md §24.1).
		const platform = lti.platforms.find(
			(p) =>
				p.issuer === pending.platform_issuer &&
				p.clientId === pending.client_id &&
				p.deploymentIds.includes(pending.deployment_id),
		);
		if (!platform) {
			request.log.info(
				{ reason: "deep_link_registration_gone" },
				"lti deep link refused",
			);
			return html(reply, 403, registrationGonePage());
		}
		// Taking the row makes the handle single use, even against a second submit.
		const taken = await takeDeepLinkRequest(db, handle);
		if (!taken) return expired();
		const jwt = await signDeepLinkingResponse({
			toolKeyPem: lti.toolKeyPem,
			clientId: taken.client_id,
			platformIssuer: taken.platform_issuer,
			deploymentId: taken.deployment_id,
			data: taken.data,
			contentItems: [
				{
					title: choice.projectName,
					url: `${config.PUBLIC_URL}/`,
					presentation: handlePresentation(handle),
					custom: starterCustomParameters(choice),
				},
			],
		});

		await recordAudit(db, {
			actor: await deepLinkActor(db, taken.platform_issuer, taken.subject),
			target: taken.platform_issuer,
			action: "lti.deep_link",
			result: "ok",
			metadata: {
				platform: platform.name,
				...(choice.template !== null
					? { source: "template", template: choice.template }
					: {
							source: "repository",
							repositoryHost: new URL(choice.repositoryUrl).host,
						}),
				...requestMetadata(request),
			},
		});
		request.log.info("lti deep link signed");
		reply.header("content-security-policy", cspFor(new URL(taken.return_url).origin));
		return html(reply, 200, returnPage(taken.return_url, jwt, choice.projectName));
	});
}
