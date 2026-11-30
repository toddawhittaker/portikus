import { DEX_PASSWORD_ROUTE } from "@portikus/auth";
import type { FastifyInstance } from "fastify";

/**
 * The content security policy for HTML the API writes itself (SPEC.md
 * section 24.3): no scripts, inline styles only, and never framed.
 */
export const PAGE_POLICY =
	"default-src 'none'; style-src 'unsafe-inline'; img-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'";

function previewHostPolicy(frameAncestors: string): string {
	return `default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors ${frameAncestors}`;
}

/**
 * A preview-host page: like PAGE_POLICY, but the Preview tab may frame it.
 * The tab's frame holds Portikus's wrapper page, and the wrapper holds this
 * page in a frame of its own on the same preview origin, hence `'self'`.
 */
export function previewPagePolicy(publicUrl: string): string {
	return previewHostPolicy(`'self' ${new URL(publicUrl).origin}`);
}

/**
 * The preview bootstrap page's policy (SPEC.md section 24.3). A tab grant's
 * page is never framed; an embedded grant's is framed by Portikus alone, since
 * nothing else on the preview origin frames it. Every browser enforces this
 * header, unlike the optional `Sec-Fetch-Dest` check. Anything but
 * `embedded` is treated as a tab, so an unknown value is never framed.
 */
export function bootstrapPagePolicy(publicUrl: string, presentation: string): string {
	return previewHostPolicy(
		presentation === "embedded" ? new URL(publicUrl).origin : "'none'",
	);
}

/**
 * Adds PAGE_POLICY to any HTML reply that carries no policy of its own. The
 * Dex password relay is skipped: it passes Dex's page back, whose
 * stylesheet, font, logo and inline script this policy would block, and
 * sets the policy on its own pages itself.
 */
export function registerPagePolicy(app: FastifyInstance): void {
	// Synchronous, like every onSend hook here: see registerRequestLogging.
	app.addHook("onSend", (request, reply, payload, done) => {
		const type = reply.getHeader("content-type");
		if (
			request.routeOptions.url !== DEX_PASSWORD_ROUTE &&
			!reply.hasHeader("content-security-policy") &&
			typeof type === "string" &&
			type.toLowerCase().startsWith("text/html")
		) {
			reply.header("content-security-policy", PAGE_POLICY);
		}
		done(null, payload);
	});
}
