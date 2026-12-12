/**
 * Run a background job every `intervalMs`, and once now when `runNow` is set
 * (SPEC.md section 20.4). A tick never starts while the last one runs: the
 * interval that fires meanwhile is skipped. The timer does not keep the
 * process alive. The returned stop runs no more ticks and waits for one in
 * flight. `tick` must not reject; each job logs its own failures.
 */
export function startTicker(
	tick: () => Promise<void>,
	intervalMs: number,
	options: { runNow: boolean },
): () => Promise<void> {
	let running: Promise<void> | null = null;
	let stopped = false;
	const run = () => {
		if (stopped || running) return;
		running = tick().finally(() => {
			running = null;
		});
	};
	const timer = setInterval(run, intervalMs);
	timer.unref();
	if (options.runNow) run();
	return async () => {
		stopped = true;
		clearInterval(timer);
		await running;
	};
}
