import { readFile, stat } from "node:fs/promises";

/** The file's text, or null when it cannot be read (a /proc or /sys file may vanish). */
export async function readText(path: string): Promise<string | null> {
	try {
		return await readFile(path, "utf8");
	} catch {
		return null;
	}
}

/** Whether `path` is a directory, following symbolic links; false for anything else. */
export async function isDirectory(path: string): Promise<boolean> {
	try {
		return (await stat(path)).isDirectory();
	} catch {
		return false;
	}
}
