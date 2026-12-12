/**
 * Rename a chat from the left pane (ADR 0074). The rename travels on the
 * chat's own socket, opened for this one message. The host answers that
 * socket alone with `rename.result`; other frames, a broadcast `error` among
 * them, belong to the chat. The new title comes back through the agent
 * status, so the socket closes once the caller sees it.
 */
import { z } from "zod";
import { chatSocketPath, openChatSocket } from "../chat/chatSocket.js";

/** How long a rename waits for a refusal before it counts as done. */
export const RENAME_QUIET_MS = 5000;

/**
 * The host's refusal, as `rename.result` in the chat contract. The words
 * are read as they come, not held to the contract's length and type: a
 * refusal the host worded badly is still a refusal.
 */
const RenameRefusal = z.object({
	type: z.literal("rename.result"),
	ok: z.literal(false),
	message: z.unknown().optional(),
});

const LOST = "The chat could not be reached. Try again.";

export interface ChatRename {
	/** Resolves when the title arrives or the wait passes quietly; rejects with the host's error. */
	done: Promise<void>;
	/** The new title arrived: close the socket. */
	finish: () => void;
}

export function renameChat(
	workspaceId: string,
	terminalId: string,
	title: string,
): ChatRename {
	let settle: (error?: Error) => void = () => undefined;
	const done = new Promise<void>((resolve, reject) => {
		settle = (error) => {
			clearTimeout(quiet);
			socket.stop();
			if (error) reject(error);
			else resolve();
		};
	});
	let quiet: ReturnType<typeof setTimeout> | undefined;
	let sent = false;
	const socket = openChatSocket(chatSocketPath(workspaceId, terminalId), {
		onOpen: () => {
			if (sent) return;
			sent = socket.send({ type: "rename", title });
			quiet = setTimeout(() => settle(), RENAME_QUIET_MS);
		},
		onFrame: (data) => {
			if (!sent || typeof data !== "string") return;
			let json: unknown;
			try {
				json = JSON.parse(data);
			} catch {
				return; // Not ours to read.
			}
			// A confirmation still waits for the title, or the quiet wait.
			const refusal = RenameRefusal.safeParse(json);
			if (!refusal.success) return;
			const { message } = refusal.data;
			settle(new Error(typeof message === "string" ? message : LOST));
		},
		onReconnecting: () => undefined,
		onLost: () => settle(new Error(LOST)),
		onTooMany: () =>
			settle(new Error("Too many open chat views. Close one, then try again.")),
		onNotFound: () => settle(new Error("That chat has ended.")),
	});
	return { done, finish: () => settle() };
}
