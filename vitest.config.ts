import react from "@vitejs/plugin-react";
import { configDefaults, defineConfig } from "vitest/config";

const workspaceAliases = [
	"agent-client",
	"auth",
	"config",
	"contracts",
	"db",
	"events",
	"observability",
	"ui",
].map((name) => ({
	find: `@portikus/${name}`,
	replacement: new URL(`./packages/${name}/src/index.ts`, import.meta.url).pathname,
}));

// Sub-path aliases must come before their parent package alias so that
// Vite's prefix-based matching resolves them first.
workspaceAliases.unshift(
	{
		// The API's full-chain terminal test starts the real workspace agent
		// in-process: apps/api/src/routes/terminal-real-agent.test.ts.
		find: "@portikus/workspace-agent",
		replacement: new URL("./apps/workspace-agent/src/server.ts", import.meta.url)
			.pathname,
	},
	{
		find: "@portikus/auth/testing",
		replacement: new URL("./packages/auth/src/testing/index.ts", import.meta.url)
			.pathname,
	},
	{
		find: "@portikus/observability/testing",
		replacement: new URL("./packages/observability/src/testing.ts", import.meta.url)
			.pathname,
	},
	{
		find: "@portikus/db/testing",
		replacement: new URL("./packages/db/src/testing.ts", import.meta.url).pathname,
	},
);

// These files reuse one seeded database, session and workspace set for every
// case (apps/api/src/testing/matrix-fixture.ts). They run in random order on
// every run, so a case that depends on an earlier one fails somewhere soon.
const shuffledFiles = [
	"apps/api/src/security/authz-matrix.test.ts",
	"apps/api/src/security/catalog-parity.test.ts",
	"apps/api/src/assistant/authorization.test.ts",
];

export default defineConfig({
	// Tests import workspace packages from source so `pnpm test` works on a
	// clean checkout, before anything has been built.
	resolve: { alias: workspaceAliases },
	test: {
		// Coverage sits here and not on each project: with `projects`, Vitest
		// only reads the root coverage options.
		coverage: {
			provider: "v8",
			reporter: ["text-summary", "lcov"],
			reportsDirectory: "coverage",
			include: ["apps/*/src/**", "packages/*/src/**"],
			exclude: [
				"**/*.test.*",
				"**/*.d.ts",
				// Test doubles and fixtures. Recorded fixtures are data, not
				// code; coverage would otherwise try to parse them.
				"**/test-fixtures/**",
				"**/*.jsonl",
				"**/*.md",
				"apps/api/src/testing/**",
				"apps/api/src/ai/fake-model.ts",
				"apps/web/src/test-utils.tsx",
				"apps/worker/src/fake-controller.ts",
				"apps/workspace-controller/src/fake-provider.ts",
				"packages/auth/src/testing/**",
				"packages/db/src/testing.ts",
				"packages/observability/src/testing.ts",
				"packages/ui/src/test-setup.ts",
				// One-shot scripts and process entrypoints, covered by the
				// smoke test and the Playwright suite instead.
				"packages/db/src/migrations/**",
				"packages/db/src/migrate.ts",
				"apps/web/src/main.tsx",
				"apps/api/src/index.ts",
				"apps/worker/src/index.ts",
				"apps/workspace-agent/src/index.ts",
				"apps/workspace-controller/src/index.ts",
				"packages/auth/src/testing/mock-oidc-main.ts",
				// Monaco worker and theme glue; only the browser exercises it.
				"apps/web/src/editor/monaco.ts",
			],
			// A CI shard covers only part of the code; the merge job checks the floors.
			thresholds: process.env.COVERAGE_SHARD
				? undefined
				: {
						lines: 80,
						branches: 70,
						"apps/api/src/**": { lines: 85 },
						"apps/workspace-agent/src/**": { lines: 85 },
					},
		},
		projects: [
			{
				extends: true,
				test: {
					name: "node",
					environment: "node",
					include: [
						"packages/*/src/**/*.test.ts",
						"apps/api/src/**/*.test.ts",
						"apps/worker/src/**/*.test.ts",
						"apps/workspace-agent/src/**/*.test.ts",
						"apps/workspace-controller/src/**/*.test.ts",
						"scripts/**/*.test.ts",
					],
					exclude: [...configDefaults.exclude, ...shuffledFiles],
				},
			},
			{
				extends: true,
				test: {
					name: "node-shuffled",
					environment: "node",
					include: shuffledFiles,
					sequence: { shuffle: { tests: true } },
				},
			},
			{
				extends: true,
				plugins: [react()],
				test: {
					name: "web",
					environment: "jsdom",
					setupFiles: ["./packages/ui/src/test-setup.ts"],
					include: ["apps/web/src/**/*.test.ts", "apps/web/src/**/*.test.tsx"],
				},
			},
			{
				extends: true,
				plugins: [react()],
				test: {
					name: "ui",
					environment: "jsdom",
					setupFiles: ["./packages/ui/src/test-setup.ts"],
					include: ["packages/ui/src/**/*.test.tsx"],
				},
			},
		],
	},
});
