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
 * that is there but wrong, two registrations of one issuer included, throws
 * PlatformsFileError and stops the start.
 *
 * One registration per issuer (SPEC.md 5.1). The page file is skipped, with
 * `onSkipped` told why, when it is wrong, so two page entries sharing an
 * issuer load neither. A page entry that repeats an operator platform's name,
 * or its issuer, is dropped and reported: the operator's file wins. Nothing
 * in either file is deleted or rewritten.
 */
export async function loadLtiDeps(
	config: Pick<ApiConfig, "LTI_PLATFORMS_FILE" | "LTI_TOOL_KEY_FILE"> &
		Partial<Pick<ApiConfig, "LTI_ADMIN_PLATFORMS_FILE">>,
	onSkipped: (message: string) => void = () => {},
): Promise<LtiDeps | undefined> {
	const file = config.LTI_PLATFORMS_FILE;
	const operator = file && existsSync(file) ? await loadPlatformsFile(file) : [];
	const platforms = [...operator];
	for (const p of await loadPagePlatforms(config.LTI_ADMIN_PLATFORMS_FILE, onSkipped)) {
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

/** The page-registered platforms, or none when the file is absent or wrong. */
export async function loadPagePlatforms(
	file: string | undefined,
	onSkipped: (message: string) => void,
): Promise<LtiPlatform[]> {
	if (!file || !existsSync(file)) return [];
	try {
		const platforms = await loadPlatformsFile(file);
		// The job refuses mocks; a hand-edited file must not enable one either.
		return platforms.filter((p) => !p.mock);
	} catch (error) {
		onSkipped(
			error instanceof Error ? error.message : "the page platforms file is wrong",
		);
		return [];
	}
}
