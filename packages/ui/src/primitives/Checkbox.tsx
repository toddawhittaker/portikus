import * as React from "react";
import { cx } from "./cx.js";
import { Icon } from "./Icon.js";
import { HINT_CLASS } from "./TextField.js";

export interface CheckboxProps {
	label: React.ReactNode;
	description?: React.ReactNode;
	checked?: boolean;
	/** Some but not all of a group are ticked; drawn as a dash. */
	indeterminate?: boolean;
	disabled?: boolean;
	/** Unavailable but focusable: drawn muted, announced as unavailable; the caller ignores changes. */
	ariaDisabled?: boolean;
	/** The id of an error the caller renders outside the label: marks the box invalid and describes it by that line. */
	errorId?: string;
	onChange?: React.ChangeEventHandler<HTMLInputElement>;
	className?: string;
}

/**
 * A native checkbox inside its label: the whole label is the hit target and the
 * keyboard behaviour is the browser's. The visible box is a sibling span so it can
 * follow the input's checked and focus state.
 */
export function Checkbox({
	label,
	description,
	checked,
	indeterminate = false,
	disabled,
	ariaDisabled,
	errorId,
	onChange,
	className,
}: CheckboxProps): React.ReactElement {
	const inputRef = React.useRef<HTMLInputElement>(null);
	// The description is not part of the name: the label names the box and the description describes it.
	const id = React.useId();
	const labelId = `${id}-label`;
	const descriptionId = `${id}-description`;
	// The DOM has no indeterminate attribute; it is only a property.
	React.useEffect(() => {
		if (inputRef.current) inputRef.current.indeterminate = indeterminate;
	}, [indeterminate]);
	return (
		<label
			className={cx(
				"pk-check inline-flex items-start gap-2",
				ariaDisabled ? "cursor-not-allowed text-ink-muted" : "cursor-pointer",
				className,
			)}
		>
			<input
				ref={inputRef}
				type="checkbox"
				className="peer absolute size-px opacity-0"
				checked={checked}
				disabled={disabled}
				aria-disabled={ariaDisabled || undefined}
				aria-labelledby={labelId}
				aria-invalid={errorId ? true : undefined}
				aria-describedby={
					[description ? descriptionId : null, errorId].filter(Boolean).join(" ") ||
					undefined
				}
				onChange={onChange}
				// Space would otherwise tick the box before the caller ignores the change.
				onClick={ariaDisabled ? (event) => event.preventDefault() : undefined}
				readOnly={onChange ? undefined : true}
			/>
			<span
				className="pk-check-box mt-0.5 grid size-4 flex-none place-items-center rounded-xs border border-line-strong bg-surface-raised text-on-accent peer-checked:border-accent peer-checked:bg-accent peer-indeterminate:border-accent peer-indeterminate:bg-accent peer-focus-visible:outline peer-focus-visible:outline-[length:var(--ring-width)] peer-focus-visible:outline-offset-[var(--ring-offset)] peer-focus-visible:outline-focus peer-aria-disabled:border-line peer-aria-disabled:bg-surface-sunken peer-aria-disabled:text-ink-muted"
				aria-hidden={true}
			>
				{indeterminate ? (
					<Icon name="minus" size="sm" />
				) : checked ? (
					<Icon name="check" size="sm" />
				) : null}
			</span>
			<span className="pk-checkbox-copy">
				<span id={labelId}>{label}</span>
				{description ? (
					<span id={descriptionId} className={HINT_CLASS}>
						{description}
					</span>
				) : null}
			</span>
		</label>
	);
}
