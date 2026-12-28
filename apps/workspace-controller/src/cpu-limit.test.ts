/** The CPU limit N and the Incus keys that carry it (SPEC.md section 19.4, ADR 0032). */
import { expect, test } from "vitest";
import { cpuLimitKeys, instanceCpuLimit } from "./cpu-limit.js";

const PROFILE = { "user.portikus.cpu_limit": "2", "limits.cpu": "4" };

test("the instance's own key wins, then its own limits.cpu, then the profile's key", () => {
	const own = { "user.portikus.cpu_limit": "3", "limits.cpu": "6" };
	expect(instanceCpuLimit(own, { ...PROFILE, ...own }, 8)).toBe(3);
	// An own limits.cpu with no key is a count of N, over the profile's key.
	const legacy = { "limits.cpu": "4" };
	expect(instanceCpuLimit(legacy, { ...PROFILE, ...legacy }, 8)).toBe(4);
	expect(instanceCpuLimit({}, PROFILE, 8)).toBe(2);
});

test("a profile without the key gives its limits.cpu, and no setting the host's count", () => {
	expect(instanceCpuLimit({}, { "limits.cpu": "0-2" }, 8)).toBe(3);
	expect(instanceCpuLimit({}, {}, 8)).toBe(8);
});

test("a workspace sees twice its limit, at most the host's CPUs", () => {
	expect(cpuLimitKeys(2, 8)).toEqual({
		"user.portikus.cpu_limit": "2",
		"limits.cpu": "4",
		"limits.cpu.allowance": "200ms/100ms",
	});
	// The time stays at N even when the visible count is capped.
	expect(cpuLimitKeys(3, 4)).toEqual({
		"user.portikus.cpu_limit": "3",
		"limits.cpu": "4",
		"limits.cpu.allowance": "300ms/100ms",
	});
});
