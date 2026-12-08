import { expect, test } from "vitest";
import { queueTerminalInput, takeTerminalInput } from "./pendingInput.js";

test("a queued line is handed out once", () => {
	queueTerminalInput("t1", "sudo apt install -y htop\r");
	expect(takeTerminalInput("t1")).toBe("sudo apt install -y htop\r");
	expect(takeTerminalInput("t1")).toBeUndefined();
});

test("each terminal has its own line, and a later one replaces an earlier one", () => {
	queueTerminalInput("a", "one");
	queueTerminalInput("b", "two");
	queueTerminalInput("a", "three");
	expect(takeTerminalInput("b")).toBe("two");
	expect(takeTerminalInput("a")).toBe("three");
});

test("a terminal with nothing queued gets nothing", () => {
	expect(takeTerminalInput("never")).toBeUndefined();
});
