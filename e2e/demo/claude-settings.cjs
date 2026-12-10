// Run inside the workspace as the student by setup-take.sh: the Claude token
// arrives on standard input and goes into ~/.claude/settings.json's env,
// with the allow rules that leave only the narrated permission cards; the
// folders named as arguments are marked trusted in ~/.claude.json, with the
// first-run screens already passed (STORYBOARD.md, "Starting state").
const fs = require("node:fs");

const home = process.env.HOME;
const read = (path) => {
	try {
		return JSON.parse(fs.readFileSync(path, "utf8"));
	} catch {
		return {};
	}
};
const write = (path, value) => {
	fs.writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
	fs.chmodSync(path, 0o600);
};

fs.mkdirSync(`${home}/.claude`, { recursive: true });
const settingsPath = `${home}/.claude/settings.json`;
const settings = read(settingsPath);
settings.env = {
	...settings.env,
	CLAUDE_CODE_OAUTH_TOKEN: fs.readFileSync(0, "utf8").trim(),
};
// Read-only and build commands, and git add, which a commit needs once
// Claude runs each command on its own. npm test, git commit and git push
// stay out, so they still ask on camera.
const allowed = [
	"git status",
	"git diff",
	"git log",
	"git show",
	"git branch",
	"git remote",
	"git rev-parse",
	"git add",
	"ls",
	"cat",
	"head",
	"tail",
	"curl",
	"sleep",
	"npm run lint",
	"npm run build",
	"npx tsc",
	"npx vitest",
	"docker build",
	"docker run",
	"docker ps",
	"docker images",
	"docker image ls",
].map((command) => `Bash(${command}:*)`);
allowed.push("Bash(node --version)");
// Told not to chain commands, Claude names the folder with git -C instead of
// cd-ing there first, so the git rules also cover that form for each folder.
const gitReads = [
	"status",
	"diff",
	"log",
	"show",
	"branch",
	"remote",
	"rev-parse",
	"add",
];
for (const dir of process.argv.slice(2))
	for (const command of gitReads) allowed.push(`Bash(git -C ${dir} ${command}:*)`);
settings.permissions = settings.permissions ?? {};
settings.permissions.allow = [
	...new Set([...(settings.permissions.allow ?? []), ...allowed]),
];
write(settingsPath, settings);

const statePath = `${home}/.claude.json`;
const state = read(statePath);
state.hasCompletedOnboarding = true;
state.projects = state.projects ?? {};
for (const dir of process.argv.slice(2)) {
	state.projects[dir] = {
		...state.projects[dir],
		hasTrustDialogAccepted: true,
		hasCompletedProjectOnboarding: true,
	};
}
write(statePath, state);
