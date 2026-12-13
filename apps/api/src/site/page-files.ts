import { readFile, stat } from "node:fs/promises";
import { type LtiPlatform, loadPlatformsFile } from "@portikus/auth";
import type { AdminLtiPlatform, OperatorLtiPlatform } from "@portikus/contracts";
import { z } from "zod";
import { loadPagePlatforms } from "../lti/deps.js";

/**
 * Readers for the files the site pages show (ADR 0059): the page-owned
 * lists, which the root job writes, and the operator's, which Ansible
 * owns. A missing or wrong file reads as empty, never as an error: the
 * page still has to open so a save can repair it. No page save repairs the
 * operator's files, so a wrong file is logged with its path.
 */

/** Where a wrong file is reported; the request's logger in practice. */
export interface PageFileLog {
	warn(details: { path: string }, message: string): void;
}

function noteWrongFile(log: PageFileLog, path: string): void {
	log.warn({ path }, "a site file could not be read and is shown as empty");
}

function isMissing(error: unknown): boolean {
	return (error as NodeJS.ErrnoException).code === "ENOENT";
}

const ProxyHostsFile = z.object({ version: z.literal(1), hosts: z.array(z.string()) });

/**
 * A host list file: the page-owned proxy-hosts.json, or the operator's
 * operator-proxy-hosts.json that the egress_proxy role writes in the same shape.
 */
export async function readProxyHostsFile(
	path: string,
	log: PageFileLog,
): Promise<string[]> {
	try {
		return ProxyHostsFile.parse(JSON.parse(await readFile(path, "utf8"))).hosts;
	} catch (error) {
		if (!isMissing(error)) noteWrongFile(log, path);
		return [];
	}
}

/** The platforms the page registered, as the page edits them. */
export async function readPagePlatforms(path: string): Promise<AdminLtiPlatform[]> {
	const platforms = await loadPagePlatforms(path, () => {});
	return platforms.map((p) => ({
		name: p.name,
		issuer: p.issuer,
		clientId: p.clientId,
		authLoginUrl: p.authLoginUrl,
		keysetUrl: p.keysetUrl,
		...(p.authTokenUrl ? { authTokenUrl: p.authTokenUrl } : {}),
		...(p.serviceOrigins ? { serviceOrigins: p.serviceOrigins } : {}),
		deploymentIds: p.deploymentIds,
		mock: false as const,
	}));
}

/** The operator's platforms file; none when it is missing or wrong. */
export async function readOperatorPlatforms(
	path: string | undefined,
	log: PageFileLog,
): Promise<OperatorLtiPlatform[]> {
	if (!path) return [];
	let platforms: LtiPlatform[];
	try {
		platforms = await loadPlatformsFile(path, { allowRepeatedIssuers: true });
	} catch {
		// The loader's error does not carry the read's code, so look again.
		const missing = await stat(path).then(
			() => false,
			(error: unknown) => isMissing(error),
		);
		if (!missing) noteWrongFile(log, path);
		return [];
	}
	return platforms;
}
