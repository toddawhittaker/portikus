/** A response body went past the size a caller allows. */
export class BodyTooLargeError extends Error {
	constructor(readonly maxBytes: number) {
		super(`response body over ${maxBytes} bytes`);
		this.name = "BodyTooLargeError";
	}
}

/** Read a body, giving up once it passes `maxBytes`. */
export async function readCapped(
	response: Response,
	maxBytes: number,
): Promise<string> {
	if (!response.body) return "";
	const reader = response.body.getReader();
	const chunks: Uint8Array[] = [];
	let total = 0;
	for (;;) {
		const { done, value } = await reader.read();
		if (done) break;
		total += value.byteLength;
		if (total > maxBytes) {
			await reader.cancel();
			throw new BodyTooLargeError(maxBytes);
		}
		chunks.push(value);
	}
	return Buffer.concat(chunks).toString("utf8");
}
