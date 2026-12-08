/**
 * Which files the file tab shows as a picture, a PDF or a player rather
 * than as text or a download. The API serves these same extensions inline, and
 * nothing else.
 */
import { parentOf } from "./paths.js";

export type ViewerKind = "image" | "svg" | "pdf" | "audio" | "video";

const KINDS: Record<string, ViewerKind> = {
	png: "image",
	jpg: "image",
	jpeg: "image",
	gif: "image",
	webp: "image",
	ico: "image",
	bmp: "image",
	avif: "image",
	apng: "image",
	svg: "svg",
	pdf: "pdf",
	mp3: "audio",
	wav: "audio",
	ogg: "audio",
	oga: "audio",
	m4a: "audio",
	flac: "audio",
	mp4: "video",
	webm: "video",
	ogv: "video",
};

/**
 * The version a viewer puts in the file's address, so a change on disk is a
 * new address the browser reloads. A file past the editor limit has no etag,
 * so its size and modified time from the listing stand in for one.
 */
export function viewerVersion(
	etag: string,
	entry: { size: number; mtimeMs: number } | undefined,
): string | undefined {
	if (etag) return etag;
	return entry ? `${entry.size}-${entry.mtimeMs}` : undefined;
}

/** How `path` is shown in a viewer, or null for text and other files. */
export function viewerKind(path: string): ViewerKind | null {
	const name = path.slice(path.lastIndexOf("/") + 1);
	const dot = name.lastIndexOf(".");
	if (dot <= 0) return null;
	return KINDS[name.slice(dot + 1).toLowerCase()] ?? null;
}

/**
 * The project path an image address in the Markdown file at `from` points
 * at, or null when it is not a path inside the project: an address with a
 * scheme, a protocol-relative one, a fragment, or one that climbs above the
 * project root. A leading slash means the project root, as on a code host.
 */
export function projectImagePath(address: string, from: string): string | null {
	if (address === "" || address.startsWith("#") || address.startsWith("//"))
		return null;
	if (/^[a-z][a-z0-9+.-]*:/i.test(address)) return null;
	const bare = address.replace(/[?#].*$/, "");
	let decoded: string;
	try {
		decoded = decodeURIComponent(bare);
	} catch {
		return null;
	}
	if (decoded.includes("\\") || decoded.includes("\0")) return null;
	const rooted = decoded.startsWith("/");
	const parts = rooted ? [] : parentOf(from).split("/").filter(Boolean);
	for (const segment of decoded.split("/")) {
		if (segment === "" || segment === ".") continue;
		if (segment === "..") {
			if (parts.length === 0) return null;
			parts.pop();
			continue;
		}
		parts.push(segment);
	}
	return parts.length === 0 ? null : parts.join("/");
}
