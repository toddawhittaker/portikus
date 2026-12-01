import { HINT_CLASS, LABEL_CLASS } from "@portikus/ui";
import {
	type CSSProperties,
	type ReactNode,
	useEffect,
	useId,
	useRef,
	useState,
} from "react";
import type { SettingsControl } from "./sections.js";

/** Scroll the chosen control into view and move focus to it. */
export function useShowSetting(highlightId: string | null, ready: boolean) {
	useEffect(() => {
		if (!highlightId || !ready) return;
		const node = document.getElementById(`settings-control-${highlightId}`);
		if (!node) return;
		node.scrollIntoView({ block: "nearest" });
		// The field itself, not the help button that sits before it beside the label.
		const focusable =
			node.querySelector<HTMLElement>("input:not([disabled]), textarea, select") ??
			node.querySelector<HTMLElement>("button:not([disabled])");
		(focusable ?? node).focus();
	}, [highlightId, ready]);
}

export function ControlFrame({
	control,
	highlighted,
	className = "",
	children,
}: {
	control: SettingsControl;
	highlighted: boolean;
	className?: string;
	children: ReactNode;
}) {
	return (
		<div
			id={`settings-control-${control.id}`}
			tabIndex={-1}
			data-highlighted={highlighted ? "true" : "false"}
			className={`rounded-sm outline-none ${className} ${
				highlighted ? "bg-surface-selected px-2 py-2" : ""
			}`}
		>
			{children}
		</div>
	);
}

/** Two or three options, shown together. A menu hides the choices until it opens. */
export function ChoiceField({
	label,
	hint,
	name,
	value,
	options,
	onChange,
	alsoDescribedBy,
}: {
	label: string;
	hint: string;
	name: string;
	value: string;
	options: readonly { value: string; label: string }[];
	onChange: (value: string) => void;
	/** Id of a note about this field that shows only some of the time. */
	alsoDescribedBy?: string;
}) {
	return (
		<fieldset
			className="m-0 min-w-0 border-0 p-0"
			aria-describedby={
				alsoDescribedBy ? `${name}-hint ${alsoDescribedBy}` : `${name}-hint`
			}
		>
			{/* A legend is not a grid item, so the rest sits in its own grid below it. */}
			<legend className={`${LABEL_CLASS} mb-1.5 p-0`}>{label}</legend>
			<div className="grid gap-1.5">
				<div className="pk-choice">
					{options.map((option) => (
						<label key={option.value}>
							<input
								type="radio"
								name={name}
								value={option.value}
								checked={value === option.value}
								onChange={() => onChange(option.value)}
							/>
							<span>{option.label}</span>
						</label>
					))}
				</div>
				<p className={HINT_CLASS} id={`${name}-hint`}>
					{hint}
				</p>
			</div>
		</fieldset>
	);
}

export function NavButton({
	current,
	nested,
	onClick,
	children,
}: {
	current: boolean;
	nested?: boolean;
	onClick: () => void;
	children: string;
}) {
	return (
		<button
			type="button"
			aria-current={current ? "page" : undefined}
			onClick={onClick}
			className={`pk-focus-ring min-h-9 w-full rounded-sm py-1 text-left text-[14px] leading-5 text-ink ${
				nested ? "pr-2 pl-6" : "px-2"
			} ${current ? "bg-surface-selected font-medium" : "hover:bg-surface-hover"}`}
		>
			{children}
		</button>
	);
}

/** How long after the last step a slider waits before it saves. */
const RANGE_COMMIT_DELAY_MS = 400;
/** The browser fires "change" just after the pointer is let go; this long still counts as the release. */
const RELEASE_GRACE_MS = 100;

/**
 * A slider with its value shown beside it. The value follows the thumb while
 * it is moved, but `onCommit` runs once per gesture, not once per step:
 * at once when the pointer is let go or the slider is left, and about
 * 400 ms after the last key step, because holding an arrow key fires a
 * "change" for every step and each save is announced to a screen reader.
 */
export function RangeField({
	label,
	hint,
	value,
	min,
	max,
	step,
	format,
	spoken,
	onCommit,
	children,
}: {
	label: string;
	hint: string;
	value: number;
	min: number;
	max: number;
	step: number;
	/** The value as shown, such as "50%". */
	format: (value: number) => string;
	/** The value as a screen reader says it; defaults to the shown text. */
	spoken?: (value: number) => string;
	onCommit: (value: number) => void;
	/** Extra controls under the slider. */
	children?: ReactNode;
}) {
	const id = useId();
	const input = useRef<HTMLInputElement>(null);
	const [live, setLive] = useState<number | null>(null);
	const commit = useRef(onCommit);
	commit.current = onCommit;
	useEffect(() => {
		const node = input.current;
		if (!node) return;
		let timer: ReturnType<typeof setTimeout> | null = null;
		let pointerDown = false;
		let releasedAt = Number.NEGATIVE_INFINITY;
		const flush = () => {
			if (timer === null) return;
			clearTimeout(timer);
			timer = null;
			commit.current(Number(node.value));
			setLive(null);
		};
		// The browser's own "change" event fires on release and on every key step;
		// React's onChange fires on every move.
		const changed = () => {
			if (timer !== null) clearTimeout(timer);
			timer = setTimeout(flush, RANGE_COMMIT_DELAY_MS);
			if (pointerDown || Date.now() - releasedAt < RELEASE_GRACE_MS) flush();
		};
		const down = () => {
			pointerDown = true;
		};
		const up = () => {
			pointerDown = false;
			releasedAt = Date.now();
			flush();
		};
		node.addEventListener("change", changed);
		node.addEventListener("blur", flush);
		node.addEventListener("pointerdown", down);
		node.addEventListener("pointerup", up);
		node.addEventListener("pointercancel", up);
		return () => {
			node.removeEventListener("change", changed);
			node.removeEventListener("blur", flush);
			node.removeEventListener("pointerdown", down);
			node.removeEventListener("pointerup", up);
			node.removeEventListener("pointercancel", up);
			// Closing the dialog right after a step must not lose it.
			flush();
		};
	}, []);
	const shown = live ?? value;
	return (
		<div className="grid gap-1.5">
			<label htmlFor={id} className={LABEL_CLASS}>
				{label}
			</label>
			<div className="flex items-center gap-3">
				<input
					ref={input}
					id={id}
					type="range"
					className="pk-range pk-focus-ring"
					min={min}
					max={max}
					step={step}
					value={shown}
					// The unfilled part of the track is drawn from this (settings.css).
					style={
						{
							"--pk-range-fill": `${((shown - min) / (max - min)) * 100}%`,
						} as CSSProperties
					}
					aria-describedby={`${id}-hint`}
					aria-valuetext={(spoken ?? format)(shown)}
					onChange={(event) => setLive(Number(event.target.value))}
				/>
				{/* The slider's own value text is what a screen reader hears. */}
				<span
					aria-hidden="true"
					className="pk-text-compact min-w-[4ch] text-ink"
					data-testid={`${label.toLowerCase().replace(/\W+/g, "-")}-value`}
				>
					{format(shown)}
				</span>
			</div>
			<p className={HINT_CLASS} id={`${id}-hint`}>
				{hint}
			</p>
			{children}
		</div>
	);
}
