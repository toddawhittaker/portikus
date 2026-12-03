import { mkdir, rename, writeFile } from "node:fs/promises";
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
