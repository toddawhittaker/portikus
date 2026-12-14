import { expect, test } from "vitest";
import { hostLimitRefused, hostUnknownRefused } from "./hostRefusal.js";
import { limitsRefusalField } from "./settings/numberSettings.js";

test("the host's size refusals name the limit they are about", () => {
	expect(hostLimitRefused("This host has only 4 CPUs.")).toBe("cpu");
	expect(hostLimitRefused("This host has only 1 CPU.")).toBe("cpu");
	expect(hostLimitRefused("This host has only 8192 MiB of memory.")).toBe("memoryMiB");
	expect(hostLimitRefused("The upload throttle rate must be below x.")).toBeNull();
});

test("the unknown-host refusal is told apart from the size ones", () => {
	const message =
		"The host has not reported its CPUs and memory yet, so this limit cannot be checked. Try again in a minute.";
	expect(hostUnknownRefused(message)).toBe(true);
	expect(hostUnknownRefused("This host has only 4 CPUs.")).toBe(false);
	expect(hostLimitRefused(message)).toBeNull();
});

test("on the Settings tab a refusal marks its box; an unknown host marks the first changed of the two", () => {
	expect(limitsRefusalField("This host has only 4 CPUs.", [])).toBe("workspaceCpu");
	expect(limitsRefusalField("This host has only 8192 MiB of memory.", [])).toBe(
		"workspaceMemoryMiB",
	);
	const unknown = "The host has not reported its CPUs and memory yet.";
	expect(limitsRefusalField(unknown, ["workspaceProcesses", "workspaceCpu"])).toBe(
		"workspaceCpu",
	);
	expect(limitsRefusalField(unknown, ["workspaceMemoryMiB"])).toBe(
		"workspaceMemoryMiB",
	);
	expect(limitsRefusalField(unknown, ["workspaceCpu", "workspaceMemoryMiB"])).toBe(
		"workspaceCpu",
	);
	expect(limitsRefusalField(unknown, ["workspaceProcesses"])).toBeNull();
	expect(limitsRefusalField("Something else.", ["workspaceCpu"])).toBeNull();
});
