import * as React from "react";
import { cx } from "./cx.js";

export interface SwitchProps {
	label: React.ReactNode;
	checked: boolean;
	onChange: (checked: boolean) => void;
	/** The id of text the caller renders that describes the switch. */
	describedBy?: string;
	/** Unavailable but focusable: drawn muted, announced as unavailable, and a press changes nothing. */
	ariaDisabled?: boolean;
	/** The label before the switch, for a switch that ends a row. */
	labelFirst?: boolean;
	/** "On" or "Off" after the switch, for the eye; the switch itself carries the state. */
	showState?: boolean;
	testId?: string;
	className?: string;
}

/**
 * An on/off setting that applies at once: a native checkbox with the switch
 * role inside its label, so the whole label is the hit target. The checkbox
 * is the visible track, which keeps it clickable in the browser tests; the
 * thumb is a sibling that follows its checked state. In forced-colors mode
 * the author backgrounds become Canvas, so the system colours below keep the
 * state visible: a Highlight track under a HighlightText thumb when on, an
 * outlined track with a ButtonText thumb when off. An unavailable switch
 * drops to GrayText throughout, so it still reads as unavailable.
 */
export function Switch({
	label,
	checked,
	onChange,
	describedBy,
	ariaDisabled,
	labelFirst = false,
	showState = false,
	testId,
	className,
}: SwitchProps): React.ReactElement {
	// The label alone names the switch; the state word is not part of the name.
	const labelId = `${React.useId()}-label`;
	const text = <span id={labelId}>{label}</span>;
	return (
		<label
			className={cx(
				"inline-flex w-fit items-center gap-2",
				ariaDisabled
					? "cursor-not-allowed text-ink-muted forced-colors:text-[GrayText]"
					: "cursor-pointer",
				className,
			)}
		>
			{labelFirst ? text : null}
			<span className="relative inline-flex flex-none">
				<input
					type="checkbox"
					// biome-ignore lint/a11y/useAriaPropsForRole: a native checkbox exposes its checked state itself, so aria-checked would only repeat it.
					role="switch"
					className={cx(
						"pk-focus-ring peer m-0 h-5 w-9 cursor-[inherit] appearance-none rounded-full border border-line-strong bg-surface-sunken checked:border-accent checked:bg-accent",
						ariaDisabled
							? "forced-colors:border-[GrayText] forced-colors:checked:border-[GrayText] forced-colors:checked:bg-[GrayText]"
							: "forced-colors:border-[ButtonText] forced-colors:checked:border-[ButtonText] forced-colors:checked:bg-[Highlight]",
					)}
					checked={checked}
					aria-labelledby={labelId}
					aria-describedby={describedBy}
					aria-disabled={ariaDisabled || undefined}
					data-testid={testId}
					onChange={(event) => {
						if (!ariaDisabled) onChange(event.target.checked);
					}}
					// Space would otherwise flip the box before the caller ignores the change.
					onClick={ariaDisabled ? (event) => event.preventDefault() : undefined}
					onKeyDown={(event) => {
						// A switch turns on Enter as well as Space (WAI-ARIA switch pattern).
						if (event.key !== "Enter") return;
						event.preventDefault();
						// Holding Enter repeats keydown; one press is one change.
						if (!ariaDisabled && !event.repeat) event.currentTarget.click();
					}}
				/>
				<span
					className={cx(
						"pointer-events-none absolute start-1 top-1 size-3 rounded-full bg-ink-muted transition-transform duration-[var(--duration-fast)] ease-[var(--ease-standard)] peer-checked:translate-x-4 peer-checked:bg-on-accent",
						ariaDisabled
							? "forced-colors:bg-[GrayText] forced-colors:peer-checked:bg-[Canvas]"
							: "forced-colors:bg-[ButtonText] forced-colors:peer-checked:bg-[HighlightText]",
					)}
					aria-hidden={true}
				/>
			</span>
			{labelFirst ? null : text}
			{showState ? (
				// "Off" and "On" take the same room, so nothing beside the switch shifts.
				<span className="min-w-[3ch] font-semibold" aria-hidden={true}>
					{checked ? "On" : "Off"}
				</span>
			) : null}
		</label>
	);
}
