/**
 * Recovery failures that need a fault injected (SPEC.md §15.8, ADR 0020):
 * a restore that fails half way is rolled back, a rollback that fails says
 * so, a full disk while extracting is STORAGE_FULL, and a caller that
 * hangs up stops the point.
 */
import { randomUUID } from "node:crypto";
import { readlinkSync } from "node:fs";
import type * as FsPromises from "node:fs/promises";
import {
	chmod,
	mkdir,
	mkdtemp,
	readdir,
	readFile,
	rename,
	rm,
	symlink,
	writeFile,
} from "node:fs/promises";
import { request } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { collectingLogger } from "@portikus/observability/testing";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import {
	createRecoveryPoint,
	type RecoveryPaths,
	restoreRecoveryPoint,
} from "./recovery.js";
import { readArchive } from "./recovery-archive.js";
import { buildServer } from "./server.js";

/** Renames whose source path contains this text fail. */
const failRename = { from: [] as string[] };
/** Runs once when a restore makes its aside folder, after extraction and before the swap. */
const beforeSwap: { run?: () => Promise<void> } = {};
/** Runs once after a folder whose path contains `match` has been made. */
const afterMkdir: { match?: string; run?: () => Promise<void> } = {};
/** Runs once when the recovery volume's folder for a project is made, after the project is open. */
const beforePointDir: { run?: () => Promise<void> } = {};
/** When set, the rename that finishes a point waits for this promise. */
const holdPointRename: { started?: () => void; until?: Promise<void> } = {};

/** A path through a held folder (`/proc/self/fd/<n>/x`) written with the folder's own path, so injected faults can match names. */
function named(path: unknown): string {
	const match = /^(\/proc\/self\/fd\/\d+)(\/.*)?$/.exec(String(path));
	if (!match) return String(path);
	try {
		return `${readlinkSync(match[1] as string)}${match[2] ?? ""}`;
	} catch {
		return String(path);
	}
}

vi.mock("node:fs/promises", async (importOriginal) => {
	const actual = await importOriginal<typeof FsPromises>();
	const rename: typeof actual.rename = async (from, to) => {
		if (failRename.from.some((text) => named(from).includes(text))) {
			throw Object.assign(new Error("injected"), { code: "EIO" });
		}
		if (holdPointRename.until && String(from).endsWith(".tar.zst.partial")) {
			holdPointRename.started?.();
			await holdPointRename.until;
		}
		return actual.rename(from, to);
	};
	const mkdir = (async (
		path: Parameters<typeof actual.mkdir>[0],
		options?: unknown,
	) => {
		const hook = beforeSwap.run;
		if (hook && String(path).includes(".portikus-aside-")) {
			beforeSwap.run = undefined;
			await hook();
		}
		if (beforePointDir.run && String(path).endsWith(`/${projectId}`)) {
			const run = beforePointDir.run;
			beforePointDir.run = undefined;
			await run();
		}
		const made = await actual.mkdir(
			path,
			options as Parameters<typeof actual.mkdir>[1],
		);
		if (afterMkdir.run && afterMkdir.match && String(path).includes(afterMkdir.match)) {
			const run = afterMkdir.run;
			afterMkdir.run = undefined;
			await run();
		}
		return made;
	}) as typeof actual.mkdir;
	return { ...actual, rename, mkdir };
});

let base: string;
let paths: RecoveryPaths;
let project: string;
let fakeBin: string;
const realPath = process.env.PATH;
const projectId = randomUUID();

beforeEach(async () => {
	base = await mkdtemp(join(tmpdir(), "portikus-recovery-failures-"));
	paths = { homeDir: join(base, "home"), recoveryRoot: join(base, "recovery") };
	project = join(paths.homeDir, "projects", "alpha");
	await mkdir(join(project, "src"), { recursive: true });
	await mkdir(paths.recoveryRoot, { mode: 0o700 });
	await writeFile(join(project, "a.txt"), "a1\n");
	await writeFile(join(project, "src", "b.txt"), "b1\n");
	// A tar that can pretend the disk is full or hang, and is real otherwise.
	fakeBin = join(base, "bin");
	await mkdir(fakeBin);
	await writeFile(
		join(fakeBin, "tar"),
		[
			"#!/bin/sh",
			'case " $* " in',
			'*" --extract "*) if [ -n "$FAKE_TAR_NOSPACE" ]; then cat >/dev/null; echo "tar: x: Cannot write: No space left on device" >&2; exit 2; fi ;;',
			'*" --create "*) if [ -n "$FAKE_TAR_HANG" ]; then cat >/dev/null; exec sleep 30; fi',
			'  if [ -n "$FAKE_TAR_EXIT1" ]; then /usr/bin/tar "$@"; exit 1; fi ;;',
			"esac",
			'exec /usr/bin/tar "$@"',
			"",
		].join("\n"),
	);
	await chmod(join(fakeBin, "tar"), 0o755);
	process.env.PATH = `${fakeBin}:${realPath}`;
});

afterEach(async () => {
	failRename.from = [];
	beforeSwap.run = undefined;
	afterMkdir.run = undefined;
	beforePointDir.run = undefined;
	holdPointRename.started = undefined;
	holdPointRename.until = undefined;
	process.env.PATH = realPath;
	delete process.env.FAKE_TAR_NOSPACE;
	delete process.env.FAKE_TAR_HANG;
	delete process.env.FAKE_TAR_EXIT1;
	await rm(base, { recursive: true, force: true });
});

async function makePoint() {
	const pointId = randomUUID();
	const result = await createRecoveryPoint(paths, {
		slug: "alpha",
		projectId,
		pointId,
	});
	if (!result.created) throw new Error("expected a point");
	return { pointId, sha256: result.sha256 };
}

function restore(pointId: string, sha256: string) {
	return restoreRecoveryPoint(paths, { slug: "alpha", projectId, pointId, sha256 });
}

async function projectState() {
	return {
		top: (await readdir(project)).sort(),
		a: await readFile(join(project, "a.txt"), "utf8"),
		b: await readFile(join(project, "src", "b.txt"), "utf8"),
		projects: (await readdir(join(paths.homeDir, "projects"))).sort(),
	};
}

test("a restore that fails while moving files in puts the project back as it was", async () => {
	const { pointId, sha256 } = await makePoint();
	await writeFile(join(project, "a.txt"), "a2\n");
	await writeFile(join(project, "new.txt"), "new\n");
	const before = await projectState();
	// Moving the staged `src` in fails after the current files went aside.
	failRename.from = [`.portikus-restore-${pointId}/src`];
	await expect(restore(pointId, sha256)).rejects.toThrow();
	expect(await projectState()).toEqual(before);
});

test("a project renamed mid-restore is restored in place and a decoy at its name is untouched", async () => {
	const { pointId, sha256 } = await makePoint();
	await writeFile(join(project, "a.txt"), "a2\n");
	await writeFile(join(project, "new.txt"), "new\n");
	const moved = join(paths.homeDir, "projects", "alpha-moved");
	beforeSwap.run = async () => {
		await rename(project, moved);
		await mkdir(project);
		await writeFile(join(project, "decoy.txt"), "decoy\n");
	};
	await restore(pointId, sha256);
	expect(beforeSwap.run).toBeUndefined();
	expect(await readdir(project)).toEqual(["decoy.txt"]);
	expect(await readFile(join(project, "decoy.txt"), "utf8")).toBe("decoy\n");
	expect((await readdir(moved)).sort()).toEqual(["a.txt", "src"]);
	expect(await readFile(join(moved, "a.txt"), "utf8")).toBe("a1\n");
	expect(await readFile(join(moved, "src", "b.txt"), "utf8")).toBe("b1\n");
	expect((await readdir(join(paths.homeDir, "projects"))).sort()).toEqual([
		"alpha",
		"alpha-moved",
	]);
});

test("a rollback after a mid-restore rename puts the files back in the original directory", async () => {
	const { pointId, sha256 } = await makePoint();
	await writeFile(join(project, "a.txt"), "a2\n");
	const moved = join(paths.homeDir, "projects", "alpha-moved");
	beforeSwap.run = async () => {
		await rename(project, moved);
		await mkdir(project);
		await writeFile(join(project, "decoy.txt"), "decoy\n");
	};
	failRename.from = [`.portikus-restore-${pointId}/src`];
	await expect(restore(pointId, sha256)).rejects.toThrow();
	expect(await readdir(project)).toEqual(["decoy.txt"]);
	expect(await readFile(join(moved, "a.txt"), "utf8")).toBe("a2\n");
	expect(await readFile(join(moved, "src", "b.txt"), "utf8")).toBe("b1\n");
	expect((await readdir(join(paths.homeDir, "projects"))).sort()).toEqual([
		"alpha",
		"alpha-moved",
	]);
});

test("a project deleted mid-restore fails the restore and leaves a folder made at its name alone", async () => {
	const { pointId, sha256 } = await makePoint();
	beforeSwap.run = async () => {
		await rm(project, { recursive: true });
		await mkdir(project);
		await writeFile(join(project, "decoy.txt"), "decoy\n");
	};
	await expect(restore(pointId, sha256)).rejects.toThrow();
	expect(await readdir(project)).toEqual(["decoy.txt"]);
	expect(await readdir(join(paths.homeDir, "projects"))).toEqual(["alpha"]);
});

test("a staging folder swapped for a link right after it is made is refused and nothing is written through the link", async () => {
	const { pointId, sha256 } = await makePoint();
	await writeFile(join(project, "a.txt"), "a2\n");
	const outside = join(base, "outside");
	await mkdir(outside);
	const staging = join(paths.homeDir, "projects", `.portikus-restore-${pointId}`);
	afterMkdir.match = ".portikus-restore-";
	afterMkdir.run = async () => {
		await rm(staging, { recursive: true });
		await symlink(outside, staging);
	};
	await expect(restore(pointId, sha256)).rejects.toThrow();
	expect(afterMkdir.run).toBeUndefined();
	expect(await readdir(outside)).toEqual([]);
	expect(await readFile(join(project, "a.txt"), "utf8")).toBe("a2\n");
	expect(await readdir(join(paths.homeDir, "projects"))).toEqual(["alpha"]);
});

test("an aside folder swapped for a link right after it is made is refused and nothing is moved through the link", async () => {
	const { pointId, sha256 } = await makePoint();
	await writeFile(join(project, "a.txt"), "a2\n");
	const outside = join(base, "outside");
	await mkdir(outside);
	const aside = join(paths.homeDir, "projects", `.portikus-aside-${pointId}`);
	afterMkdir.match = ".portikus-aside-";
	afterMkdir.run = async () => {
		await rm(aside, { recursive: true });
		await symlink(outside, aside);
	};
	await expect(restore(pointId, sha256)).rejects.toThrow();
	expect(afterMkdir.run).toBeUndefined();
	expect(await readdir(outside)).toEqual([]);
	expect(await readFile(join(project, "a.txt"), "utf8")).toBe("a2\n");
	expect(await readdir(join(paths.homeDir, "projects"))).toEqual(["alpha"]);
});

test("a point made while the project is renamed and a decoy put at its name holds the original files", async () => {
	const moved = join(paths.homeDir, "projects", "alpha-moved");
	beforePointDir.run = async () => {
		await rename(project, moved);
		await mkdir(project);
		await writeFile(join(project, "decoy.txt"), "decoy\n");
	};
	const pointId = randomUUID();
	const made = await createRecoveryPoint(paths, { slug: "alpha", projectId, pointId });
	expect(made.created).toBe(true);
	expect(beforePointDir.run).toBeUndefined();
	const listed = await readArchive(
		join(paths.recoveryRoot, projectId, `${pointId}.tar.zst`),
		["--list"],
	);
	const names = listed.stdout.toString("utf8").split("\n");
	expect(names).toContain("a.txt");
	expect(names).toContain("src/b.txt");
	expect(names).not.toContain("decoy.txt");
	expect(await readdir(project)).toEqual(["decoy.txt"]);
});

test("a rollback that fails is RESTORE_INCOMPLETE and keeps the aside copy", async () => {
	const { pointId, sha256 } = await makePoint();
	failRename.from = [`.portikus-restore-${pointId}/src`, `.portikus-aside-${pointId}`];
	await expect(restore(pointId, sha256)).rejects.toMatchObject({
		code: "RESTORE_INCOMPLETE",
	});
	expect(await readdir(join(paths.homeDir, "projects"))).toContain(
		`.portikus-aside-${pointId}`,
	);
});

test("tar exiting 1 (a file changed while read) still makes a point that restores", async () => {
	process.env.FAKE_TAR_EXIT1 = "1";
	const { pointId, sha256 } = await makePoint();
	delete process.env.FAKE_TAR_EXIT1;
	await writeFile(join(project, "a.txt"), "a2\n");
	await restore(pointId, sha256);
	expect(await readFile(join(project, "a.txt"), "utf8")).toBe("a1\n");
});

test("a full disk while extracting is STORAGE_FULL and changes nothing", async () => {
	const { pointId, sha256 } = await makePoint();
	await writeFile(join(project, "a.txt"), "a2\n");
	const before = await projectState();
	process.env.FAKE_TAR_NOSPACE = "1";
	await expect(restore(pointId, sha256)).rejects.toMatchObject({
		code: "STORAGE_FULL",
	});
	expect(await projectState()).toEqual(before);
});

test("a caller hanging up after the archive is finished leaves no archive behind", async () => {
	const token = "c".repeat(64);
	const tokenPath = join(base, "agent.token");
	await writeFile(tokenPath, `${token}\n`, { mode: 0o600 });
	const app = buildServer({
		tmuxSocketName: "portikus-test",
		tokenPath,
		homeDir: paths.homeDir,
		recoveryRoot: paths.recoveryRoot,
		logger: collectingLogger("debug").logger,
		listening: {
			procRoot: base,
			interfaceAddress: null,
			docker: null,
			intervalMs: 60_000,
		},
	});
	await app.listen({ host: "127.0.0.1", port: 0 });
	try {
		const { port } = app.server.address() as AddressInfo;
		let release = () => {};
		const renaming = new Promise<void>((resolve) => {
			holdPointRename.started = resolve;
		});
		holdPointRename.until = new Promise<void>((resolve) => {
			release = resolve;
		});
		const body = JSON.stringify({ projectId, pointId: randomUUID() });
		const pending = request({
			host: "127.0.0.1",
			port,
			method: "POST",
			path: "/projects/alpha/recovery-points",
			headers: {
				authorization: `Bearer ${token}`,
				"content-type": "application/json",
				"content-length": Buffer.byteLength(body),
			},
		});
		pending.on("error", () => {});
		pending.end(body);
		await renaming;
		pending.destroy();
		await delay(100);
		release();
		const dir = join(paths.recoveryRoot, projectId);
		const archives = async () =>
			(await readdir(dir)).filter((name) => name.endsWith(".tar.zst"));
		for (let i = 0; i < 100 && (await archives()).length > 0; i++) await delay(20);
		await delay(100);
		expect(await archives()).toEqual([]);
		expect(await readdir(dir)).toEqual([]);
	} finally {
		await app.close();
	}
});

test("a caller hanging up stops the point, removes the partial file, and frees the lock", async () => {
	const token = "c".repeat(64);
	const tokenPath = join(base, "agent.token");
	await writeFile(tokenPath, `${token}\n`, { mode: 0o600 });
	const app = buildServer({
		tmuxSocketName: "portikus-test",
		tokenPath,
		homeDir: paths.homeDir,
		recoveryRoot: paths.recoveryRoot,
		logger: collectingLogger("debug").logger,
		listening: {
			procRoot: base,
			interfaceAddress: null,
			docker: null,
			intervalMs: 60_000,
		},
	});
	await app.listen({ host: "127.0.0.1", port: 0 });
	try {
		const { port } = app.server.address() as AddressInfo;
		const body = JSON.stringify({ projectId, pointId: randomUUID() });
		process.env.FAKE_TAR_HANG = "1";
		const pending = request({
			host: "127.0.0.1",
			port,
			method: "POST",
			path: "/projects/alpha/recovery-points",
			headers: {
				authorization: `Bearer ${token}`,
				"content-type": "application/json",
				"content-length": Buffer.byteLength(body),
			},
		});
		pending.on("error", () => {});
		pending.end(body);
		const dir = join(paths.recoveryRoot, projectId);
		for (let i = 0; i < 100 && !(await hasPartial(dir)); i++) await delay(20);
		expect(await hasPartial(dir)).toBe(true);
		pending.destroy();
		for (let i = 0; i < 100 && (await hasPartial(dir)); i++) await delay(20);
		expect(await hasPartial(dir)).toBe(false);

		delete process.env.FAKE_TAR_HANG;
		const next = await app.inject({
			method: "POST",
			url: "/projects/alpha/recovery-points",
			headers: { authorization: `Bearer ${token}` },
			payload: { projectId, pointId: randomUUID() },
		});
		expect(next.statusCode).toBe(201);
	} finally {
		await app.close();
	}
});

async function hasPartial(dir: string): Promise<boolean> {
	const names = await readdir(dir).catch(() => [] as string[]);
	return names.some((name) => name.endsWith(".partial"));
}
