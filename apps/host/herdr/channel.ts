import { homedir } from "node:os";
import { join } from "node:path";
import { liveSessionsRefused, sameSocket } from "../../../packages/hc/test-session.ts";

/**
 * What every way to the runtime shares, whichever answers: the address a caller names it by, the failure it reports,
 * the limits of one line and the frames of an events subscription. The client (client.ts) reaches the runtime through
 * the selector (runtime-select.ts): herdr-core served in this process (wire.ts), or herdr over its socket
 * (legacy/socket.ts).
 */
/** herdr's default socket: ~/.config/herdr on Unix, %APPDATA%\herdr on Windows. */
export function herdrSocketPath(): string {
  if (process.env.HERDR_SOCKET) return process.env.HERDR_SOCKET;
  if (process.platform === "win32") return `${process.env.APPDATA ?? ""}\\herdr\\herdr.sock`;
  return `${process.env.HOME ?? ""}/.config/herdr/herdr.sock`;
}

/**
 * A process that names a test session never reaches herdr's default socket, the user's own session:
 * a script whose scripts/test-herdr.ts import Bun dropped (its binding unused) would otherwise create,
 * type into and close panes there. Both homes count (HOME may be changed for a fixture after the
 * socket was chosen), and every spelling of the same socket.
 * The XDG_CONFIG_HOME that counts is the one the test run started with (scripts/test-herdr.ts records
 * it in OVIS_TEST_USER_XDG_CONFIG_HOME, and children inherit it), not one a test gave a child of its
 * own: refusing that would refuse the test's own herdr. Without the record, this process's own counts.
 */
export function refuseLiveHerdr(socketPath: string, env: Record<string, string | undefined> = process.env): void {
  if (!liveSessionsRefused(env)) return;
  const homes = [...new Set([env["HOME"], homedir()].filter((home): home is string => Boolean(home)))];
  const config = env["OVIS_TEST_USER_XDG_CONFIG_HOME"] ?? env["XDG_CONFIG_HOME"];
  const defaults = [
    ...homes.map((home) => join(home, ".config", "herdr", "herdr.sock")),
    ...(config ? [join(config, "herdr", "herdr.sock")] : []),
    ...(process.platform === "win32" && env["APPDATA"] ? [`${env["APPDATA"]}\\herdr\\herdr.sock`] : []),
  ].map(sameSocket);
  if (defaults.includes(sameSocket(socketPath))) {
    throw new HerdrError("live_herdr_refused", `HERDR_TEST_SESSION=${env["HERDR_TEST_SESSION"]} is set, but this call would reach the user's own herdr at ${socketPath}: import scripts/test-herdr.ts for its effect (import "./test-herdr.ts"), or set OVIS_ALLOW_LIVE_HERDR=1`);
  }
}

/**
 * The machine profile's check of a herdr socket before each connection to it, set once it pins its session
 * (apps/host/services/machines/machine-profile.ts): the address to use instead, where nothing listens, while the socket fails it.
 * An ordinary server sets none.
 */
let socketCheck: ((socketPath: string) => string) | null = null;
export function checkHerdrSockets(check: (socketPath: string) => string): void { socketCheck = check; }
/** Where a connection to herdr, or a herdr command it starts, goes: `socketPath`, unless the profile's check refuses it. */
export function checkedHerdrSocket(socketPath: string): string { return socketCheck?.(socketPath) ?? socketPath; }

export class HerdrError extends Error {
  readonly code: string;
  declare readonly fromReply: boolean;
  declare readonly failedCall?: true;
  declare readonly outcome?: string;

  constructor(code: string, message: string, fromReply = false, failedCall = false, outcome?: string) {
    super(message);
    this.name = "HerdrError";
    this.code = code;
    Object.defineProperty(this, "fromReply", { value: fromReply, enumerable: false });
    if (failedCall) markFailedCall(this);
    if (outcome !== undefined) Object.defineProperty(this, "outcome", { value: outcome, enumerable: false });
  }
}

export function markFailedCall(error: HerdrError): void { Object.defineProperty(error, "failedCall", { value: true, enumerable: false }); }

export type HerdrFailureView = (error: HerdrError) => { code: string; message: string };
export function herdrFault(error: HerdrError, view: HerdrFailureView | undefined): { code: string; message: string } {
  return view !== undefined && error.failedCall === true ? view(error) : { code: error.code, message: error.message };
}
export function faultOf(error: unknown, code: string, view: HerdrFailureView | undefined): { code: string; message: string } {
  if (error instanceof HerdrError) return herdrFault(error, view);
  return { code, message: view !== undefined ? view(new HerdrError(code, "")).message : error instanceof Error ? error.message : String(error) };
}

/**
 * The most bytes one herdr line may hold before its newline, checked before anything is decoded.
 * herdr's schema sets no finite maximum for a reply (`PaneReadResult.text` is an unbounded string,
 * `PaneReadParams.lines` a uint32, and a snapshot grows with every pane), so these are the bridge's
 * supported ceilings, not herdr's. Sizing evidence: the largest ANSI pane fixture
 * (apps/host/fixtures/opencode-autocomplete-2.0.32-ansi-third-selected.ansi, 40 rows) is 10,466 bytes,
 * 12,742 once JSON-escaped (about 319 bytes a row); the bridge's largest fixed read is 400 recent rows
 * (apps/host/agents/codex/codex.ts), about 128 KB at that rate. A schema-complete snapshot of 25 workspaces, 200 tabs
 * and 2,000 panes, with every pane's agent and every tab's layout, is 3,598,115 bytes of JSON; its
 * reply line adds 58 bytes of envelope, the request id and the newline, 3,598,174 bytes plus the id
 * (under 3,598,200; about 1,800 bytes a pane; apps/host/herdr/seam.test.ts builds it and checks this sum).
 * Twice each of those stays far below the floors, so the floors stand: 64 MiB for pane.read,
 * pane.selection.read (any range of the same history pane.read reads) and session.snapshot
 * (apps/host/herdr/seam.test.ts answers each at exactly that size), 16 MiB for every other reply and
 * for each line of an event stream. A subscription has no lifetime total: only each of its lines
 * is bounded.
 */
export const LARGE_REPLY_BYTES = 64 * 1024 * 1024;
export const LINE_BYTES = 16 * 1024 * 1024;
export const LARGE_REPLY_METHODS = new Set(["pane.read", "pane.selection.read", "session.snapshot"]);

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export interface HerdrSubscription {
  type: string;
  pane_id?: string;
  [key: string]: unknown;
}

export interface EventFrame {
  event?: string;
  data?: Record<string, unknown>;
}

export interface SubscribeHandlers {
  onEvent: (frame: EventFrame) => void;
  onStarted?: () => void;
  onError?: ((err: Error) => void) | undefined;
  onClose?: () => void;
}

export interface Subscription {
  close: () => void;
}
