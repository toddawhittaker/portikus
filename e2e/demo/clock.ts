// The walk-through video's clock (STORYBOARD.md, "How it gets made"): maps a
// moment of the take, in wall-clock seconds, to seconds of the finished video.
// A fast-forward span plays shorter; a hold freezes one frame for longer.

// A stretch of the take played `speed` times faster.
export type Span = { from: number; to: number; speed: number };
// A frozen frame of `seconds` inserted at moment t.
export type Hold = { t: number; seconds: number };

// How much faster a fast-forward plays when the narrator has more to say.
export const fastSpeed = 8;
// Seconds a fast-forward may run on after the narrator falls silent.
export const quietTail = 1;

export class VideoClock {
	readonly spans: Span[] = [];
	readonly holds: Hold[] = [];

	readonly start: number;

	constructor(start: number) {
		this.start = start;
	}

	at(t: number): number {
		let seconds = t - this.start;
		for (const span of this.spans) {
			const a = Math.max(span.from, this.start);
			const b = Math.min(span.to, t);
			if (b > a) seconds -= (b - a) * (1 - 1 / span.speed);
		}
		// A hold at exactly t has not played yet: t is its frozen frame.
		for (const hold of this.holds)
			if (hold.t >= this.start && hold.t < t) seconds += hold.seconds;
		return seconds;
	}
}

// How fast a finished span of `real` seconds plays: eight times faster, or
// faster still so the video is silent for at most `quietTail` seconds after
// the `talkLeft` seconds of narration still to play when the span began.
export function spanSpeed(real: number, talkLeft: number): number {
	const longest = Math.max(talkLeft, 0) + quietTail;
	return real / fastSpeed <= longest ? fastSpeed : real / longest;
}
