import { describe, expect, it } from "bun:test";
import { act } from "react";
import { viewRows } from "./terminalScreen.ts";
import { dispatchTouch, PANE, terminalMountHarness, type LayoutBox } from "./useTerminalMount.fixture.ts";

describe("useTerminalMount follow-cursor typing re-engagement (#3329)", () => {
  const { mountTerminal, flushRaf } = terminalMountHarness();

  it("preserves manual horizontal scrollLeft during typing and IME composition while re-engaging vertical scrollTop (#1534)", async () => {
    const { host, term, receivePty } = await mountTerminal({ fixed: true, mirrorWrap: false, cols: 120, rows: 30 });

    // Place cursor off-right on row 25 (col 100) so host.scrollTop > 0 and cursorX is past the 390px viewport.
    await receivePty("\x1b[26;1H" + "P".repeat(100));
    expect(viewRows(term).cursorX).toBe(100);
    const trackedTop = host.scrollTop;
    expect(trackedTop).toBeGreaterThan(0);
    expect(host.scrollLeft).toBe(0);

    // Typing at any manual horizontal pan preserves host.scrollLeft (matching windows-terminal-browser-qa.ts).
    for (const left of [0, 70, 200, 0]) {
      host.scrollLeft = left;
      term.input("x");
      expect(host.scrollLeft).toBe(left);
      await receivePty("x");
      expect(host.scrollLeft).toBe(left);
    }

    // Pan vertically up while holding a manual horizontal pan of 70px.
    host.scrollLeft = 70;
    dispatchTouch(host, "touchstart", 200, 200, 100);
    dispatchTouch(host, "touchmove", 200, 500, 120);
    dispatchTouch(host, "touchend", 200, 500, 140);
    expect(host.scrollTop).toBe(0);
    expect(host.scrollLeft).toBe(70);

    // Typing snaps vertical scrollTop back to the cursor row while leaving horizontal scrollLeft untouched.
    term.input("y");
    expect(host.scrollTop).toBe(trackedTop);
    expect(host.scrollLeft).toBe(70);

    // Pan vertically up again; IME compositionstart also re-engages vertical scrollTop and preserves scrollLeft.
    dispatchTouch(host, "touchstart", 200, 200, 200);
    dispatchTouch(host, "touchmove", 200, 500, 220);
    dispatchTouch(host, "touchend", 200, 500, 240);
    expect(host.scrollTop).toBe(0);
    expect(host.scrollLeft).toBe(70);

    term.textarea!.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
    expect(host.scrollTop).toBe(trackedTop);
    expect(host.scrollLeft).toBe(70);
  });

  it("re-engages vertical follow-cursor on genuine typing after manual pan, while leaving mouse, focus and automatic reply sequences untouched", async () => {
    const { host, term, ws, receivePty } = await mountTerminal({ fixed: true, mirrorWrap: false, cols: 120, rows: 50 });

    // Place cursor near the bottom on row 25 so host.scrollTop > 0.
    await receivePty("\x1b[26;1H$ ");
    expect(host.scrollTop).toBeGreaterThan(0);
    const trackedTop = host.scrollTop;

    // Manually pan up to row 0 via touch drag (sets panned = true).
    dispatchTouch(host, "touchstart", 200, 200, 100);
    dispatchTouch(host, "touchmove", 200, 500, 120);
    dispatchTouch(host, "touchend", 200, 500, 140);
    expect(host.scrollTop).toBe(0);

    // Output while panned must NOT snap the view back.
    await receivePty("y");
    expect(host.scrollTop).toBe(0);

    // Focus reports (\x1b[I / \x1b[O) must NOT reset panned.
    await receivePty("\x1b[?1004h");
    term.textarea!.dispatchEvent(new Event("focus"));
    term.textarea!.dispatchEvent(new Event("blur"));
    term.input("\x1b[I");
    term.input("\x1b[O");
    expect(host.scrollTop).toBe(0);

    // SGR and X10 mouse reports (wheel, click) must NOT reset panned.
    await receivePty("\x1b[?1000;1006h");
    term.element!.dispatchEvent(new WheelEvent("wheel", { bubbles: true, cancelable: true, deltaY: -1, deltaMode: 1, clientX: 40, clientY: 40 }));
    term.element!.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true, button: 0, buttons: 1, clientX: 40, clientY: 40 }));
    term.input("\x1b[<64;5;5M");
    term.input("\x1b[M !#");
    expect(host.scrollTop).toBe(0);

    // Automatic terminal reply (DA1 query \x1b[c answered via reply()) must NOT reset panned.
    await receivePty("\x1b[c");
    expect(host.scrollTop).toBe(0);

    // Genuine typed input MUST clear panned and immediately snap scrollTop back to the cursor.
    const sentBefore = ws.sent.length;
    term.input("z");
    expect(ws.sent.slice(sentBefore).some((frame) => frame.type === "input" && frame.text === "z")).toBe(true);
    expect(host.scrollTop).toBe(trackedTop);

    // Subsequent echoed output moving cursor down to row 28 continues following vertically (panned stayed false).
    await receivePty("\r\n\r\n\r\nnext");
    expect(host.scrollTop).toBeGreaterThan(trackedTop);
  });

  it("re-engages vertical follow-cursor when IME composition starts after a manual pan", async () => {
    const { host, term, receivePty } = await mountTerminal({ fixed: true, mirrorWrap: false, cols: 120, rows: 30 });

    await receivePty("\x1b[26;1H$ ");
    const trackedTop = host.scrollTop;
    expect(trackedTop).toBeGreaterThan(0);

    dispatchTouch(host, "touchstart", 200, 200, 100);
    dispatchTouch(host, "touchmove", 200, 500, 120);
    dispatchTouch(host, "touchend", 200, 500, 140);
    expect(host.scrollTop).toBe(0);

    // Starting IME composition (e.g. Gboard predictive word or Korean syllable) immediately returns to the cursor row.
    term.textarea!.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
    expect(host.scrollTop).toBe(trackedTop);
  });

  it("re-engages folded view follow-cursor on typing after panning, while ignoring focus reports", async () => {
    const { host, box, term, followCursorRef, receivePty } = await mountTerminal({ fixed: true, mirrorWrap: true, cols: 120, rows: 20 });

    // Enable folded layout and assign vertical offsets to the folded rows so cursorBottom > clientHeight.
    followCursorRef.current();
    const foldView = host.querySelector<HTMLElement>(".terminal-fold");
    expect(foldView).not.toBeNull();
    Object.defineProperty(foldView!, "offsetTop", { configurable: true, get: () => 0 });
    const foldRows = [...foldView!.querySelectorAll<HTMLElement>(".terminal-fold-row")];
    expect(foldRows.length).toBe(20);
    for (const [index, rowEl] of foldRows.entries()) {
      Object.defineProperties(rowEl, {
        offsetTop: { configurable: true, get: () => index * 32 },
        offsetHeight: { configurable: true, get: () => 32 },
      });
    }
    box.scrollHeight = 20 * 32;

    await receivePty("\x1b[19;1Hprompt$ ");
    const expectedTop = 19 * 32 - host.clientHeight;
    expect(host.scrollTop).toBe(expectedTop);

    // Pan up to row 0 (panned = true).
    dispatchTouch(host, "touchstart", 100, 100, 100);
    dispatchTouch(host, "touchmove", 100, 500, 120);
    dispatchTouch(host, "touchend", 100, 500, 140);
    expect(host.scrollTop).toBe(0);

    // Focus report leaves folded view panned at top.
    term.input("\x1b[I");
    expect(host.scrollTop).toBe(0);

    // Genuine typed key returns folded view straight to the cursor row.
    term.input("a");
    expect(host.scrollTop).toBe(expectedTop);
  });

  it("scrolls the native mobile scroller back to bottom on typing and IME composition while leaving focus and DA replies scrolled up", async () => {
    const { term, receivePty } = await mountTerminal({
      fixed: false,
      mirrorWrap: false,
      coarse: true,
      narrow: true,
      terminalHistory: true,
      cols: 40,
      rows: 10,
      hostBox: { clientWidth: 390, clientHeight: 160, scrollWidth: 390, scrollHeight: 160 },
      screenOffsetLeft: 0,
      screenOffsetTop: 0,
    });

    expect(term.nativeScrollActive).toBe(true);
    const scroller = term.element!.querySelector<HTMLElement>(".ghostty-text")!;
    const scrollerBox: LayoutBox = { clientWidth: 320, clientHeight: 160, scrollWidth: 320, scrollHeight: 160, scrollTop: 0, scrollLeft: 0 };
    Object.defineProperties(scroller, {
      clientWidth: { configurable: true, get: () => scrollerBox.clientWidth },
      clientHeight: { configurable: true, get: () => scrollerBox.clientHeight },
      scrollWidth: { configurable: true, get: () => scrollerBox.scrollWidth },
      scrollHeight: {
        configurable: true,
        get: () => {
          const spacer = scroller.querySelector<HTMLElement>(".ghostty-scroll-spacer");
          return Math.max(scrollerBox.clientHeight, Number.parseFloat(spacer?.style.height || "0") || scrollerBox.scrollHeight);
        },
      },
      scrollTop: {
        configurable: true,
        get: () => scrollerBox.scrollTop,
        set: (value: number) => {
          const max = Math.max(0, scroller.scrollHeight - scrollerBox.clientHeight);
          scrollerBox.scrollTop = Math.max(0, Math.min(max, Number(value) || 0));
        },
      },
    });
    Object.defineProperty(scroller, "scrollTo", {
      configurable: true,
      value: (opts: ScrollToOptions | number, y?: number) => {
        scroller.scrollTop = typeof opts === "number" ? (y ?? 0) : (opts.top ?? scroller.scrollTop);
      },
    });

    // Write 50 lines so scrollback accumulates and native scroller pins at bottom.
    await receivePty(Array.from({ length: 50 }, (_, i) => `line-${i}`).join("\r\n"));
    const maxScrollTop = scroller.scrollHeight - scroller.clientHeight;
    expect(maxScrollTop).toBeGreaterThan(300);
    expect(scroller.scrollTop).toBe(maxScrollTop);

    // User scrolls up into history in native scroller.
    scroller.scrollTop = 100;
    scroller.dispatchEvent(new Event("scroll"));
    expect(viewRows(term).viewportY).toBeLessThan(viewRows(term).baseY);

    // Focus report and DA query must NOT pull the native scroller back to bottom.
    await receivePty("\x1b[?1004h");
    term.textarea!.dispatchEvent(new Event("focus"));
    term.textarea!.dispatchEvent(new Event("blur"));
    await receivePty("\x1b[c");
    expect(viewRows(term).viewportY).toBeLessThan(viewRows(term).baseY);
    expect(scroller.scrollTop).toBeLessThan(maxScrollTop);

    // Genuine typing snaps native scroller straight back to bottom.
    term.input("a");
    flushRaf();
    flushRaf();
    expect(viewRows(term).viewportY).toBe(viewRows(term).baseY);
    expect(scroller.scrollTop).toBe(scroller.scrollHeight - scroller.clientHeight);

    // Scroll up again and verify IME compositionstart also returns native scroller to bottom.
    scroller.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
    scroller.scrollTop = 100;
    scroller.dispatchEvent(new Event("scroll"));
    expect(viewRows(term).viewportY).toBeLessThan(viewRows(term).baseY);
    term.textarea!.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
    flushRaf();
    flushRaf();
    expect(viewRows(term).viewportY).toBe(viewRows(term).baseY);
    expect(scroller.scrollTop).toBe(scroller.scrollHeight - scroller.clientHeight);
  });

  it("makes the terminal read-only while the server says observe and once the pane ended, and types nothing then", async () => {
    const { term, ws } = await mountTerminal();
    const typed = () => ws.sent.filter((frame) => frame.type === "input").map((frame) => frame.text);
    term.input("a");
    expect(typed()).toEqual(["a"]);

    await act(async () => { ws.receive({ type: "role-ack", mode: "observe" }); });
    expect(term.options.disableStdin).toBe(true);
    expect(term.textarea!.readOnly).toBe(true);
    term.input("b");
    await act(async () => { ws.receive({ type: "role-ack", mode: "interact" }); });
    expect(term.textarea!.readOnly).toBe(false);
    term.input("c");
    expect(typed()).toEqual(["a", "c"]);

    await act(async () => { ws.receive({ type: "pty-exit", pane_id: PANE, code: 0 }); });
    expect(term.options.disableStdin).toBe(true);
    expect(term.textarea!.readOnly).toBe(true);
    term.input("d");
    expect(typed()).toEqual(["a", "c"]);
  });
});
