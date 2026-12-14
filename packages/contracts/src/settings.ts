import { z } from "zod";
import {
	AdminAccountMarkers,
	AdminWorkspaceSummary,
	LimitCpu,
	LimitMemoryMiB,
	LimitProcesses,
} from "./admin.js";
import { Role } from "./auth.js";
import { CourseProfile } from "./courses.js";
import { CodeHelpLanguage } from "./language-servers.js";
import {
	CpuIdleLiftMinutes,
	CpuIdleLiftPercent,
	CpuThrottleHoldAfter,
	CpuThrottleHoldHours,
	GuardThresholdPercent,
	GuardWindowMinutes,
	IdleStopMinutes,
	KeepRunningMaxHours,
	LimitNetworkMbit,
	ThrottleSharePercent,
} from "./workspace.js";

/** Largest value a PostgreSQL integer column holds. */
const MAX_GRACE_SECONDS = 2147483647;

const graceSeconds = z.number().int().min(0).max(MAX_GRACE_SECONDS);

/** The log levels Portikus uses, loudest first (STACK.md §15). */
export const LOG_LEVELS = ["error", "warn", "info", "debug"] as const;

/** How much a service logs (STACK.md §15). */
export const LogLevel = z.enum(LOG_LEVELS);
export type LogLevel = z.infer<typeof LogLevel>;

/**
 * Months a student's data is kept after their last course closes or they
 * leave it (SPEC.md section 25.10); the database allows the same range.
 */
export const StudentRetentionMonths = z.number().int().min(1).max(120);

/** The network guard's window in minutes (ADR 0089); the database allows the same range. */
export const NetworkGuardWindowMinutes = z.number().int().min(5).max(60);

/** Quiet minutes before the network guard lifts a throttle (ADR 0089). */
export const NetworkGuardLiftMinutes = z.number().int().min(5).max(120);

/** A new workspace's home or Docker volume size in GiB (SPEC.md section 19.4). */
export const WorkspaceVolumeGiB = z.number().int().min(1).max(1024);

/**
 * Platform-wide settings an administrator can change while the system runs
 * (SPEC.md §6.4). A grace period of 0 means a disconnected workspace keeps
 * running indefinitely. A null log level means each service uses its own
 * LOG_LEVEL from the environment.
 */
export const PlatformSettings = z.object({
	shutdownGraceSeconds: graceSeconds,
	logLevel: LogLevel.nullable(),
	// Resource guard defaults (ADR 0032).
	cpuGuardThresholdPercent: GuardThresholdPercent,
	memoryGuardThresholdPercent: GuardThresholdPercent,
	guardWindowMinutes: GuardWindowMinutes,
	cpuThrottleSharePercent: ThrottleSharePercent,
	cpuIdleLiftMinutes: CpuIdleLiftMinutes,
	cpuIdleLiftPercent: CpuIdleLiftPercent,
	cpuThrottleHoldAfter: CpuThrottleHoldAfter,
	cpuThrottleHoldHours: CpuThrottleHoldHours,
	// Network guard (ADR 0089). Each throttle rate is below its threshold.
	networkGuardEnabled: z.boolean(),
	networkGuardWindowMinutes: NetworkGuardWindowMinutes,
	networkGuardUpThresholdMbit: LimitNetworkMbit,
	networkGuardDownThresholdMbit: LimitNetworkMbit,
	networkThrottleUpMbit: LimitNetworkMbit,
	networkThrottleDownMbit: LimitNetworkMbit,
	networkGuardLiftMinutes: NetworkGuardLiftMinutes,
	// The site's workspace limits; a workspace's own override wins (SPEC.md section 19.4).
	workspaceCpu: LimitCpu,
	workspaceMemoryMiB: LimitMemoryMiB,
	workspaceProcesses: LimitProcesses,
	workspaceNetworkUpMbit: LimitNetworkMbit,
	workspaceNetworkDownMbit: LimitNetworkMbit,
	/** Read when a workspace is created; existing volumes keep their size. */
	workspaceHomeGiB: WorkspaceVolumeGiB,
	workspaceDockerGiB: WorkspaceVolumeGiB,
	idleStopMinutes: IdleStopMinutes,
	/** How far ahead a student may hold a workspace up; 0 turns holds off. */
	keepRunningMaxHours: KeepRunningMaxHours,
	/** Off hides the microphone for everyone (SPEC.md §25.10). */
	voiceInputEnabled: z.boolean(),
	/** The languages code help is on for; none means off for everyone (SPEC.md §13.6). */
	codeHelpLanguages: z.array(z.string()),
	/** Off means no reset or invitation email is sent, even with SMTP set (SPEC.md §5.3). */
	accountEmailEnabled: z.boolean(),
	/** On runs the coding-agents update each night when a newer version is recorded (SPEC.md §22.6). */
	codingAgentsAutoUpdate: z.boolean(),
	/** Null means the built-in DEFAULT_ACCEPTABLE_USE_TEXT. */
	acceptableUseText: z.string().nullable(),
	/** Read-only: goes up by one whenever the text changes. */
	acceptableUseVersion: z.number().int().positive(),
	/** Default 24. A change never deletes anyone without a 30-day warning (SPEC.md §25.10). */
	studentRetentionMonths: StudentRetentionMonths,
	/**
	 * Read-only: students due for deletion within 30 days who have no
	 * counted warning yet. It includes students who became due since the
	 * daily job last ran, whom its next run will email; a count that stays
	 * above zero after a run means account email is off or failing. None
	 * of them is deleted until warned.
	 */
	retentionUnwarnedCount: z.number().int().nonnegative(),
	updatedAt: z.string().datetime().nullable(),
});
export type PlatformSettings = z.infer<typeof PlatformSettings>;

export const MAX_ACCEPTABLE_USE_LENGTH = 10_000;

/**
 * The statement everyone accepts until an administrator writes their own
 * (ADR 0032). Plain text; a blank line separates paragraphs.
 */
export const DEFAULT_ACCEPTABLE_USE_TEXT = [
	"Your Portikus workspace is for coursework and learning.",
	"Do not mine cryptocurrency, host public services or tunnels, attack other systems, or share your account with anyone.",
	"Heavy use is slowed down automatically. Administrators can see how much CPU and memory your workspace uses, but not your files.",
	"Breaking these rules can end your access to Portikus.",
	"Your institution's own rules also apply.",
].join("\n\n");

/**
 * Request body for changing the platform-wide settings. Every field is
 * optional, but a request that changes nothing is rejected. A null
 * acceptable-use text goes back to the built-in default.
 */
export const UpdatePlatformSettingsRequest = z
	.object({
		shutdownGraceSeconds: graceSeconds.optional(),
		logLevel: LogLevel.nullable().optional(),
		cpuGuardThresholdPercent: GuardThresholdPercent.optional(),
		memoryGuardThresholdPercent: GuardThresholdPercent.optional(),
		guardWindowMinutes: GuardWindowMinutes.optional(),
		cpuThrottleSharePercent: ThrottleSharePercent.optional(),
		cpuIdleLiftMinutes: CpuIdleLiftMinutes.optional(),
		cpuIdleLiftPercent: CpuIdleLiftPercent.optional(),
		cpuThrottleHoldAfter: CpuThrottleHoldAfter.optional(),
		cpuThrottleHoldHours: CpuThrottleHoldHours.optional(),
		networkGuardEnabled: z.boolean().optional(),
		networkGuardWindowMinutes: NetworkGuardWindowMinutes.optional(),
		networkGuardUpThresholdMbit: LimitNetworkMbit.optional(),
		networkGuardDownThresholdMbit: LimitNetworkMbit.optional(),
		networkThrottleUpMbit: LimitNetworkMbit.optional(),
		networkThrottleDownMbit: LimitNetworkMbit.optional(),
		networkGuardLiftMinutes: NetworkGuardLiftMinutes.optional(),
		workspaceCpu: LimitCpu.optional(),
		workspaceMemoryMiB: LimitMemoryMiB.optional(),
		workspaceProcesses: LimitProcesses.optional(),
		workspaceNetworkUpMbit: LimitNetworkMbit.optional(),
		workspaceNetworkDownMbit: LimitNetworkMbit.optional(),
		workspaceHomeGiB: WorkspaceVolumeGiB.optional(),
		workspaceDockerGiB: WorkspaceVolumeGiB.optional(),
		idleStopMinutes: IdleStopMinutes.optional(),
		keepRunningMaxHours: KeepRunningMaxHours.optional(),
		voiceInputEnabled: z.boolean().optional(),
		codeHelpLanguages: z
			.array(CodeHelpLanguage)
			.refine((ids) => new Set(ids).size === ids.length, "Languages must be unique")
			.optional(),
		accountEmailEnabled: z.boolean().optional(),
		codingAgentsAutoUpdate: z.boolean().optional(),
		studentRetentionMonths: StudentRetentionMonths.optional(),
		acceptableUseText: z
			.string()
			.trim()
			.min(1, "Enter the statement, or reset it to the default")
			.max(MAX_ACCEPTABLE_USE_LENGTH)
			.nullable()
			.optional(),
	})
	.strict()
	.refine((body) => Object.values(body).some((value) => value !== undefined), {
		message: "At least one setting must be given",
	});
export type UpdatePlatformSettingsRequest = z.infer<
	typeof UpdatePlatformSettingsRequest
>;

/**
 * Request body of `PUT /log-level` on the agent and the controller. Null
 * means "go back to the level in this service's own environment".
 */
export const SetLogLevelRequest = z.object({ level: LogLevel.nullable() }).strict();
export type SetLogLevelRequest = z.infer<typeof SetLogLevelRequest>;

/** A user as the administration pages list them (SPEC.md §5.2). */
export const AdminUser = z.object({
	id: z.string().uuid(),
	displayName: z.string().min(1),
	email: z.string().nullable(),
	/** The effective role: the higher of the two below (ADR 0026). */
	role: Role,
	/** The role the account's own sign-in gave last time. */
	providerRole: Role,
	/** A role stored by Portikus: Promote writes administrator, Make instructor instructor. */
	grantedRole: z.enum(["instructor", "administrator"]).nullable(),
	disabledAt: z.string().datetime().nullable(),
	/** Per-user override; null means use the platform-wide value. */
	shutdownGraceSeconds: graceSeconds.nullable(),
	preferredUsername: z.string().nullable(),
	issuer: z.string().nullable(),
	lastLoginAt: z.string().datetime().nullable(),
	/** `linked`: a course account retired by a link to an SSO account. */
	markers: AdminAccountMarkers,
	workspace: AdminWorkspaceSummary.nullable(),
	/** A Dex local password this site manages: Reset password and Remove apply. */
	dexLocal: z.boolean(),
	/**
	 * A single sign-on or LDAP account through Dex: Remove applies while it is
	 * "active", and a "removed" one can never be enabled again (SPEC.md
	 * section 24.13). Null for any other account.
	 */
	upstream: z.enum(["active", "removed"]).nullable(),
	/** An administrator's hold: retention never deletes this account (SPEC.md §25.10). */
	retentionHold: z.boolean(),
});
export type AdminUser = z.infer<typeof AdminUser>;

/** Body of `PUT /admin/users/:id/retention-hold`. */
export const SetRetentionHoldRequest = z.object({ hold: z.boolean() }).strict();
export type SetRetentionHoldRequest = z.infer<typeof SetRetentionHoldRequest>;

export const AdminUserList = z.object({
	users: z.array(AdminUser),
	/** Accounts the query matched, before paging. */
	total: z.number().int().nonnegative(),
	/** True when the site runs Dex's gRPC API, so Add user is offered (ADR 0028). */
	dexUsers: z.boolean(),
});
export type AdminUserList = z.infer<typeof AdminUserList>;

const DEX_USERNAME = /^[A-Za-z0-9._-]{1,64}$/;

/** Request body for `POST /admin/dex-users` (ADR 0028). */
export const CreateDexUserRequest = z
	.object({
		email: z.string().trim().toLowerCase().email().max(254),
		username: z
			.string()
			.trim()
			.regex(DEX_USERNAME, "Use 1 to 64 letters, digits, dots, dashes or underscores"),
		name: z.string().trim().min(1, "Enter a name").max(100),
		role: Role,
		/** Email a set-password link instead of showing a password; needs account email on. */
		sendLink: z.boolean().optional(),
	})
	.strict();
export type CreateDexUserRequest = z.infer<typeof CreateDexUserRequest>;

/**
 * The account and how its password reaches the person: a link was emailed,
 * or `password` is shown once and never again (also when the email failed).
 * `PATCH /admin/dex-users/:id` answers the same; a username change alone
 * keeps the password, so `password` is null and nothing is emailed.
 */
export const CreateDexUserResponse = z.object({
	user: AdminUser,
	password: z.string().min(1).nullable(),
	emailed: z.boolean(),
});
export type CreateDexUserResponse = z.infer<typeof CreateDexUserResponse>;

/** Request body for `PATCH /admin/dex-users/:id`: a new email, username, or both. */
export const UpdateDexUserRequest = z
	.object({
		email: z.string().trim().toLowerCase().email().max(254).optional(),
		username: z
			.string()
			.trim()
			.regex(DEX_USERNAME, "Use 1 to 64 letters, digits, dots, dashes or underscores")
			.optional(),
	})
	.strict()
	.refine((body) => body.email !== undefined || body.username !== undefined, {
		message: "Give a new email or username",
	});
export type UpdateDexUserRequest = z.infer<typeof UpdateDexUserRequest>;

/** The body of `POST /admin/dex-users/:id/reset-password`: the new password, shown once. */
export const DexPasswordResponse = z.object({ password: z.string().min(1) });
export type DexPasswordResponse = z.infer<typeof DexPasswordResponse>;

/** Request body for setting or clearing one user's grace period override. */
export const UpdateAdminUserSettingsRequest = z
	.object({
		shutdownGraceSeconds: graceSeconds.nullable(),
	})
	.strict();
export type UpdateAdminUserSettingsRequest = z.infer<
	typeof UpdateAdminUserSettingsRequest
>;

export const TERMINAL_THEMES = ["dark", "light"] as const;

/** The colour scheme a student's terminals use. */
export const TerminalTheme = z.enum(TERMINAL_THEMES);
export type TerminalTheme = z.infer<typeof TerminalTheme>;

/**
 * The IANA zone names this build knows. This is the server's
 * list: a browser's own list can differ, so the browser is handed this one by
 * `GET /me/settings` instead of building its own. It is both the whole list
 * the student chooses from and the only list a zone name is accepted from, so
 * a name that reaches a command inside the container is always one of these.
 */
export function systemTimezones(): readonly string[] {
	return Intl.supportedValuesOf("timeZone");
}

/** Built on first use, so a browser bundle never pays for it. */
let systemTimezoneSet: Set<string> | null = null;

export function isSystemTimezone(value: unknown): value is string {
	systemTimezoneSet ??= new Set(systemTimezones());
	return typeof value === "string" && systemTimezoneSet.has(value);
}

/** The zone a workspace runs in until the student picks another. */
export const DEFAULT_TIMEZONE = "America/New_York";

/**
 * A zone name, checked against the list of the process doing the checking.
 * Parsed on the server only: the API, the worker, the controller and the
 * workspace agent are one build, so they all accept the same names.
 */
export const Timezone = z.string().refine(isSystemTimezone, {
	message: "Must be an IANA time zone name such as America/New_York",
});
export type Timezone = z.infer<typeof Timezone>;

/** The page appearance: follow the computer, or always light or dark. */
export const APPEARANCES = ["system", "light", "dark"] as const;
export const Appearance = z.enum(APPEARANCES);
export type Appearance = z.infer<typeof Appearance>;

/**
 * The editor colour schemes, in the order Settings lists them. Each is a light
 * and dark pair defined in apps/web/src/editor/schemes (SPEC.md §13.1).
 */
export const EDITOR_SCHEMES = [
	"portikus",
	"vscode",
	"intellij",
	"github",
	"solarized",
	"catppuccin",
	"high-contrast",
] as const;
export const EditorScheme = z.enum(EDITOR_SCHEMES);
export type EditorScheme = z.infer<typeof EditorScheme>;

/** The auto-save delay a student may ask for, in seconds. */
export const MIN_AUTO_SAVE_DELAY_SECONDS = 1;
export const MAX_AUTO_SAVE_DELAY_SECONDS = 60;

/** The read-aloud volume range, as a percentage of the device volume. */
export const MIN_READ_ALOUD_VOLUME = 0;
export const MAX_READ_ALOUD_VOLUME = 100;

/** The read-aloud speed range and the step it moves in; 1 is the voice's normal speed. */
export const MIN_READ_ALOUD_RATE = 0.5;
export const MAX_READ_ALOUD_RATE = 2;
export const READ_ALOUD_RATE_STEP = 0.25;

/**
 * One user's editor and terminal preferences. Every field has a default, so a
 * user who has never changed anything still gets a complete object.
 */
export const EditorSettings = z.object({
	autoSave: z.boolean(),
	autoSaveDelaySeconds: z
		.number()
		.int()
		.min(MIN_AUTO_SAVE_DELAY_SECONDS)
		.max(MAX_AUTO_SAVE_DELAY_SECONDS),
	wordWrap: z.boolean(),
	terminalTheme: TerminalTheme,
	/**
	 * The IANA zone the student's workspace runs in. A plain
	 * string here because the browser parses this schema too and knows a
	 * different set of zone names; the server checks the value against its
	 * own list whenever one is written.
	 */
	timezone: z.string().min(1),
	/** Page appearance, separate from the terminal colours. */
	appearance: Appearance,
	/** Turns on xterm's screen-reader mode in every terminal. */
	screenReaderMode: z.boolean(),
	/** Desktop notifications for agent alerts; "ask" until the student answers. */
	agentNotifications: z.enum(["ask", "on", "off"]),
	/** The editor's syntax and background colours; light or dark still follows the page. */
	editorScheme: EditorScheme,
	/** How loud chat replies are read aloud, as a percentage of the device volume. */
	readAloudVolume: z
		.number()
		.int()
		.min(MIN_READ_ALOUD_VOLUME)
		.max(MAX_READ_ALOUD_VOLUME),
	/** How fast chat replies are read aloud; 1 is the voice's normal speed. */
	readAloudRate: z
		.number()
		.min(MIN_READ_ALOUD_RATE)
		.max(MAX_READ_ALOUD_RATE)
		.multipleOf(READ_ALOUD_RATE_STEP),
});
export type EditorSettings = z.infer<typeof EditorSettings>;

export const EDITOR_SETTINGS_DEFAULTS: EditorSettings = {
	autoSave: true,
	autoSaveDelaySeconds: 5,
	wordWrap: true,
	terminalTheme: "dark",
	timezone: DEFAULT_TIMEZONE,
	appearance: "system",
	screenReaderMode: false,
	agentNotifications: "ask",
	editorScheme: "portikus",
	readAloudVolume: 100,
	readAloudRate: 1,
};

/** The smallest and largest pane zoom, as a percentage (SPEC.md §13.1). */
export const MIN_PANE_ZOOM = 50;
export const MAX_PANE_ZOOM = 300;

/** Most pane zooms kept for one user; the oldest go first. */
export const MAX_PANE_ZOOMS = 500;

/** Longest pane zoom key: a project id and a terminal id or file path. */
export const MAX_PANE_ZOOM_KEY_LENGTH = 2048;

export const PaneZoomKey = z.string().min(1).max(MAX_PANE_ZOOM_KEY_LENGTH);
export const PaneZoomPercent = z.number().int().min(MIN_PANE_ZOOM).max(MAX_PANE_ZOOM);

/** Each pane's zoom, by key (SPEC.md §7.5, §13.1). */
export const PaneZooms = z.record(PaneZoomKey, PaneZoomPercent);
export type PaneZooms = z.infer<typeof PaneZooms>;

/**
 * Changes to the pane zooms: a percentage sets a pane's zoom, null forgets
 * it. Panes not named keep theirs. At most MAX_PANE_ZOOMS at once.
 */
export const PaneZoomChanges = z
	.record(PaneZoomKey, PaneZoomPercent.nullable())
	.refine((changes) => Object.keys(changes).length > 0, "Give at least one pane")
	.refine(
		(changes) => Object.keys(changes).length <= MAX_PANE_ZOOMS,
		`At most ${MAX_PANE_ZOOMS} panes at once`,
	);
export type PaneZoomChanges = z.infer<typeof PaneZoomChanges>;

/**
 * Request body for `PUT /me/settings`. Every field is optional and is merged
 * into the stored settings; a request that changes nothing is rejected. The
 * zone is checked against the server's list, which is the same list the API
 * hands the browser, so the dialog can only offer names this accepts.
 */
export const UpdateEditorSettingsRequest = EditorSettings.extend({
	timezone: Timezone,
})
	.partial()
	.extend({ paneZooms: PaneZoomChanges.optional() })
	.strict()
	.refine((body) => Object.values(body).some((value) => value !== undefined), {
		message: "At least one setting must be given",
	});
export type UpdateEditorSettingsRequest = z.infer<typeof UpdateEditorSettingsRequest>;

/**
 * The body of `GET /me/settings`: the settings plus every zone name the
 * server will accept, so the dialog offers exactly what the API takes.
 */
export const MeSettings = EditorSettings.extend({
	timezones: z.array(z.string()),
	/** False when appearance is the default, not a saved choice. */
	appearanceStored: z.boolean().optional(),
	/** The site switch for voice input; missing means on. */
	voiceInputEnabled: z.boolean().optional(),
	/** The languages code help is on for; missing means none. */
	codeHelpLanguages: z.array(z.string()).optional(),
	/** The fullest profile among the user's courses; read-only, missing means agentic. */
	courseProfile: CourseProfile.optional(),
	/** Each pane's zoom in the student's workspace; missing means every pane is at 100%. */
	paneZooms: PaneZooms.optional(),
});
export type MeSettings = z.infer<typeof MeSettings>;

/** Largest profile picture the API stores on the users row. */
export const MAX_PROFILE_PICTURE_BYTES = 1024 * 1024;

/** What the student is told when a picture is over the cap, by the API or the browser. */
export const PICTURE_TOO_LARGE_MESSAGE = "The picture must be at most 1 MiB";

const MAX_LINK_LENGTH = 200;

const GITHUB_USERNAME = /^[A-Za-z0-9](?:[A-Za-z0-9]|-(?=[A-Za-z0-9])){0,38}$/;

/** An https URL with a host and no user name or password in it. */
export function isHttpsUrl(value: string): boolean {
	if (value.length > MAX_LINK_LENGTH) return false;
	try {
		const url = new URL(value);
		return (
			url.protocol === "https:" &&
			url.hostname !== "" &&
			url.username === "" &&
			url.password === ""
		);
	} catch {
		return false;
	}
}

/** GitHub: a bare username or an https link to a profile. */
export const GithubLink = z
	.string()
	.trim()
	.refine((value) => GITHUB_USERNAME.test(value) || isHttpsUrl(value), {
		message: "Give a GitHub username or an https:// link",
	});

/** Personal site: an https link only. */
export const WebsiteLink = z
	.string()
	.trim()
	.refine(isHttpsUrl, { message: "Give an https:// link" });

/** Where a GitHub value points: a username becomes its profile page. */
export function githubHref(value: string): string {
	return GITHUB_USERNAME.test(value) ? `https://github.com/${value}` : value;
}

/**
 * The student's profile. Name, email, and workspace label come
 * from the institution sign-in; the rest is optional and never used for
 * authorization. `picture` is the owner-only picture URL, or null.
 */
export const Profile = z.object({
	displayName: z.string().min(1),
	email: z.string().nullable(),
	workspaceLabel: z.string().nullable(),
	github: z.string().nullable(),
	website: z.string().nullable(),
	picture: z.string().nullable(),
});
export type Profile = z.infer<typeof Profile>;

/** Request body for `PUT /me/profile`. Null clears a link. */
export const UpdateProfileRequest = z
	.object({
		github: GithubLink.nullable().optional(),
		website: WebsiteLink.nullable().optional(),
	})
	.strict();
export type UpdateProfileRequest = z.infer<typeof UpdateProfileRequest>;
