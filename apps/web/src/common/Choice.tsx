/** A radio group with a sentence under each choice, such as the egress entry dialog's Kind. */
export function Choice<T extends string>({
	legend,
	name,
	value,
	choices,
	onChange,
	testId,
	error,
}: {
	legend: string;
	name: string;
	/** Null while nothing is chosen yet. */
	value: T | null;
	choices: { value: T; label: string; text: string }[];
	onChange: (value: T) => void;
	testId?: string;
	/** Shown under the choices, which it marks invalid and describes. */
	error?: { id: string; text: string };
}) {
	return (
		<fieldset
			className="m-0 grid content-start gap-2 border-0 p-0"
			data-testid={testId}
			aria-describedby={error?.id}
		>
			<legend className="mb-2 p-0 font-medium text-sm text-ink">{legend}</legend>
			{choices.map((choice) => {
				const id = `${name}-${choice.value}`;
				// The whole row stays clickable; the name is the short label, the sentence its description.
				return (
					<label key={choice.value} className="flex items-start gap-2 text-sm">
						<input
							type="radio"
							name={name}
							value={choice.value}
							className="pk-focus-ring mt-0.5"
							checked={value === choice.value}
							data-testid={id}
							aria-labelledby={`${id}-label`}
							aria-describedby={`${id}-text`}
							aria-invalid={error ? true : undefined}
							onChange={() => onChange(choice.value)}
						/>
						<span>
							<span id={`${id}-label`}>{choice.label}</span>
							<span className="block text-ink-muted" id={`${id}-text`}>
								{choice.text}
							</span>
						</span>
					</label>
				);
			})}
			{error ? (
				<p
					id={error.id}
					role="alert"
					className="m-0 text-sm text-status-error"
					data-testid={error.id}
				>
					{error.text}
				</p>
			) : null}
		</fieldset>
	);
}
