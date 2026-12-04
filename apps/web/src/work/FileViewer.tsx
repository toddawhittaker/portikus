/**
 * The file tab's viewers for images and PDFs. An image, SVG included,
 * is only ever drawn through `img`, where a script in it cannot run. A PDF
 * goes to the browser's own viewer as a copy held in the page, so its frame
 * never loads a document from the app's address.
 */
import { type ReactNode, useEffect, useRef, useState } from "react";
import { baseName, displayName } from "../files/paths.js";
import { formatBytes } from "../monitor/format.js";

/** PDFs up to this size are shown; a larger one is offered as a download. */
export const MAX_PDF_VIEW_BYTES = 50 * 1024 * 1024;

/** What a viewer shows when it cannot show the file: a title for the download panel. */
type ViewerFallback = (title: string) => ReactNode;

export interface ImageViewProps {
	/** The image's address; a new one is a new image. */
	src: string;
	path: string;
	/** Bytes on disk, when known. */
	size?: number;
	/** The Download control. */
	download: ReactNode;
	fallback: ViewerFallback;
}

/** An image fit to the pane, with its dimensions and size under it. */
export function ImageView({ src, path, size, download, fallback }: ImageViewProps) {
	const [loaded, setLoaded] = useState<{
		src: string;
		width: number;
		height: number;
	} | null>(null);
	const [failed, setFailed] = useState<string | null>(null);
	if (failed === src) return fallback("This image could not be shown");
	// Measurements belong to the address they were taken from.
	const dims = loaded?.src === src ? loaded : null;
	return (
		<figure
			className="pk-file-viewer pk-file-viewer--image"
			data-testid={`file-image-${path}`}
		>
			<div className="pk-file-viewer-stage">
				<img
					src={src}
					alt={displayName(baseName(path))}
					onLoad={(event) =>
						setLoaded({
							src,
							width: event.currentTarget.naturalWidth,
							height: event.currentTarget.naturalHeight,
						})
					}
					onError={() => setFailed(src)}
				/>
			</div>
			{/* Download sits beside the caption, not in it, so only the facts name the figure. */}
			<div className="pk-file-viewer-bar pk-file-viewer-action">{download}</div>
			<figcaption className="pk-file-viewer-bar pk-file-viewer-caption">
				<dl className="pk-file-viewer-facts">
					{dims !== null && dims.width > 0 ? (
						<div>
							<dt>Dimensions</dt>
							<dd data-testid="file-image-dimensions">
								{dims.width} × {dims.height} pixels
							</dd>
						</div>
					) : null}
					{size !== undefined && size > 0 ? (
						<div>
							<dt>Size</dt>
							<dd>{formatBytes(size)}</dd>
						</div>
					) : null}
				</dl>
			</figcaption>
		</figure>
	);
}

/**
 * The body in pieces, or null once it passes `limit` bytes, at which point
 * the rest is cancelled unread.
 */
async function readWithin(
	response: Response,
	limit: number,
): Promise<Uint8Array<ArrayBuffer>[] | null> {
	const reader = response.body?.getReader();
	if (!reader) return [];
	const chunks: Uint8Array<ArrayBuffer>[] = [];
	let total = 0;
	for (;;) {
		const { done, value } = await reader.read();
		if (done) return chunks;
		total += value.byteLength;
		if (total > limit) {
			await reader.cancel();
			return null;
		}
		chunks.push(value);
	}
}

type PdfState =
	| { status: "loading" }
	| { status: "ready"; src: string }
	| { status: "large" }
	| { status: "unsized" }
	| { status: "failed" };

export interface PdfViewProps {
	/** The inline address of the PDF. */
	url: string;
	path: string;
	download: ReactNode;
	fallback: ViewerFallback;
}

/** A PDF in the browser's built-in viewer. */
export function PdfView({ url, path, download, fallback }: PdfViewProps) {
	const [state, setState] = useState<PdfState>({ status: "loading" });
	// The copy on screen. A reload keeps it, and the frame or panel showing it,
	// until the new copy is in, so the keyboard focus is not lost.
	const shown = useRef<string | null>(null);
	useEffect(() => {
		return () => {
			if (shown.current !== null) URL.revokeObjectURL(shown.current);
			shown.current = null;
		};
	}, []);
	useEffect(() => {
		const controller = new AbortController();
		function show(next: PdfState) {
			const previous = shown.current;
			shown.current = next.status === "ready" ? next.src : null;
			setState(next);
			if (previous !== null) URL.revokeObjectURL(previous);
		}
		fetch(url, { credentials: "same-origin", signal: controller.signal })
			.then(async (response) => {
				if (!response.ok) throw new Error(String(response.status));
				// An unknown size could be any size, so it is not buffered in the page either.
				const length = response.headers.get("content-length");
				if (length === null || !(Number(length) <= MAX_PDF_VIEW_BYTES)) {
					show({ status: length === null ? "unsized" : "large" });
					controller.abort();
					return;
				}
				// Content-Length counts the bytes on the wire; a compressed answer can
				// decode to far more, so the decoded bytes are counted as they arrive.
				const chunks = await readWithin(response, MAX_PDF_VIEW_BYTES);
				if (controller.signal.aborted) return;
				if (chunks === null) {
					show({ status: "large" });
					return;
				}
				// The type is set here, not taken from the bytes, so the frame can
				// only ever hold the PDF viewer.
				const blob = new Blob(chunks, { type: "application/pdf" });
				show({ status: "ready", src: URL.createObjectURL(blob) });
			})
			.catch(() => {
				if (!controller.signal.aborted) show({ status: "failed" });
			});
		return () => controller.abort();
	}, [url]);

	if (state.status === "large") return fallback("This PDF is too large to show here");
	if (state.status === "unsized") {
		return fallback("This PDF's size is unknown, so it is not shown here");
	}
	if (state.status === "failed") return fallback("This PDF could not be shown");
	return (
		<div className="pk-file-viewer" data-testid={`file-pdf-${path}`}>
			<div className="pk-file-viewer-stage">
				{state.status === "ready" ? (
					<iframe
						className="pk-file-viewer-pdf"
						src={state.src}
						title={`${displayName(baseName(path))}, PDF`}
					/>
				) : (
					<p className="pk-file-note">Loading…</p>
				)}
			</div>
			<div className="pk-file-viewer-bar">{download}</div>
		</div>
	);
}
