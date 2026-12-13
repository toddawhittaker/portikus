import { slugify } from "@portikus/contracts";
import { TextField } from "@portikus/ui";
import type { ReactNode } from "react";

/**
 * The form inside a project dialog: Enter in any field runs `onSubmit`,
 * though the dialog's buttons sit in its footer, outside the form.
 */
export function ProjectNameForm({
	className,
	onSubmit,
	children,
}: {
	className?: string;
	onSubmit: () => void;
	children: ReactNode;
}) {
	return (
		<form
			className={className}
			onSubmit={(event) => {
				event.preventDefault();
				onSubmit();
			}}
		>
			{children}
			<button type="submit" className="hidden" tabIndex={-1} aria-hidden="true" />
		</form>
	);
}

/**
 * A project's name, with the folder it gives under it (SPEC.md §7.2, §7.3):
 * the name decides the slug, and the slug is the folder.
 */
export function ProjectNameField({
	label,
	value,
	onChange,
	autoFocus = true,
	error,
	warning,
	note,
}: {
	label: string;
	value: string;
	onChange: (name: string) => void;
	autoFocus?: boolean;
	error?: ReactNode;
	warning?: ReactNode;
	/** A line above the folder. */
	note?: ReactNode;
}) {
	const slug = slugify(value);
	const folder = (
		<span data-testid="slug-preview" className="pk-mono-small">
			{slug === "" ? "~/projects/…" : `~/projects/${slug}`}
		</span>
	);
	return (
		<TextField
			id="field-name"
			data-testid="field-name"
			label={label}
			value={value}
			autoFocus={autoFocus}
			autoComplete="off"
			spellCheck={false}
			onChange={(event) => onChange(event.target.value)}
			error={error}
			warning={warning}
			hint={
				note ? (
					<>
						{note}
						{folder}
					</>
				) : (
					folder
				)
			}
		/>
	);
}
