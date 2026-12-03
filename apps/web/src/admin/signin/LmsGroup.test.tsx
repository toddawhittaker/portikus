import { fireEvent, screen } from "@testing-library/react";
import { afterEach, expect, test, vi } from "vitest";
import { json, renderWithQuery, stubFetch } from "../../test-utils.js";
import { LmsGroup } from "./LmsGroup.js";

afterEach(() => vi.unstubAllGlobals());

const PAGE = {
	toolUrls: {
		loginUrl: "https://portikus.example.edu/lti/login",
		launchUrl: "https://portikus.example.edu/lti/launch",
		keysetUrl: "https://portikus.example.edu/lti/jwks",
		deepLinkingUrl: "https://portikus.example.edu/lti/deep-link",
	},
	operatorPlatforms: [],
	platforms: [],
	job: null,
};

test("Add platform opens the platform dialog when no change is running", async () => {
	stubFetch(() => json(200, PAGE));
	renderWithQuery(<LmsGroup />);
	fireEvent.click(await screen.findByTestId("lms-add"));
	expect(await screen.findByTestId("lms-save")).toBeTruthy();
});

test("the operator's platforms are listed read-only, a mock marked as a test platform", async () => {
	stubFetch(() =>
		json(200, {
			...PAGE,
			operatorPlatforms: [
				{
					name: "Campus Canvas",
					issuer: "https://canvas.example.edu",
					clientId: "1001",
					authLoginUrl: "https://canvas.example.edu/auth",
					keysetUrl: "https://canvas.example.edu/jwks",
					deploymentIds: ["1"],
					mock: true,
				},
			],
		}),
	);
	renderWithQuery(<LmsGroup />);
	const list = await screen.findByTestId("lms-operator");
	expect(list.textContent).toBe(
		"Campus Canvas https://canvas.example.edu (test platform)",
	);
	expect(list.querySelector("button")).toBeNull();
});
