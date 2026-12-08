import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { NOTIFY_FILE_OFF } from "@portikus/contracts";
import { afterAll, beforeAll, expect, test } from "vitest";
import type { MailTransportFactory } from "./alerts.js";
import { sendSiteMail } from "./site-mail.js";

/** Email to one person goes through the notification settings' SMTP server (ADR 0052). */

let dir: string;
const message = { subject: "Hello", text: "Body" };
const smtp = {
	host: "smtp.example.edu",
	port: 587,
	username: "",
	password: "",
	from: "Portikus <portikus@example.edu>",
};

beforeAll(async () => {
	dir = await mkdtemp(join(tmpdir(), "site-mail-"));
});
afterAll(async () => {
	await rm(dir, { recursive: true, force: true });
});

function transport(fail: boolean) {
	const sent: unknown[] = [];
	const factory = (() => ({
		sendMail: async (m: unknown) => {
			if (fail) throw new Error("refused");
			sent.push(m);
			return {};
		},
		close: () => {},
	})) as unknown as MailTransportFactory;
	return { factory, sent };
}

test("answers no-smtp, failed or ok, and sends from the configured address", async () => {
	const notifyFile = join(dir, "notify.json");
	await writeFile(notifyFile, JSON.stringify(NOTIFY_FILE_OFF));
	expect(await sendSiteMail({ notifyFile }, "a@example.edu", message)).toEqual({
		ok: false,
		reason: "no-smtp",
	});

	await writeFile(notifyFile, JSON.stringify({ ...NOTIFY_FILE_OFF, smtp }));
	const failing = transport(true);
	expect(
		await sendSiteMail(
			{ notifyFile, transportFactory: failing.factory },
			"a@example.edu",
			message,
		),
	).toEqual({ ok: false, reason: "failed" });

	const working = transport(false);
	expect(
		await sendSiteMail(
			{ notifyFile, transportFactory: working.factory },
			"a@example.edu",
			message,
		),
	).toEqual({ ok: true });
	expect(working.sent).toEqual([
		{ from: smtp.from, to: "a@example.edu", subject: "Hello", text: "Body" },
	]);
});

test("a capture file takes the message instead of SMTP", async () => {
	const captureFile = join(dir, "mail.jsonl");
	expect(
		await sendSiteMail(
			{ notifyFile: join(dir, "missing.json"), captureFile },
			"b@example.edu",
			message,
		),
	).toEqual({ ok: true });
	expect(await readFile(captureFile, "utf8")).toContain("b@example.edu");
});
