/**
 * How fast the API reads one workspace agent's status socket (SPEC.md §24.2).
 * The agent sends a listening list at most once a second, when its scan sees
 * a change, and a coding-agent list on each hook post that changes a
 * terminal's state; even twenty busy terminals starting subagents together
 * send a few dozen frames in a burst and a handful a second after that.
 */
export const AGENT_FRAME_RATE = { perSecond: 20, burst: 100 };

/**
 * The byte budget for the same socket. A full 1024-service list is a few
 * hundred kilobytes, so the burst lets two of the largest frames the socket
 * accepts (1 MiB) through at once.
 */
export const AGENT_BYTE_RATE = { perSecond: 1024 * 1024, burst: 2 * 1024 * 1024 };

/**
 * Two token buckets, one for frames and one for bytes. A frame is read only
 * when both can pay for it, so over any window the frames parsed stay within
 * the burst plus the sustained rate.
 */
export class ReadBudget {
	private frames = AGENT_FRAME_RATE.burst;
	private bytes = AGENT_BYTE_RATE.burst;
	private at: number;

	constructor(private readonly now: () => number = Date.now) {
		this.at = now();
	}

	/**
	 * Pay for one frame of `size` bytes and answer 0, or, when the budget
	 * cannot pay yet, spend nothing and answer how many ms until it can.
	 */
	take(size: number): number {
		const now = this.now();
		const elapsed = (now - this.at) / 1000;
		this.at = now;
		this.frames = Math.min(
			AGENT_FRAME_RATE.burst,
			this.frames + elapsed * AGENT_FRAME_RATE.perSecond,
		);
		this.bytes = Math.min(
			AGENT_BYTE_RATE.burst,
			this.bytes + elapsed * AGENT_BYTE_RATE.perSecond,
		);
		const short = Math.max(
			(1 - this.frames) / AGENT_FRAME_RATE.perSecond,
			(size - this.bytes) / AGENT_BYTE_RATE.perSecond,
			0,
		);
		if (short > 0) return Math.ceil(short * 1000);
		this.frames -= 1;
		this.bytes -= size;
		return 0;
	}
}
