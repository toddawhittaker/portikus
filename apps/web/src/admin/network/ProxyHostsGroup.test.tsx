import { screen } from "@testing-library/react";
import { afterEach, expect, test, vi } from "vitest";
import { json, renderWithQuery, stubFetch } from "../../test-utils.js";
import { ProxyHostsGroup } from "./ProxyHostsGroup.js";

afterEach(() => vi.unstubAllGlobals());

test("the operator's hosts are listed read-only beside the editable ones (SPEC.md 20.1)", async () => {
	stubFetch(() =>
		json(200, {
			operatorHosts: ["api.example.com"],
			hosts: ["mirror.example.edu"],
			job: null,
		}),
	);
	renderWithQuery(<ProxyHostsGroup />);
	const list = await screen.findByTestId("proxy-hosts-operator");
	expect([...list.querySelectorAll("li")].map((li) => li.textContent)).toEqual([
		"api.example.com",
	]);
	expect(list.querySelector("button")).toBeNull();
});
