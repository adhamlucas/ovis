/**
 * A real libghostty screen standing in for the pane's server side, a manual clock (the `ReadTimers` shape secretScreen.ts
 * reads) and a frame pump, for the echo predictor's tests. Bytes reach the screen only when a test writes them, so an
 * echo arrives exactly as late as the test says. `server` receives live output and parses it at once; `arrive` receives it
 * and `parse` parses what arrived later, as the write queue does; `replay` is an attach's replay of old output.
 */
import { GhosttyVt } from "../ghostty/vt.ts";
import type { ReadTimers } from "../secretScreen.ts";
import { EchoPredictor, type PredictionPatch, type PredictiveEcho, type PredictScreen } from "./predict.ts";

/** bash's prompt as readline draws it: bracketed paste on while the line editor reads the line */
export const PROMPT = "\x1b[?2004h$ ";
/** Enter at that prompt: readline turns bracketed paste off before the command runs */
export const RUN = "\x1b[?2004l\r\n";

export function manualClock(): { timers: ReadTimers; advance(ms: number): void; now(): number } {
  let now = 0;
  let next = 0;
  const pending = new Map<number, { at: number; run: () => void }>();
  return {
    timers: {
      now: () => now,
      setTimeout: (run, ms) => { const id = ++next; pending.set(id, { at: now + ms, run }); return id; },
      clearTimeout: (id) => { pending.delete(id as number); },
    },
    advance(ms: number): void {
      const end = now + ms;
      for (;;) {
        let first: [number, { at: number; run: () => void }] | null = null;
        for (const entry of pending) if (entry[1].at <= end && (first === null || entry[1].at < first[1].at)) first = entry;
        if (first === null) break;
        pending.delete(first[0]);
        now = Math.max(now, first[1].at);
        first[1].run();
      }
      now = end;
    },
    now: () => now,
  };
}

export interface Drawn {
  readonly patch: PredictionPatch;
  /** each row as the frame shows it: the server's cells with the predicted ones over them, trailing blanks cut */
  readonly rows: string[];
  readonly cursor: { x: number; y: number };
}

export interface PredictHarness {
  readonly vt: GhosttyVt;
  readonly predictor: EchoPredictor;
  readonly clock: ReturnType<typeof manualClock>;
  /** what the screen and the mount say now: the setting, a view scrolled back, a gate the mount closes, frames asked
   *  for, the rows read (one a decision), and the pane's lifetime (a reset, input this page did not type) */
  readonly state: { mode: PredictiveEcho; scrolledBack: boolean; closed: boolean; shared: boolean; frames: number; rowReads: number; lifetime: number };
  server(bytes: string): void;
  arrive(bytes: string): void;
  parse(): void;
  replay(bytes: string): void;
  type(data: string, predictable?: boolean): void;
  frame(): Drawn;
  /** the server's own rows, as libghostty holds them */
  screen(): string[];
  dispose(): void;
}

export async function predictHarness({ cols = 40, rows = 6, mode = "always" as PredictiveEcho } = {}): Promise<PredictHarness> {
  const vt = await GhosttyVt.create(cols, rows);
  const clock = manualClock();
  const state = { mode, scrolledBack: false, closed: false, shared: false, frames: 0, rowReads: 0, lifetime: 0 };
  let received = 0;
  let parsed = 0;
  let editorEnds = 0;
  let editorStarted = 0;
  const queued: { seq: number; bytes: string }[] = [];
  // bracketed paste switched off and on, as the terminal's parser sees it: a sequence split across writes counts once,
  // in the write that completes it (the tail of the last write carries over)
  let carry = "";
  const write = (bytes: string, seq: number, live = true): void => {
    vt.write(bytes);
    const seen = carry + bytes;
    editorEnds += seen.split("\x1b[?2004l").length - 1;
    if (live && seen.includes("\x1b[?2004h")) editorStarted = seq;
    carry = seen.slice(-7);
    parsed = Math.max(parsed, seq);
  };
  const cells = (y: number) => vt.rowCells(vt.history().scrollback + y);
  const screen: PredictScreen = {
    cursor: () => state.scrolledBack ? null : vt.screenCursor(),
    row: (y) => { state.rowReads++; return cells(y) ?? []; },
    open: () => !state.closed && !vt.alternate() && vt.cursorShown() && !vt.syncOutput(),
    lineEditor: () => vt.modes().bracketedPaste,
    lineEditorEnds: () => editorEnds,
    received: () => received,
    parsed: () => parsed,
    lifetime: () => state.lifetime,
    lineEditorStarted: () => editorStarted,
    shared: () => state.shared,
    mode: () => state.mode,
    requestFrame: () => { state.frames++; },
  };
  const predictor = new EchoPredictor(screen, clock.timers);
  const serverRows = (): string[][] => Array.from({ length: vt.rows }, (_, y) =>
    Array.from({ length: vt.cols }, (_, x) => cells(y)?.[x]?.text || " "));
  const text = (grid: string[][]): string[] => grid.map((row) => row.join("").trimEnd());
  return {
    vt, predictor, clock, state,
    server: (bytes) => write(bytes, ++received),
    arrive: (bytes) => { queued.push({ seq: ++received, bytes }); },
    parse: () => { for (const { seq, bytes } of queued.splice(0)) write(bytes, seq); },
    replay: (bytes) => { const seq = ++received; predictor.drop(); write(bytes, seq, false); },
    type: (data, predictable = true) => predictor.typed(data, predictable),
    frame(): Drawn {
      const patch = predictor.frame();
      const grid = serverRows();
      for (const [y, row] of patch.rows) for (const cell of row) grid[y]![cell.x] = cell.text;
      const { x, y } = vt.screenCursor();
      return { patch, rows: text(grid), cursor: patch.cursor ?? { x, y } };
    },
    screen: () => text(serverRows()),
    dispose: () => vt.dispose(),
  };
}

/** the cells a patch draws, as `y:x:text` strings, row by row */
export function patchCells(patch: PredictionPatch): string[] {
  return [...patch.rows].flatMap(([y, row]) => row.map((cell) => `${y}:${cell.x}:${cell.text}`));
}
