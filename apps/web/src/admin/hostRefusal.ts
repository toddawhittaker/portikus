/**
 * What the API says when a CPU or memory limit cannot be set: more than the
 * host has (400 "This host has only 4 CPUs." or "This host has only 8192 MiB
 * of memory."), or no host figures yet (409 "The host has not reported its
 * CPUs and memory yet…"). The page finds the box by the words, as it does for
 * the throttle-rate refusals (SPEC.md section 19.4).
 */
export type HostLimit = "cpu" | "memoryMiB";

/** The limit the host refused, or null for another message. */
export function hostLimitRefused(message: string): HostLimit | null {
	if (!message.startsWith("This host has only")) return null;
	return message.includes("of memory") ? "memoryMiB" : "cpu";
}

/** True for the refusal while the host's size is unknown, which names no one box. */
export function hostUnknownRefused(message: string): boolean {
	return message.startsWith("The host has not reported");
}
