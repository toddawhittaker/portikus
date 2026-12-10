import { expect, test } from "@playwright/test";
import {
	FIRST_CHARACTER,
	holdCodeHelpSwitch,
	openProjectFiles,
	watchLanguageServers,
} from "./code-help-helpers";
import { createStudent } from "./helpers";

/**
 * A package installed after its import was opened (SPEC.md §13.6). The
 * end-to-end agent runs scripted language servers and an in-memory terminal,
 * so nothing here installs a package. The agent's half, that a real server
 * hears of the new package, is pinned by the agent's real-server tests; this
 * pins the browser's half: when the server asks for fresh diagnostics, the
 * stale error leaves the Problems tab without a reload.
 */
test.describe("code help after a dependency install", () => {
	holdCodeHelpSwitch(test);

	const MAIN = "src/main.ts";
	const MISSING =
		"Cannot find module 'late-pkg' or its corresponding type declarations.";

	test("the missing-module error clears when the server asks for a new pull", async ({
		page,
		context,
	}) => {
		let installed = false;
		const wire = await watchLanguageServers(page, ({ method }) => {
			if (method !== "textDocument/diagnostic") return undefined;
			const items = installed
				? []
				: [{ range: FIRST_CHARACTER, severity: 1, source: "ts", message: MISSING }];
			return { kind: "full", items };
		});
		const student = await createStudent(context);
		await openProjectFiles(page, student, "Late install", {
			[MAIN]: 'import { hi } from "late-pkg";\nhi();\n',
		});

		await expect(page.getByTestId("right-pane-count-problems")).toHaveText("1", {
			timeout: 30_000,
		});
		await page.getByTestId("right-pane-tab-problems").click();
		await expect(page.getByTestId(`problem-${MAIN}:1`)).toHaveText(
			`Error Line 1 ${MISSING}`,
		);
		// The server sends a refresh only to a client that says it can take one.
		const [initialize] = wire.sentWith("initialize", "typescript");
		expect(
			initialize?.message.params.capabilities.workspace.diagnostics.refreshSupport,
		).toBe(true);

		await page.evaluate(() => {
			(window as unknown as { sameDocument: boolean }).sameDocument = true;
		});
		installed = true;
		wire.push("typescript", {
			id: "refresh-1",
			method: "workspace/diagnostic/refresh",
		});

		await expect(page.getByTestId(`problem-${MAIN}:1`)).toHaveCount(0);
		await expect(page.getByTestId("problems-empty")).toBeVisible();
		await expect(page.getByTestId("right-pane-count-problems")).toHaveCount(0);
		expect(
			wire.sent.some(
				(item) => item.message.id === "refresh-1" && item.message.result === null,
			),
		).toBe(true);
		expect(
			await page.evaluate(
				() => (window as unknown as { sameDocument?: boolean }).sameDocument,
			),
		).toBe(true);
	});
});
