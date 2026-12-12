import { displayNameFromDirectory, type Project, slugify } from "@portikus/contracts";
import { Button, Checkbox, Dialog, DialogRoot, Select, TextField } from "@portikus/ui";
import { useRef, useState } from "react";
import { ApiError } from "../api/request.js";
import { announced } from "../common/announced.js";
import { DialogError } from "../common/DialogError.js";
import { isStorageFull, STORAGE_FULL_MESSAGE } from "../files/errors.js";
import { cloneUrlForRequest, projectNameFromCloneUrl } from "./cloneUrl.js";
import { createProblems } from "./createProblems.js";
import { useCreateProject, useProjects, useProjectTemplates } from "./queries.js";

export type CreateMode = "new" | "clone" | "template";

const TITLE: Record<CreateMode, string> = {
	new: "New project",
	clone: "Clone repository",
	template: "New project from a template",
};

/**
 * Create a project (SPEC.md §7.2). The slug preview shows the folder the
 * project will get before anything is written, because the folder name is
 * what the student sees in a terminal.
 */
export function CreateProjectDialog({
	workspaceId,
	mode: initialMode,
	onClose,
	onCreated,
}: {
	workspaceId: string;
	mode: CreateMode;
	onClose: () => void;
	onCreated: (project: Project) => void;
}) {
	const [mode, setMode] = useState<CreateMode>(initialMode);
	const [name, setName] = useState("");
	const [url, setUrl] = useState("");
	const [template, setTemplate] = useState("");
	// Once the student types a name, pasting another URL must not overwrite it.
	const [nameEdited, setNameEdited] = useState(false);
	const [gitInit, setGitInit] = useState(true);
	const templates = useProjectTemplates(workspaceId);
	// Archived projects keep their folder, so they clash too (SPEC.md §7.4).
	const activeProjects = useProjects(workspaceId, "active");
	const archivedProjects = useProjects(workspaceId, "archived");
	const create = useCreateProject(workspaceId);
	// `isPending` only changes on the next render, so two Enter presses in
	// one batch would both pass it; the ref closes at once.
	const submitting = useRef(false);
	// Reasons stay hidden until the student tries to create, so an untouched
	// dialog is not full of complaints (SPEC.md section 25.8).
	const [attempted, setAttempted] = useState(false);

	const slug = slugify(name);
	const takenSlugs = new Set(
		[...(activeProjects.data ?? []), ...(archivedProjects.data ?? [])].map(
			(item) => item.slug,
		),
	);
	// Warn before Create is pressed; the server 409 stays the final guard (§7.2).
	const clash = slug !== "" && takenSlugs.has(slug);
	const modeOptions = [
		{ value: "new", label: "New project" },
		{ value: "clone", label: "Clone repository" },
		...((templates.data ?? []).length > 0
			? [{ value: "template", label: "From template" }]
			: []),
	];

	const problems = createProblems({ mode, url, name, slug, template });
	const ready = slug !== "" && !clash && !problems.url && !problems.template;

	function submit() {
		if (submitting.current) return;
		// Enter submits the form and the button stays pressable, so both say
		// why nothing happened and move to the first field that needs attention.
		if (!ready) {
			setAttempted(true);
			const first = problems.url
				? "field-url"
				: problems.name || clash
					? "field-name"
					: "field-template-select";
			document.getElementById(first)?.focus();
			return;
		}
		submitting.current = true;
		create.mutate(
			{
				name,
				source: mode,
				gitInit: mode === "new" ? gitInit : true,
				...(mode === "clone"
					? { url: cloneUrlForRequest(url), nameFromRepository: !nameEdited }
					: {}),
				...(mode === "template" ? { template } : {}),
			},
			{
				onSuccess: onCreated,
				onSettled: () => {
					submitting.current = false;
				},
			},
		);
	}

	return (
		<DialogRoot open onOpenChange={(open) => !open && onClose()}>
			<Dialog
				testId="dialog-create-project"
				title={TITLE[mode]}
				description="Projects live in ~/projects in your workspace."
				onClose={onClose}
				footer={
					<>
						<Button variant="secondary" onClick={onClose}>
							Cancel
						</Button>
						<Button
							data-testid="dialog-confirm"
							variant="primary"
							loading={create.isPending}
							aria-disabled={ready ? undefined : true}
							onClick={submit}
						>
							{create.isPending
								? mode === "clone"
									? "Cloning…"
									: "Creating…"
								: mode === "clone"
									? "Clone repository"
									: "Create project"}
						</Button>
					</>
				}
			>
				<form
					className="grid gap-4"
					onSubmit={(event) => {
						event.preventDefault();
						submit();
					}}
				>
					<div className="grid gap-1.5">
						<span className="pk-text-label text-ink" aria-hidden="true">
							What to create
						</span>
						<fieldset className="pk-segmented self-start">
							<legend className="pk-visually-hidden">What to create</legend>
							{modeOptions.map((option) => (
								<button
									key={option.value}
									type="button"
									aria-pressed={mode === option.value}
									onClick={() => setMode(option.value as CreateMode)}
								>
									{option.label}
								</button>
							))}
						</fieldset>
					</div>
					{/* In clone mode the URL comes first: a student pastes it and the
					    name and slug follow from it (SPEC.md §7.2). */}
					{mode === "clone" && (
						<TextField
							id="field-url"
							data-testid="field-url"
							label="Repository URL"
							mono
							value={url}
							autoFocus
							autoComplete="off"
							spellCheck={false}
							placeholder="https://github.com/owner/repo.git"
							error={announced(attempted ? problems.url : null)}
							onChange={(event) => {
								setUrl(event.target.value);
								if (nameEdited) return;
								// The folder read as a title; the clone may replace it.
								const folder = projectNameFromCloneUrl(event.target.value);
								setName(folder === "" ? "" : displayNameFromDirectory(folder));
							}}
							hint="An https, ssh or user@host:path Git URL."
						/>
					)}
					<TextField
						id="field-name"
						data-testid="field-name"
						label="Project name"
						value={name}
						autoFocus={mode !== "clone"}
						autoComplete="off"
						spellCheck={false}
						onChange={(event) => {
							setName(event.target.value);
							setNameEdited(true);
						}}
						error={announced(attempted ? problems.name : null)}
						warning={
							clash ? (
								<span data-testid="name-clash">
									A project called {slug} already exists
								</span>
							) : undefined
						}
						hint={
							<>
								{mode === "clone" ? (
									<span className="block" data-testid="clone-name-hint">
										Leave it as is to use the name the repository gives itself.
									</span>
								) : null}
								<span data-testid="slug-preview" className="pk-mono-small">
									{slug === "" ? "~/projects/…" : `~/projects/${slug}`}
								</span>
							</>
						}
					/>
					{mode === "template" && (
						<div data-testid="field-template">
							<Select
								id="field-template-select"
								label="Template"
								placeholder="Choose a template"
								options={(templates.data ?? []).map((item) => ({
									value: item.name,
									label: item.name,
								}))}
								value={template}
								error={announced(attempted ? problems.template : null)}
								onValueChange={setTemplate}
							/>
						</div>
					)}
					{mode === "new" && (
						<div data-testid="field-git-init">
							<Checkbox
								label="Initialize a Git repository"
								description="Source control is part of the normal Portikus workflow."
								checked={gitInit}
								onChange={(event) => setGitInit(event.target.checked)}
							/>
						</div>
					)}
					{/* Enter submits the form even though the button is in the footer. */}
					<button type="submit" className="hidden" tabIndex={-1} aria-hidden="true" />
				</form>
				<DialogError
					error={
						isStorageFull(create.error)
							? new ApiError(507, STORAGE_FULL_MESSAGE, "STORAGE_FULL")
							: create.error
					}
				/>
			</Dialog>
		</DialogRoot>
	);
}
