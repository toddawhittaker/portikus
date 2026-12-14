import { DEX_ACCOUNT_ISSUER } from "@portikus/contracts";
import { render } from "@testing-library/react";
import { expect, test } from "vitest";
import {
	imageText,
	isCourseAccount,
	issuerText,
	Markers,
	markerLabels,
	roleText,
	shortIssuer,
	sourceText,
} from "./markers.js";

const NONE = {
	disabled: false,
	archived: false,
	duplicateEmail: false,
	stale: false,
	notSignedInYet: false,
	linked: false,
};

test("marker labels come in a fixed order and only when set", () => {
	expect(markerLabels(undefined)).toEqual([]);
	expect(markerLabels(NONE)).toEqual([]);
	expect(
		markerLabels({
			disabled: true,
			archived: true,
			duplicateEmail: true,
			stale: true,
			notSignedInYet: false,
			linked: true,
		}),
	).toEqual(["Disabled", "Archived", "Linked", "Duplicate email", "Stale"]);
	expect(markerLabels({ ...NONE, linked: true })).toEqual(["Linked"]);
	expect(markerLabels({ ...NONE, stale: true })).toEqual(["Stale"]);
});

test("a throttled or memory-flagged workspace adds its tags after the account's", () => {
	const throttle = {
		at: "2026-09-25T12:00:00.000Z",
		thresholdPercent: 80,
		windowMinutes: 30,
		sharePercent: 25,
		averagePercent: 97,
		allowance: "100ms/100ms",
	};
	const flag = {
		at: "2026-09-25T12:00:00.000Z",
		averagePercent: 93,
		thresholdPercent: 90,
		windowMinutes: 30,
	};
	expect(markerLabels(NONE, { cpuThrottle: throttle, memoryFlag: null })).toEqual([
		"Throttled",
	]);
	expect(
		markerLabels({ ...NONE, stale: true }, { cpuThrottle: throttle, memoryFlag: flag }),
	).toEqual(["Stale", "Throttled", "High memory"]);
	expect(markerLabels(NONE, { cpuThrottle: null, memoryFlag: null })).toEqual([]);
	// A held throttle shows Held beside Throttled (SPEC.md §19.4).
	expect(
		markerLabels(NONE, {
			cpuThrottle: { ...throttle, held: { count: 3, hours: 24 } },
			memoryFlag: null,
		}),
	).toEqual(["Throttled", "Held"]);
	expect(markerLabels(NONE, null)).toEqual([]);
});

test("a network throttle adds Throttled (network), after CPU's and before High memory", () => {
	const network = {
		at: "2026-09-25T12:00:00.000Z",
		windowMinutes: 15,
		up: { averageMbit: 7, thresholdMbit: 5, rateMbit: 2 },
		down: null,
	};
	const flag = {
		at: "2026-09-25T12:00:00.000Z",
		averagePercent: 93,
		thresholdPercent: 90,
		windowMinutes: 30,
	};
	expect(
		markerLabels(NONE, {
			cpuThrottle: null,
			memoryFlag: null,
			networkThrottle: network,
		}),
	).toEqual(["Throttled (network)"]);
	expect(
		markerLabels(
			{ ...NONE, stale: true },
			{ cpuThrottle: null, memoryFlag: flag, networkThrottle: network },
		),
	).toEqual(["Stale", "Throttled (network)", "High memory"]);
	expect(
		markerLabels(NONE, { cpuThrottle: null, memoryFlag: null, networkThrottle: null }),
	).toEqual([]);
});

test("the image reads as current, older, or just its label", () => {
	expect(imageText({ label: "2026.09.9", fingerprint: "abc", current: true })).toBe(
		"2026.09.9 · current",
	);
	expect(imageText({ label: "abcdef012345", fingerprint: "abc", current: false })).toBe(
		"abcdef012345 · older",
	);
	expect(imageText({ label: "2026.09.9", fingerprint: "abc", current: null })).toBe(
		"2026.09.9",
	);
	expect(imageText({ label: null, fingerprint: null, current: null })).toBe("Unknown");
});

test("an issuer is shortened to its host", () => {
	expect(shortIssuer("https://login.example.edu/realms/students")).toBe(
		"login.example.edu",
	);
	expect(shortIssuer(null)).toBe("—");
	expect(shortIssuer("not a url at all, and rather long")).toBe(
		"not a url at all, and ra…",
	);
});

test("the issuer names Portikus sign-in for a Dex account, and shows any other as it is", () => {
	expect(issuerText(DEX_ACCOUNT_ISSUER)).toBe("Portikus sign-in");
	expect(issuerText("lti:https://canvas.example.edu")).toBe(
		"lti:https://canvas.example.edu",
	);
	expect(issuerText(null)).toBe("—");
});

test("the source is SSO, or Course with the platform host for a course account", () => {
	expect(sourceText("https://login.example.edu")).toBe("SSO");
	expect(sourceText(null)).toBe("SSO");
	expect(sourceText("lti:https://canvas.example.edu")).toBe(
		"Course: canvas.example.edu",
	);
	expect(isCourseAccount("lti:https://canvas.example.edu")).toBe(true);
	expect(isCourseAccount("https://login.example.edu")).toBe(false);
});

test("role labels say where an administrator's role came from", () => {
	expect(roleText({ role: "administrator", grantedRole: null })).toBe(
		"Administrator (from SSO)",
	);
	expect(roleText({ role: "administrator", grantedRole: "administrator" })).toBe(
		"Administrator (granted)",
	);
	expect(roleText({ role: "instructor", grantedRole: null })).toBe("Instructor");
	expect(roleText({ role: "student", grantedRole: null })).toBe("Student");
});

test("the tags wrap as a group, with no outer margin, and Disabled is neutral", () => {
	const { container } = render(
		<Markers
			markers={{ ...NONE, disabled: true, stale: true }}
			workspace={{
				cpuThrottle: null,
				memoryFlag: {
					at: "2026-09-22T00:00:00.000Z",
					averagePercent: 91,
					thresholdPercent: 90,
					windowMinutes: 10,
				},
			}}
		/>,
	);
	const group = container.firstElementChild as HTMLElement;
	// The parent spaces the group; it wraps rather than squeezing a tag onto two lines.
	expect(group.className).toBe("flex flex-wrap gap-1");
	expect(
		[...group.children].map((tag) => [tag.textContent, tag.getAttribute("data-tone")]),
	).toEqual([
		["Disabled", "neutral"],
		["Stale", "warning"],
		["High memory", "warning"],
	]);
});

test("an account with no tags renders nothing", () => {
	const { container } = render(<Markers markers={NONE} workspace={null} />);
	expect(container.innerHTML).toBe("");
});

test("an account that has not signed in yet shows a neutral note, not Stale", () => {
	const { container } = render(<Markers markers={{ ...NONE, notSignedInYet: true }} />);
	const group = container.firstElementChild as HTMLElement;
	expect(
		[...group.children].map((tag) => [tag.textContent, tag.getAttribute("data-tone")]),
	).toEqual([["Not signed in yet", "neutral"]]);
});
