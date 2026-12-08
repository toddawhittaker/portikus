import { describe, expect, test } from "vitest";
import { STAFF_ONLY_PATH } from "./auth.js";
import { IncidentSettings, IncidentSwitchRequest } from "./incident.js";
import { StepUpPurpose, StepUpRequest } from "./step-up.js";
import { ApiErrorCode } from "./workspace.js";

describe("incident contracts", () => {
	test("the settings answer holds the two switches", () => {
		expect(
			IncidentSettings.parse({ auditRetentionHold: false, staffOnly: true }),
		).toEqual({
			auditRetentionHold: false,
			staffOnly: true,
		});
		expect(IncidentSettings.safeParse({ staffOnly: true }).success).toBe(false);
	});

	test("a switch body is exactly on or off", () => {
		expect(IncidentSwitchRequest.parse({ on: true })).toEqual({ on: true });
		expect(IncidentSwitchRequest.safeParse({ on: "yes" }).success).toBe(false);
		expect(IncidentSwitchRequest.safeParse({}).success).toBe(false);
		expect(IncidentSwitchRequest.safeParse({ on: true, extra: 1 }).success).toBe(false);
	});

	test("the staff-only refusal has its own code and page", () => {
		expect(ApiErrorCode.parse("STAFF_ONLY")).toBe("STAFF_ONLY");
		expect(STAFF_ONLY_PATH).toBe("/staff-only");
	});

	test.each(["audit_export", "audit_hold", "end_sessions", "staff_only"])(
		"a step-up proof may name the %s purpose",
		(purpose) => {
			expect(StepUpPurpose.parse(purpose)).toBe(purpose);
			expect(StepUpRequest.parse({ purpose, code: "123456" }).purpose).toBe(purpose);
		},
	);
});
