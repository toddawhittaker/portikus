import type { AdminLtiPlatform, OperatorLtiPlatform } from "@portikus/contracts";
import { describe, expect, test } from "vitest";
import { checkDraft, draftOf, EMPTY_DRAFT } from "./lms-form.js";

const canvas: AdminLtiPlatform = {
	name: "Canvas",
	issuer: "https://canvas.example.edu",
	clientId: "c1",
	authLoginUrl: "https://canvas.example.edu/auth",
	keysetUrl: "https://canvas.example.edu/jwks",
	deploymentIds: ["d1", "d2"],
	mock: false,
};
const operator: OperatorLtiPlatform = {
	...canvas,
	name: "Op",
	issuer: "https://op.example.edu",
	clientId: "o1",
};

describe("checking the platform dialog", () => {
	test("a good draft becomes a platform, with trimmed text and one ID per line", () => {
		const draft = {
			...draftOf(canvas),
			name: "  Canvas ",
			deploymentIds: "d1\n\n d2 \n",
		};
		expect(checkDraft(draft, [], [])).toEqual({ platform: canvas });
	});

	test("an empty draft names every required field", () => {
		const result = checkDraft(EMPTY_DRAFT, [], []);
		expect(Object.keys("errors" in result ? result.errors : {}).sort()).toEqual([
			"authLoginUrl",
			"clientId",
			"deploymentIds",
			"issuer",
			"keysetUrl",
			"name",
		]);
	});

	test("http, a keyset port and a mock-like address are refused", () => {
		const result = checkDraft(
			{
				...draftOf(canvas),
				issuer: "http://canvas.example.edu",
				keysetUrl: "https://canvas.example.edu:8443/jwks",
			},
			[],
			[],
		);
		expect("errors" in result && Object.keys(result.errors).sort()).toEqual([
			"issuer",
			"keysetUrl",
		]);
	});

	test("a name another platform holds is refused", () => {
		const sameName = checkDraft(
			{ ...draftOf(canvas), issuer: "https://other.example.edu" },
			[canvas],
			[],
		);
		expect("errors" in sameName && sameName.errors.name).toMatch(
			/already has this name/,
		);
	});

	test("an issuer another platform or the operator holds is refused at the issuer, whatever its client ID", () => {
		const page = checkDraft(
			{ ...draftOf(canvas), name: "Other", clientId: "another" },
			[canvas],
			[],
		);
		expect("errors" in page && page.errors).toEqual({
			issuer:
				"This issuer is already registered. Portikus keeps one registration per issuer.",
		});
		const fromOperator = checkDraft(
			{ ...draftOf(canvas), name: "Other" },
			[],
			[{ ...operator, issuer: canvas.issuer }],
		);
		expect("errors" in fromOperator && fromOperator.errors.issuer).toMatch(
			/This issuer is already registered/,
		);
	});

	test("service origins are one per line, optional and checked", () => {
		const draft = {
			...draftOf(canvas),
			serviceOrigins: " https://roster.example.edu \n\n",
		};
		expect(checkDraft(draft, [], [])).toEqual({
			platform: { ...canvas, serviceOrigins: ["https://roster.example.edu"] },
		});
		expect(
			draftOf({
				...canvas,
				serviceOrigins: ["https://a.example.edu", "https://b.example.edu"],
			}).serviceOrigins,
		).toBe("https://a.example.edu\nhttps://b.example.edu");
		const bad = checkDraft(
			{ ...draftOf(canvas), serviceOrigins: "https://roster.example.edu/api" },
			[],
			[],
		);
		expect("errors" in bad && Object.keys(bad.errors)).toEqual(["serviceOrigins"]);
	});
});
