// The video's title and end cards: web pages with CSS animations, captured
// one frame at a time so the motion is smooth and the same on every run, in
// Portikus's own fonts, mark and dark colours (packages/ui, docs/DESIGN.md).
// Each card's animation is written as <out>/card-<id>/0000.jpg and up, 60
// frames a second; build.sh holds the last frame for as long as the card's
// narration runs.
import { mkdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import type { Page } from "@playwright/test";

const titleCard = {
	headline: "Getting started with your Portikus workspace.",
	line: "A tour for students.",
};

const endCard = {
	headline: "You’re ready to go.",
	pointers: [
		"The Student guide, under Help in Portikus",
		"Your instructor, for course questions",
		"github.com/toddawhittaker/portikus",
	],
};

const fps = 60;
// How long each card's animation runs; the rest of the card is its last frame.
const animationSeconds = 2.5;

function cardPage(repo: string, body: string, css: string): string {
	const data = (path: string, type: string) =>
		`data:${type};base64,${readFileSync(join(repo, path)).toString("base64")}`;
	const fonts = "packages/ui/src/fonts/";
	return `<!doctype html><html><head><style>
    @font-face{font-family:"Public Sans";font-weight:100 900;src:url(${data(`${fonts}PublicSans-Variable.woff2`, "font/woff2")})}
    @font-face{font-family:"JetBrains Mono";font-weight:100 800;src:url(${data(`${fonts}JetBrainsMono-Variable.woff2`, "font/woff2")})}
    html,body{margin:0;height:100%;color:#f0ebe1;font-family:"Public Sans",sans-serif;overflow:hidden}
    body{display:flex;flex-direction:column;align-items:center;justify-content:center;box-sizing:border-box;
      border-top:6px solid #2f9e8a;background:radial-gradient(ellipse at 50% 40%,#1f2e2b 0%,#171614 65%)}
    .brand{display:flex;align-items:center;gap:26px}
    .brand img{width:112px;height:112px;border-radius:24px}
    .brand span{font-size:88px;font-weight:700;letter-spacing:-.01em}
    *{animation-timing-function:cubic-bezier(.2,.8,.2,1)!important}
    @keyframes rise{from{opacity:0;transform:translateY(28px)}to{opacity:1;transform:none}}
    @keyframes fade{from{opacity:0}to{opacity:1}}
    @keyframes draw{from{transform:scaleX(0)}to{transform:scaleX(1)}}
    ${css}
    </style></head><body>${body.replace("<brand>", `<div class="brand"><img src="${data("apps/web/public/favicon.svg", "image/svg+xml")}" alt=""><span>Portikus</span></div>`)}</body></html>`;
}

function titlePage(repo: string): string {
	return cardPage(
		repo,
		`<brand><div class="rule"></div><h1>${titleCard.headline}</h1><p>${titleCard.line}</p>`,
		`.brand{animation:fade .7s both}
    .rule{width:900px;height:4px;margin:44px 0 48px;background:#2f9e8a;transform-origin:center;animation:draw .7s .3s both}
    h1{margin:0;font-size:62px;font-weight:600;text-align:center;max-width:1600px;line-height:1.2;animation:rise .8s .45s both}
    p{margin:28px 0 0;font-size:40px;color:#c9c2b6;animation:rise .8s 1s both}`,
	);
}

function endPage(repo: string): string {
	const items = endCard.pointers
		.map(
			(text, i) =>
				`<li style="animation-delay:${(0.9 + i * 0.25).toFixed(2)}s">${text.startsWith("github.com") ? `<code>${text}</code>` : text}</li>`,
		)
		.join("");
	return cardPage(
		repo,
		`<brand><h1>${endCard.headline}</h1><div class="rule"></div><ul>${items}</ul>`,
		`.brand{animation:fade .6s both;transform:scale(.7)}
    .brand img{width:96px;height:96px}
    h1{margin:36px 0 0;font-size:72px;font-weight:600;animation:rise .8s .2s both}
    .rule{width:1000px;height:4px;margin:40px 0 48px;background:#2f9e8a;transform-origin:left;animation:draw .7s .5s both}
    ul{list-style:none;margin:0;padding:0;display:flex;flex-direction:column;gap:26px}
    li{font-size:38px;color:#e6e0d6;padding-left:44px;position:relative;animation:rise .6s both}
    li::before{content:"";position:absolute;left:0;top:.42em;width:16px;height:16px;border-radius:4px;background:#f4b942}
    code{font-family:"JetBrains Mono",monospace;color:#7fd9cc;font-size:36px}`,
	);
}

// Plays the page's animations frame by frame and saves each one.
async function capture(page: Page, html: string, dir: string): Promise<void> {
	rmSync(dir, { recursive: true, force: true });
	mkdirSync(dir, { recursive: true });
	await page.setContent(html);
	await page.evaluate(() => document.fonts.ready);
	await page.evaluate(() => {
		for (const a of document.getAnimations()) a.pause();
	});
	for (let i = 0; i < Math.round(animationSeconds * fps); i++) {
		await page.evaluate(
			(ms) => {
				for (const a of document.getAnimations()) a.currentTime = ms;
			},
			(i * 1000) / fps,
		);
		await page.screenshot({
			path: join(dir, `${String(i).padStart(4, "0")}.jpg`),
			quality: 92,
		});
	}
}

/** Writes both cards' frames. The page must be 1920 x 1080 at scale 1. */
export async function renderCards(
	page: Page,
	repo: string,
	out: string,
): Promise<void> {
	await capture(page, titlePage(repo), join(out, "card-title"));
	await capture(page, endPage(repo), join(out, "card-end"));
}
