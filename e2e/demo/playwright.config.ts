import { defineConfig, devices } from "@playwright/test";
import { take } from "./take";

// The site's names are not in DNS here: point the browser at the VM itself.
// The terminal text is read from xterm's DOM rows, which WebGL would replace.
const vm = take.vm.split("@").pop();
const args = [
	`--host-resolver-rules=MAP ${take.site} ${vm}, MAP *.${take.site} ${vm}`,
	"--disable-3d-apis",
];

/**
 * The student walk-through video (`make demo`, `make demo-check`), recorded
 * against the rehearsal VM that e2e/demo/setup-take.sh prepares. The file is
 * named `*.take.ts`, so the main runs and CI never pick it up.
 */
export default defineConfig({
	testDir: import.meta.dirname,
	testMatch: /\.take\.ts$/,
	forbidOnly: true,
	retries: 0,
	workers: 1,
	reporter: "list",
	outputDir: "../../.cache/demo/test-results",
	projects: [
		{ name: "demo", use: { ...devices["Desktop Chrome"], launchOptions: { args } } },
	],
});
