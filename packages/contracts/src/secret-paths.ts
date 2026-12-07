/**
 * The secret-looking names of SPEC.md §24.6 (ADR 0057). The control plane
 * hides them from a shared project; the workspace agent refuses a
 * hard-linked file under such a name. It is a deny list by name, so a
 * secret under another name stays visible.
 */

/** Whole names that look secret, compared without case. */
const SECRET_NAMES = new Set([".git", ".npmrc", ".netrc", ".pypirc", ".portikus"]);

function isSecretName(segment: string): boolean {
	const name = segment.toLowerCase();
	if (SECRET_NAMES.has(name)) return true;
	if (name === ".env.example") return false;
	if (name === ".env" || name.startsWith(".env.")) return true;
	if (name.endsWith(".pem") || name.endsWith(".key")) return true;
	return name.startsWith("id_rsa") || name.startsWith("id_ed25519");
}

/** True when any segment of a project-relative path names a secret. */
export function isSecretPath(path: string): boolean {
	return path
		.split("/")
		.filter((segment) => segment !== "")
		.some(isSecretName);
}
