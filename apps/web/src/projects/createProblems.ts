import type { CreateMode } from "./CreateProjectDialog.js";

export interface CreateProblems {
	url: string | null;
	name: string | null;
	template: string | null;
}

/** What stops Create, field by field, as a sentence for each (SPEC.md section 25.8). */
export function createProblems(input: {
	mode: CreateMode;
	url: string;
	name: string;
	slug: string;
	template: string;
}): CreateProblems {
	const url =
		input.mode === "clone" && input.url.trim() === ""
			? "Enter the repository URL."
			: null;
	let name: string | null = null;
	if (input.slug === "") {
		if (input.name.trim() !== "")
			name = "Use at least one letter or number in the name.";
		// A clone's name follows its URL, so an empty URL is the one thing to say.
		else if (!url) name = "Enter a project name.";
	}
	const template =
		input.mode === "template" && input.template === "" ? "Choose a template." : null;
	return { url, name, template };
}
