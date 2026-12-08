/**
 * The image, PDF, audio and video viewers of a file tab: what they show, and the
 * download panel they fall back to when they cannot show the file.
 */
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, test, vi } from "vitest";
import {
	ImageView,
	MAX_MEDIA_VIEW_BYTES,
	MAX_PDF_VIEW_BYTES,
	MediaView,
	PdfView,
} from "./FileViewer.js";

afterEach(() => {
	cleanup();
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
});

const fallback = (title: string) => <p>{title}</p>;
const headingFallback = (title: string) => <h3>{title}</h3>;

test("an image shows its dimensions once loaded, and its size", () => {
	render(
		<ImageView
			src="/a.png"
			path="img/a.png"
			size={2048}
			download={<button type="button">Download</button>}
			fallback={fallback}
		/>,
	);
	const image = screen.getByRole("img", { name: "a.png" });
	expect(screen.queryByTestId("file-image-dimensions")).toBeNull();
	Object.defineProperty(image, "naturalWidth", { value: 640 });
	Object.defineProperty(image, "naturalHeight", { value: 480 });
	fireEvent.load(image);
	expect(screen.getByTestId("file-image-dimensions").textContent).toBe(
		"640 × 480 pixels",
	);
	expect(screen.getByText("2.0 KB")).not.toBeNull();
	// Only the facts name the figure; Download sits beside the caption, not in it.
	const figure = image.closest("figure");
	const caption = figure?.querySelector("figcaption");
	expect(caption?.textContent).toContain("640 × 480 pixels");
	expect(caption?.querySelector("button")).toBeNull();
	expect(figure?.lastElementChild).toBe(caption);
	expect(screen.getByRole("figure").textContent).toContain("Download");
});

test("a new address is a new image: an old failure does not stick", () => {
	const { rerender } = render(
		<ImageView src="/a.png?v=1" path="a.png" download={null} fallback={fallback} />,
	);
	fireEvent.error(screen.getByRole("img"));
	expect(screen.getByText("This image could not be shown")).not.toBeNull();
	rerender(
		<ImageView src="/a.png?v=2" path="a.png" download={null} fallback={fallback} />,
	);
	expect(screen.getByRole("img", { name: "a.png" })).not.toBeNull();
});

function stubFetch(response: Response) {
	vi.stubGlobal(
		"fetch",
		vi.fn(async () => response),
	);
}

test("a PDF larger than the viewer's limit is offered as a download", async () => {
	stubFetch(
		new Response("x", {
			status: 200,
			headers: { "content-length": String(MAX_PDF_VIEW_BYTES + 1) },
		}),
	);
	render(<PdfView url="/b.pdf" path="b.pdf" download={null} fallback={fallback} />);
	expect(await screen.findByText("This PDF is too large to show here")).not.toBeNull();
});

test("a PDF with no stated size is not copied into the page", async () => {
	const response = new Response("x", { status: 200 });
	response.headers.delete("content-length");
	stubFetch(response);
	render(<PdfView url="/b.pdf" path="b.pdf" download={null} fallback={fallback} />);
	expect(
		await screen.findByText("This PDF's size is unknown, so it is not shown here"),
	).not.toBeNull();
});

test("a PDF within the limit opens in the page's viewer", async () => {
	vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:pdf");
	vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
	stubFetch(new Response("%PDF", { status: 200, headers: { "content-length": "4" } }));
	render(<PdfView url="/b.pdf" path="b.pdf" download={null} fallback={fallback} />);
	expect((await screen.findByTitle("b.pdf, PDF")).getAttribute("src")).toBe("blob:pdf");
});

test("a PDF the server refuses falls back to the download panel", async () => {
	stubFetch(new Response("{}", { status: 404 }));
	render(<PdfView url="/b.pdf" path="b.pdf" download={null} fallback={fallback} />);
	expect(await screen.findByText("This PDF could not be shown")).not.toBeNull();
});

test("a PDF shows a loading line until its copy is ready", () => {
	vi.stubGlobal(
		"fetch",
		vi.fn(() => new Promise(() => {})),
	);
	render(<PdfView url="/b.pdf" path="b.pdf" download={null} fallback={fallback} />);
	expect(screen.getByText("Loading…")).not.toBeNull();
});

function pdfResponse(length: number): Response {
	return new Response("%PDF", {
		status: 200,
		headers: { "content-length": String(length) },
	});
}

/** The first fetch answers at once; the second waits for `release`. */
function stubReload(first: Response) {
	let release: (response: Response) => void = () => {};
	const fetchMock = vi
		.fn()
		.mockResolvedValueOnce(first)
		.mockReturnValueOnce(
			new Promise<Response>((resolve) => {
				release = resolve;
			}),
		);
	vi.stubGlobal("fetch", fetchMock);
	return { fetchMock, release: (response: Response) => release(response) };
}

test("a reloaded PDF keeps its frame until the new copy is ready", async () => {
	vi.spyOn(URL, "createObjectURL")
		.mockReturnValueOnce("blob:one")
		.mockReturnValueOnce("blob:two");
	const revoke = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
	const { release } = stubReload(pdfResponse(4));
	const view = render(
		<PdfView url="/b.pdf?v=1" path="b.pdf" download={null} fallback={fallback} />,
	);
	const frame = await screen.findByTitle("b.pdf, PDF");
	view.rerender(
		<PdfView url="/b.pdf?v=2" path="b.pdf" download={null} fallback={fallback} />,
	);
	expect(screen.queryByText("Loading…")).toBeNull();
	expect(screen.getByTitle("b.pdf, PDF")).toBe(frame);
	expect(frame.getAttribute("src")).toBe("blob:one");
	expect(revoke).not.toHaveBeenCalled();

	release(pdfResponse(4));
	await vi.waitFor(() => expect(frame.getAttribute("src")).toBe("blob:two"));
	expect(screen.getByTitle("b.pdf, PDF")).toBe(frame);
	expect(revoke).toHaveBeenCalledWith("blob:one");
});

test("a reloaded PDF over the limit keeps its panel and the focus in it", async () => {
	const { fetchMock, release } = stubReload(pdfResponse(MAX_PDF_VIEW_BYTES + 1));
	const panel = (title: string) => <button type="button">{title}</button>;
	const view = render(
		<PdfView url="/b.pdf?v=1" path="b.pdf" download={null} fallback={panel} />,
	);
	const button = await screen.findByText("This PDF is too large to show here");
	button.focus();
	view.rerender(
		<PdfView url="/b.pdf?v=2" path="b.pdf" download={null} fallback={panel} />,
	);
	expect(screen.queryByText("Loading…")).toBeNull();
	release(pdfResponse(MAX_PDF_VIEW_BYTES + 1));
	await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
	await new Promise((resolve) => setTimeout(resolve, 0));
	expect(screen.getByText("This PDF is too large to show here")).toBe(button);
	expect(document.activeElement).toBe(button);
});

const MIB = 1024 * 1024;

/**
 * A response that states a small size but streams `total` bytes in 1 MiB
 * pieces, as a compressed answer does: the header counts the compressed
 * bytes and the stream carries the decoded ones. Reports what was pulled and
 * whether the reader cancelled it.
 */
function streamedPdf(total: number) {
	const seen = { pulled: 0, cancelled: false };
	const piece = new Uint8Array(MIB);
	const body = new ReadableStream<Uint8Array>({
		pull(controller) {
			const left = total - seen.pulled;
			if (left <= 0) {
				controller.close();
				return;
			}
			const size = Math.min(MIB, left);
			controller.enqueue(size === MIB ? piece : piece.subarray(0, size));
			seen.pulled += size;
		},
		cancel() {
			seen.cancelled = true;
		},
	});
	const response = new Response(body, {
		status: 200,
		headers: { "content-length": "1024" },
	});
	return { response, seen };
}

test.each([
	["one byte under the limit", MAX_PDF_VIEW_BYTES - 1],
	["exactly the limit", MAX_PDF_VIEW_BYTES],
])("a streamed PDF %s is shown", async (_name, total) => {
	vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:pdf");
	vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
	const { response, seen } = streamedPdf(total);
	stubFetch(response);
	render(<PdfView url="/b.pdf" path="b.pdf" download={null} fallback={fallback} />);
	expect((await screen.findByTitle("b.pdf, PDF")).getAttribute("src")).toBe("blob:pdf");
	expect(seen.pulled).toBe(total);
	expect(seen.cancelled).toBe(false);
});

test("a streamed PDF one byte over the limit shows the fallback and no frame", async () => {
	const create = vi.spyOn(URL, "createObjectURL");
	const { response } = streamedPdf(MAX_PDF_VIEW_BYTES + 1);
	stubFetch(response);
	render(<PdfView url="/b.pdf" path="b.pdf" download={null} fallback={fallback} />);
	expect(await screen.findByText("This PDF is too large to show here")).not.toBeNull();
	expect(create).not.toHaveBeenCalled();
	expect(screen.queryByTitle("b.pdf, PDF")).toBeNull();
});

test("a far larger stream is cut off at the limit, not read to its end", async () => {
	const { response, seen } = streamedPdf(MAX_PDF_VIEW_BYTES * 3);
	stubFetch(response);
	render(<PdfView url="/b.pdf" path="b.pdf" download={null} fallback={fallback} />);
	await screen.findByText("This PDF is too large to show here");
	expect(seen.pulled).toBeLessThanOrEqual(MAX_PDF_VIEW_BYTES + 2 * MIB);
	expect(seen.cancelled).toBe(true);
});

test.each(["audio", "video"] as const)(
	"an %s file plays in the browser's player, named by the file",
	(kind) => {
		const { container } = render(
			<MediaView
				kind={kind}
				src="/clip?inline=1"
				path={`media/clip.${kind === "audio" ? "mp3" : "mp4"}`}
				size={2048}
				download={<button type="button">Download</button>}
				fallback={fallback}
			/>,
		);
		const player = container.querySelector(kind);
		expect(player?.getAttribute("src")).toBe("/clip?inline=1");
		expect(player?.hasAttribute("controls")).toBe(true);
		expect(player?.getAttribute("aria-label")).toBe(
			kind === "audio" ? "clip.mp3" : "clip.mp4",
		);
		expect(screen.getByText("2.0 KB")).not.toBeNull();
		expect(screen.getByRole("button", { name: "Download" })).not.toBeNull();
	},
);

test("a media file past the limit is offered as a download, and never loaded", () => {
	const { container } = render(
		<MediaView
			kind="video"
			src="/big.mp4"
			path="big.mp4"
			size={MAX_MEDIA_VIEW_BYTES + 1}
			download={null}
			fallback={fallback}
		/>,
	);
	expect(screen.getByText("This video is too large to play here")).not.toBeNull();
	expect(container.querySelector("video")).toBeNull();
});

test("a media file at the limit still plays", () => {
	const { container } = render(
		<MediaView
			kind="audio"
			src="/a.mp3"
			path="a.mp3"
			size={MAX_MEDIA_VIEW_BYTES}
			download={null}
			fallback={fallback}
		/>,
	);
	expect(container.querySelector("audio")).not.toBeNull();
});

test("a media file of unknown size is not loaded", () => {
	const { container } = render(
		<MediaView
			kind="audio"
			src="/a.mp3"
			path="a.mp3"
			size={undefined}
			download={null}
			fallback={fallback}
		/>,
	);
	expect(
		screen.getByText("This audio file's size is unknown, so it is not played here"),
	).not.toBeNull();
	expect(container.querySelector("audio")).toBeNull();
});

test("a file the player cannot play falls back, and a new address tries again", () => {
	const { container, rerender } = render(
		<MediaView
			kind="video"
			src="/a.mp4?v=1"
			path="a.mp4"
			size={10}
			download={null}
			fallback={headingFallback}
		/>,
	);
	const video = container.querySelector("video");
	if (!video) throw new Error("no video");
	fireEvent.error(video);
	expect(
		screen.getByRole("heading", { name: "This video could not be played" }),
	).not.toBeNull();
	rerender(
		<MediaView
			kind="video"
			src="/a.mp4?v=2"
			path="a.mp4"
			size={10}
			download={null}
			fallback={headingFallback}
		/>,
	);
	expect(container.querySelector("video")).not.toBeNull();
});

test("a player that fails with focus hands focus to the fallback heading and says so", () => {
	const { container } = render(
		<MediaView
			kind="audio"
			src="/a.mp3"
			path="a.mp3"
			size={10}
			download={null}
			fallback={headingFallback}
		/>,
	);
	const audio = container.querySelector("audio");
	if (!audio) throw new Error("no audio");
	// A real player takes focus on its controls; jsdom needs a tab stop to do the same.
	audio.setAttribute("tabindex", "0");
	audio.focus();
	expect(document.activeElement).toBe(audio);
	fireEvent.error(audio);
	const heading = screen.getByRole("heading", {
		name: "This audio file could not be played",
	});
	expect(heading.getAttribute("tabindex")).toBe("-1");
	expect(document.activeElement).toBe(heading);
	const status = screen.getByRole("status");
	expect(status.textContent).toBe("This audio file could not be played");
	expect(status.getAttribute("aria-live")).toBe("polite");
});

test("a player that fails without focus leaves focus where it was", () => {
	const { container } = render(
		<>
			<button type="button">Elsewhere</button>
			<MediaView
				kind="audio"
				src="/a.mp3"
				path="a.mp3"
				size={10}
				download={null}
				fallback={headingFallback}
			/>
		</>,
	);
	const button = screen.getByRole("button", { name: "Elsewhere" });
	button.focus();
	const audio = container.querySelector("audio");
	if (!audio) throw new Error("no audio");
	fireEvent.error(audio);
	expect(document.activeElement).toBe(button);
	// The announcement does not depend on who held focus.
	expect(screen.getByRole("status").textContent).toBe(
		"This audio file could not be played",
	);
});

test("a file too large to play has nothing to announce", () => {
	render(
		<MediaView
			kind="video"
			src="/a.mp4"
			path="a.mp4"
			size={MAX_MEDIA_VIEW_BYTES + 1}
			download={null}
			fallback={headingFallback}
		/>,
	);
	expect(screen.getByRole("status").textContent).toBe("");
});
