import type { Page } from "playwright-core";

async function beforeDeadline<T>(ms: number, error: Error, run: () => Promise<T>): Promise<T> {
  const deadline = AbortSignal.timeout(ms);
  const expired = Promise.withResolvers<never>();
  const onDeadline = () => expired.reject(error);
  deadline.addEventListener("abort", onDeadline, { once: true });
  try {
    return await Promise.race([expired.promise, Promise.resolve().then(run)]);
  } finally {
    deadline.removeEventListener("abort", onDeadline);
  }
}

function debugWithin<T>(step: string, run: () => Promise<T>): Promise<T> {
  return beforeDeadline(3_000, new Error(`${step} did not answer within 3 s`), run);
}

async function zoomStack(page: Page, label: string): Promise<void> {
  try {
    const cdp = await debugWithin("newCDPSession", () => page.context().newCDPSession(page));
    try {
      const scripts = new Map<string, string>();
      cdp.on("Debugger.scriptParsed", ({ scriptId, url }) => scripts.set(scriptId, url));
      const paused = Promise.withResolvers<string[]>();
      cdp.once("Debugger.paused", ({ callFrames }) => paused.resolve(callFrames.slice(0, 10).map(({ functionName, location, url }) => {
        const source = url || scripts.get(location.scriptId) || `script ${location.scriptId}`;
        return `${functionName || "(anonymous)"} @ ${source}:${location.lineNumber + 1}:${(location.columnNumber ?? 0) + 1}`;
      })));
      await debugWithin("Debugger.enable", () => cdp.send("Debugger.enable"));
      const stack = await debugWithin("Debugger.pause", async () => {
        await cdp.send("Debugger.pause");
        return paused.promise;
      });
      console.error(`${label}: ${stack.length > 0 ? `stack: ${JSON.stringify(stack)}` : "no pause with script frames"}`);
    } finally {
      // Detaching also releases a pause before we read layout or close the context.
      await debugWithin("CDP detach", () => cdp.detach()).catch((error: unknown) => {
        console.error(`${label}: ${String(error)}`);
      });
    }
  } catch (error) {
    console.error(`${label}: no pause (${String(error)})`);
  }
}

export async function withComposerDeadline<T>(page: Page, label: string, run: () => Promise<T>): Promise<T> {
  // A Playwright wait can time out and still await cancellation code in the stalled
  // renderer. Report the process-side timeout before making any diagnostic calls.
  const timeout = new Error(`${label}: exceeded 10 s`);
  try {
    return await beforeDeadline(10_000, timeout, run);
  } catch (error) {
    if (error === timeout) {
      console.error(timeout.message);
      await zoomStack(page, label);
    }
    throw error;
  }
}

function zoomState({ zoom, short, snapshot }: { zoom: number; short: boolean; snapshot: boolean }) {
  const box = document.querySelector<HTMLTextAreaElement>("textarea.composer-text");
  const measure = document.querySelector<HTMLTextAreaElement>("textarea.composer-measure");
  const actualZoom = Number(getComputedStyle(document.documentElement).zoom);
  const height = box?.style.height ?? null;
  const measuredHeight = measure?.scrollHeight ?? null;
  const clientWidth = box?.clientWidth ?? null;
  const scrollWidth = box?.scrollWidth ?? null;
  const clientHeight = box?.clientHeight ?? null;
  const scrollHeight = box?.scrollHeight ?? null;
  const state = {
    zoom: { ok: actualZoom === zoom, expected: zoom, actual: actualZoom },
    heightVsMeasure: { ok: height !== null && Number.parseFloat(height) === measuredHeight, height, measuredHeight },
    horizontalFit: { ok: clientWidth !== null && clientWidth > 0 && scrollWidth !== null && scrollWidth <= clientWidth + 1, clientWidth, scrollWidth },
    verticalFit: { ok: !short || (clientHeight !== null && scrollHeight !== null && scrollHeight <= clientHeight + 1), required: short, clientHeight, scrollHeight },
  };
  return snapshot ? state : Object.values(state).every(({ ok }) => ok);
}

export async function applyComposerZoom(page: Page, zoom: number, short: boolean, label: string): Promise<void> {
  await withComposerDeadline(page, label, async () => {
    await page.evaluate((scale) => { document.documentElement.style.zoom = String(scale); }, zoom);
    try {
      const ready = await page.waitForFunction(zoomState, { zoom, short, snapshot: false }, { timeout: 5_000 });
      await ready.dispose();
    } catch (cause) {
      const state = await debugWithin("zoom state", () => page.evaluate(zoomState, { zoom, short, snapshot: true }))
        .then((value) => JSON.stringify(value), (error: unknown) => `unavailable (${String(error)})`);
      throw new Error(`${label}: reflow state ${state}`, { cause });
    }
  });
}
