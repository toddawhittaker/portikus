import { expect, test } from "vitest";
import { confinedCommand } from "./resource-limits.js";

test("a command runs under the terminals' process cap and a raised OOM score, by absolute paths", () => {
	expect(confinedCommand("bash", ["-lc", "npm test"])).toEqual({
		file: "/usr/bin/prlimit",
		args: [
			"--nproc=1700:1700",
			"--",
			"/usr/bin/choom",
			"-n",
			"500",
			"--",
			"bash",
			"-lc",
			"npm test",
		],
	});
});

test("a test may raise the process cap", () => {
	expect(confinedCommand("x", [], 9).args[0]).toBe("--nproc=9:9");
});
