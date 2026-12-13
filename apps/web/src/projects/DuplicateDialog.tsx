import { type Project, slugify } from "@portikus/contracts";
import { Button, Dialog, DialogRoot } from "@portikus/ui";
import { useRef, useState } from "react";
import { DialogError } from "../common/DialogError.js";
import { ProjectNameField, ProjectNameForm } from "./ProjectNameForm.js";
import { useDuplicateProject } from "./queries.js";

/** Copy a project into a new folder (SPEC.md §7.3). */
export function DuplicateDialog({
	workspaceId,
	project,
	onClose,
	onDuplicated,
}: {
	workspaceId: string;
	project: Project;
	onClose: () => void;
	onDuplicated: (project: Project) => void;
}) {
	const [name, setName] = useState(`${project.name} copy`);
	const duplicate = useDuplicateProject(workspaceId);
	// `isPending` only changes on the next render, so two Enter presses in
	// one batch would both pass it; the ref closes at once.
	const submitting = useRef(false);
	const slug = slugify(name);

	function submit() {
		if (submitting.current || slug === "") return;
		submitting.current = true;
		duplicate.mutate(
			{ projectId: project.id, name },
			{
				onSuccess: onDuplicated,
				onSettled: () => {
					submitting.current = false;
				},
			},
		);
	}

	return (
		<DialogRoot open onOpenChange={(open) => !open && onClose()}>
			<Dialog
				testId="dialog-duplicate-project"
				title="Duplicate project"
				description={`A copy of ${project.name}, with its own folder.`}
				footer={
					<>
						<Button variant="secondary" onClick={onClose}>
							Cancel
						</Button>
						<Button
							data-testid="dialog-confirm"
							variant="primary"
							loading={duplicate.isPending}
							disabled={slug === ""}
							onClick={submit}
						>
							{duplicate.isPending ? "Duplicating…" : "Duplicate project"}
						</Button>
					</>
				}
			>
				<ProjectNameForm onSubmit={submit}>
					<ProjectNameField label="Name for the copy" value={name} onChange={setName} />
				</ProjectNameForm>
				<DialogError error={duplicate.error} />
			</Dialog>
		</DialogRoot>
	);
}
