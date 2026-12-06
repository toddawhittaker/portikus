import {
	AdminLtiPlatform,
	ISSUER_TAKEN,
	MAX_ADMIN_LTI_PLATFORMS,
	type OperatorLtiPlatform,
} from "@portikus/contracts";

/** What the dialog edits: every field as text. */
export interface LmsDraft {
	name: string;
	issuer: string;
	clientId: string;
	authLoginUrl: string;
	keysetUrl: string;
	authTokenUrl: string;
	/** One origin per line. */
	serviceOrigins: string;
	/** One deployment ID per line. */
	deploymentIds: string;
}

export type LmsField = keyof LmsDraft;
export type LmsErrors = Partial<Record<LmsField, string>>;

export const EMPTY_DRAFT: LmsDraft = {
	name: "",
	issuer: "",
	clientId: "",
	authLoginUrl: "",
	keysetUrl: "",
	authTokenUrl: "",
	serviceOrigins: "",
	deploymentIds: "",
};

export function draftOf(platform: AdminLtiPlatform): LmsDraft {
	return {
		...platform,
		authTokenUrl: platform.authTokenUrl ?? "",
		serviceOrigins: (platform.serviceOrigins ?? []).join("\n"),
		deploymentIds: platform.deploymentIds.join("\n"),
	};
}

/** The non-empty trimmed lines of a text area. */
function linesOf(text: string): string[] {
	return text
		.split("\n")
		.map((line) => line.trim())
		.filter((line) => line !== "");
}

function toPlatform(draft: LmsDraft) {
	const authTokenUrl = draft.authTokenUrl.trim();
	const serviceOrigins = linesOf(draft.serviceOrigins);
	return {
		name: draft.name.trim(),
		issuer: draft.issuer.trim(),
		clientId: draft.clientId.trim(),
		authLoginUrl: draft.authLoginUrl.trim(),
		keysetUrl: draft.keysetUrl.trim(),
		...(authTokenUrl ? { authTokenUrl } : {}),
		...(serviceOrigins.length > 0 ? { serviceOrigins } : {}),
		deploymentIds: linesOf(draft.deploymentIds),
		mock: false as const,
	};
}

const REQUIRED: Partial<Record<LmsField, string>> = {
	name: "Enter a name.",
	issuer: "Enter the issuer address.",
	clientId: "Enter the client ID.",
	authLoginUrl: "Enter the login address.",
	keysetUrl: "Enter the keyset address.",
	deploymentIds: "Enter at least one deployment ID.",
};

/** The required fields the platform leaves empty. */
function missingFields(platform: AdminLtiPlatform): LmsErrors {
	const errors: LmsErrors = {};
	for (const [field, message] of Object.entries(REQUIRED) as [LmsField, string][]) {
		const empty =
			field === "deploymentIds"
				? platform.deploymentIds.length === 0
				: !platform[field];
		if (empty) errors[field] = message;
	}
	return errors;
}

/** A name or an issuer already taken, on fields with no other problem. */
function addClashes(
	errors: LmsErrors,
	platform: AdminLtiPlatform,
	taken: readonly (AdminLtiPlatform | OperatorLtiPlatform)[],
): void {
	if (taken.some((p) => p.name === platform.name) && !errors.name) {
		errors.name = "Another platform already has this name.";
	}
	if (taken.some((p) => p.issuer === platform.issuer) && !errors.issuer) {
		errors.issuer = `${ISSUER_TAKEN}. Portikus keeps one registration per issuer.`;
	}
}

/**
 * The platform the draft describes, or the problems with it: the contracts'
 * own rules, plus a clash with another platform or with the operator's.
 */
export function checkDraft(
	draft: LmsDraft,
	others: AdminLtiPlatform[],
	operator: OperatorLtiPlatform[],
): { platform: AdminLtiPlatform } | { errors: LmsErrors } {
	const platform = toPlatform(draft);
	const errors = missingFields(platform);
	const parsed = AdminLtiPlatform.safeParse(platform);
	if (!parsed.success) {
		for (const issue of parsed.error.issues) {
			const field = issue.path[0] as LmsField | undefined;
			if (field && !(field in errors)) errors[field] = `Not valid: ${issue.message}.`;
		}
	}
	addClashes(errors, platform, [...others, ...operator]);
	if (others.length + 1 > MAX_ADMIN_LTI_PLATFORMS) {
		errors.name = `At most ${MAX_ADMIN_LTI_PLATFORMS} platforms can be registered here.`;
	}
	return Object.keys(errors).length > 0 || !parsed.success
		? { errors }
		: { platform: parsed.data };
}
