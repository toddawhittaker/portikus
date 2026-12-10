// Run inside the workspace as the student by setup-take.sh: the Claude token
// arrives on standard input and goes into ~/.claude/settings.json's env; the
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
