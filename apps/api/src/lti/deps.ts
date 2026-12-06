import { existsSync, readFileSync } from "node:fs";
import { type LtiPlatform, loadPlatformsFile } from "@portikus/auth";
import type { ApiConfig } from "@portikus/config";

/** What the API loaded at start for LTI. */
export interface LtiDeps {
	platforms: LtiPlatform[];
	/** The tool's private key in PEM; only its public half is ever served. */
	toolKeyPem: string | null;
}

type PlatformKey = Pick<LtiPlatform, "name" | "issuer">;

/**
 * The first registration of each issuer. A later one is left out and reported
 * through `onSkipped`, naming both and saying which to remove (SPEC.md 5.1).
 */
function firstPerIssuer(
	platforms: readonly LtiPlatform[],
	where: string,
	onSkipped: (message: string) => void,
): LtiPlatform[] {
	const kept: LtiPlatform[] = [];
	for (const p of platforms) {
		const first = issuerHolder(p, kept);
		if (!first) {
			kept.push(p);
			continue;
		}
		onSkipped(
			`${p.name}: its issuer ${p.issuer} is already registered by "${first.name}" in ${where}, so "${p.name}" is not loaded. Remove "${p.name}" from ${where}.`,
		);
	}
	return kept;
}

/** The registration in `others` that already holds this platform's issuer, if any. */
export function issuerHolder<T extends PlatformKey>(
	p: PlatformKey,
	others: readonly T[],
): T | undefined {
	return others.find((o) => o.issuer === p.issuer);
}

/** True when `others` already has a platform with this platform's name. */
export function repeatsName(p: PlatformKey, others: readonly PlatformKey[]): boolean {
	return others.some((o) => o.name === p.name);
}

/**
 * Load the platforms at start: the operator's file, then the platforms an
 * administrator registered on the page (ADR 0059). Either file may be
 * missing; LTI is off only when neither holds a platform. An operator file
 * that is there but wrong throws PlatformsFileError and stops the start.
 *
 * One registration per issuer (SPEC.md 5.1), but a site may already hold a
 * repeat, so this loader is lenient where the writers are strict: of two
 * entries with one issuer in a file the first loads and the later is left
 * out, and a page entry whose issuer the operator's file holds is left out
 * (the operator's file wins). Each is reported through `onSkipped`, naming
 * both entries and which to remove. The page file is skipped, with `onSkipped`
 * told why, when it is wrong otherwise. Nothing in either file is deleted or
 * rewritten.
 */
export async function loadLtiDeps(
	config: Pick<ApiConfig, "LTI_PLATFORMS_FILE" | "LTI_TOOL_KEY_FILE"> &
		Partial<Pick<ApiConfig, "LTI_ADMIN_PLATFORMS_FILE">>,
	onSkipped: (message: string) => void = () => {},
): Promise<LtiDeps | undefined> {
	const file = config.LTI_PLATFORMS_FILE;
	const operator = firstPerIssuer(
		file && existsSync(file)
			? await loadPlatformsFile(file, { allowRepeatedIssuers: true })
			: [],
		"the operator's file",
		onSkipped,
	);
	const platforms = [...operator];
	const page = firstPerIssuer(
		await loadPagePlatforms(config.LTI_ADMIN_PLATFORMS_FILE, onSkipped),
		"the LMS page",
		onSkipped,
	);
	for (const p of page) {
		const holder = issuerHolder(p, operator);
		if (holder) {
			onSkipped(
				`${p.name}: its issuer ${p.issuer} is already registered by "${holder.name}" in the operator's file, so this page entry is not loaded. Remove "${p.name}" on the LMS page.`,
			);
			continue;
		}
		if (repeatsName(p, operator)) continue;
		platforms.push(p);
	}
	if (platforms.length === 0) return undefined;
	const keyFile = config.LTI_TOOL_KEY_FILE;
	return {
		platforms,
		toolKeyPem: keyFile && existsSync(keyFile) ? readFileSync(keyFile, "utf8") : null,
	};
}

/**
 * The page-registered platforms, in file order and with any repeated issuer
 * kept so the page can show it; none when the file is absent or wrong.
 */
export async function loadPagePlatforms(
	file: string | undefined,
	onSkipped: (message: string) => void,
): Promise<LtiPlatform[]> {
	if (!file || !existsSync(file)) return [];
	try {
		const platforms = await loadPlatformsFile(file, { allowRepeatedIssuers: true });
		// The job refuses mocks; a hand-edited file must not enable one either.
		return platforms.filter((p) => !p.mock);
	} catch (error) {
		onSkipped(
			error instanceof Error ? error.message : "the page platforms file is wrong",
		);
		return [];
	}
}
