/**
 * One line a terminal is to receive when its pane first has output, for a
 * terminal the browser opened to run something the student asked for (Run now
 * on the reinstall list, SPEC.md §22.3). The line is typed by the browser as
 * input, so it is exactly what the student could have typed; the API never
 * takes a command (SPEC.md §10.2). Each entry is handed out once.
 */
const pending = new Map<string, string>();

/** Remember what `terminalId` should be sent once, replacing an earlier line. */
export function queueTerminalInput(terminalId: string, data: string): void {
	pending.set(terminalId, data);
}

/** The queued line for `terminalId`, which is forgotten as it is taken. */
export function takeTerminalInput(terminalId: string): string | undefined {
	const data = pending.get(terminalId);
	pending.delete(terminalId);
	return data;
}
