/**
 * Real processes in the two states `/proc/<pid>/stat` calls `Z`, for tests of
 * the exit check: a zombie, which has nothing left running, and a process whose
 * main thread has exited while another thread still runs.
 */
import { type ChildProcess, spawn } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { vi } from "vitest";

/** The state letter of a live `/proc` entry, or null when it is gone. */
function stateOf(pid: number): string | null {
	try {
		const text = readFileSync(`/proc/${pid}/stat`, "utf8");
		return text.slice(text.lastIndexOf(")") + 2, text.lastIndexOf(")") + 3);
	} catch {
		return null;
	}
}

/** The thread ids of a process, or an empty list when it is gone. */
function threadsOf(pid: number): string[] {
	try {
		return readdirSync(`/proc/${pid}/task`);
	} catch {
		return [];
	}
}

/**
 * A process whose parent never reaps it. `parent` must be killed by the test;
 * `zombie` is the child's pid, polled until the kernel reports state Z.
 */
export async function spawnZombie(): Promise<{ parent: ChildProcess; zombie: number }> {
	const parent = spawn("bash", ["-c", "sleep 0.05 & exec sleep 30"]);
	try {
		const pid = parent.pid as number;
		let zombie = 0;
		await vi.waitFor(
			() => {
				const children = readFileSync(`/proc/${pid}/task/${pid}/children`, "utf8");
				zombie = Number(children.trim().split(" ")[0]);
				if (stateOf(zombie) !== "Z") throw new Error("no zombie yet");
			},
			{ timeout: 5000, interval: 25 },
		);
		return { parent, zombie };
	} catch (error) {
		parent.kill("SIGKILL");
		throw error;
	}
}

/**
 * A process whose main thread has exited while a second thread sleeps: Linux
 * reports the leader as Z, yet the process is running. Killing it ends both.
 */
export async function spawnLeaderlessProcess(): Promise<ChildProcess> {
	const script = [
		"import threading, time, ctypes",
		"t = threading.Thread(target=lambda: time.sleep(60), daemon=True)",
		"t.start()",
		"ctypes.CDLL(None).pthread_exit(None)",
	].join("\n");
	const child = spawn("python3", ["-c", script]);
	try {
		await vi.waitFor(
			() => {
				const pid = child.pid as number;
				if (stateOf(pid) !== "Z" || threadsOf(pid).length < 2) {
					throw new Error("the main thread has not exited yet");
				}
			},
			{ timeout: 5000, interval: 25 },
		);
		return child;
	} catch (error) {
		child.kill("SIGKILL");
		throw error;
	}
}
