import "./settings.css";
import type { NumberKey } from "./numberSettings.js";

/** The guard's keys a preview reads. */
type PreviewKey = Extract<
	NumberKey,
	| "guardWindowMinutes"
	| "cpuGuardThresholdPercent"
	| "cpuThrottleSharePercent"
	| "cpuIdleLiftMinutes"
	| "cpuIdleLiftPercent"
	| "memoryGuardThresholdPercent"
>;
type Value = (key: PreviewKey) => string | undefined;

/** A box's text as a whole number, or null while it holds something else. */
function whole(text: string | undefined): number | null {
	const trimmed = text?.trim() ?? "";
	return /^\d+$/.test(trimmed) ? Number(trimmed) : null;
}

function minutes(n: number): string {
	return n === 1 ? "1 minute" : `${n} minutes`;
}

/**
 * The guard's main rules as one sentence built from the boxes, saved or not,
 * so an administrator sees what the numbers do together before saving
 * (SPEC.md section 19.4). A box that does not hold a number yet reads as "…".
 */
function guardSentences(value: Value): { cpu: string[]; memory: string } {
	const window = whole(value("guardWindowMinutes"));
	const threshold = whole(value("cpuGuardThresholdPercent"));
	const share = whole(value("cpuThrottleSharePercent"));
	const quiet = whole(value("cpuIdleLiftMinutes"));
	const quietUnder = whole(value("cpuIdleLiftPercent"));
	const memory = whole(value("memoryGuardThresholdPercent"));
	const period = window === null ? "…" : minutes(window);
	const cpu =
		threshold === 100
			? ["Slowing is off: no workspace is slowed for heavy CPU use."]
			: [
					"If a workspace averages more than ",
					`${threshold ?? "…"}% CPU for ${period}`,
					", it runs at ",
					`${share ?? "…"}% of its CPUs`,
					quietUnder === 0
						? " until you lift the slowdown."
						: ` until it stays quiet for ${quiet === null ? "…" : minutes(quiet)}.`,
				];
	const memoryText =
		memory === 100
			? "Memory flagging is off."
			: `Memory above ${memory ?? "…"}% of its limit over ${period} is flagged on Health and Users; nothing is slowed.`;
	return { cpu, memory: memoryText };
}

/** The guard's rules in plain words, above its boxes. */
export function GuardPreview({ value }: { value: Value }) {
	const { cpu, memory } = guardSentences(value);
	return (
		<div className="pk-guard-preview" data-testid="guard-preview">
			<p className="pk-overline">In plain words</p>
			<p className="pk-guard-preview-line">
				{cpu.map((part, index) =>
					// The odd parts are the figures, set in weight 600 so they read first.
					index % 2 === 1 ? (
						<strong key={part}>{part}</strong>
					) : (
						<span key={part}>{part}</span>
					),
				)}
			</p>
			<p className="pk-guard-preview-line pk-muted">{memory}</p>
		</div>
	);
}

/** The network guard's keys a preview reads. */
type NetworkPreviewKey = Extract<
	NumberKey,
	| "networkGuardWindowMinutes"
	| "networkGuardUpThresholdMbit"
	| "networkGuardDownThresholdMbit"
	| "networkThrottleUpMbit"
	| "networkThrottleDownMbit"
	| "networkGuardLiftMinutes"
>;

function mbit(n: number | null): string {
	return `${n === null ? "…" : n.toLocaleString("en-US")} Mbit/s`;
}

/**
 * The network guard's rules as two sentences, one per direction, built from
 * the boxes whether saved or not (SPEC.md section 19.4). A box that does not
 * hold a number yet reads as "…".
 */
function networkSentences(
	value: (key: NetworkPreviewKey) => string | undefined,
): string[][] {
	const period = whole(value("networkGuardWindowMinutes"));
	const quiet = whole(value("networkGuardLiftMinutes"));
	const over = period === null ? "…" : minutes(period);
	const lift = ` until it stays quiet for ${quiet === null ? "…" : minutes(quiet)}.`;
	return [
		[
			"If a workspace uploads more than ",
			`${mbit(whole(value("networkGuardUpThresholdMbit")))} for ${over}`,
			", its upload is held to ",
			mbit(whole(value("networkThrottleUpMbit"))),
			lift,
		],
		[
			"If it downloads more than ",
			`${mbit(whole(value("networkGuardDownThresholdMbit")))} for ${over}`,
			", its download is held to ",
			mbit(whole(value("networkThrottleDownMbit"))),
			lift,
		],
	];
}

/** The network guard's rules in plain words, above its boxes. */
export function NetworkPreview({
	value,
	enabled,
}: {
	value: (key: NetworkPreviewKey) => string | undefined;
	enabled: boolean;
}) {
	return (
		<div className="pk-guard-preview" data-testid="network-preview">
			<p className="pk-overline">In plain words</p>
			{enabled ? (
				networkSentences(value).map((parts) => (
					<p className="pk-guard-preview-line" key={parts[0]}>
						{parts.map((part, index) =>
							index % 2 === 1 ? (
								<strong key={part}>{part}</strong>
							) : (
								<span key={part}>{part}</span>
							),
						)}
					</p>
				))
			) : (
				<p className="pk-guard-preview-line">
					The network guard is off: no workspace is slowed for heavy network use.
				</p>
			)}
		</div>
	);
}
