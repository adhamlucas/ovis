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

declare global { interface Window { ovisRendererTest?: { lose(): Promise<void>; restore(): Promise<void>; stats(): { encoded: number; mirrorWrites: number }; clearAtlas(): void } } }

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
    // a scroll keeps the rows already drawn: one new line costs a row or two encoded and mirror rows written, not the
    // screen, and every row still shows, on the canvas and in the mirror, where the engine has it
    const page = await open(browser, port, prefix, "webgl2");
    assert.equal(await kind(page), "webgl2", "scroll: forced WebGL2");
    const rows = await page.evaluate((pane) => {
      const style = getComputedStyle(document.querySelector(`${pane} .ghostty-layer`)!);
      return Math.round(parseFloat(style.height) / parseFloat(style.getPropertyValue("--ghostty-ch")));
    }, PANE);
    let fill = "\x1b[2J\x1b[H";
    for (let i = 0; i < rows + 4; i++) fill += `line ${i} ${"x".repeat(20)}\r\n`;
    await print(page, fill, "FILLED");
    // a font face that loads late draws every row again: the counts are taken once every face is in
    await page.evaluate(() => document.fonts.ready.then(() => undefined));
    await print(page, "", "FONTS-IN");
    const before = await page.evaluate(() => window.ovisRendererTest!.stats());
    await print(page, "", "ONE-LINE");
    const after = await page.evaluate(() => window.ovisRendererTest!.stats());
    const encoded = after.encoded - before.encoded, mirrored = after.mirrorWrites - before.mirrorWrites;
    assert.ok(encoded <= 3, `scroll by one line: ${encoded} rows encoded of ${rows}`);
    assert.ok(mirrored <= 3, `scroll by one line: ${mirrored} mirror rows written of ${rows}`);
    const markerRow = () => page.evaluate((pane) => [...document.querySelectorAll(`${pane} .ghostty-text > .ghostty-row`)].findIndex((row) => row.textContent?.includes("red-marker")), PANE);
    await print(page, "\x1b[48;2;255;0;0m \x1b[0m red-marker\r\n", "MARKED");
    const was = await markerRow();
    assert.ok(was > 3, `scroll: the marked row is on screen (${was})`);
    assert.ok(centre(await cellPixels(page, 0, was)).every((value, i) => Math.abs(value - [255, 0, 0][i]!) <= 2), "scroll: the marked cell is red");
    // the glyph "r" of the marker: its pixels move with its row, ink and all
    const glyphWas = await cellPixels(page, 2, was);
    const sameGlyph = (a: number[][], b: number[][]): boolean => a.length === b.length && a.every((pixel, i) => pixel.every((value, j) => Math.abs(value - b[i]![j]!) <= 2));
    // the sample holds ink: a blank cell of the same row differs from it
    const blankCell = await cellPixels(page, 30, was);
    assert.ok(glyphWas.filter((pixel, i) => differs(pixel, blankCell[i]!)).length >= 3, "scroll: the marker's glyph sample holds ink");
    await print(page, "a\r\nb\r\n", "SCROLLED");
    const now = await markerRow();
    assert.equal(now, was - 3, "scroll: the mirror moved the marked row up three");
    const order = await page.evaluate(([pane, from]) => [...document.querySelectorAll(`${pane} .ghostty-text > .ghostty-row`)].slice(from, from + 4).map((row) => (row.textContent ?? "").trim().slice(0, 12)), [PANE, now] as const);
    assert.deepEqual(order.map((text) => text.split(" ")[0]), ["red-marker", "MARKED", "a", "b"], `scroll: the mirror rows are in screen order (${JSON.stringify(order)})`);
    const moved = centre(await cellPixels(page, 0, now)), left = centre(await cellPixels(page, 0, was));
    assert.ok(moved.every((value, i) => Math.abs(value - [255, 0, 0][i]!) <= 2), `scroll: the red cell is drawn three rows up (${moved.join(",")})`);
    assert.ok(differs(left, [255, 0, 0]), `scroll: the row it left is not red (${left.join(",")})`);
    assert.ok(sameGlyph(await cellPixels(page, 2, now), glyphWas), "scroll: the marker's glyph is drawn three rows up, ink and all");
    assert.ok(!sameGlyph(await cellPixels(page, 2, was), glyphWas), "scroll: the marker's glyph is gone from the row it left");

    // the atlas starts over (another pane's font, or a full atlas): rows already on the GPU point at its old glyphs, so
    // the next frame encodes them again; a row that only moved still shows its own glyph, not the one drawn over it
    await page.evaluate(() => window.ovisRendererTest!.clearAtlas());
    // enough new glyphs to be written over the atlas places the marker's glyphs had: a stale place then shows another glyph
    const fresh = Array.from({ length: 75 }, (_, i) => String.fromCharCode(48 + i)).join("");
    await print(page, `${fresh}\r\n`, "ATLAS-NEW");
    const after3 = await markerRow();
    assert.equal(after3, now - 2, "atlas: the marked row moved up two more");
    assert.ok(sameGlyph(await cellPixels(page, 2, after3), glyphWas), "atlas: after the atlas started over, the marker's glyph is still its own");
    console.log(`PASS WebGL2 scroll: one line encoded ${encoded} and mirrored ${mirrored} of ${rows} rows; a red cell moved up three rows on the canvas and in the mirror`);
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
