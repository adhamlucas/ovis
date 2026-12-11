/**
 * Typing drawn before the pane echoes it. While a shell's line editor reads a line, a key that left
 * (terminalTyping.ts sendTyped) is drawn at once as a guess the renderer paints over libghostty's cells
 * (ghostty/renderer.ts setPatch); nothing is ever written into the terminal, so its history, copy, search and screen
 * reads only see the pane's own bytes.
 *
 * Only the line editor's keys are guessed: bash's readline (5.1 and later), zsh's ZLE and fish turn bracketed paste
 * (DECSET 2004) on while they read a line and off before they run it, so a read outside them (sudo, getpass, ssh, a
 * script's `read -s`) has it off and nothing typed there is ever guessed. Bracketed paste going off ends every guess in
 * that same draw, even when it comes back on within the same write.
 *
 * Guesses come in epochs (the idea Mosh published). A new epoch's guesses are kept but not drawn until its first guess
 * is seen echoed: output received after that key went out, from the pane's current stream and not a replay, shows its
 * character in its cell and moves the cursor past it. Nothing is drawn while output that arrived is not parsed yet, while
 * another viewer may be typing (another device on the pane, input this page did not type), and a terminal reset or such
 * input ends the epoch. A guess the screen contradicts (a cell the cursor passed that shows anything else, a blank included) or one
 * older than four echo round trips ends the epoch in the frame that shows it; a drawn epoch that ends so stops all
 * guessing until the next prompt, the line editor having stopped and started again. Only printable ASCII, Backspace,
 * raw Left and Right, and Home and End are guessed; any other key, a paste, or output that leaves the row ends the epoch.
 */
import type { ReadTimers } from "../secretScreen.ts";

export type PredictiveEcho = "auto" | "always" | "off";
export const PREDICTIVE_ECHO_CHOICES: readonly PredictiveEcho[] = ["auto", "always", "off"];

export interface PredictCell { readonly text: string; readonly width: number }

/** What the predictor reads of the terminal: the live screen (not a view scrolled back), its gates and the setting. */
export interface PredictScreen {
  /** the pane's cursor on the live screen, or null while the view is scrolled back (guesses are then hidden, not dropped) */
  cursor(): { readonly x: number; readonly y: number } | null;
  /** one row of the live screen, every column, "" for a blank cell: read once a decision */
  row(y: number): readonly PredictCell[];
  /** a guess may be drawn: the normal screen, the cursor shown, no synchronized update, no masked prompt, no composition,
   *  and a pane this device types into (not watched, mirrored, followed, recovering, an agent's, or holding a draft) */
  open(): boolean;
  /** the program has bracketed paste on: a shell's line editor is reading a line */
  lineEditor(): boolean;
  /** how many times the program turned bracketed paste off: a count that moved means the line editor stopped */
  lineEditorEnds(): number;
  /** the receive number of the last output frame that arrived for the pane (replays and other streams end guesses as they arrive) */
  received(): number;
  /** the highest receive number whose frame is parsed: behind received(), the screen is older than what arrived */
  parsed(): number;
  /** a count that moves when the pane's screen or its typists change: a terminal reset, input this page did not type,
   *  another client sizing it */
  lifetime(): number;
  /** another device may be typing into the pane (it watches it, sizes it, or sent input this page did not type): nothing is drawn */
  shared(): boolean;
  /** the receive number of the last live frame that turned bracketed paste on: a prompt the line editor drew anew */
  lineEditorStarted(): number;
  mode(): PredictiveEcho;
  requestFrame(): void;
}

/** why guesses are drawn or not, for Settings: `active` draws them once a line is confirmed */
export type PredictStatus = "active" | "off" | "viewer" | "editor" | "fast";

export interface PredictedCell { readonly x: number; readonly text: string }
/** what a frame draws over the screen: guessed cells by row, and the cursor where the guesses leave it, if elsewhere */
export interface PredictionPatch {
  readonly rows: ReadonlyMap<number, readonly PredictedCell[]>;
  readonly cursor: { readonly x: number; readonly y: number } | null;
}
export const NO_PREDICTION: PredictionPatch = { rows: new Map(), cursor: null };

/** Auto draws guesses once the echo round trip is above this, and stops only once it is below AUTO_OFF_MS */
const AUTO_ON_MS = 60;
const AUTO_OFF_MS = 30;
const EXPIRY_MIN_MS = 250;
/** the composition echo hold's cap (composition.ts ECHO_CAP_MS), also the expiry before any round trip was measured */
const EXPIRY_MAX_MS = 2500;
/** what a masked field prints for each key: never proof that the pane echoes what was typed */
const MASKS = new Set(["*", "\u2022"]);

type Edit = { readonly kind: "insert"; readonly text: string } | { readonly kind: "erase" | "left" | "right" | "home" | "end" };
/** a Map, so text that names an object property (`constructor`) is no key */
const KEYS: ReadonlyMap<string, Exclude<Edit["kind"], "insert">> = new Map([
  ["\x7f", "erase"], ["\b", "erase"], ["\x1b[D", "left"], ["\x1bOD", "left"], ["\x1b[C", "right"], ["\x1bOC", "right"],
  ["\x1b[H", "home"], ["\x1bOH", "home"], ["\x1b[1~", "home"], ["\x01", "home"], ["\x1b[F", "end"], ["\x1bOF", "end"], ["\x1b[4~", "end"], ["\x05", "end"],
]);

function editOf(data: string): Edit | null {
  if (/^[\x20-\x7e]$/.test(data)) return { kind: "insert", text: data };
  const kind = KEYS.get(data);
  return kind === undefined ? null : { kind };
}

const textAt = (row: readonly PredictCell[], x: number): string => row[x]?.text || " ";

interface Guess {
  readonly text: string;
  /** what the cell showed before any guess of the epoch */
  readonly original: string;
  /** the epoch's earlier guesses for the cell, in order: an echo still on its way may show one of them first */
  readonly earlier: readonly string[];
  /** how many of `earlier` the cell was seen to show: a match with one still ahead may be its echo, not this guess's */
  seen: number;
  /** the epoch's first guess, its cell changing to it: seen echoed, it proves the pane echoes */
  readonly witness: boolean;
  readonly sentAt: number;
  /** the receive number when the key went out: only output received after it can echo it */
  readonly after: number;
  expires: number | null;
}

interface Epoch {
  readonly y: number;
  /** the cursor's column when the epoch began, where the line being edited starts */
  readonly anchor: number;
  /** the row's text left of the anchor, the prompt: output that changes it is no echo */
  readonly prompt: string;
  /** the line editor's stops and the pane's lifetime when the epoch began: either moving ends it */
  readonly editorEnds: number;
  readonly lifetime: number;
  confirmed: boolean;
  edits: number;
  /** the guessed text from the anchor to the last column, the guessed cursor in it, and where the typed text ends
   *  (a typed trailing space counts, unused columns do not) */
  line: readonly string[];
  cur: number;
  end: number;
  readonly guesses: Map<number, Guess>;
  cursorExpires: number | null;
  cursorPending: boolean;
}

type State =
  | { readonly kind: "idle" }
  | { readonly kind: "epoch"; readonly epoch: Epoch }
  /** after a drawn guess was wrong, until the line editor stops and reads a line again (`editorEnds` moves) */
  | { readonly kind: "suspended"; readonly editorEnds: number };
const IDLE: State = { kind: "idle" };

const knownEnd = (line: readonly string[]): number => {
  let end = line.length;
  while (end > 0 && line[end - 1] === " ") end--;
  return end;
};

export class EchoPredictor {
  private state: State = IDLE;
  private srtt: number | null = null;
  private autoOn = false;
  private timer: unknown = null;
  private shownStatus: PredictStatus = "off";
  /** the receive number when the last epoch ended (or the pane was attached): only a prompt drawn after it starts one */
  private promptAfter = 0;

  constructor(private readonly screen: PredictScreen, private readonly timers: ReadTimers) {}

  /** a key that left for the pane (`predictable`: plain typing entered as such, not a chord, a paste or a named key) */
  typed(data: string, predictable: boolean): void {
    if (this.screen.mode() === "off" || !this.screen.lineEditor() || this.screen.shared()) { this.drop(); return; }
    this.resume();
    switch (this.state.kind) {
      case "suspended": return;
      case "idle": case "epoch": break;
    }
    const edit = predictable ? editOf(data) : null;
    const current = this.state.kind === "epoch" && this.state.epoch.editorEnds === this.screen.lineEditorEnds()
      && this.state.epoch.lifetime === this.screen.lifetime() ? this.state.epoch : null;
    // an epoch the screen or another typist made stale ends here, before a draw finds it: no replacement on the old prompt
    if (this.state.kind === "epoch" && current === null) this.end();
    // a screen behind what arrived is no place to start a line from
    // and a new line starts only at a prompt drawn after the last one ended: not on the previous command's late echo
    const fresh = this.screen.parsed() >= this.screen.received() && this.screen.lineEditorStarted() > this.promptAfter;
    const epoch = edit === null ? null : current ?? (fresh ? this.begin() : null);
    if (edit === null || epoch === null || !this.apply(epoch, edit)) { this.drop(); return; }
    this.screen.requestFrame();
  }

  /** Run as a frame is drawn, before its rows are painted: judges the guesses against the screen and returns the patch. */
  frame(): PredictionPatch {
    const mode = this.screen.mode();
    this.shownStatus = mode === "off" ? "off" : this.screen.shared() ? "viewer"
      : !this.screen.lineEditor() ? "editor" : mode === "auto" && !this.autoOn ? "fast" : "active";
    if (mode === "off") { this.end(); return NO_PREDICTION; }
    this.resume();
    const at = this.screen.cursor();
    switch (this.state.kind) {
      case "idle": case "suspended": return NO_PREDICTION;
      // scrolled back, or a screen behind what arrived: hidden, judged once it caught up
      case "epoch": return at === null || this.screen.parsed() < this.screen.received() ? NO_PREDICTION : this.judge(this.state.epoch, at);
    }
  }

  /** why guesses are drawn or not, as the last frame found */
  status(): PredictStatus { return this.shownStatus; }

  /** an epoch waits to be judged: output parsed may change what it draws */
  pending(): boolean { return this.state.kind === "epoch"; }

  /** a new attach, a replay, a resize, a composition: every guess goes in a frame asked for now, and the next key waits;
   *  a stop after a wrong guess stays (only the line editor stopping and starting lifts it). Whether or not a line was
   *  being guessed (Up to recall one starts none), the next line starts only at a prompt drawn after this */
  drop(): void {
    this.promptAfter = this.screen.received();
    if (this.state.kind !== "epoch") return;
    this.end();
    this.screen.requestFrame();
  }

  /** another pane: the round trip measured is that pane's too */
  reset(): void {
    this.drop();
    this.end();
    this.srtt = null;
    this.autoOn = false;
  }

  /** a stop after a wrong guess lasts until the line editor ran a line and reads the next */
  private resume(): void {
    if (this.state.kind === "suspended" && this.state.editorEnds !== this.screen.lineEditorEnds() && this.screen.lineEditor()) this.state = IDLE;
  }

  private begin(): Epoch | null {
    const at = this.screen.cursor();
    if (at === null || !this.screen.open()) return null;
    const row = this.screen.row(at.y);
    const line: string[] = [];
    for (let x = at.x; x < row.length; x++) {
      if (row[x]!.width === 2) return null;
      line.push(textAt(row, x));
    }
    const epoch: Epoch = {
      y: at.y, anchor: at.x, prompt: row.slice(0, at.x).map((cell) => cell.text || " ").join(""), editorEnds: this.screen.lineEditorEnds(), lifetime: this.screen.lifetime(),
      confirmed: false, edits: 0, line, cur: 0, end: knownEnd(line), guesses: new Map(), cursorExpires: null, cursorPending: false,
    };
    this.state = { kind: "epoch", epoch };
    return epoch;
  }

  /** false when the key cannot be guessed (a line about to wrap): the epoch ends */
  private apply(epoch: Epoch, edit: Edit): boolean {
    const next = [...epoch.line];
    let end = epoch.end;
    const from = epoch.cur;
    let cur = from;
    switch (edit.kind) {
      case "insert":
        if (Math.max(end, cur) + 1 >= next.length - 1) return false;
        end = Math.max(end, cur) + 1;
        next.splice(cur++, 0, edit.text);
        next.pop();
        break;
      case "erase":
        if (cur === 0) return true;
        end--;
        next.splice(--cur, 1);
        next.push(" ");
        break;
      case "left": if (cur === 0) return true; cur--; break;
      case "right": if (cur >= end) return true; cur++; break;
      case "home": cur = 0; break;
      case "end": cur = end; break;
    }
    const now = this.timers.now();
    const after = this.screen.received();
    const row = this.screen.row(epoch.y);
    const first = epoch.edits++ === 0 && edit.kind === "insert";
    for (let i = 0; i < next.length; i++) {
      if (next[i] === epoch.line[i]) continue;
      const x = epoch.anchor + i;
      const old = epoch.guesses.get(x);
      const original = old?.original ?? textAt(row, x);
      const earlier = old ? [...old.earlier, old.text] : epoch.line[i] !== original ? [epoch.line[i]!] : [];
      const text = next[i]!;
      const witness = first && i === from && text !== original && !earlier.includes(text) && !MASKS.has(text);
      epoch.guesses.set(x, { text, original, earlier, seen: 0, witness, sentAt: now, after, expires: null });
    }
    epoch.line = next;
    epoch.cur = cur;
    epoch.end = end;
    epoch.cursorPending = true;
    epoch.cursorExpires = null;
    return true;
  }

  private judge(epoch: Epoch, at: { readonly x: number; readonly y: number }): PredictionPatch {
    const row = this.screen.row(epoch.y);
    if (!this.screen.open() || !this.screen.lineEditor() || this.screen.shared() || this.screen.lineEditorEnds() !== epoch.editorEnds
      || this.screen.lifetime() !== epoch.lifetime || at.y !== epoch.y
      || row.slice(0, epoch.anchor).map((cell) => cell.text || " ").join("") !== epoch.prompt) {
      this.end();
      return NO_PREDICTION;
    }
    const now = this.timers.now();
    const parsed = this.screen.parsed();
    const expiry = this.srtt === null ? EXPIRY_MAX_MS : Math.min(EXPIRY_MAX_MS, Math.max(EXPIRY_MIN_MS, 4 * this.srtt));
    let wrong = false;
    for (const [x, guess] of epoch.guesses) {
      guess.expires ??= now + expiry;
      const shown = textAt(row, x);
      const live = parsed > guess.after;
      // the pane wrote this cell after the key went out: the cursor went past it
      const passed = live && at.x > x;
      // an echo on its way may show an earlier guess first; past the cursor, never what the cell showed before them
      const catching = guess.earlier.includes(shown) || (!passed && shown === guess.original);
      const expired = now >= guess.expires;
      // an earlier state seen: the echoes of the older edits are coming in, in order
      const next = live ? guess.earlier.indexOf(shown, guess.seen) : -1;
      // the guess's text is still one of the states ahead: this may be the older edit's echo, not this one's
      const ambiguous = guess.earlier.includes(guess.text, guess.seen);
      if (next >= 0) guess.seen = next + 1;
      // a cell settles only on output received after its key, before its deadline, once no older identical edit is ahead:
      // one that already shows the guess (an erase over a blank) keeps covering it, so an echo on its way never shows through;
      // a match past the deadline goes without confirming or timing anything
      if (shown === guess.text) {
        if (expired) epoch.guesses.delete(x);
        else if (live && !ambiguous) {
          epoch.guesses.delete(x);
          this.sample(now - guess.sentAt);
          if (guess.witness && passed) epoch.confirmed = true;
        }
      } else if (!catching || expired) wrong = true;
    }
    const cursorX = epoch.anchor + epoch.cur;
    if (epoch.cursorPending) {
      epoch.cursorExpires ??= now + expiry;
      if (at.x === cursorX) epoch.cursorPending = epoch.guesses.size > 0;
      else if (now >= epoch.cursorExpires) wrong = true;
    }
    if (wrong) {
      const drawn = epoch.confirmed;
      this.end();
      if (drawn) this.state = { kind: "suspended", editorEnds: this.screen.lineEditorEnds() };
      return NO_PREDICTION;
    }
    this.arm(epoch, now);
    if (!epoch.confirmed || !(this.screen.mode() === "always" || this.autoOn)) return NO_PREDICTION;
    const cells = [...epoch.guesses].sort(([a], [b]) => a - b).map(([x, guess]) => ({ x, text: guess.text }));
    const cursor = epoch.cursorPending && at.x !== cursorX ? { x: cursorX, y: epoch.y } : null;
    return cells.length === 0 && cursor === null ? NO_PREDICTION : { rows: cells.length === 0 ? new Map() : new Map([[epoch.y, cells]]), cursor };
  }

  private sample(ms: number): void {
    this.srtt = this.srtt === null ? ms : this.srtt * 7 / 8 + ms / 8;
    if (this.srtt > AUTO_ON_MS) this.autoOn = true;
    else if (this.srtt < AUTO_OFF_MS) this.autoOn = false;
  }

  /** a frame at the first expiry, so a guess that never comes back is judged without output to draw */
  private arm(epoch: Epoch, now: number): void {
    this.disarm();
    let first = epoch.cursorPending && epoch.cursorExpires !== null ? epoch.cursorExpires : Infinity;
    for (const guess of epoch.guesses.values()) if (guess.expires !== null && guess.expires < first) first = guess.expires;
    if (first === Infinity) return;
    this.timer = this.timers.setTimeout(() => { this.timer = null; this.screen.requestFrame(); }, Math.max(0, first - now));
  }

  private disarm(): void {
    if (this.timer !== null) this.timers.clearTimeout(this.timer);
    this.timer = null;
  }

  /** the epoch or the stop ends with no frame of its own: frame() erases in the draw it is judging */
  private end(): void {
    this.disarm();
    this.state = IDLE;
    this.promptAfter = this.screen.received();
  }
}
