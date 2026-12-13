import { type Project, slugify } from "@portikus/contracts";
import { Button, Dialog, DialogRoot } from "@portikus/ui";
import { useState } from "react";
import { DialogError } from "../common/DialogError.js";
import { ProjectNameField, ProjectNameForm } from "./ProjectNameForm.js";
import { useRenameProject } from "./queries.js";

/**
 * Rename a project (SPEC.md §7.3). The name decides the slug, and the slug
 * is the folder, so the new path is shown before confirming.
 */
export function RenameDialog({
	workspaceId,
	project,
	onClose,
	onRenamed,
}: {
	workspaceId: string;
	project: Project;
	onClose: () => void;
	onRenamed: (project: Project) => void;
}) {
	const [name, setName] = useState(project.name);
	const rename = useRenameProject(workspaceId);
	const slug = slugify(name);

	function submit() {
		if (rename.isPending || slug === "") return;
		rename.mutate({ projectId: project.id, name }, { onSuccess: onRenamed });
	}

	return (
		<DialogRoot open onOpenChange={(open) => !open && onClose()}>
			<Dialog
				testId="dialog-rename-project"
				title="Rename project"
				description="The folder is renamed too."
				footer={
					<>
						<Button variant="secondary" onClick={onClose}>
							Cancel
						</Button>
						<Button
							data-testid="dialog-confirm"
							variant="primary"
							loading={rename.isPending}
							disabled={slug === "" || rename.isPending}
							onClick={submit}
						>
							{rename.isPending ? "Renaming…" : "Rename project"}
						</Button>
					</>
				}
			>
				<ProjectNameForm onSubmit={submit}>
					<ProjectNameField label="Project name" value={name} onChange={setName} />
				</ProjectNameForm>
				<DialogError error={rename.error} />
			</Dialog>
		</DialogRoot>
	);
}
