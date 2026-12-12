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

// Web tests that use only data and functions, so they run in the Node
// environment: it starts faster than jsdom, and per-file isolation is kept.
// The list is explicit so a new web test still gets jsdom and React cleanup
// by default. A file missing from this list is only slower, never wrong;
// one listed here that starts needing the DOM fails loudly and must come off.
// STACK.md section 13.
const webLogic = [
	"apps/web/src/admin/address/text.test.ts",
	"apps/web/src/admin/ai/text.test.ts",
	"apps/web/src/admin/api-keys/queries.test.ts",
	"apps/web/src/admin/backups/{model,selection}.test.ts",
	"apps/web/src/admin/certificate/form.test.ts",
	"apps/web/src/admin/docker/text.test.ts",
	"apps/web/src/admin/graceText.test.ts",
	"apps/web/src/admin/health/charts/scales.test.ts",
	"apps/web/src/admin/incident/queries.test.ts",
	"apps/web/src/admin/logs/{sort,summary}.test.ts",
	"apps/web/src/admin/network/text.test.ts",
	"apps/web/src/admin/notifications/form.test.ts",
	"apps/web/src/admin/people.test.ts",
	"apps/web/src/admin/pricing/text.test.ts",
	"apps/web/src/admin/search/{adminIndex,match}.test.ts",
	"apps/web/src/admin/signin/ssoForm.test.ts",
	"apps/web/src/admin/tabs.test.ts",
	"apps/web/src/agents/agentDisplay.test.ts",
	"apps/web/src/chat/{ansi,chatStore,fileRefs,fold,questionAnswer,sentWhileWorking,shellCommand}.test.ts",
	"apps/web/src/checks/{checkFrames,exitLine,historyText}.test.ts",
	"apps/web/src/course/CourseHead.test.ts",
	"apps/web/src/course/live/queries.test.ts",
	"apps/web/src/course/memberFilter.test.ts",
	"apps/web/src/editor/{insertText,language}.test.ts",
	"apps/web/src/editor/schemes/{catppuccin,github,high-contrast,intellij,portikus,registry,solarized,theme,vscode}.test.ts",
	"apps/web/src/files/{errors,fileIcon,gitStatus,selection,sessionReview,treeKeys,viewable}.test.ts",
	"apps/web/src/monitor/{sort,tree,usage}.test.ts",
	"apps/web/src/projectRoot.test.ts",
	"apps/web/src/projects/{ProjectAgents,cloneUrl,renameChat}.test.ts",
	"apps/web/src/recovery/storage.test.ts",
	"apps/web/src/settings/{KeyUndo,apiKeyText,sections,timezones}.test.ts",
	"apps/web/src/shell/drawers.test.ts",
	"apps/web/src/terminal/{agentLabel,pendingInput,terminalDrop,terminalFrames}.test.ts",
	"apps/web/src/{text,typeScale}.test.ts",
	"apps/web/src/work/{csv,moveInto,tabItems}.test.ts",
];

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
						...webLogic,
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
					exclude: webLogic,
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
