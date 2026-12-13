import { afterEach, describe, expect, test, vi } from "vitest";
import { z } from "zod";
import { json, stubFetch } from "../test-utils.js";
import {
	ApiError,
	errorText,
	request,
	SessionEndedError,
	SOMETHING_WENT_WRONG,
	StepUpCancelledError,
	sendJson,
} from "./request.js";
import { setStepUpPrompt } from "./stepUpPrompt.js";

const schema = z.object({ ok: z.boolean() });

afterEach(() => {
	vi.unstubAllGlobals();
});

test("parses a 200 body through the schema and sends the session cookie", async () => {
	const fetchStub = stubFetch(() => json(200, { ok: true }));

	await expect(request(schema, "/workspaces/1/projects")).resolves.toEqual({
		ok: true,
	});
	expect(fetchStub).toHaveBeenCalledWith("/workspaces/1/projects", {
		credentials: "same-origin",
	});
});

test("passes init through and keeps same-origin credentials", async () => {
	const fetchStub = stubFetch(() => json(200, { ok: true }));

	await request(schema, "/x", { method: "POST", body: "{}" });

	expect(fetchStub).toHaveBeenCalledWith("/x", {
		credentials: "same-origin",
		method: "POST",
		body: "{}",
	});
});

test("a 204 is parsed as undefined, so only a schema that allows no content passes it", async () => {
	stubFetch(() => new Response(null, { status: 204 }));

	await expect(
		request(z.undefined(), "/x", { method: "DELETE" }),
	).resolves.toBeUndefined();
	await expect(request(schema.optional(), "/x")).resolves.toBeUndefined();
	await expect(request(schema, "/x", { method: "DELETE" })).rejects.toBeInstanceOf(
		z.ZodError,
	);
});

test("a 401 throws SessionEndedError", async () => {
	stubFetch(() => json(401, { code: "UNAUTHORIZED", message: "no session" }));

	await expect(request(schema, "/x")).rejects.toBeInstanceOf(SessionEndedError);
});

test("another error carries the status, code and message", async () => {
	stubFetch(() =>
		json(404, { code: "WORKSPACE_NOT_FOUND", message: "Workspace not found" }),
	);

	await expect(request(schema, "/x")).rejects.toMatchObject({
		name: "ApiError",
		status: 404,
		code: "WORKSPACE_NOT_FOUND",
		message: "Workspace not found",
	});
});

test("an error body that is not the API shape still throws ApiError", async () => {
	stubFetch(() => new Response("<html>gateway</html>", { status: 502 }));

	const error = await request(schema, "/x").catch((caught) => caught);
	expect(error).toBeInstanceOf(ApiError);
	expect(error.status).toBe(502);
	expect(error.code).toBeUndefined();
});

test("a 200 body that does not match the schema rejects", async () => {
	stubFetch(() => json(200, { ok: "yes" }));

	await expect(request(schema, "/x")).rejects.toThrow();
});

test("sendJson sends the body as JSON, by POST unless told otherwise", async () => {
	const fetchStub = stubFetch(() => json(200, { ok: true }));
	await expect(sendJson(schema, "/things", { a: 1 })).resolves.toEqual({ ok: true });
	expect(fetchStub).toHaveBeenCalledWith("/things", {
		credentials: "same-origin",
		method: "POST",
		headers: { "content-type": "application/json" },
		body: '{"a":1}',
	});

	const patchStub = stubFetch(() => json(200, { ok: true }));
	await sendJson(schema, "/things/1", { a: 2 }, "PATCH");
	expect(patchStub.mock.calls[0]?.[1]?.method).toBe("PATCH");
});

test("sendJson passes keepalive through only when asked", async () => {
	const fetchStub = stubFetch(() => json(200, { ok: true }));
	await sendJson(schema, "/things", { a: 1 }, "PUT", { keepalive: true });
	expect(fetchStub).toHaveBeenCalledWith("/things", {
		credentials: "same-origin",
		method: "PUT",
		headers: { "content-type": "application/json" },
		body: '{"a":1}',
		keepalive: true,
	});
});

test("errorText shows the API's sentence, or the fallback for anything else", () => {
	expect(errorText(new ApiError(409, "Name taken.", "CONFLICT"))).toBe("Name taken.");
	expect(errorText(new Error("boom"))).toBe(SOMETHING_WENT_WRONG);
	expect(SOMETHING_WENT_WRONG).toBe("Something went wrong. Please try again.");
});

test("errorText never shows a raw exception message, only the caller's fallback", () => {
	const fallback = "The checks could not be saved. Try again.";
	expect(errorText(new TypeError("Failed to fetch"), fallback)).toBe(fallback);
	expect(errorText("boom", fallback)).toBe(fallback);
	expect(errorText(new ApiError(403, "Not yours.", "FORBIDDEN"), fallback)).toBe(
		"Not yours.",
	);
});

describe("a refusal for want of a step-up proof (SPEC.md section 5.3)", () => {
	const refusal = (stepUp: unknown) =>
		json(403, { code: "STEP_UP_REQUIRED", message: "Confirm it's you first.", stepUp });

	afterEach(() => setStepUpPrompt(null));

	test("asks for the proof the refusal names, then sends the action once more", async () => {
		const prompt = vi.fn(async () => true);
		setStepUpPrompt(prompt);
		const fetchStub = vi
			.fn()
			.mockResolvedValueOnce(refusal({ kind: "window" }))
			.mockResolvedValueOnce(json(200, { ok: true }));
		vi.stubGlobal("fetch", fetchStub);

		await expect(
			sendJson(schema, "/admin/users/u1/promote", { reason: "x" }),
		).resolves.toEqual({ ok: true });
		expect(prompt).toHaveBeenCalledWith({ kind: "window" });
		expect(fetchStub).toHaveBeenCalledTimes(2);
		expect(fetchStub.mock.calls[1]?.[1]).toMatchObject({
			method: "POST",
			body: JSON.stringify({ reason: "x" }),
		});
	});

	test("a second refusal after the proof is not retried again", async () => {
		setStepUpPrompt(async () => true);
		const fetchStub = vi.fn(async () => refusal({ kind: "window" }));
		vi.stubGlobal("fetch", fetchStub);

		const error = await request(schema, "/x", { method: "POST" }).catch((e) => e);
		expect(error).toBeInstanceOf(ApiError);
		expect(error.code).toBe("STEP_UP_REQUIRED");
		expect(fetchStub).toHaveBeenCalledTimes(2);
	});

	test("Cancel sends nothing more and says nothing changed", async () => {
		setStepUpPrompt(async () => false);
		const fetchStub = stubFetch(() =>
			refusal({ kind: "every_time", purpose: "backup_key_export" }),
		);

		const error = await request(schema, "/x", { method: "POST" }).catch((e) => e);
		expect(error).toBeInstanceOf(StepUpCancelledError);
		expect(errorText(error)).toBe("Cancelled. Nothing was changed.");
		expect(fetchStub).toHaveBeenCalledTimes(1);
	});

	test("with nothing to ask, the refusal is thrown as it came, with its need", async () => {
		stubFetch(() => refusal({ kind: "every_time", purpose: "root_shell" }));

		const error = await request(schema, "/x").catch((e) => e);
		expect(error).toBeInstanceOf(ApiError);
		expect(error).not.toBeInstanceOf(StepUpCancelledError);
		expect(error.stepUp).toEqual({ kind: "every_time", purpose: "root_shell" });
	});

	test("other 403s never ask", async () => {
		const prompt = vi.fn(async () => true);
		setStepUpPrompt(prompt);
		stubFetch(() => json(403, { code: "FORBIDDEN", message: "No." }));

		await expect(request(schema, "/x")).rejects.toThrow("No.");
		expect(prompt).not.toHaveBeenCalled();
	});
});

describe("a request still carrying the cookie a step-up proof replaced (SPEC.md section 5.3)", () => {
	const ended = () => json(401, { code: "UNAUTHORIZED", message: "no session" });
	const proved = () => json(200, { ok: true });

	test("refused while the proof is out, it is sent once more after the proof answers", async () => {
		let answerProof: (response: Response) => void = () => {};
		const fetchStub = vi.fn(async (input: string) => {
			if (input === "/me/step-up") {
				return new Promise<Response>((resolve) => {
					answerProof = resolve;
				});
			}
			return fetchStub.mock.calls.filter(([url]) => url === "/poll").length === 1
				? ended()
				: json(200, { ok: true });
		});
		vi.stubGlobal("fetch", fetchStub);

		const proof = sendJson(schema, "/me/step-up", {}, "POST", { changesSession: true });
		const poll = request(schema, "/poll");
		await vi.waitFor(() => expect(fetchStub).toHaveBeenCalledTimes(2));
		// The poll's 401 is in; it waits for the proof's new cookie rather than ending the session.
		await new Promise((resolve) => setTimeout(resolve, 10));
		expect(fetchStub).toHaveBeenCalledTimes(2);

		answerProof(proved());
		await expect(proof).resolves.toEqual({ ok: true });
		await expect(poll).resolves.toEqual({ ok: true });
		expect(fetchStub.mock.calls.map(([url]) => url)).toEqual([
			"/me/step-up",
			"/poll",
			"/poll",
		]);
	});

	test("refused after a proof answered while it was out, it is sent once more", async () => {
		let answerPoll: (response: Response) => void = () => {};
		const fetchStub = vi
			.fn()
			.mockImplementationOnce(
				() =>
					new Promise<Response>((resolve) => {
						answerPoll = resolve;
					}),
			)
			.mockResolvedValueOnce(proved())
			.mockResolvedValueOnce(json(200, { ok: true }));
		vi.stubGlobal("fetch", fetchStub);

		const poll = request(schema, "/poll");
		await sendJson(schema, "/me/step-up", {}, "POST", { changesSession: true });
		answerPoll(ended());

		await expect(poll).resolves.toEqual({ ok: true });
		expect(fetchStub).toHaveBeenCalledTimes(3);
	});

	test("with no proof under way, a 401 ends the session at once", async () => {
		const fetchStub = stubFetch(() => ended());

		await expect(request(schema, "/poll")).rejects.toBeInstanceOf(SessionEndedError);
		expect(fetchStub).toHaveBeenCalledTimes(1);
	});

	test("a 401 a second time ends the session", async () => {
		const fetchStub = vi
			.fn()
			.mockImplementationOnce(async () => {
				await sendJson(schema, "/me/step-up", {}, "POST", { changesSession: true });
				return ended();
			})
			.mockResolvedValueOnce(proved())
			.mockResolvedValue(ended());
		vi.stubGlobal("fetch", fetchStub);

		await expect(request(schema, "/poll")).rejects.toBeInstanceOf(SessionEndedError);
		expect(fetchStub).toHaveBeenCalledTimes(3);
	});

	test("the proof's own 401 is not sent again", async () => {
		const fetchStub = stubFetch(() => ended());

		await expect(
			sendJson(schema, "/me/step-up", {}, "POST", { changesSession: true }),
		).rejects.toBeInstanceOf(SessionEndedError);
		expect(fetchStub).toHaveBeenCalledTimes(1);
		expect(fetchStub.mock.calls[0]?.[1]).not.toHaveProperty("changesSession");
	});
});
