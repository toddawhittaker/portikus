// The take that setup-take.sh prepared on the rehearsal VM, and what the
// recorder does there that the video does not show: commands run as the
// student over SSH, and a look at GitHub with the demo token.
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";

export const repo = join(import.meta.dirname, "..", "..");
export const out = join(repo, ".cache", "demo");

type Take = {
	site: string;
	vm: string;
	workspaceId: string;
	instance: string;
	warmDir: string;
	portfolioDir: string;
	projects: Record<string, string>;
};

export const take: Take = JSON.parse(readFileSync(join(out, "take.json"), "utf8"));

export const portfolioUrl = "https://github.com/kitestringlabs/demo-portfolio";

// A command as the student inside the workspace, over SSH. Used only for
// what the video does not show: the hidden warm-up turn.
export function asStudent(command: string): Promise<string> {
	return new Promise((resolve, reject) => {
		const child = spawn(
			"ssh",
			[
				"-o",
				"BatchMode=yes",
				take.vm,
				`sudo incus exec --project portikus ${take.instance} -- runuser -l student -c ${JSON.stringify(command)}`,
			],
			{ stdio: ["ignore", "pipe", "pipe"] },
		);
		let text = "";
		child.stdout.on("data", (d) => (text += d));
		child.stderr.on("data", (d) => (text += d));
		child.on("close", (code) =>
			code === 0
				? resolve(text)
				: reject(new Error(`${command}: exit ${code}\n${text}`)),
		);
	});
}

// The plan figure in the status bar needs one Claude Code turn in a terminal
// (STORYBOARD.md, "Starting state"): a turn on a private tmux socket, which
// opens no tab, started once the workspace runs.
export const warmSocket = "demo-warm";
export function startWarmTurn(): Promise<string> {
	return asStudent(
		`tmux -L ${warmSocket} new-session -d -s warm -x 160 -y 40 -c ${take.warmDir} 'claude "Reply with the word ready."'`,
	);
}

// Whether GitHub's main has moved past the starting tag, read with the demo token.
export function githubMoved(): Promise<boolean> {
	const tokenFile =
		process.env.DEMO_GITHUB_TOKEN_FILE ||
		join(process.env.HOME ?? "", ".config/portikus-demo/github-token");
	const helper = `!f() { echo username=x-access-token; printf 'password='; tr -d '\\n' <'${tokenFile}'; echo; }; f`;
	return new Promise((resolve, reject) => {
		const child = spawn(
			"git",
			[
				"-c",
				"credential.helper=",
				"-c",
				`credential.helper=${helper}`,
				"ls-remote",
				`${portfolioUrl}.git`,
				"refs/heads/main",
				"refs/tags/demo-start^{}",
				"refs/tags/demo-start",
			],
			{ stdio: ["ignore", "pipe", "pipe"] },
		);
		let text = "";
		child.stdout.on("data", (d) => (text += d));
		child.on("close", (code) => {
			if (code !== 0) return reject(new Error(`git ls-remote failed with ${code}`));
			const ref = (name: string) =>
				text
					.split("\n")
					.find((l) => l.endsWith(`\t${name}`))
					?.split("\t")[0];
			const start = ref("refs/tags/demo-start^{}") ?? ref("refs/tags/demo-start");
			resolve(!!start && ref("refs/heads/main") !== start);
		});
	});
}
