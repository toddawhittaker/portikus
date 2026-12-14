import { randomBytes, randomUUID } from "node:crypto";
import { expect, type Page, test } from "@playwright/test";
import { holdAiSettings } from "./assistant-helpers";
import {
	expectNoViolations,
	expectReflowAt320,
	openAdmin,
	query,
	WEB_ORIGIN,
} from "./helpers";

/**
 * Coding agent keys on the AI tab (SPEC.md sections 10.6, 24.8 and 25.8):
 * upload a CSV of students' own provider keys, see each refused row and why,
 * list keys by their last four characters only, and revoke with a confirm.
 * Every key is built at run time; none is real.
 */

test.describe.configure({ mode: "serial" });

interface Person {
	id: string;
	email: string;
	name: string;
}

let student: Person;
let instructor: Person;

function anthropicKey(): string {
	return `sk-ant-test-${randomBytes(20).toString("hex")}`;
}

async function person(role: "student" | "instructor", name: string): Promise<Person> {
	const subject = `e2e-keys-${randomUUID()}`;
	const email = `${subject}@example.edu`;
	const display = `${name} ${subject.slice(9, 15)}`;
	const [row] = await query<{ id: string }>(
		`insert into users (oidc_issuer, oidc_subject, email, display_name, role)
		 values ('urn:portikus:dex', $1, $2, $3, $4) returning id`,
		[subject, email, display, role],
	);
	if (!row) throw new Error("could not create the person");
	return { id: row.id, email, name: display };
}

test.beforeEach(async ({ page }) => {
	student = await person("student", "Kim Keyholder");
	instructor = await person("instructor", "Ian Instructor");
	await page.emulateMedia({ colorScheme: "dark" });
	await openAdmin(page);
});

test.afterEach(async () => {
	await query("delete from users where id = any($1)", [[student.id, instructor.id]]);
});

async function openKeys(page: Page) {
	await page.goto("/admin/ai");
	const group = page.getByTestId("ai-agent-keys-group");
	await expect(group.getByRole("heading", { name: "Coding agent keys" })).toBeVisible({
		timeout: 15_000,
	});
	return group;
}

function csv(...rows: string[][]): Buffer {
	return Buffer.from(
		`${["login,key", ...rows.map((r) => r.join(","))].join("\r\n")}\r\n`,
		"utf8",
	);
}

async function chooseProvider(page: Page, label: string) {
	await page.getByRole("combobox", { name: "Provider" }).click();
	await page.getByRole("option", { name: label }).click();
}

/** A key stored through the API, as the page's upload does. */
async function seed(page: Page, key: string) {
	const res = await page.request.post("/admin/agent-keys/upload", {
		headers: { origin: WEB_ORIGIN },
		data: {
			provider: "anthropic",
			csv: `login,key\r\n${student.email},${key}\r\n`,
		},
	});
	expect(res.ok(), await res.text()).toBe(true);
}

test("an upload stores a student's key, refuses each bad row with its reason, and lists only the hint", async ({
	page,
}) => {
	const group = await openKeys(page);
	await expect(group.getByTestId("agent-keys-caps")).toContainText(
		"never the default workspace",
	);
	const key = anthropicKey();
	const refusedKey = anthropicKey();
	await chooseProvider(page, "Anthropic (Claude Code)");
	await group.getByTestId("agent-keys-file").setInputFiles({
		name: "keys.csv",
		mimeType: "text/csv",
		buffer: csv(
			[student.email, key],
			[instructor.email, refusedKey],
			[`nobody-${randomUUID()}@example.edu`, anthropicKey()],
		),
	});
	await group.getByTestId("agent-keys-upload").click();

	await expect(group.getByTestId("agent-keys-result")).toHaveText(
		"1 key stored, 2 rows refused.",
	);
	await expect(group.getByTestId("agent-keys-row-2")).toContainText("Stored");
	await expect(group.getByTestId("agent-keys-row-2")).toContainText(key.slice(-4));
	await expect(group.getByTestId("agent-keys-row-3")).toContainText(
		"Keys are only for student accounts.",
	);
	await expect(group.getByTestId("agent-keys-row-4")).toContainText(
		"No account has this login.",
	);

	const row = group.getByTestId(`agent-key-${student.id}-anthropic`);
	await expect(row).toContainText(student.name);
	await expect(row).toContainText(`…${key.slice(-4)}`);
	const [stored] = await query<{ key_sealed: string }>(
		"select key_sealed from agent_provider_keys where user_id = $1",
		[student.id],
	);
	expect(stored?.key_sealed).toBeTruthy();
	const html = await page.content();
	expect(html).not.toContain(key);
	expect(html).not.toContain(refusedKey);
	expect(html).not.toContain(stored?.key_sealed);
	await page.screenshot({
		path: "test-results/agent-keys-upload-dark.png",
		fullPage: true,
	});
});

test.describe("with the built-in AI's key set", () => {
	let release: (() => Promise<void>) | undefined;

	// Other specs hold the AI settings lock for a whole file, so it is waited
	// for here, outside the test's own budget, as those specs wait for it.
	test.beforeAll(async () => {
		test.setTimeout(600_000);
		release = await holdAiSettings();
	});

	test.afterAll(async () => {
		await release?.();
	});

	test("a key repeated in the file, held by another student, or the built-in AI's is refused with its reason", async ({
		page,
	}) => {
		const others = await Promise.all(
			["Ola Other", "Tia Third", "Fay Fourth", "Fin Fifth"].map((n) =>
				person("student", n),
			),
		);
		try {
			const builtIn = anthropicKey();
			const put = await page.request.put("/admin/ai", {
				headers: { origin: WEB_ORIGIN },
				data: {
					providerKind: "openai-compatible",
					baseUrl: "https://api.openai.com/v1",
					model: "fake-model-1",
					key: builtIn,
				},
			});
			expect(put.ok(), await put.text()).toBe(true);
			const held = anthropicKey();
			await seed(page, held);
			const repeated = anthropicKey();
			const [other, third, fourth, fifth] = others as [Person, Person, Person, Person];

			const group = await openKeys(page);
			await chooseProvider(page, "Anthropic (Claude Code)");
			await group.getByTestId("agent-keys-file").setInputFiles({
				name: "keys.csv",
				mimeType: "text/csv",
				buffer: csv(
					[other.email, held],
					[third.email, repeated],
					[fourth.email, repeated],
					[fifth.email, builtIn],
				),
			});
			await group.getByTestId("agent-keys-upload").click();

			await expect(group.getByTestId("agent-keys-result")).toHaveText(
				"1 key stored, 3 rows refused.",
			);
			await expect(group.getByTestId("agent-keys-row-2")).toContainText(
				"Another student already holds this key; each student needs a key of their own.",
			);
			await expect(group.getByTestId("agent-keys-row-3")).toContainText("Stored");
			await expect(group.getByTestId("agent-keys-row-4")).toContainText(
				"The same key is on row 3; each student needs a key of their own.",
			);
			await expect(group.getByTestId("agent-keys-row-5")).toContainText(
				"This is the built-in AI's key; each student needs a key of their own.",
			);
			const html = await page.content();
			for (const key of [held, repeated, builtIn]) expect(html).not.toContain(key);
			await expectNoViolations(page);
			await page.screenshot({
				path: "test-results/agent-keys-reuse-dark.png",
				fullPage: true,
			});
			await page.emulateMedia({ colorScheme: "light" });
			await expectNoViolations(page);
		} finally {
			await query("delete from users where id = any($1)", [others.map((o) => o.id)]);
		}
	});
});

test("a file with a bad header is refused whole, and nothing chosen names each field", async ({
	page,
}) => {
	const group = await openKeys(page);
	await group.getByTestId("agent-keys-upload").click();
	await expect(group.getByText("Choose a provider.")).toBeVisible();
	await expect(group.getByText("Choose a CSV file.")).toBeVisible();
	// Focus goes to the first field that failed, so its message is read with it.
	const provider = page.getByRole("combobox", { name: "Provider" });
	await expect(provider).toBeFocused();
	await expect(provider).toHaveAccessibleDescription(/Choose a provider\./);
	await chooseProvider(page, "OpenAI (Codex)");
	await expect(provider).toBeFocused();
	await group.getByTestId("agent-keys-upload").click();
	await expect(group.getByTestId("agent-keys-file")).toBeFocused();
	await expect(group.getByTestId("agent-keys-file")).toHaveAccessibleDescription(
		/Choose a CSV file\./,
	);
	await group.getByTestId("agent-keys-file").setInputFiles({
		name: "keys.csv",
		mimeType: "text/csv",
		buffer: Buffer.from("email,key\r\na@example.edu,b\r\n"),
	});
	await group.getByTestId("agent-keys-upload").click();
	const problem = group.getByTestId("agent-keys-problem");
	await expect(problem).toContainText("The header must be login,key");
	await expect(problem).toHaveAttribute("role", "alert");
});

test("a second upload clears the first one's rows before it answers", async ({
	page,
}) => {
	const group = await openKeys(page);
	await chooseProvider(page, "Anthropic (Claude Code)");
	const file = group.getByTestId("agent-keys-file");
	await file.setInputFiles({
		name: "keys.csv",
		mimeType: "text/csv",
		buffer: csv([student.email, anthropicKey()]),
	});
	await group.getByTestId("agent-keys-upload").click();
	await expect(group.getByTestId("agent-keys-row-2")).toBeVisible();
	await file.setInputFiles({
		name: "keys.csv",
		mimeType: "text/csv",
		buffer: Buffer.from("email,key\r\na@example.edu,b\r\n"),
	});
	await group.getByTestId("agent-keys-upload").click();
	await expect(group.getByTestId("agent-keys-problem")).toBeVisible();
	await expect(group.getByTestId("agent-keys-row-2")).toBeHidden();
	await expect(group.getByTestId("agent-keys-result")).toBeHidden();
});

test("a double click on Upload sends the file once", async ({ page }) => {
	const group = await openKeys(page);
	await chooseProvider(page, "Anthropic (Claude Code)");
	await group.getByTestId("agent-keys-file").setInputFiles({
		name: "keys.csv",
		mimeType: "text/csv",
		buffer: csv([student.email, anthropicKey()]),
	});
	let sent = 0;
	page.on("request", (request) => {
		if (
			request.method() === "POST" &&
			request.url().endsWith("/admin/agent-keys/upload")
		) {
			sent += 1;
		}
	});
	await group.getByTestId("agent-keys-upload").dblclick();

	await expect(group.getByTestId("agent-keys-result")).toHaveText(
		"1 key stored, 0 rows refused.",
	);
	expect(sent).toBe(1);
});

test("Cancel is held off, with its reason, while a revoke is in flight", async ({
	page,
}) => {
	await seed(page, anthropicKey());
	const group = await openKeys(page);
	let release: () => void = () => {};
	const held = new Promise<void>((resolve) => {
		release = resolve;
	});
	await page.route("**/admin/agent-keys/*/*", async (route) => {
		if (route.request().method() !== "DELETE") return route.fallback();
		await held;
		return route.fallback();
	});
	const row = group.getByTestId(`agent-key-${student.id}-anthropic`);
	await row.getByRole("button", { name: /Revoke/ }).click();
	const dialog = page.getByTestId("dialog-revoke-agent-key");
	await dialog.getByRole("button", { name: "Revoke key" }).click();
	const cancel = dialog.getByRole("button", { name: "Cancel" });
	await expect(cancel).toHaveAttribute("aria-disabled", "true");
	await expect(dialog.getByTestId("dialog-cancel-disabled-reason")).toHaveText(
		"Working…",
	);
	// aria-disabled, so Playwright would wait for it; the click is the point.
	await cancel.click({ force: true });
	await page.keyboard.press("Escape");
	await expect(dialog).toBeVisible();
	release();
	await expect(row).toBeHidden();
	await expect(dialog).toBeHidden();
});

test("Revoke asks first; Cancel keeps the key and Revoke key deletes it", async ({
	page,
}) => {
	const key = anthropicKey();
	await seed(page, key);
	const group = await openKeys(page);
	const row = group.getByTestId(`agent-key-${student.id}-anthropic`);
	await row.getByRole("button", { name: /Revoke/ }).click();
	const dialog = page.getByTestId("dialog-revoke-agent-key");
	await expect(dialog).toContainText(
		"A coding agent already running keeps it until you revoke it at the provider.",
	);
	await dialog.getByRole("button", { name: "Cancel" }).click();
	await expect(dialog).toBeHidden();
	await expect(row).toBeVisible();

	await row.getByRole("button", { name: /Revoke/ }).click();
	await page
		.getByTestId("dialog-revoke-agent-key")
		.getByRole("button", { name: "Revoke key" })
		.click();
	await expect(row).toBeHidden();
	const left = await query("select 1 from agent_provider_keys where user_id = $1", [
		student.id,
	]);
	expect(left).toEqual([]);
	const [audit] = await query<{ metadata: { keyHint: string } }>(
		"select metadata from audit_events where action = 'agent_key.revoked' and target = $1",
		[`user:${student.id}`],
	);
	expect(audit?.metadata.keyHint).toBe(key.slice(-4));
});

test("the keyboard alone uploads and revokes", async ({ page }) => {
	const group = await openKeys(page);
	const provider = page.getByRole("combobox", { name: "Provider" });
	await provider.focus();
	await page.keyboard.press("Enter");
	await page.getByRole("option", { name: "Anthropic (Claude Code)" }).focus();
	await page.keyboard.press("Enter");
	await expect(provider).toContainText("Anthropic (Claude Code)");
	await expect(provider).toBeFocused();
	await page.keyboard.press("Tab");
	await expect(group.getByTestId("agent-keys-file")).toBeFocused();
	// A file chooser cannot be driven by keys; the file is set, the rest is keys.
	await group.getByTestId("agent-keys-file").setInputFiles({
		name: "keys.csv",
		mimeType: "text/csv",
		buffer: csv([student.email, anthropicKey()]),
	});
	await page.keyboard.press("Tab");
	await expect(group.getByTestId("agent-keys-upload")).toBeFocused();
	await page.keyboard.press("Enter");
	await expect(group.getByTestId("agent-keys-result")).toHaveText(
		"1 key stored, 0 rows refused.",
	);

	const revoke = group
		.getByTestId(`agent-key-${student.id}-anthropic`)
		.getByRole("button", { name: /Revoke/ });
	await revoke.focus();
	await page.keyboard.press("Enter");
	const dialog = page.getByTestId("dialog-revoke-agent-key");
	await expect(dialog).toBeVisible();
	await page.keyboard.press("Escape");
	await expect(dialog).toBeHidden();
	await expect(revoke).toBeFocused();
	await page.keyboard.press("Enter");
	const confirm = dialog.getByRole("button", { name: "Revoke key" });
	await confirm.focus();
	await page.keyboard.press("Enter");
	await expect(group.getByTestId(`agent-key-${student.id}-anthropic`)).toBeHidden();
	// The row and its button are gone, so focus lands on the heading, not the page body.
	await expect(group.getByRole("heading", { name: "Stored keys" })).toBeFocused();
});

test("after a revoke focus moves to the next row's Revoke button, then to the heading", async ({
	page,
}) => {
	const otherEmail = `${randomUUID()}@example.edu`;
	const [other] = await query<{ id: string }>(
		`insert into users (oidc_issuer, oidc_subject, email, display_name, role)
		 values ('urn:portikus:dex', $1, $2, 'Olive Other', 'student') returning id`,
		[`e2e-keys-${randomUUID()}`, otherEmail],
	);
	try {
		await seed(page, anthropicKey());
		const res = await page.request.post("/admin/agent-keys/upload", {
			headers: { origin: WEB_ORIGIN },
			data: {
				provider: "anthropic",
				csv: `login,key\r\n${otherEmail},${anthropicKey()}\r\n`,
			},
		});
		expect(res.ok(), await res.text()).toBe(true);
		const group = await openKeys(page);
		const buttons = group
			.getByTestId("agent-keys-list")
			.getByTestId("agent-key-revoke");
		await expect(buttons).toHaveCount(2);
		await buttons.first().focus();
		await page.keyboard.press("Enter");
		const dialog = page.getByTestId("dialog-revoke-agent-key");
		await dialog.getByRole("button", { name: "Revoke key" }).focus();
		await page.keyboard.press("Enter");
		await expect(dialog).toBeHidden();
		await expect(buttons).toHaveCount(1);
		await expect(buttons.first()).toBeFocused();
		await page.keyboard.press("Enter");
		await dialog.getByRole("button", { name: "Revoke key" }).focus();
		await page.keyboard.press("Enter");
		await expect(group.getByTestId("agent-keys-empty")).toBeVisible();
		await expect(group.getByRole("heading", { name: "Stored keys" })).toBeFocused();
	} finally {
		await query("delete from users where id = $1", [other?.id]);
	}
});

for (const colorScheme of ["dark", "light"] as const) {
	test(`the group with a result and a stored key has no violations and reflows at 320px (${colorScheme})`, async ({
		page,
	}) => {
		await page.emulateMedia({ colorScheme });
		await seed(page, anthropicKey());
		const group = await openKeys(page);
		await chooseProvider(page, "Anthropic (Claude Code)");
		await group.getByTestId("agent-keys-file").setInputFiles({
			name: "keys.csv",
			mimeType: "text/csv",
			buffer: csv([instructor.email, anthropicKey()]),
		});
		await group.getByTestId("agent-keys-upload").click();
		await expect(group.getByTestId("agent-keys-result")).toBeVisible();
		await expect(group.getByTestId(`agent-key-${student.id}-anthropic`)).toBeVisible();
		await expectNoViolations(page, '[data-testid="ai-agent-keys-group"]');
		await page.screenshot({
			path: `test-results/agent-keys-${colorScheme}.png`,
			fullPage: true,
		});
		await expectReflowAt320(page);
		await row320(page);
	});
}

/** At 320px the revoke button stays reachable and the dialog fits. */
async function row320(page: Page) {
	const revoke = page
		.getByTestId(`agent-key-${student.id}-anthropic`)
		.getByRole("button", { name: /Revoke/ });
	await revoke.scrollIntoViewIfNeeded();
	await revoke.click();
	const dialog = page.getByTestId("dialog-revoke-agent-key");
	await expect(dialog).toBeVisible();
	const box = await dialog.boundingBox();
	expect(box?.width ?? 999).toBeLessThanOrEqual(320);
	await expectNoViolations(page, '[data-testid="dialog-revoke-agent-key"]');
	await dialog.getByRole("button", { name: "Cancel" }).click();
}
