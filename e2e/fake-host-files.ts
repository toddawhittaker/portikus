import { mkdir, readdir, rename, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { FAKE_DEX_GRPC_PORT } from "./ports";

/** The fake Dex gRPC API's certificates for this run, keyed by its port (ADR 0028). */
export const FAKE_DEX_CERT_DIR = join(
	tmpdir(),
	`portikus-e2e-dex-${FAKE_DEX_GRPC_PORT}`,
);

/** Write then rename, as the root jobs do, so the API never reads half a file. */
export async function writeAtomic(path: string, text: string): Promise<void> {
	await mkdir(dirname(path), { recursive: true });
	await writeFile(`${path}.tmp`, text);
	await rename(`${path}.tmp`, path);
}

/**
 * Wait up to ten seconds for the API to write a request file into a job
 * directory and return its name. `what` names the request in the error.
 */
export async function waitForRequestFile(
	dir: string,
	what = "request file",
): Promise<string> {
	for (let tries = 0; tries < 100; tries++) {
		const name = (await readdir(dir)).find((n) => /^request-.*\.json$/.test(n));
		if (name) return name;
		await new Promise((resolve) => setTimeout(resolve, 100));
	}
	throw new Error(`the API wrote no ${what}`);
}
