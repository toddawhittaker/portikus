import { escapeHtml } from "../http.js";

/**
 * The content security policy of an LTI page: no script, inline styles only,
 * and a form that may post only to `formAction`. `frameAncestors` says who may
 * frame the page; a launch page may be framed by a course, the rest by no one.
 */
export function ltiCsp(options: {
	formAction: string;
	frameAncestors: string;
}): string {
	return [
		"default-src 'none'",
		"style-src 'unsafe-inline'",
		`form-action ${options.formAction}`,
		"base-uri 'none'",
		`frame-ancestors ${options.frameAncestors}`,
	].join("; ");
}

/**
 * The shell of a server-rendered LTI page: it works inside an LMS frame, has
 * no script, and uses the design tokens' colours inline, light and dark.
 * `css` holds the rules that are the page's own, `content` the markup under
 * the heading, and `error` marks a page whose title says so first, which a
 * screen reader reads before anything else.
 */
export function ltiPageShell(options: {
	heading: string;
	content: string;
	css: string;
	error?: boolean;
	danger?: boolean;
}): string {
	const light = options.danger ? " --danger: #a3341f;" : "";
	const dark = options.danger ? " --danger: #f0a08f;" : "";
	return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${options.error ? "Error: " : ""}${escapeHtml(options.heading)} - Portikus</title>
<style>
:root { color-scheme: light dark; --surface: #f6f4ef; --raised: #fdfcfa; --line: #dcd7cc; --ink: #23211d; --muted: #5a554c; --accent: #2c6a66; --accent-hover: #22524f; --on-accent: #ffffff;${light} }
@media (prefers-color-scheme: dark) { :root { --surface: #171614; --raised: #211f1c; --line: #35322d; --ink: #ece8df; --muted: #aba498; --accent: #7cc2b9; --accent-hover: #9bd3cb; --on-accent: #0f201e;${dark} } }
body { margin: 0; min-height: 100vh; display: grid; place-items: center; background: var(--surface); color: var(--ink); font: 16px/1.5 "Public Sans", system-ui, sans-serif; }
${options.css}
</style>
</head>
<body>
<main>
<h1>${escapeHtml(options.heading)}</h1>
${options.content}</main>
</body>
</html>
`;
}
