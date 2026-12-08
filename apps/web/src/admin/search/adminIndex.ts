import { ADMIN_TAB_GROUPS, ADMIN_TAB_LABEL, type AdminTab } from "../tabs.js";

/**
 * One place the search can take an administrator (SPEC.md section 20.1).
 * `id` is the id of the element that takes focus on the tab: a section's
 * heading, or the control a setting is changed with. A tab's own entry has no
 * `id`; it lands on the tab's heading.
 */
export interface AdminIndexEntry {
	tab: AdminTab;
	id: string | null;
	label: string;
	/** Other names for it: what a person might type that the label does not say. */
	keywords: readonly string[];
	/**
	 * Set when the section is drawn only in some states of the site. The
	 * search offers it only in that state (`reachableEntries`), and the
	 * render test skips it.
	 */
	when?: SiteState;
}

/** A state of the site that decides whether a section is drawn. */
type SiteState = "ldap";

/** One section of a tab. */
function section(
	tab: AdminTab,
	id: string,
	label: string,
	keywords: readonly string[] = [],
	when?: SiteState,
): AdminIndexEntry {
	return when === undefined
		? { tab, id, label, keywords }
		: { tab, id, label, keywords, when };
}

/**
 * A tab, found by its name and what it holds. The id of a tab's own heading
 * is not stable (it is made per render), so the entry carries none.
 */
function tabEntry(tab: AdminTab, keywords: readonly string[]): AdminIndexEntry {
	return { tab, id: null, label: ADMIN_TAB_LABEL[tab], keywords };
}

/**
 * The admin area's own labels, by tab in the order of the rail. Fixed in the
 * browser: the search reads no user data and asks the server nothing. A test
 * renders every tab and checks each id is there, so a renamed or removed
 * section fails the build instead of leaving a dead result.
 */
export const ADMIN_INDEX: readonly AdminIndexEntry[] = [
	tabEntry("users", [
		"people",
		"accounts",
		"students",
		"workspaces",
		"invite",
		"roles",
		// The Network column steps aside in a narrow table, so its figure has no section to land on.
		"network limit",
		"bandwidth",
		"speed",
		"throttle",
		"mbit",
	]),
	section("users", "end-all-sessions", "End every session", [
		"incident",
		"sign everyone out",
		"log out",
		"sessions",
		"revoke",
	]),
	tabEntry("keys", ["api keys", "tokens", "revoke", "expire", "access tokens"]),
	tabEntry("health", ["status", "disk", "memory", "cpu", "incident", "attention"]),
	tabEntry("logs", ["errors", "warnings", "debug", "log level", "search logs"]),
	tabEntry("audit", ["history", "who did what", "events", "incident"]),
	section("audit", "audit-export", "Download the audit trail", [
		"export",
		"download",
		"jsonl",
		"evidence",
		"incident",
	]),
	tabEntry("agents", ["usage", "spend", "cost", "tokens", "claude", "codex"]),
	section("agents", "ai-usage-title", "Built-in assistant usage", ["spend", "tokens"]),
	tabEntry("network", ["internet", "egress", "firewall", "allow list", "proxy"]),
	section("network", "egress-mode-title", "Internet access from workspaces", [
		"egress",
		"firewall",
		"offline",
		"open",
	]),
	section("network", "egress-allow-list-title", "Allow-list", [
		"allowed sites",
		"hosts",
	]),
	section("network", "egress-blocked-sites-title", "Blocked sites", ["deny", "refuse"]),
	section("network", "egress-test-title", "Test a host", ["check", "reachable"]),
	section("network", "proxy-hosts-title", "Allowed API hosts", ["proxy", "providers"]),
	tabEntry("backups", ["restore", "snapshots", "offsite", "recovery", "backup key"]),
	section("backups", "backups-key-group-title", "Backup key", [
		"encryption",
		"passphrase",
		"secret",
	]),
	section("backups", "backups-status-title", "Recovery readiness", [
		"restore",
		"health",
	]),
	section("backups", "backups-sets-title", "Backup sets", ["nightly", "delete"]),
	// Snapshots, kept homes and database dumps sit inside the closed "Clean up" disclosure, so they are found at its heading.
	section("backups", "backups-cleanup-title", "Clean up", [
		"pre-change snapshots",
		"rollback",
		"kept homes",
		"deleted students",
		"archive",
		"pre-change database dumps",
		"database",
		"delete",
	]),
	section("backups", "backups-restores-title", "Restores", ["restore", "recover"]),
	tabEntry("image", ["base image", "rebuild", "packages", "versions"]),
	section("image", "image-packages-title", "Packages students add", [
		"apt",
		"reinstall",
		"installed",
	]),
	tabEntry("certificate", ["tls", "https", "acme", "lets encrypt", "ssl", "expiry"]),
	tabEntry("docker", ["registry", "pull cache", "docker hub", "images"]),
	section("docker", "docker-cache-title", "Pull cache", ["registry", "mirror"]),
	section("docker", "docker-hub-title", "Docker Hub account", [
		"login",
		"rate limit",
		"credentials",
	]),
	section("docker", "docker-ghcr-title", "ghcr.io cache", ["github", "registry"]),
	section("docker", "docker-seed-title", "Seed", ["preload", "pull images"]),
	section("docker", "docker-usage-title", "Image use", ["disk", "unused"]),
	tabEntry("signin", ["login", "single sign-on", "lms", "ldap", "providers"]),
	section("signin", "admin-signin-sso", "Single sign-on", [
		"oidc",
		"google",
		"microsoft",
		"login",
	]),
	section("signin", "admin-signin-lms", "Learning management systems", [
		"canvas",
		"moodle",
		"blackboard",
		"lti",
	]),
	section("signin", "admin-signin-courses", "Courses", ["lti", "profile"]),
	section(
		"signin",
		"admin-signin-ldap",
		"Moving to a new directory?",
		["ldap", "carry over", "directory", "migrate", "link accounts"],
		"ldap",
	),
	tabEntry("address", ["domain", "hostname", "dns", "url", "ip address"]),
	tabEntry("ai", ["assistant", "model", "provider", "chat"]),
	section("ai", "ai-notice-title", "Privacy notice", ["accept", "consent"]),
	section("ai", "ai-provider-title", "Provider", [
		"api key",
		"model",
		"anthropic",
		"openai",
	]),
	section("ai", "ai-limits-title", "Limits", ["token cap", "budget", "monthly"]),
	section("ai", "ai-test-title", "Test", ["try", "check"]),
	section("ai", "ai-switch-title", "Assistant", ["turn on", "turn off", "enable"]),
	section("ai", "ai-triage-title", "Alert explanations", ["triage", "explain"]),
	section("ai", "ai-agent-keys-title", "Coding agent keys", [
		"keys",
		"claude code",
		"codex",
		"per student",
		"provider keys",
	]),
	tabEntry("pricing", [
		"prices",
		"cost",
		"models",
		"tokens",
		"proposed changes",
		"review",
	]),
	section("pricing", "pricing-run-title", "Price check", ["refresh", "update"]),
	section("pricing", "pricing-table-title", "Prices", ["rates", "per million"]),
	tabEntry("settings", ["site", "rules", "preferences", "configuration"]),
	section("settings", "settings-stop", "When workspaces stop", [
		"idle",
		"idle stop",
		"disconnect",
		"grace",
		"timeout",
		"keep running",
	]),
	section("settings", "settings-guard", "Resource guard", [
		"cpu",
		"memory",
		"throttle",
		"slow down",
	]),
	section("settings", "settings-tools", "Student tools", [
		"code help",
		"voice",
		"dictation",
		"python",
		"typescript",
	]),
	section("settings", "settings-aup", "Acceptable use", [
		"acceptable use policy",
		"aup",
		"terms",
		"statement",
		"accept",
	]),
	section("settings", "settings-retention", "Student data", [
		"retention",
		"delete",
		"keep",
		"months",
		"privacy",
	]),
	section("settings", "settings-mail", "Email and alerts", [
		"mail",
		"smtp",
		"pushover",
		"ntfy",
		"teams",
		"webhook",
		"notifications",
	]),
	section("settings", "settings-incident", "Incident controls", [
		"incident",
		"staff only",
		"lockdown",
		"emergency",
		"hold",
	]),
	tabEntry("shell", ["terminal", "root", "server shell"]),
];

/**
 * The entries a signed-in administrator can reach: the Root shell tab shows
 * only on a server that offers root shells (ADR 0051), so its entry does too,
 * and a section drawn only while LDAP is the sign-in provider is offered only
 * then, so no result goes to a section that is not there.
 */
export function reachableEntries(
	rootShell: boolean,
	ldap: boolean,
): readonly AdminIndexEntry[] {
	return ADMIN_INDEX.filter(
		(entry) => (entry.tab !== "shell" || rootShell) && (entry.when !== "ldap" || ldap),
	);
}

/** True when `id` is a section of `tab` the index names; an address names nothing else. */
export function isIndexId(tab: AdminTab, id: string): boolean {
	return ADMIN_INDEX.some((entry) => entry.tab === tab && entry.id === id);
}

/** The rail group a tab belongs to, such as "Site" for Settings. */
export function groupOf(tab: AdminTab): string {
	return ADMIN_TAB_GROUPS.find((group) => group.tabs.includes(tab))?.label ?? "";
}

/** What a result says under its label: where it is. */
export function whereOf(entry: AdminIndexEntry): string {
	return entry.id === null ? groupOf(entry.tab) : ADMIN_TAB_LABEL[entry.tab];
}
