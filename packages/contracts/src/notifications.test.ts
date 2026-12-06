import { expect, test } from "vitest";
import {
	NoNotificationFields,
	RecordNotificationRequest,
	UpdateNotificationRequest,
} from "./notifications.js";

// SPEC.md sections 8.5 and 24.1: a caller names only the fields it may set.
test("record accepts its three fields and refuses any other", () => {
	expect(
		RecordNotificationRequest.safeParse({ tone: "neutral", title: "Hi" }).success,
	).toBe(true);
	expect(
		RecordNotificationRequest.safeParse({ tone: "neutral", title: "Hi", kept: true })
			.success,
	).toBe(false);
});

test("update accepts only read: true", () => {
	expect(UpdateNotificationRequest.safeParse({ read: true }).success).toBe(true);
	expect(UpdateNotificationRequest.safeParse({ read: true, id: "x" }).success).toBe(
		false,
	);
	expect(UpdateNotificationRequest.safeParse({ read: false }).success).toBe(false);
});

test("the no-field body is empty and nothing more", () => {
	expect(NoNotificationFields.safeParse({}).success).toBe(true);
	expect(NoNotificationFields.safeParse({ all: true }).success).toBe(false);
	expect(
		NoNotificationFields.safeParse(JSON.parse('{"__proto__":{"a":1}}')).success,
	).toBe(false);
});
