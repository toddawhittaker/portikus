import type { PlatformSettings } from "@portikus/contracts";

/** The network guard and site limit settings at their migration defaults, for test fixtures. */
export const LIMIT_SETTINGS = {
	networkGuardEnabled: true,
	networkGuardWindowMinutes: 15,
	networkGuardUpThresholdMbit: 5,
	networkGuardDownThresholdMbit: 100,
	networkThrottleUpMbit: 2,
	networkThrottleDownMbit: 10,
	networkGuardLiftMinutes: 15,
	workspaceCpu: 2,
	workspaceMemoryMiB: 4096,
	workspaceProcesses: 2000,
	workspaceNetworkUpMbit: 10,
	workspaceNetworkDownMbit: 200,
	workspaceHomeGiB: 25,
	workspaceDockerGiB: 20,
} satisfies Partial<PlatformSettings>;
