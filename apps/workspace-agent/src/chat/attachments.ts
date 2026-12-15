import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { basename, extname } from "node:path";
import {
	type ChatAttachment,
	type ChatImageMediaType,
	MAX_CHAT_ATTACHMENTS,
	MAX_CHAT_IMAGE_BYTES,
} from "@portikus/contracts";
import { AgentFailure } from "../errors.js";
import { resolveInProject } from "../files.js";

const IMAGE_TYPES: Record<string, ChatImageMediaType> = {
	".png": "image/png",
	".jpg": "image/jpeg",
	".jpeg": "image/jpeg",
	".gif": "image/gif",
	".webp": "image/webp",
};

/** Names each attachment in the prompt, so the transcript keeps its path. */
const ATTACHED_FILE = "Attached file: ";
const PARAGRAPH = "\n\n";

/** The first bytes of each image type, so a renamed file is not sent as an image. */
function looksLike(mediaType: ChatImageMediaType, data: Buffer): boolean {
	switch (mediaType) {
		case "image/png":
			return data.subarray(0, 8).equals(Buffer.from("89504e470d0a1a0a", "hex"));
		case "image/jpeg":
			return data.subarray(0, 3).equals(Buffer.from("ffd8ff", "hex"));
		case "image/gif":
			return data.subarray(0, 4).toString("latin1") === "GIF8";
		case "image/webp":
			return (
				data.subarray(0, 4).toString("latin1") === "RIFF" &&
				data.subarray(8, 12).toString("latin1") === "WEBP"
			);
	}
}

/**
 * The bytes of an image attachment, once it is shown to be an ordinary file
 * within the size cap whose first bytes match its extension (SPEC.md §9.7).
 * Both chat drivers call this, so neither takes an image the other refuses.
 */
export async function readImage(
	path: string,
	mediaType: ChatImageMediaType,
): Promise<Buffer> {
	// One open, never blocking on a pipe and never following a link; every
	// check and the read use this handle, so the file cannot change between them.
	const handle = await open(
		path,
		constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW,
	);
	let data: Buffer;
	try {
		const info = await handle.stat();
		if (!info.isFile() || info.size > MAX_CHAT_IMAGE_BYTES) {
			throw new AgentFailure("BAD_REQUEST", "image is too large to attach");
		}
		data = await handle.readFile();
	} finally {
		await handle.close();
	}
	if (data.length > MAX_CHAT_IMAGE_BYTES || !looksLike(mediaType, data)) {
		throw new AgentFailure("BAD_REQUEST", "file is not the image its name says");
	}
	return data;
}

export type UserContentBlock =
	| { type: "text"; text: string }
	| {
			type: "image";
			source: { type: "base64"; media_type: ChatImageMediaType; data: string };
	  };

/**
 * The user message for one `send`. Each path is resolved
 * inside the chat's project, symlinks followed, and refused if it leaves
 * it (SPEC.md §24.6). Every file gets a line naming its path, which Claude
 * can read itself; images also become image blocks. SVG is refused
 * because it can carry script.
 */
export async function userContent(
	homeDir: string,
	projectDir: string,
	text: string,
	attachments: readonly ChatAttachment[],
): Promise<UserContentBlock[]> {
	const images: UserContentBlock[] = [];
	const paths: string[] = [];
	for (const { path } of attachments) {
		const resolved = await resolveInProject(homeDir, basename(projectDir), path, {
			mustExist: true,
		});
		const extension = extname(path).toLowerCase();
		if (extension === ".svg") {
			throw new AgentFailure("BAD_REQUEST", "SVG images cannot be attached");
		}
		paths.push(path);
		const mediaType = IMAGE_TYPES[extension];
		if (!mediaType) continue;
		const data = await readImage(resolved.path, mediaType);
		images.push({
			type: "image",
			source: { type: "base64", media_type: mediaType, data: data.toString("base64") },
		});
	}
	const body = promptBody(text, paths);
	return [...(body === "" ? [] : [{ type: "text" as const, text: body }]), ...images];
}

/**
 * The prompt text for a message: what the student typed, then a line
 * naming each attached file, which the agent can read itself and a replay
 * splits back out with `splitAttachmentLines`.
 */
export function promptBody(text: string, paths: readonly string[]): string {
	return [text, ...paths.map((path) => `${ATTACHED_FILE}${path}`)]
		.filter((line) => line !== "")
		.join(PARAGRAPH);
}

/** The image type an attachment's name claims, or undefined for any other file. */
export function imageType(path: string): ChatImageMediaType | undefined {
	return IMAGE_TYPES[extname(path).toLowerCase()];
}

/**
 * A transcript's user text split back into what the student typed and the
 * files the attachment lines name.
 */
export function splitAttachmentLines(body: string): {
	text: string;
	attachments: ChatAttachment[];
} {
	const paragraphs = body.split(PARAGRAPH);
	const paths: string[] = [];
	while (paragraphs.length > 0 && paragraphs.at(-1)?.startsWith(ATTACHED_FILE)) {
		paths.unshift((paragraphs.pop() as string).slice(ATTACHED_FILE.length));
	}
	return {
		text: paragraphs.join(PARAGRAPH),
		attachments: paths.slice(0, MAX_CHAT_ATTACHMENTS).map((path) => ({ path })),
	};
}
