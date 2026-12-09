// A fake host /proc and instance cgroup tree for the process read and signal tests (ADRs 0037 and 0087).
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

/** A stat line with the fields the parser reads; the rest are zeros. */
export function stat(
	pid: number,
	name: string,
	ticks: number,
	start: number,
	rss: number,
	extra: { state?: string; ppid?: number } = {},
): string {
	const rest = Array.from({ length: 22 }, () => "0");
	rest[0] = extra.state ?? "R";
	rest[1] = String(extra.ppid ?? 0);
	rest[11] = String(ticks);
	rest[19] = String(start);
	rest[21] = String(rss);
	return `${pid} (${name}) ${rest.join(" ")}`;
}

export const BASE = 1_000_000;
export const IDMAP = [{ Isuid: true, Hostid: BASE, Nsid: 0, Maprange: 1_000_000_000 }];
export const AGENT = "system.slice/portikus-workspace-agent.service";
export const TERMINALS = "system.slice/portikus-terminals.service";

export interface FakeProc {
	hostPid: number;
	/** PIDs from the host namespace inward, as in NSpid. */
	nsPids: number[];
	/** The uid inside the workspace; the fake stores it shifted like the kernel. */
	uid: number;
	name: string;
	ticks: number;
	start: number;
	rssKiB: number;
	cgroup: string;
	/** The parent's host PID. */
	ppid: number;
	state: string;
}

export function proc(
	over: Partial<FakeProc> & { hostPid: number; nsPid: number },
): FakeProc {
	return {
		nsPids: [over.hostPid, over.nsPid],
		uid: 1000,
		name: "sh",
		ticks: 0,
		start: 100,
		rssKiB: 0,
		cgroup: "user.slice",
		ppid: 0,
		state: "S",
		...over,
	};
}

export const INIT = proc({
	hostPid: 5000,
	nsPid: 1,
	uid: 0,
	name: "systemd",
	start: 10,
	cgroup: "init.scope",
});

export interface FakeHost {
	procRoot: string;
	cgroupDir: string;
	/** Replace one process's stat line, as the kernel would after it changes. */
	writeStat(p: FakeProc): void;
	/** Write the whole tree: every process's stat and status, every cgroup.procs. */
	writeTree(procs: FakeProc[], uptime: number): void;
	remove(): void;
}

/** A fresh fake host under the system's temporary directory. */
export function makeFakeHost(): FakeHost {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "procs-test-"));
	const procRoot = path.join(root, "proc");
	const cgroupDir = path.join(root, "cgroup", "lxc.payload.p_ws");
	fs.mkdirSync(procRoot, { recursive: true });
	fs.mkdirSync(cgroupDir, { recursive: true });

	function writeStat(p: FakeProc): void {
		const dir = path.join(procRoot, String(p.hostPid));
		fs.mkdirSync(dir, { recursive: true });
		fs.writeFileSync(
			path.join(dir, "stat"),
			`${stat(p.hostPid, p.name, p.ticks, p.start, 0, p)}\n`,
		);
	}

	function writeTree(procs: FakeProc[], uptime: number): void {
		fs.writeFileSync(path.join(procRoot, "uptime"), `${uptime} 5.00\n`);
		const byCgroup = new Map<string, number[]>();
		for (const p of procs) {
			writeStat(p);
			const hostUid = p.uid + BASE;
			fs.writeFileSync(
				path.join(procRoot, String(p.hostPid), "status"),
				[
					`Name:\t${p.name.replace(/\n/g, "\\n")}`,
					`Uid:\t${hostUid}\t${hostUid}\t${hostUid}\t${hostUid}`,
					`NSpid:\t${p.nsPids.join("\t")}`,
					`VmRSS:\t    ${p.rssKiB} kB`,
					"",
				].join("\n"),
			);
			byCgroup.set(p.cgroup, [...(byCgroup.get(p.cgroup) ?? []), p.hostPid]);
		}
		for (const cg of [...byCgroup.keys(), "", AGENT, TERMINALS]) {
			const dir = cg === "" ? cgroupDir : path.join(cgroupDir, cg);
			fs.mkdirSync(dir, { recursive: true });
			fs.writeFileSync(
				path.join(dir, "cgroup.procs"),
				(byCgroup.get(cg) ?? []).map((pid) => `${pid}\n`).join(""),
			);
		}
	}

	return {
		procRoot,
		cgroupDir,
		writeStat,
		writeTree,
		remove: () => fs.rmSync(root, { recursive: true, force: true }),
	};
}
