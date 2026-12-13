import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { compile } from "tailwindcss";
import { beforeAll, describe, expect, it } from "vitest";

const require = createRequire(import.meta.url);
const themeCss = join(import.meta.dirname, "../../../packages/ui/src/theme.css");

/** The CSS Tailwind generates for these classes from the app's theme. */
async function generate(classes: string[]): Promise<string> {
	const compiler = await compile(`@import "tailwindcss";\n@import "${themeCss}";`, {
		base: import.meta.dirname,
		async loadStylesheet(id, base) {
			const path =
				id === "tailwindcss"
					? require.resolve("tailwindcss/index.css")
					: id.startsWith("tailwindcss/")
						? require.resolve(`${id}.css`)
						: resolve(base, id);
			return { path, base: dirname(path), content: readFileSync(path, "utf8") };
		},
	});
	return compiler.build(classes);
}

/** The declarations of one class's rule. */
function rule(css: string, className: string): string {
	const match = new RegExp(`\\.${className} \\{([^}]*)\\}`).exec(css);
	if (!match?.[1]) throw new Error(`no .${className} rule`);
	return match[1];
}

/** The value of a custom property in the generated theme layer. */
function variable(css: string, name: string): string | undefined {
	return new RegExp(`${name}: ([^;]+);`).exec(css)?.[1];
}

describe("Tailwind text sizes follow the design type scale (docs/DESIGN.md)", () => {
	const steps = [
		["xs", "12px", "16px"],
		["sm", "13px", "18px"],
		["md", "14px", "20px"],
		["lg", "16px", "24px"],
		["xl", "20px", "28px"],
		["2xl", "24px", "32px"],
	] as const;

	// One Tailwind compile serves every step; each step still has its own test.
	let css = "";
	beforeAll(async () => {
		css = await generate(steps.map(([step]) => `text-${step}`));
	});

	it.each(steps)("text-%s is %s with a %s line height", (step, size, leading) => {
		const declarations = rule(css, `text-${step}`);
		expect(declarations).toContain(`font-size: var(--text-${step})`);
		expect(declarations).toContain(`var(--text-${step}--line-height)`);
		expect(variable(css, `--text-${step}`)).toBe(size);
		expect(variable(css, `--text-${step}--line-height`)).toBe(`var(--leading-${step})`);
		expect(variable(css, `--leading-${step}`)).toBe(leading);
	});
});

describe("the admin pages' levels are tokens beside the scale (docs/DESIGN.md section 11)", () => {
	const levels = [
		["admin-title", "28px", "36px"],
		["admin-heading", "18px", "26px"],
		["stat-value", "28px", "36px"],
		["overline", "11px", "var(--leading-xs)"],
	] as const;

	it.each(levels)(
		"text-%s is %s with a %s line height",
		async (level, size, leading) => {
			const css = await generate([`text-${level}`]);
			const declarations = rule(css, `text-${level}`);
			expect(declarations).toContain(`font-size: var(--text-${level})`);
			expect(variable(css, `--text-${level}`)).toBe(size);
			expect(variable(css, `--text-${level}--line-height`)).toBe(leading);
		},
	);
});

describe("leading utilities are the scale's line heights", () => {
	it("leading-sm is the 18px step", async () => {
		const css = await generate(["leading-sm"]);
		expect(rule(css, "leading-sm")).toContain("line-height: var(--leading-sm)");
		expect(variable(css, "--leading-sm")).toBe("18px");
	});
});
