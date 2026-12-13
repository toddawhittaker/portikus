// Deleting one student's whole workspace when their data's retention ends (SPEC.md 24.9, 25.10).
import {
	KeptHomeVolumeName,
	keptHomePrefix,
	WorkspaceInstanceName,
} from "@portikus/contracts";
import { deleteVolumeIfPresent } from "./host.js";
import { IncusError } from "./incus.js";
import { Instance, VolumeList } from "./incus-shapes.js";
import { deleteKeptHome } from "./kept-volumes.js";
import { assertStopped, enc, type ProviderHost } from "./provider-host.js";

/** Removing a stopped container and its root filesystem on a busy pool. */
const INSTANCE_DELETE_WAIT_SECONDS = 300;

/**
 * Delete the instance, then its home, Docker, recovery and import volumes
 * (Incus deletes a volume's snapshots with it), then its kept homes. Each
 * step skips what is already gone, so a retry finishes a half-done delete.
 * A running instance is refused; the worker stops it first (ADR 0021).
 */
export async function deleteWorkspace(
	host: ProviderHost,
	name: string,
	signal?: AbortSignal,
): Promise<void> {
	// Checked again here: only a workspace, never the seed builder or another instance.
	if (!WorkspaceInstanceName.safeParse(name).success) {
		throw new IncusError("INVALID_NAME", `not a workspace instance: ${name}`);
	}
	const path = `/1.0/instances/${enc(name)}`;
	const inst = await host.client.get(path, Instance, signal).catch((err: unknown) => {
		if (err instanceof IncusError && err.code === "NOT_FOUND") return null;
		throw err;
	});
	if (inst) {
		assertStopped(name, inst.status);
		await host.client
			.request("DELETE", path, { signal, waitSeconds: INSTANCE_DELETE_WAIT_SECONDS })
			.catch(ignoreNotFound);
	}

	for (const kind of ["home", "docker", "recovery", "home-import"]) {
		await deleteVolumeIfPresent(host.client, host.pool, `${name}-${kind}`, signal);
	}

	const volumes = await host.client.get(
		`/1.0/storage-pools/${enc(host.pool)}/volumes/custom?recursion=1`,
		VolumeList,
		signal,
	);
	for (const { name: volume } of volumes) {
		if (!volume.startsWith(keptHomePrefix(name))) continue;
		if (!KeptHomeVolumeName.safeParse(volume).success) continue;
		await deleteKeptHome(host, volume, signal).catch(ignoreNotFound);
	}
	host.log.info({ instance: name }, "workspace deleted");
}

function ignoreNotFound(err: unknown): void {
	if (!(err instanceof IncusError && err.code === "NOT_FOUND")) throw err;
}
