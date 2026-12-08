import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { jumpToSection } from "./jump.js";

beforeEach(() => {
	vi.useFakeTimers({
		toFake: ["requestAnimationFrame", "cancelAnimationFrame", "performance"],
	});
});

afterEach(() => {
	vi.useRealTimers();
	document.body.innerHTML = "";
});

/** Draws an element and returns it. */
function draw(html: string): HTMLElement {
	const host = document.createElement("div");
	host.innerHTML = html;
	const element = host.firstElementChild as HTMLElement;
	document.body.append(element);
	return element;
}

/** Lets `ms` of frames pass. */
function wait(ms: number) {
	vi.advanceTimersByTime(ms);
}

test("a section that is there takes focus at once, and a heading is made focusable", () => {
	const heading = draw('<h3 id="settings-mail">Email</h3>');
	const scroll = vi.fn();
	heading.scrollIntoView = scroll;

	jumpToSection("settings-mail", false);

	expect(document.activeElement).toBe(heading);
	expect(heading.tabIndex).toBe(-1);
	expect(scroll).toHaveBeenCalledWith({ block: "start" });
});

test("a control keeps its own tab order", () => {
	const button = draw('<button id="end-all-sessions">End</button>');

	jumpToSection("end-all-sessions", false);

	expect(document.activeElement).toBe(button);
	expect(button.getAttribute("tabindex")).toBeNull();
});

test("a section drawn later is found when it arrives", () => {
	jumpToSection("settings-stop", false);
	wait(500);
	expect(document.activeElement).toBe(document.body);

	const heading = draw('<h3 id="settings-stop" tabindex="-1">Stop</h3>');
	wait(50);
	expect(document.activeElement).toBe(heading);
});

test("the tab's own heading is the one drawn after the old tab's has gone", () => {
	const old = draw("<h2 data-admin-heading tabindex='-1'>Users</h2>");

	jumpToSection(null, true);
	expect(document.activeElement).toBe(document.body);

	old.remove();
	const next = draw("<h2 data-admin-heading tabindex='-1'>Audit</h2>");
	wait(50);
	expect(document.activeElement).toBe(next);
});

test("on the tab already open the heading is the one to take", () => {
	const heading = draw("<h2 data-admin-heading tabindex='-1'>Users</h2>");
	jumpToSection(null, false);
	expect(document.activeElement).toBe(heading);
});

test("a section the site never draws lands on the tab's heading after the wait", () => {
	const old = draw("<h2 data-admin-heading tabindex='-1'>Users</h2>");
	jumpToSection("admin-signin-ldap", true);
	wait(3900);
	expect(document.activeElement).toBe(document.body);

	old.remove();
	const next = draw("<h2 data-admin-heading tabindex='-1'>Sign-in</h2>");
	wait(300);
	expect(document.activeElement).toBe(next);
});

test("with nothing drawn at all, it gives up and moves nothing", () => {
	jumpToSection("nowhere", false);
	wait(5000);
	expect(document.activeElement).toBe(document.body);
});

test("a section redrawn once its data arrives takes focus back", () => {
	const placeholder = draw('<h3 id="settings-aup" tabindex="-1">Loading</h3>');
	jumpToSection("settings-aup", false);
	expect(document.activeElement).toBe(placeholder);

	placeholder.remove();
	expect(document.activeElement).toBe(document.body);
	const real = draw('<h3 id="settings-aup" tabindex="-1">Acceptable use</h3>');
	wait(50);
	expect(document.activeElement).toBe(real);
});

test("focus a person has moved elsewhere is left alone", () => {
	draw('<h3 id="settings-aup" tabindex="-1">Acceptable use</h3>');
	const other = draw("<button>Other</button>");
	jumpToSection("settings-aup", false);

	other.focus();
	document.getElementById("settings-aup")?.remove();
	draw('<h3 id="settings-aup" tabindex="-1">Acceptable use</h3>');
	wait(100);
	expect(document.activeElement).toBe(other);
});

test("stopping it ends the wait", () => {
	const stop = jumpToSection("settings-stop", false);
	stop();
	draw('<h3 id="settings-stop" tabindex="-1">Stop</h3>');
	wait(500);
	expect(document.activeElement).toBe(document.body);
});
