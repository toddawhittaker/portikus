import { createHash, randomBytes } from "node:crypto";
import type {
	DeepLinkResourceLink,
	LtiDeepLinkingLaunch,
	PresentationTarget,
} from "@portikus/auth";
import { MAX_PROJECT_NAME_LENGTH, type ProjectTemplate } from "@portikus/contracts";
import type { Database } from "@portikus/db";
import type { Kysely, Selectable } from "kysely";
import { escapeHtml } from "../http.js";
import { ltiPageShell } from "./page.js";
import type { StarterProblem } from "./starter.js";

/** How long a picker page stays usable (ADR 0058). */
const DEEP_LINK_REQUEST_LIFETIME_MS = 10 * 60 * 1000;

export type DeepLinkRequestRow = Selectable<Database["lti_deep_link_requests"]>;

function hashHandle(handle: string): string {
	return createHash("sha256").update(handle).digest("hex");
}

export type LinkPresentation = NonNullable<DeepLinkResourceLink["presentation"]> | null;

/**
 * The presentation to ask for, from the targets the request accepts. A new
 * window comes first because a launch must be top level (SPEC.md §24.1); a
 * framed launch only offers a new tab, so an iframe is second. Otherwise
 * the link names none and the platform uses its default.
 */
export function linkPresentation(
	targets: readonly PresentationTarget[],
): LinkPresentation {
	if (targets.includes("window")) return "window";
	if (targets.includes("iframe")) return "iframe";
	return null;
}

const PRESENTATIONS = { window: "window", iframe: "iframe", default: null } as const;
type PresentationKey = keyof typeof PRESENTATIONS;

/**
 * The presentation a handle was issued with. It is the handle's prefix, and
 * the row is found by the hash of the whole handle, so an edited prefix
 * names no request.
 */
export function handlePresentation(handle: string): LinkPresentation {
	const key = handle.slice(0, handle.indexOf("."));
	return Object.hasOwn(PRESENTATIONS, key)
		? PRESENTATIONS[key as PresentationKey]
		: null;
}

/**
 * Keep a valid Deep Linking request until the instructor picks, and return
 * the handle the picker form carries. Only the handle's hash is stored.
 */
export async function saveDeepLinkRequest(
	db: Kysely<Database>,
	launch: LtiDeepLinkingLaunch,
	now = new Date(),
): Promise<string> {
	await db
		.deleteFrom("lti_deep_link_requests")
		.where("expires_at", "<=", now)
		.execute();
	const presentation: PresentationKey =
		linkPresentation(launch.acceptPresentationDocumentTargets) ?? "default";
	const handle = `${presentation}.${randomBytes(32).toString("base64url")}`;
	await db
		.insertInto("lti_deep_link_requests")
		.values({
			state_hash: hashHandle(handle),
			platform_issuer: launch.platform.issuer,
			subject: launch.subject,
			client_id: launch.platform.clientId,
			deployment_id: launch.deploymentId,
			return_url: launch.deepLinkReturnUrl,
			data: launch.deepLinkData,
			expires_at: new Date(now.getTime() + DEEP_LINK_REQUEST_LIFETIME_MS).toISOString(),
		})
		.execute();
	return handle;
}

/** The unexpired request a handle names, left in place. */
export function findDeepLinkRequest(
	db: Kysely<Database>,
	handle: string,
	now = new Date(),
): Promise<DeepLinkRequestRow | undefined> {
	return db
		.selectFrom("lti_deep_link_requests")
		.selectAll()
		.where("state_hash", "=", hashHandle(handle))
		.where("expires_at", ">", now)
		.executeTakeFirst();
}

/** Take the unexpired request a handle names; deleting it makes the handle single use. */
export function takeDeepLinkRequest(
	db: Kysely<Database>,
	handle: string,
	now = new Date(),
): Promise<DeepLinkRequestRow | undefined> {
	return db
		.deleteFrom("lti_deep_link_requests")
		.where("state_hash", "=", hashHandle(handle))
		.where("expires_at", ">", now)
		.returningAll()
		.executeTakeFirst();
}

/**
 * A server-rendered page with no script, in the design tokens' colours,
 * light and dark, for the picker and the return step. A page showing an
 * error says so first in its title, which is read before anything else.
 */
export function deepLinkPage(heading: string, body: string, error = false): string {
	return ltiPageShell({
		heading,
		content: body,
		error,
		danger: true,
		css: `main { max-width: 36rem; margin: 1.5rem; padding: 1.5rem; background: var(--raised); border: 1px solid var(--line); border-radius: 8px; }
h1 { margin: 0 0 0.5rem; font-size: 1.25rem; }
p { margin: 0 0 0.75rem; color: var(--muted); overflow-wrap: anywhere; }
.error { color: var(--danger); font-weight: 600; }
form { margin-top: 1rem; display: grid; gap: 0.5rem; }
fieldset { margin: 0 0 0.5rem; padding: 0.75rem; border: 1px solid var(--line); border-radius: 6px; }
legend { font-weight: 600; padding: 0 0.25rem; }
.choice { display: flex; gap: 0.5rem; align-items: center; padding: 0.25rem 0; }
label { font-weight: 600; }
.choice label { font-weight: 400; }
input[type="text"], input[type="url"] { font: inherit; padding: 0.4rem 0.5rem; border: 1px solid var(--muted); border-radius: 6px; background: var(--surface); color: var(--ink); }
.hint { font-size: 0.875rem; margin: 0 0 0.5rem; }
button { justify-self: start; font: inherit; font-weight: 600; padding: 0.5rem 1rem; border: 0; border-radius: 6px; background: var(--accent); color: var(--on-accent); cursor: pointer; }
button:hover { background: var(--accent-hover); }
:focus-visible { outline: 2px solid var(--ink); outline-offset: 2px; }`,
	});
}

const PROBLEMS: Record<StarterProblem, string> = {
	source: "Choose a template, or choose a repository and enter its URL.",
	template: "That template is no longer offered. Choose another.",
	repository:
		"The repository URL must be a public https URL with no user name or password, like https://github.com/owner/repository.git.",
	name: `The project name needs a letter or a digit, and at most ${MAX_PROJECT_NAME_LENGTH} characters.`,
};

/** What the instructor entered, kept when the picker is shown again. */
export interface PickerValues {
	choice: string;
	repositoryUrl: string;
	projectName: string;
}

/** The picker's radio value for a template; the repository's is `repository`. */
export function templateChoice(name: string): string {
	return `template:${name}`;
}

/** The picker: a template or a public repository, and a project name. */
export function pickerPage(
	handle: string,
	templates: readonly ProjectTemplate[],
	values: PickerValues | null = null,
	problem: StarterProblem | null = null,
): string {
	const choices = [
		...templates.map((t) => ({
			value: templateChoice(t.name),
			label: `Template: ${t.name}`,
		})),
		{ value: "repository", label: "A public Git repository" },
	];
	const chosen = values?.choice ?? choices[0]?.value;
	const radios = choices
		.map(
			(c, i) =>
				`<div class="choice"><input type="radio" id="choice-${i}" name="choice" value="${escapeHtml(c.value)}"${c.value === chosen ? " checked" : ""}><label for="choice-${i}">${escapeHtml(c.label)}</label></div>`,
		)
		.join("\n");
	const error = problem
		? `<p class="error" id="picker-error">${escapeHtml(PROBLEMS[problem])}</p>\n`
		: "";
	// The field the error names is marked invalid and points at the error.
	const field = problem === "template" ? "source" : problem;
	const invalid = (name: StarterProblem) =>
		field === name ? ' aria-invalid="true"' : "";
	const describedBy = (name: StarterProblem, hint: string) =>
		field === name ? `picker-error ${hint}` : hint;
	const sourceError =
		field === "source" ? ' aria-invalid="true" aria-describedby="picker-error"' : "";
	const body = `<p>Students who open this link get the project in their Portikus workspace. A project they already have is opened as it is, never overwritten.</p>
${error}<form method="post" action="/lti/deep-link">
<input type="hidden" name="handle" value="${escapeHtml(handle)}">
<fieldset role="radiogroup"${sourceError}>
<legend>Start from</legend>
${radios}
</fieldset>
<label for="repository">Repository URL</label>
<p class="hint" id="repository-hint">Only when you chose a repository. A public https URL, not ssh.</p>
<input type="url" id="repository" name="repository"${invalid("repository")} aria-describedby="${describedBy("repository", "repository-hint")}" value="${escapeHtml(values?.repositoryUrl ?? "")}">
<label for="project">Project name</label>
<p class="hint" id="project-hint">Leave it blank to use the template's name or the repository's folder name.</p>
<input type="text" id="project" name="project" maxlength="${MAX_PROJECT_NAME_LENGTH}"${invalid("name")} aria-describedby="${describedBy("name", "project-hint")}" value="${escapeHtml(values?.projectName ?? "")}">
<button type="submit">Add the link</button>
</form>
`;
	return deepLinkPage("Choose what this link opens", body, problem !== null);
}

/** The return step: a button, never an auto-submitting script, posts the signed response. */
export function returnPage(
	returnUrl: string,
	jwt: string,
	projectName: string,
): string {
	const body = `<p>The link to “${escapeHtml(projectName)}” is ready. Return to your course to finish adding it.</p>
<form method="post" action="${escapeHtml(returnUrl)}">
<input type="hidden" name="JWT" value="${escapeHtml(jwt)}">
<button type="submit">Return to your course</button>
</form>
`;
	return deepLinkPage("Link ready", body);
}

/** A picker whose LMS registration or deployment Portikus no longer trusts. */
export function registrationGonePage(): string {
	return deepLinkPage(
		"This link can no longer be added",
		"<p>Portikus no longer accepts links from this course's LMS registration. Start again from your course, or ask your Portikus administrator.</p>\n",
		true,
	);
}

/** A picker whose handle is gone or expired. */
export function expiredPage(): string {
	return deepLinkPage(
		"This page has expired",
		"<p>Choosing what a link opens must finish within ten minutes, once. Start again from your course.</p>\n",
	);
}
