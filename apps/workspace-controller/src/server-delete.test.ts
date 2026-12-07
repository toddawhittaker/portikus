// Deleting one student's whole workspace for retention (SPEC.md 24.9, 25.10).
import type { FastifyInstance } from "fastify";
import { afterEach, beforeEach, expect, test } from "vitest";
import { FakeWorkspaceProvider } from "./fake-provider.js";
import { buildServer } from "./server.js";

const TOKEN = "test-token-value";
const headers = { authorization: `Bearer ${TOKEN}` };
const WS = "ws-0123456789abcdef01234567";
const OTHER = "ws-89abcdef0123456789abcdef";

let provider: FakeWorkspaceProvider;
let app: FastifyInstance;

beforeEach(async () => {
	provider = new FakeWorkspaceProvider();
	app = buildServer({ provider, seedHost: provider, token: TOKEN });
	for (const name of [WS, OTHER]) {
		await provider.create(name, { homeGiB: 25, dockerGiB: 20, recoveryGiB: 3 });
		provider.volumes.get(`${name}-home`)?.snapshots.set("pre-upgrade", "t");
		provider.volumes.get(`${name}-recovery`)?.snapshots.set("portikus-backup", "t");
		provider.addVolume(`${name}-home-replaced-1790000000`);
	}
	provider.addVolume(`${WS}-home-import`);
});

afterEach(async () => {
	await app.close();
});

const remove = (name: string, auth: Record<string, string> = headers) =>
	app.inject({ method: "DELETE", url: `/instances/${name}`, headers: auth });

const volumesOf = (name: string) =>
	[...provider.volumes.keys()].filter((v) => v.startsWith(`${name}-`));

test("deletes the instance, every volume with its snapshots, and the kept homes", async () => {
	const res = await remove(WS);
	expect(res.statusCode).toBe(204);
	expect(provider.instances.has(WS)).toBe(false);
	expect(volumesOf(WS)).toEqual([]);
	const kept = await provider.keptVolumes();
	expect(kept.snapshots.map((s) => s.volume)).toEqual([`${OTHER}-home`]);
	expect(kept.keptHomes.map((k) => k.volume)).toEqual([
		`${OTHER}-home-replaced-1790000000`,
	]);

	// Another student's workspace is untouched.
	expect(provider.instances.has(OTHER)).toBe(true);
	expect(volumesOf(OTHER)).toHaveLength(4);
});

test("a workspace already gone answers 204, and so does a half-deleted one", async () => {
	expect((await remove(WS)).statusCode).toBe(204);
	expect((await remove(WS)).statusCode).toBe(204);

	// The instance went but a volume stayed behind: a retry finishes the job.
	provider.instances.delete(OTHER);
	expect((await remove(OTHER)).statusCode).toBe(204);
	expect(volumesOf(OTHER)).toEqual([]);
});

test("a running workspace is refused with 409 and nothing is deleted", async () => {
	await provider.start(WS, {
		timeoutSeconds: 60,
		agentToken: "a".repeat(64),
		hostname: "h",
		previewHostSuffix: "p",
		timezone: "UTC",
	});
	const res = await remove(WS);
	expect(res.statusCode).toBe(409);
	expect(provider.instances.has(WS)).toBe(true);
	expect(volumesOf(WS)).toHaveLength(5);
});

test("anything but a workspace name is refused before anything is touched", async () => {
	for (const name of [
		"ws-abc",
		"portikus-seed-builder",
		`${WS}-home`,
		`${WS}x`,
		"WS-0123456789ABCDEF01234567",
		`..%2F${WS}`,
		`${WS}%2Fsnapshots`,
	]) {
		const res = await remove(name);
		expect(res.statusCode, name).toBe(400);
		expect(res.json().code, name).toBe("INVALID_NAME");
	}
	expect(provider.instances.has(WS)).toBe(true);
	expect(volumesOf(WS)).toHaveLength(5);
});

test("needs the controller token", async () => {
	for (const auth of [{}, { authorization: "Bearer wrong-token-valu" }] as Record<
		string,
		string
	>[]) {
		const res = await remove(WS, auth);
		expect(res.statusCode).toBe(401);
		expect(res.json().code).toBe("UNAUTHORIZED");
	}
	expect(provider.instances.has(WS)).toBe(true);
});
