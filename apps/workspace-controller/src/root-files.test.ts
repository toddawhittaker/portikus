import { expect, test } from "vitest";
import { ROOT_DIR, ROOT_FILE } from "./root-files.js";

test("root-owned files are world-readable and not writable, and folders can be entered", () => {
	expect(ROOT_FILE).toEqual({ uid: 0, gid: 0, mode: "0644" });
	expect(ROOT_DIR).toEqual({ uid: 0, gid: 0, mode: "0755", type: "directory" });
});
