import { readFile } from "node:fs/promises";
import { MAX_SERVICE_ORIGINS } from "@portikus/contracts";
import { z } from "zod";

/** One LMS registration from the platforms file (ADR 0025). */
export interface LtiPlatform {
	name: string;
	issuer: string;
	clientId: string;
	authLoginUrl: string;
	keysetUrl: string;
	/** Where the tool asks for an access token; without it roster sync is unavailable. */
	authTokenUrl?: string;
	/**
	 * Extra origins the registration's services (roster, grades) may use, beyond
	 * the origins of its issuer and its three URLs. Each is an origin with no
	 * path; https unless the registration is the mock (SPEC.md 24.1).
	 */
	serviceOrigins?: string[];
	deploymentIds: string[];
	mock: boolean;
}

/**
 * The origins a registration approves for its services: those of its issuer,
 * login, keyset and token URLs, then its `serviceOrigins`, each once.
 */
export function approvedOrigins(
	platform: Pick<
		LtiPlatform,
		"issuer" | "authLoginUrl" | "keysetUrl" | "authTokenUrl" | "serviceOrigins"
	>,
): string[] {
	const urls = [
		platform.issuer,
		platform.authLoginUrl,
		platform.keysetUrl,
		platform.authTokenUrl,
	];
	const origins = urls.flatMap((url) => (url ? [new URL(url).origin] : []));
	return [...new Set([...origins, ...(platform.serviceOrigins ?? [])])];
}

/** True when `value` is written as an origin: http(s), a host, an optional port, no path. */
function isOrigin(value: string): boolean {
	try {
		const url = new URL(value);
		return ["https:", "http:"].includes(url.protocol) && url.origin === value;
	} catch {
		return false;
	}
}

const platformSchema = z.strictObject({
	name: z.string().min(1).max(60),
	issuer: z.url(),
	clientId: z.string().min(1),
	authLoginUrl: z.url(),
	keysetUrl: z.url(),
	authTokenUrl: z.url().optional(),
	serviceOrigins: z
		.array(
			z.string().refine(isOrigin, "must be an origin such as https://lms.example.edu"),
		)
		.max(MAX_SERVICE_ORIGINS)
		.optional(),
	deploymentIds: z.array(z.string().min(1)).min(1),
	mock: z.boolean(),
});

const fileSchema = z.strictObject({
	version: z.literal(1),
	platforms: z.array(platformSchema).min(1),
});

const URL_FIELDS = ["issuer", "authLoginUrl", "keysetUrl", "authTokenUrl"] as const;

/** Thrown when the platforms file is unreadable or wrong; the message names the problem. */
export class PlatformsFileError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "PlatformsFileError";
	}
}

/** A problem for each URL field whose scheme is not https, or http on a mock platform. */
function urlSchemeProblems(platform: LtiPlatform, where: string): string[] {
	const problems: string[] = [];
	for (const field of URL_FIELDS) {
		const value = platform[field];
		if (value === undefined) continue;
		const protocol = new URL(value).protocol;
		const allowed = platform.mock ? ["https:", "http:"] : ["https:"];
		if (!allowed.includes(protocol)) {
			problems.push(
				`${where}.${field}: must be an https URL${platform.mock ? " or http URL" : " (http only when mock is true)"}`,
			);
		}
	}
	platform.serviceOrigins?.forEach((origin, index) => {
		if (!platform.mock && !origin.startsWith("https://")) {
			problems.push(
				`${where}.serviceOrigins.${index}: must be an https origin (http only when mock is true)`,
			);
		}
	});
	return problems;
}

/**
 * A problem for each registration whose issuer an earlier one already holds.
 * Portikus serves one institution: a site may register more than one LMS
 * platform only if their issuers differ (SPEC.md 5.1). `where` names the
 * registration's place in the message.
 */
function duplicateIssuerProblems(
	platforms: readonly Pick<LtiPlatform, "name" | "issuer">[],
	where: (index: number) => string = (index) => `platforms.${index}`,
): string[] {
	const first = new Map<string, string>();
	const problems: string[] = [];
	platforms.forEach((platform, index) => {
		const held = first.get(platform.issuer);
		if (held === undefined) {
			first.set(platform.issuer, platform.name);
			return;
		}
		problems.push(
			`${where(index)}.issuer: "${platform.issuer}" is already registered by "${held}"; remove "${platform.name}" or give it another issuer (one registration per issuer)`,
		);
	});
	return problems;
}

/** What a reader of a platforms file may let through. */
export interface PlatformsFileOptions {
	/**
	 * Keep two registrations of one issuer instead of refusing the file. Only
	 * the API at start sets it, to load the first and report the rest on a
	 * site that already holds a repeat (SPEC.md 5.1); everything that writes a
	 * registration refuses the repeat.
	 */
	allowRepeatedIssuers?: boolean;
}

/**
 * Validate parsed platforms-file JSON. Throws {@link PlatformsFileError}
 * naming every problem, so the API can refuse to start.
 */
export function parsePlatformsFile(
	data: unknown,
	options: PlatformsFileOptions = {},
): LtiPlatform[] {
	const parsed = fileSchema.safeParse(data);
	if (!parsed.success) {
		const problems = parsed.error.issues.map((issue) => {
			const path = issue.path.join(".");
			return path ? `${path}: ${issue.message}` : issue.message;
		});
		throw new PlatformsFileError(`LTI platforms file: ${problems.join("; ")}`);
	}

	const problems: string[] = [];
	const names = new Set<string>();
	parsed.data.platforms.forEach((platform, index) => {
		const where = `platforms.${index}`;
		problems.push(...urlSchemeProblems(platform, where));
		if (names.has(platform.name)) {
			problems.push(`${where}.name: duplicate name "${platform.name}"`);
		}
		names.add(platform.name);
	});
	if (!options.allowRepeatedIssuers) {
		problems.push(...duplicateIssuerProblems(parsed.data.platforms));
	}
	if (problems.length > 0) {
		throw new PlatformsFileError(`LTI platforms file: ${problems.join("; ")}`);
	}
	return parsed.data.platforms;
}

/** Read and validate the platforms file at `path`. */
export async function loadPlatformsFile(
	path: string,
	options: PlatformsFileOptions = {},
): Promise<LtiPlatform[]> {
	let text: string;
	try {
		text = await readFile(path, "utf8");
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code ?? "unreadable";
		throw new PlatformsFileError(`LTI platforms file ${path}: cannot read (${code})`);
	}
	let data: unknown;
	try {
		data = JSON.parse(text);
	} catch {
		throw new PlatformsFileError(`LTI platforms file ${path}: not valid JSON`);
	}
	return parsePlatformsFile(data, options);
}

/**
 * The registration for an issuer: each issuer has one (SPEC.md 5.1). When
 * `clientId` is given it must be that registration's.
 */
export function findPlatform(
	platforms: readonly LtiPlatform[],
	issuer: string,
	clientId: string | undefined,
): LtiPlatform | null {
	const match = platforms.find((p) => p.issuer === issuer);
	if (!match || (clientId !== undefined && match.clientId !== clientId)) return null;
	return match;
}
