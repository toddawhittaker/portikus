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
export const quietTail = 0.6;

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

// The freeze-frame hold that tops the silence between one scene's last
// words, ending at video second `speechEnd`, and the next scene's first beat,
// at `nextBeat`, up to `pause` seconds. A longer silence is left alone.
export function pauseHold(speechEnd: number, nextBeat: number, pause: number): number {
	return Math.max(pause - (nextBeat - speechEnd), 0);
}

// The page's clock as drawn by the overlay: two greys, the milliseconds as
// 20 + ms / 1000 * 215 and the second modulo 5 as 20 + s * 50. Returns
// seconds modulo 5, or undefined for greys that are not the overlay's.
export function readClock(msGrey: number, secondGrey: number): number | undefined {
	const second = Math.round((secondGrey - 20) / 50);
	if (second < 0 || second > 4 || Math.abs(secondGrey - (20 + second * 50)) > 12)
		return undefined;
	if (msGrey < 12 || msGrey > 243) return undefined;
	const ms = Math.min(Math.max(((msGrey - 20) / 215) * 1000, 0), 999);
	return second + ms / 1000;
}

// How late a frame stamped at `stamp` (epoch seconds) is, given the page
// clock it shows (seconds modulo 5): from 0.3 s early to 3.5 s late, or
// undefined in between, which only a misread grey gives.
export function lateBy(stamp: number, shown: number): number | undefined {
	let late = (((stamp - shown) % 5) + 5) % 5;
	if (late > 4.7) late -= 5;
	return late > 3.5 ? undefined : late;
}

// The video's frame length: a frame shown for less never reaches the screen.
const videoFrame = 1 / 60;

// Each frame's time on screen, from the video time it was drawn to the next
// one's. Frames closer than a video frame (a sped-up span packs hundreds
// into a second) give their slot to the newest of them, so every duration
// is real and they add up exactly to `end`. Rounding each tiny duration up
// instead added a few seconds over a take, and the picture fell behind the
// sound. The first frame shows from 0.
export function showFrames(
	frames: { file: string; at: number }[],
	end: number,
): { file: string; seconds: number }[] {
	const shown: { file: string; at: number }[] = [];
	for (const frame of frames) {
		const last = shown.at(-1);
		if (last && frame.at - last.at < videoFrame) last.file = frame.file;
		else shown.push({ ...frame });
	}
	const first = shown[0];
	if (first) first.at = 0;
	return shown.map((frame, i) => ({
		file: frame.file,
		seconds: Math.max((shown[i + 1]?.at ?? end) - frame.at, 0),
	}));
}
