import type { ApiConfig } from "@portikus/config";
import {
	type AgentProject,
	type CreateProjectRequest,
	slugify,
} from "@portikus/contracts";
import type { Database } from "@portikus/db";
import type { FastifyBaseLogger, FastifyReply, FastifyRequest } from "fastify";
import type { Kysely } from "kysely";
import { AgentCallError, type AgentClient } from "../agent-client.js";
import { sendError } from "../http.js";
import {
	claimLongOperation,
	claimOperation,
	releaseLongOperation,
} from "./long-operation.js";
import { lockedProjectRoom, projectRoom, sendProjectLimit } from "./project-budget.js";
import {
	type ProjectRow,
	projectPath,
	requireAgent,
	type Scope,
	sendAgentError,
	toProject,
} from "./project-scope.js";

/** Why a project cannot be made where a folder already sits (SPEC.md §7.6). */
export function folderExistsMessage(slug: string): string {
	return `A folder named ${slug} is already in ~/projects, so a new project cannot be made there. Rename or remove that folder, then try again.`;
}

/**
 * The slug a project name takes, or null after answering a refusal: 400 when
 * the name has no letter or digit, 409 when a row of the workspace (a
 * discovered one too) already holds the slug. A rename passes its own slug as
 * `current`, which it may keep (SPEC.md §7.2, §7.3, §7.6).
 */
export async function claimableSlug(
	db: Kysely<Database>,
	workspaceId: string,
	name: string,
	reply: FastifyReply,
	current?: string,
): Promise<string | null> {
	const slug = slugify(name);
	if (slug === "") {
		sendError(
			reply,
			400,
			"INVALID_SLUG",
			"The project name must contain a letter or a digit.",
		);
		return null;
	}
	if (slug === current) return slug;
	const existing = await db
		.selectFrom("projects")
		.select("id")
		.where("workspace_id", "=", workspaceId)
		.where("slug", "=", slug)
		.executeTakeFirst();
	if (existing) {
		sendError(reply, 409, "PROJECT_EXISTS", `A project called ${slug} already exists.`);
		return null;
	}
	return slug;
}

/** The agent's new project folder, or null after answering a refusal. */
async function createFolder(
	agent: AgentClient,
	reply: FastifyReply,
	request: Parameters<AgentClient["createProject"]>[0],
): Promise<AgentProject | null> {
	try {
		return await agent.createProject(request);
	} catch (error) {
		// No row but the agent refused: a folder of that name is already there.
		if (error instanceof AgentCallError && error.code === "PROJECT_EXISTS") {
			sendError(reply, 409, "PROJECT_EXISTS", folderExistsMessage(request.slug));
		} else {
			sendAgentError(reply, error);
		}
		return null;
	}
}

/** A checked create request: what the slow half needs. */
export interface ProjectPlan {
	agent: AgentClient;
	slug: string;
	url: string | undefined;
	input: CreateProjectRequest;
}

/**
 * The quick checks of a create (SPEC.md §7.2, §7.6): a running agent, a
 * known template, and a usable slug no row already holds. Null after
 * answering a refusal.
 */
export async function planProject(
	db: Kysely<Database>,
	config: ApiConfig,
	scope: Scope,
	reply: FastifyReply,
	input: CreateProjectRequest,
): Promise<ProjectPlan | null> {
	const agent = requireAgent(scope, reply);
	if (!agent) return null;

	let url = input.url;
	if (input.source === "template") {
		const template = config.projectTemplates.find(
			(candidate) => candidate.name === input.template,
		);
		if (!template) {
			sendError(reply, 400, "VALIDATION_FAILED", "Unknown project template");
			return null;
		}
		url = template.url;
	}

	const slug = await claimableSlug(db, scope.workspaceId, input.name, reply);
	if (slug === null) return null;
	// Refused before the agent makes a folder; the insert checks again under
	// the workspace's lock (SPEC.md §24.2).
	if ((await projectRoom(db, scope.workspaceId)) <= 0) {
		sendProjectLimit(reply);
		return null;
	}
	return { agent, slug, url, input };
}

async function slugHasRow(
	trx: Kysely<Database>,
	workspaceId: string,
	slug: string,
): Promise<boolean> {
	const row = await trx
		.selectFrom("projects")
		.select("id")
		.where("workspace_id", "=", workspaceId)
		.where("slug", "=", slug)
		.executeTakeFirst();
	return row !== undefined;
}

async function removeRefusedFolder(
	agent: AgentClient,
	directoryId: string | undefined,
	slug: string,
	workspaceId: string,
	log: FastifyBaseLogger,
): Promise<void> {
	await agent
		.forDirectory(directoryId ?? null)
		.deleteProject(slug)
		.catch((error: unknown) => {
			log.error(
				{
					workspaceId,
					code: error instanceof AgentCallError ? error.code : "INTERNAL",
				},
				"folder of a project the budget refused could not be removed",
			);
		});
}

/**
 * The slow half of a create: the agent makes the directory, which it
 * refuses when one is already there so nothing is overwritten, then the row
 * is written. A clone or template must run while the caller holds the
 * workspace's long-operation slot. Null after answering a refusal.
 */
async function makeProject(
	db: Kysely<Database>,
	workspaceId: string,
	reply: FastifyReply,
	plan: ProjectPlan,
	log: FastifyBaseLogger,
): Promise<{ row: ProjectRow; isGitRepo: boolean } | null> {
	const { input, slug, url } = plan;
	const created = await createFolder(plan.agent, reply, {
		slug,
		source: input.source,
		...(url === undefined ? {} : { url }),
		gitInit: input.gitInit,
	});
	if (!created) return null;

	const row = await db.transaction().execute(async (trx) => {
		if ((await lockedProjectRoom(trx, workspaceId)) <= 0) {
			// A create racing this one took the last place after the early
			// check; the folder just made must not stay on disk without a row
			// (SPEC.md §24.2). Discovery takes the same lock, so a row it wrote
			// for this folder is seen here and the folder is then left alone.
			if (!(await slugHasRow(trx, workspaceId, slug))) {
				await removeRefusedFolder(
					plan.agent,
					created.directoryId,
					slug,
					workspaceId,
					log,
				);
			}
			return null;
		}
		return await trx
			.insertInto("projects")
			.values({
				workspace_id: workspaceId,
				slug,
				// The folder keeps the typed name's slug; only the display name
				// takes the one the repository gives itself.
				name:
					(input.nameFromRepository ? created.suggestedName : undefined) ?? input.name,
				path: projectPath(slug),
				source: input.source,
			})
			.returningAll()
			.executeTakeFirstOrThrow();
	});
	if (!row) {
		sendProjectLimit(reply);
		return null;
	}
	return { row, isGitRepo: created.isGitRepo };
}

/**
 * Answer a slow create with 202 and finish it in the background, since a
 * clone can outlast a proxy's response timeout. The same request sent again
 * while it runs (same `key`) joins it; any other slow request is refused
 * with 409. `afterCreate` runs once the row exists.
 */
export function replyWithBackgroundCreate(
	db: Kysely<Database>,
	request: FastifyRequest,
	reply: FastifyReply,
	scope: Scope,
	plan: ProjectPlan,
	key: string,
	afterCreate: () => Promise<void> = async () => {},
): FastifyReply | undefined {
	const claimed = claimOperation(
		{
			workspaceId: scope.workspaceId,
			key,
			kind: "create",
			projectId: null,
			pointId: null,
			log: request.log,
		},
		reply,
	);
	if (!claimed) return reply;
	const operation = claimed.start(async (background) => {
		const created = await makeProject(
			db,
			scope.workspaceId,
			background,
			plan,
			request.log,
		);
		if (!created) return null;
		await afterCreate();
		return toProject(created.row, created.isGitRepo, false);
	});
	return reply.status(202).send(operation);
}

/** Whether a create waits on a clone or a template copy. */
export function isSlowCreate(input: CreateProjectRequest): boolean {
	return input.source !== "new";
}

/** Plan and make a project in one request. Null after answering a refusal. */
export async function createProject(
	db: Kysely<Database>,
	config: ApiConfig,
	scope: Scope,
	reply: FastifyReply,
	input: CreateProjectRequest,
): Promise<{ row: ProjectRow; isGitRepo: boolean } | null> {
	const plan = await planProject(db, config, scope, reply, input);
	if (!plan) return null;
	const slow = isSlowCreate(input);
	if (slow && !claimLongOperation(scope.workspaceId, reply)) return null;
	try {
		return await makeProject(db, scope.workspaceId, reply, plan, reply.log);
	} finally {
		if (slow) releaseLongOperation(scope.workspaceId);
	}
}
