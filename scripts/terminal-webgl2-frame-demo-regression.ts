/**
 * Demo-only regression for the WebGL2 text layer: forced with `?renderer=webgl2` on Chrome's software GPU, a pane draws
 * a frame through WebGL2 (a red cell's pixel is red, a Hangul cell has ink); the same page unforced draws with DOM; and a
 * context lost for good drops the pane to DOM, its rows filled again.
 */
import assert from "node:assert/strict";
import type { Browser, Page } from "playwright-core";
import panes from "../apps/web/site/demo/fixtures/panes.json";
import { appContext } from "./app-context.ts";
import { withDemoBrowser } from "./demo-browser.ts";
import { installGhosttyFixture } from "./ghostty-demo-fixture.ts";

declare global { interface Window { ovisRendererTest?: { lose(): Promise<void>; restore(): Promise<void> } } }

const PANE = ".pane-frame.is-current .pane-terminal[data-renderer='ghostty']";

async function open(browser: Browser, server: number, prefix: string, renderer: string | null): Promise<Page> {
  const context = await appContext(browser, { viewport: { width: 1000, height: 700 }, deviceScaleFactor: 1 });
  await context.addInitScript(() => {
    localStorage.setItem("ovis:settings", JSON.stringify({ language: "en", defaultView: "terminal", terminalInputMode: "direct", alertsOn: false }));
  });
  const page = await context.newPage();
  page.setDefaultTimeout(10000);
  const force = renderer ? `&renderer=${renderer}` : "";
  await page.goto(`http://127.0.0.1:${server}${prefix}?pane=${encodeURIComponent(panes.shell)}&view=terminal&server=core${force}`);
  await page.locator(`${PANE} .ghostty-row`, { hasText: "BEFORE-LOAD" }).first().waitFor();
  return page;
}

const kind = (page: Page) => page.evaluate((pane) => document.querySelector(pane)?.getAttribute("data-renderer-kind") ?? null, PANE);

/** prints `data`, then waits for the row text and two frames, so the canvas holds the frame that drew it */
async function print(page: Page, data: string, marker: string): Promise<void> {
  await page.evaluate((text) => window.ghosttyFixture.print(text), `${data}${marker}\r\n`);
  await page.locator(`${PANE} .ghostty-row`, { hasText: marker }).first().waitFor();
  await page.evaluate(() => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
}

/** the screen's pixels over one cell (column, row) as the compositor drew them, read from a screenshot of the pane */
async function cellPixels(page: Page, column: number, row: number): Promise<number[][]> {
  const box = await page.evaluate((pane) => {
    const layer = document.querySelector(`${pane} .ghostty-layer`)!;
    const style = getComputedStyle(layer);
    const rect = layer.getBoundingClientRect();
    return { x: rect.left, y: rect.top, w: parseFloat(style.getPropertyValue("--ghostty-cw")), h: parseFloat(style.getPropertyValue("--ghostty-ch")) };
  }, PANE);
  const clip = { x: box.x + column * box.w, y: box.y + row * box.h, width: box.w, height: box.h };
  const png = (await page.screenshot({ clip })).toString("base64");
  return page.evaluate(async (data) => {
    const bitmap = await createImageBitmap(await (await fetch(`data:image/png;base64,${data}`)).blob());
    const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
    const ctx = canvas.getContext("2d")!;
    ctx.drawImage(bitmap, 0, 0);
    const { data: rgba } = ctx.getImageData(0, 0, bitmap.width, bitmap.height);
    const out: number[][] = [];
    for (let i = 0; i < rgba.length; i += 4) out.push([rgba[i]!, rgba[i + 1]!, rgba[i + 2]!]);
    return out;
  }, png);
}

/**
 * a point in cell (column, row) on the page, in CSS pixels, `across` of the way from its left edge: a drag starts at a
 * quarter, away from the half where the selection's anchor flips to the next column
 */
async function cellPoint(page: Page, column: number, row: number, across = 0.5): Promise<{ x: number; y: number }> {
  return page.evaluate(([pane, c, r, a]) => {
    const layer = document.querySelector(`${pane} .ghostty-layer`)!;
    const style = getComputedStyle(layer);
    const rect = layer.getBoundingClientRect();
    const w = parseFloat(style.getPropertyValue("--ghostty-cw")), h = parseFloat(style.getPropertyValue("--ghostty-ch"));
    return { x: rect.left + (c + a) * w, y: rect.top + (r + 0.5) * h };
  }, [PANE, column, row, across] as const);
}

const twoFrames = (page: Page) => page.evaluate(() => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));

const centre = (pixels: number[][]): number[] => pixels[Math.floor(pixels.length / 2)]!;
const differs = (a: number[], b: number[]): boolean => a.some((value, i) => Math.abs(value - b[i]!) > 40);

await withDemoBrowser({
  tempPrefix: "terminal-webgl2-frame-demo-",
  afterTransport: `\n<script>(${installGhosttyFixture.toString()})()</script>`,
  args: ["--no-sandbox", "--enable-unsafe-swiftshader"],
}, async ({ browser, port }) => {
  const prefix = "/herdr-web-ui/demo/app/";
  {
    const page = await open(browser, port, prefix, "webgl2");
    assert.equal(await kind(page), "webgl2", "forced: the pane draws with WebGL2");
    await print(page, "\x1b[2J\x1b[H\x1b[48;2;255;0;0m \x1b[0m 한  \r\n", "FRAME-DRAWN");
    const red = centre(await cellPixels(page, 0, 0));
    assert.ok(red.every((value, i) => Math.abs(value - [255, 0, 0][i]!) <= 2), `forced: cell (0, 0) is drawn red (${red.join(",")})`);
    const empty = centre(await cellPixels(page, 6, 0));
    // a Hangul syllable fills both of its columns: ink in each, not a narrow mark in one
    for (const column of [2, 3]) {
      const half = await cellPixels(page, column, 0);
      assert.ok(half.filter((pixel) => differs(pixel, empty)).length >= 3, `forced: the Hangul cell holds ink in column ${column}`);
    }
    assert.equal(await page.locator(`${PANE} .ghostty-canvas`).count(), 1, "forced: one canvas for the pane");
    assert.equal(await kind(page), "webgl2", "forced: still WebGL2 at the end");
    console.log(`PASS WebGL2 forced: a red cell is red (${red.join(",")}), a Hangul cell has ink, data-renderer-kind=webgl2 at start and end`);

    // a selection made with no output after it: the canvas draws the selected cell without its background, so the
    // selection under the canvas shows; clearing it brings the background back
    const from = await cellPoint(page, 0, 0, 0.25), to = await cellPoint(page, 4, 0);
    await page.mouse.move(from.x, from.y);
    await page.mouse.down();
    await page.mouse.move(to.x, to.y, { steps: 4 });
    await page.mouse.up();
    await twoFrames(page);
    const selected = centre(await cellPixels(page, 0, 0));
    assert.ok(differs(selected, red), `selected with no output: cell (0, 0) shows the selection, not its red (${selected.join(",")})`);
    const away = await cellPoint(page, 10, 4);
    await page.mouse.click(away.x, away.y);
    await twoFrames(page);
    const cleared = centre(await cellPixels(page, 0, 0));
    assert.ok(cleared.every((value, i) => Math.abs(value - red[i]!) <= 2), `selection cleared with no output: cell (0, 0) is red again (${cleared.join(",")})`);
    console.log(`PASS WebGL2 selection with no output: selected ${selected.join(",")}, cleared ${cleared.join(",")}`);

    // a context that comes back at once keeps WebGL2, and the pane draws through it again
    await page.evaluate(async () => { await window.ovisRendererTest!.lose(); await window.ovisRendererTest!.restore(); });
    await print(page, "\x1b[48;2;0;0;255m \x1b[0mAFTER-RESTORE\r\n", "RESTORED");
    assert.equal(await kind(page), "webgl2", "lost and restored: still WebGL2");
    const blue = centre(await cellPixels(page, 0, 2));
    assert.ok(blue.every((value, i) => Math.abs(value - [0, 0, 255][i]!) <= 2), `lost and restored: a blue cell is drawn blue (${blue.join(",")})`);
    console.log("PASS WebGL2 context lost and restored at once: the pane stays WebGL2 and draws");

    await page.evaluate(() => window.ovisRendererTest!.lose());
    // not given back: past the second's wait the page drops to DOM for good
    await page.waitForFunction((pane) => document.querySelector(pane)?.getAttribute("data-renderer-kind") === "dom", PANE, { timeout: 5000 });
    await page.locator(`${PANE} .ghostty-row`, { hasText: "FRAME-DRAWN" }).first().waitFor();
    const rows = await page.evaluate((pane) => ({
      rows: document.querySelectorAll(`${pane} .ghostty-text > .ghostty-row`).length,
      grid: Math.round(parseFloat(getComputedStyle(document.querySelector(`${pane} .ghostty-layer`)!).height) / parseFloat(getComputedStyle(document.querySelector(`${pane} .ghostty-layer`)!).getPropertyValue("--ghostty-ch"))),
      canvases: document.querySelectorAll(`${pane} .ghostty-canvas`).length,
    }), PANE);
    assert.equal(rows.canvases, 0, "lost for good: the canvas is gone");
    assert.equal(rows.rows, rows.grid, `lost for good: one DOM row per grid row again (${JSON.stringify(rows)})`);
    await print(page, "AFTER-DROP\r\n", "DROP-DONE");
    assert.equal(await kind(page), "dom", "lost for good: it stays DOM");
    console.log(`PASS WebGL2 context lost for good: the pane drops to DOM with ${rows.rows} rows and draws on`);
    await page.context().close();
  }
  {
    const page = await open(browser, port, prefix, null);
    assert.equal(await kind(page), "dom", "unforced: the same software GPU draws with DOM");
    assert.equal(await page.locator(`${PANE} .ghostty-canvas`).count(), 0, "unforced: no canvas");
    console.log("PASS WebGL2 not forced: the pane draws with DOM");
    await page.context().close();
  }
});
