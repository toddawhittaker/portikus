import type { Browser, BrowserContext } from "@playwright/test";

/**
 * Small but real media files built at run time, so the browser decodes
 * them and no binary fixture is committed.
 */

/** A 16 by 16 icon holding one 32-bit bitmap of a single colour. */
export function ico(): Buffer {
	const size = 16;
	const header = Buffer.alloc(40);
	header.writeUInt32LE(40, 0);
	header.writeInt32LE(size, 4);
	// An icon's bitmap counts its colour rows and its mask rows together.
	header.writeInt32LE(size * 2, 8);
	header.writeUInt16LE(1, 12);
	header.writeUInt16LE(32, 14);
	const pixels = Buffer.alloc(size * size * 4);
	for (let at = 0; at < pixels.length; at += 4) pixels.set([109, 125, 47, 255], at);
	// One bit a pixel, each row padded to four bytes; all clear means opaque.
	const mask = Buffer.alloc(size * 4);
	const image = Buffer.concat([header, pixels, mask]);
	const dir = Buffer.alloc(22);
	dir.writeUInt16LE(1, 2);
	dir.writeUInt16LE(1, 4);
	dir[6] = size;
	dir[7] = size;
	dir.writeUInt16LE(1, 10);
	dir.writeUInt16LE(32, 12);
	dir.writeUInt32LE(image.length, 14);
	dir.writeUInt32LE(dir.length, 18);
	return Buffer.concat([dir, image]);
}

/** Half a second of silence: MPEG-1 Layer III frames, 128 kbit/s, 44.1 kHz, mono. */
export function mp3(): Buffer {
	const frame = Buffer.alloc(417);
	frame.set([0xff, 0xfb, 0x90, 0xc4]);
	return Buffer.concat(Array.from({ length: 20 }, () => frame));
}

/**
 * A short 16 by 16 MP4 recorded by the browser itself from a canvas, in a
 * page of its own that is closed again.
 */
export async function mp4(owner: Browser | BrowserContext): Promise<Buffer> {
	const page = await owner.newPage();
	try {
		await page.setContent("<p>recorder</p>");
		const bytes = await page.evaluate(async () => {
			const canvas = document.createElement("canvas");
			canvas.width = 16;
			canvas.height = 16;
			const draw = canvas.getContext("2d");
			if (!draw) throw new Error("no canvas");
			const recorder = new MediaRecorder(canvas.captureStream(10), {
				mimeType: "video/mp4;codecs=vp9",
			});
			const parts: Blob[] = [];
			recorder.ondataavailable = (event) => parts.push(event.data);
			const stopped = new Promise((resolve) => {
				recorder.onstop = resolve;
			});
			recorder.start();
			let frame = 0;
			const ticker = setInterval(() => {
				draw.fillStyle = frame++ % 2 ? "#2f7d6d" : "#ffffff";
				draw.fillRect(0, 0, 16, 16);
			}, 50);
			await new Promise((resolve) => setTimeout(resolve, 400));
			recorder.stop();
			await stopped;
			clearInterval(ticker);
			return Array.from(new Uint8Array(await new Blob(parts).arrayBuffer()));
		});
		return Buffer.from(bytes);
	} finally {
		await page.close();
	}
}
