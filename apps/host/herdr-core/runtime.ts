import { join } from "node:path";
import { chmodSync, lstatSync, mkdirSync, realpathSync } from "node:fs";
import { type AdapterOptions, coreWire } from "./core-wire.ts";
import { serveWire } from "../herdr/wire.ts";
import { holdPresence, type Presence } from "../platform/presence.ts";
import { HcConnection, HcReplyError } from "../../../packages/hc/connection.ts";
import { spawnHcConnect } from "./hc-connect.ts";
import { MachineScopedConnection } from "./machine-scope.ts";
import { SeenMarker } from "../../../packages/hc/seen-label.ts";
import { editHcConfig, hcConfigPath, withHistoryMb } from "./hc-config.ts";
import { restoreScreenSupported, writeRestoreScreen } from "./restore-screen.ts";
import { answeredTerminalEnv, coreEnvironment, coreStartEnv, fixCoreEnvironment, terminalEnvFor, userTerminalEnv } from "./terminal-env.ts";
import { existsSync } from "node:fs";
import { createConnection } from "node:net";
import { coreSocket } from "../../../packages/hc/core-socket.ts";
import { herdrSocketPath } from "../herdr/client.ts";
import { BUNDLED_PROBE_TIMEOUT_MS, findHc, type FoundHc } from "./discovery.ts";
import { adapterAddress } from "./pipe.ts";
import { HERDR_CORE, serveRuntime } from "../runtime/capabilities.ts";
import { holdStateFolder, refuseStateFolderEntry, StateFolderRefusal, stateFolderEntry } from "../platform/state-folder.ts";
import type { RuntimeName } from "../../../packages/protocol/machines.ts";

export type Runtime = RuntimeName;

let chosen: Runtime | null = null;

export function setRuntime(runtime: Runtime | null): void {
  chosen = runtime;
}

export function runtime(): Runtime {
  if (chosen !== null) return chosen;
  const value = process.env["OVIS_RUNTIME"];
  if (value === undefined || value === "" || value === "herdr") return "herdr";
  if (value === "herdr-core") return value;
  throw new Error(`OVIS_RUNTIME=${value} is not a runtime Ovis knows: use herdr (the default) or herdr-core`);
}

let found: string | null = null;

let search: (() => Promise<FoundHc | null>) | null = null;
let recovering: Promise<void> | null = null;
let lost = false;
/** a search that found nothing is not run again sooner: each one runs the login shell and every candidate */
const RECOVERY_GAP_MS = 10_000;
let searchedAt = 0;
/** what hcBin answers meanwhile: a path that cannot exist (/dev/null is no folder), so nothing unverified runs */
export const HC_MOVED = "/dev/null/herdr-core-moved";

/**
 * Once an update moved the one found, nothing but a freshly verified hc is handed out: the start's
 * own search runs again (the login shell's PATH included, every candidate asked `--version`
 * afresh), and until it finds one this answers HC_MOVED, which no spawn can run, so even a file
 * that reappears at the old path is not run unchecked.
 */
export function hcBin(): string {
  if (found !== null && search !== null && !lost && !existsSync(found)) lost = true;
  if (lost && search !== null && recovering === null && Date.now() - searchedAt >= RECOVERY_GAP_MS) {
    const again = search;
    searchedAt = Date.now();
    recovering = again().then((core) => {
      if (core !== null && search === again) { found = core.bin; lost = false; }
    }, () => {}).finally(() => { recovering = null; });
  }
  if (lost) return HC_MOVED;
  return found ?? (process.env["OVIS_HC_BIN"] || "hc");
}

export function hcRecovery(): Promise<void> | null {
  return recovering;
}

/**
 * herdr-core itself could not be found, started or reached. The only failure a found or saved herdr-core falls back
 * to herdr from (runtime-start.ts): any other start error, a refused state folder above all, stops the server.
 */
export class CoreStartFailed extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "CoreStartFailed";
  }
}

export class NoHerdrCoreError extends CoreStartFailed {
  constructor(message: string) {
    super(message);
    this.name = "NoHerdrCoreError";
  }
}

export function hcMachine(): { name: string; id: string } | null {
  const name = process.env["OVIS_HC_MACHINE"];
  const id = process.env["OVIS_HC_MACHINE_ID"];
  return name && id ? { name, id } : null;
}

export function hcEnv(): Record<string, string | undefined> | undefined {
  const kept = process.env["OVIS_HC_ENV"];
  return kept ? { ...process.env, ...(JSON.parse(kept) as Record<string, string>) } : undefined;
}

export function coreSocketPath(): string {
  return coreSocket({ env: hcEnv() ?? process.env }).path;
}

/**
 * The core that tells one herdr from the next, for what is kept per herdr (drafts, lens, finishes), while HERDR_SOCKET
 * names this runtime's adapter: that socket is made anew by every server start while the core and its terminals live
 * on. It is the core `hc connect` reached as the runtime started, fixed then as the adapter's address is: its socket as
 * hc names it and the pid it answered with, so a core behind a file that outlived another (a tunnel, an inode a
 * remount gave out again) is still another. null where HERDR_SOCKET's own file says it: another runtime, another
 * machine's terminals, Windows (the core's named pipe has no file), or a core that did not answer at the start.
 */
export function coreIdentity(): { socket: string; pid: number } | null {
  return reached !== null && herdrSocketPath() === adapterSocket ? reached : null;
}

/** how long a start waits for the core to say its pid; past it the adapter's socket names the herdr, as before herdr-core had one */
const REACHED_TIMEOUT_MS = 5_000;

async function reachedCore(hc: HcConnection): Promise<{ socket: string; pid: number } | null> {
  try {
    return { socket: coreSocketPath(), pid: (await hc.call("server.status", {}, REACHED_TIMEOUT_MS)).pid };
  } catch (error) {
    // a core that cannot be reached at all is reported by every call the server makes to it; one that answers without its pid only here
    if (error instanceof HcReplyError) console.warn(`[herdr-core] the core did not say its pid (${error.message}): drafts and views are kept for this server's run only`);
    return null;
  }
}

/**
 * Whether a core answers on `path`: a connect, not the file, decides, as a core that crashed or was
 * killed leaves its socket file (on macOS in the state folder, also across a reboot).
 */
function coreAnswers(path: string): Promise<boolean> {
  return new Promise((resolve) => {
    const probe = createConnection(path);
    const done = (answers: boolean) => { probe.destroy(); resolve(answers); };
    probe.setTimeout(1000, () => done(false));
    probe.once("connect", () => done(true));
    probe.once("error", () => done(false));
  });
}

/** HERDR_SOCKET as this process had it before startRuntime pointed it at the adapter (null until then): a core `hc connect` starts hands its env to every pane */
let herdrSocketBefore: { HERDR_SOCKET: string | undefined } | null = null;
let adapterSocket: string | null = null;
let reached: { socket: string; pid: number } | null = null;

let terminalEnvironment: Record<string, string> = {};
/** a running core's environment is fixed once per server (fixCoreEnvironment), never again after its restart */
let coreEnvironmentFixed = false;
let coreFix: Promise<void> = Promise.resolve();
export function coreEnvironmentSettled(): Promise<void> {
  return coreFix;
}

let connection: HcConnection | null = null;

let marker: SeenMarker | null = null;

export function coreSeenMarker(): SeenMarker {
  marker ??= new SeenMarker(coreConnection());
  return marker;
}

const REMOTE_HC_TIMEOUT_MS = 30_000;

export function coreConnection(): HcConnection {
  const spawn = () => spawnHcConnect(hcBin(), coreStartEnv({ ...(hcEnv() ?? process.env), ...herdrSocketBefore }, terminalEnvironment));
  const machine = hcMachine();
  connection ??= machine === null ? new HcConnection(spawn) : new MachineScopedConnection(spawn, machine.name, machine.id, { timeoutMs: REMOTE_HC_TIMEOUT_MS });
  return connection;
}

/**
 * Sets hc's `restore_screen` (restore-screen.ts) to the person's choice, on this PC's own core only, where it has the
 * key (hc 0.1.23) and its settings file is the one `hc help` names (Linux, macOS). Nothing else is written.
 */
export async function coreRestoreScreen(on: boolean): Promise<void> {
  if (runtime() !== "herdr-core" || connection === null || hcMachine() !== null || (process.platform !== "linux" && process.platform !== "darwin")) return;
  if (!restoreScreenSupported((await connection.hello()).version)) return;
  writeRestoreScreen(hcConfigPath(hcEnv() ?? process.env), on);
}

/**
 * Writes hc's `history_mb` (hc-config.ts withHistoryMb) where this PC's own core's settings file names none, as
 * coreRestoreScreen writes its key. hc starts the terminals that come after with it; a running hc is not restarted.
 */
export function coreHistoryBudget(): void {
  if (runtime() !== "herdr-core" || connection === null || hcMachine() !== null || (process.platform !== "linux" && process.platform !== "darwin")) return;
  editHcConfig(hcConfigPath(hcEnv() ?? process.env), withHistoryMb);
}

/** A herdr-core this server serves: the address its calls name (HERDR_SOCKET), and its stop, which may first let the labels it is writing finish. */
export interface ServedRuntime {
  socketPath: string;
  stop: (options?: { drain?: boolean }) => void | Promise<void>;
}

/**
 * What herdr-core reads off this PC's agents, handed in by the entry: the two OpenCode readers the adapter is given
 * (AdapterOptions) and the maker of the resume reports (null where this PC's processes cannot be read). Neither is
 * called for another machine's terminals.
 */
export interface RuntimeAgents {
  adapter: Required<Omit<AdapterOptions, "otherMachine" | "platform" | "processTable" | "terminalEnv">>;
  resumeReports: (hc: HcConnection, platform: NodeJS.Platform) => { start(): void; stop(): void } | null;
}

export async function startRuntime(stateDirGiven: string, agents: RuntimeAgents, find: (onRefused?: (bin: string, reason: string) => void) => Promise<FoundHc | null> = (onRefused) => findHc(onRefused ? { onRefused } : {}),
  terminalEnv: () => Promise<Record<string, string>> = () => userTerminalEnv(hcEnv() ?? process.env)): Promise<ServedRuntime | null> {
  if (runtime() !== "herdr-core") return null;
  const platform = process.platform;
  if (platform !== "linux" && platform !== "darwin" && platform !== "win32") {
    throw new Error(`OVIS_RUNTIME=herdr-core is served on Linux, macOS and Windows, not ${platform}`);
  }
  // The terminals' environment is read while hc is looked for (both run a login shell); another machine's
  // terminals are not this PC's user's, and keep that machine's own.
  const failed = (error: unknown): Record<string, string> => {
    console.warn(`[herdr-core] terminals start without the login shell's environment: ${error instanceof Error ? error.message : String(error)}`);
    return {};
  };
  const reading = hcMachine() === null ? terminalEnv().catch(failed) : Promise.resolve({});
  const unix = platform !== "win32";
  const stateDir = stateFolderEntry(stateDirGiven, platform);
  // this start's hold on the state folder, let go of by its own failure or stop only
  let release: () => void = () => {};
  let address: string;
  // a server of the previous version takes no lock: its adapter's socket (or this version's presence) says it serves the
  // folder. Asked before this server reaches the core, so a refused start restarts nothing there
  const refuseServedAddress = async (): Promise<string> => {
    // on Windows the pipe is named after the folder itself: a junction or a short (8.3) spelling of it names the same pipe
    const at = adapterAddress(unix ? stateDir : realpathSync.native(stateDir), platform);
    if (await coreAnswers(at)) throw new StateFolderRefusal("Another Ovis owns this state directory: the herdr-core socket is still listening");
    return at;
  };
  try {
    // the folder as it is now is checked before the core is looked for, so no failure to find one (a core gone since the
    // server's choice included) skips a refusal: a server only ever falls back to herdr on a folder found safe. Read
    // only, so a start that finds no core makes nothing
    if (lstatSync(stateDir, { throwIfNoEntry: false }) !== undefined) {
      refuseStateFolderEntry(stateDir, platform);
      await refuseServedAddress();
    }
    // before the first `hc connect`: the plugin's or a service's PATH may not hold hc, or hold another one
    const refused: string[] = [];
    const core = await find((bin, reason) => { refused.push(`${bin}: ${reason}`); });
    if (core === null) {
      const passedOver = refused.length === 0 ? "" : ` Passed over as another account could change them: ${refused.join("; ")}. ${unix ? "Make the folder yours alone (`chmod g-w <folder>`)" : "Keep hc inside your profile folder"} or set OVIS_HC_BIN to the hc you trust.`;
      const named = process.env["OVIS_HC_BIN"];
      if (named && process.env["OVIS_HC_BIN_BUNDLED"] === "1") throw new NoHerdrCoreError(`no herdr-core found: the app's own hc (OVIS_HC_BIN=${named}) did not answer \`--version\` with \`hc …\` within ${BUNDLED_PROBE_TIMEOUT_MS / 1000}s, nor did herdr-core or hc in ~/.local/bin, /opt/homebrew/bin, /usr/local/bin, mise, Nix, cargo, the PATH or the login shell's PATH. Reinstall the app, or install herdr-core (https://herdr.dev/core).${passedOver}`);
      if (named) throw new NoHerdrCoreError(`no herdr-core found: OVIS_HC_BIN (${named}) did not answer \`--version\` with \`hc …\`, and no other hc is run while it is set. Fix OVIS_HC_BIN or unset it.${passedOver}`);
      throw new NoHerdrCoreError(`no herdr-core found: no OVIS_HC_BIN, nor herdr-core or hc in ~/.local/bin, /opt/homebrew/bin, /usr/local/bin, mise, Nix, cargo, the PATH or the login shell's PATH, answered \`--version\` with \`hc …\` (one in a folder another account can change is not run). Install herdr-core (https://herdr.dev/core) or set OVIS_HC_BIN to its full path.${passedOver}`);
    }
    // the app's own hc did not answer: say which one runs instead, once, as the server starts
    if (core.insteadOf) console.warn(`[herdr-core] the app's own hc (${core.insteadOf}) did not answer \`--version\` within ${BUNDLED_PROBE_TIMEOUT_MS / 1000}s; using ${core.bin} (hc ${core.version}) instead`);
    found = core.bin;
    search = find;
    // the folder this start makes or keeps is checked again, then made the owner's alone before it is opened to be
    // held: an owner's folder it may not read is repaired, not refused
    mkdirSync(stateDir, { recursive: true, mode: 0o700 });
    // a link, a junction or another account's folder is refused before anything is changed (its lock never follows one
    // either), so that refusal changes nothing
    refuseStateFolderEntry(stateDir, platform);
    // made the owner's alone before it is opened to be held: an owner's folder it may not read is repaired, not refused
    if (unix) chmodSync(stateDir, 0o700);
    // one server serves herdr-core from a state folder: a second one's labels, resumes and moves would race the first's.
    // Taken before this server touches the core; the adapter's socket still refuses a server of the previous version,
    // which takes no such lock
    release = holdStateFolder(stateDir, platform);
    address = await refuseServedAddress();
  } catch (error) {
    // the hold this start took is let go of with its failure, so a later start in this process begins afresh
    const letGo = release;
    release = () => {};
    try { letGo(); }
    catch (releaseError) { console.warn(`[herdr-core] a failed start did not let go of the state folder: ${releaseError instanceof Error ? releaseError.message : String(releaseError)}`); }
    await reading;
    throw error;
  }
  let core: ReturnType<typeof coreWire> | null = null;
  let unserve: (() => void) | null = null;
  let presence: Presence | null = null;
  let resumes: ReturnType<RuntimeAgents["resumeReports"]> = null;
  let hc: HcConnection | null = null;
  let coreRuns = false;
  try {
    // a core this server's `hc connect` may start keeps the environment it is started in: wait for the read.
    // One already running has its own, and its terminals wait for the read themselves (terminalEnvFor), so
    // the server does not wait on a slow profile at its start
    coreRuns = await coreAnswers(coreSocketPath());
    if (!coreRuns) terminalEnvironment = await reading;
    // the line to the core and its answers: what fails here is herdr-core itself (CoreStartFailed), which a found or
    // saved herdr-core falls back to herdr from; nothing else in this start is
    try {
      hc = coreConnection();
      const reached_ = hc;
      if (coreRuns) void reading.then((env) => { if (connection === reached_) terminalEnvironment = env; });
      // herdr-core's answers (core-wire.ts): this server's own calls reach them in this process at the address
      // (apps/host/herdr/wire.ts), and nothing of herdr-core listens for another process
      core = coreWire(hc, (terminal, turn, labels) => coreSeenMarker().observe(terminal, turn, labels),
        // another machine's OpenCode keeps its sessions there: none of its panes is bound to one here
        hcMachine() !== null ? { otherMachine: true } : { ...agents.adapter, terminalEnv: terminalEnvFor(hc, reading, hcEnv() ?? process.env, coreEnvironment, unix ? join(stateDir, "shell") : undefined) });
    } catch (error) {
      throw new CoreStartFailed(`herdr-core could not be reached: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
    }
    // A presence at the address (platform/presence.ts), which speaks nothing, is what an SSH peer checks and what keeps a
    // server of the previous version, which takes no folder lock, out: its probe (POSIX) or its bind (a Windows pipe)
    // finds it held
    presence = await holdPresence(address, platform);
    unserve = serveWire(address, core.wire);
    // how its Claude or Codex comes back after hc lost a kept terminal, read off this PC's processes: another machine's are not here
    resumes = hcMachine() === null ? agents.resumeReports(hc, platform) : null;
    if (herdrSocketBefore === null || process.env["HERDR_SOCKET"] !== adapterSocket) herdrSocketBefore = { HERDR_SOCKET: process.env["HERDR_SOCKET"] };
    adapterSocket = address;
    process.env["HERDR_SOCKET"] = address;
    // before the server reads its first snapshot: what it names the herdr by is fixed for the run
    reached = unix && hcMachine() === null ? await reachedCore(hc) : null;
    serveRuntime(HERDR_CORE);
    // its first call starts `hc connect`, which takes HERDR_SOCKET as it was before the adapter's (herdrSocketBefore)
    resumes?.start();
  } catch (error) {
    // a start that fails leaves nothing it started: no adapter, no line to the core, no hold on the folder, so a later
    // start in this process begins afresh. The start's own failure is what the caller is told; one in cleaning up
    // after it is logged
    resumes?.stop();
    unserve?.();
    if (presence !== null) await Promise.resolve().then(() => presence!.stop()).catch((stopError: unknown) => console.warn(`[herdr-core] a failed start's presence did not stop: ${stopError instanceof Error ? stopError.message : String(stopError)}`));
    if (core !== null) await Promise.resolve().then(() => core!.stop()).catch((stopError: unknown) => console.warn(`[herdr-core] a failed start's answers did not stop: ${stopError instanceof Error ? stopError.message : String(stopError)}`));
    try { finish(); }
    catch (cleanupError) { console.warn(`[herdr-core] a failed start did not let go of everything: ${cleanupError instanceof Error ? cleanupError.message : String(cleanupError)}`); }
    throw error;
  }
  const won = hc!;
  // only a start that won the folder and its address reaches the core to fix its environment
  // a core someone else started (an agent's `hc server start`) hands its own NO_COLOR or short PATH to the terminals hc
  // starts by itself: restarted once with the login's, its programs running on, where the login shell was read
  if (coreRuns && unix && hcMachine() === null && !coreEnvironmentFixed) {
    coreEnvironmentFixed = true;
    coreFix = reading.then(async () => {
      const source = hcEnv() ?? process.env;
      const read = answeredTerminalEnv(source);
      if (read === null || connection !== won) return;
      // the read keeps only what differs from this server's own: a PATH it left out is this server's
      const login = { ...(source["PATH"] ? { PATH: source["PATH"] } : {}), ...read };
      if (await fixCoreEnvironment(won, login)) console.log("[herdr-core] restarted the running core with the login shell's PATH and colour; its programs kept running");
    }).catch((error: unknown) => console.warn(`[herdr-core] the running core's environment could not be fixed: ${error instanceof Error ? error.message : String(error)}`));
  }
  const held = presence;
  const answers = core!;
  const unserved = unserve!;
  const served = address!;
  return {
    socketPath: served,
    stop: (options) => {
      resumes?.stop();
      let drained: void | Promise<void>;
      try {
        unserved();
        held?.stop();
        // the labels it is still writing are let finish first when asked to (sessionLabeler's drain)
        drained = answers.stop(options);
      }
      catch (error) { finish(); throw error; }
      if (drained) return drained.finally(finish);
      finish();
    },
  };

  function finish(): void {
    // the hold is let go of last, whatever else fails: the folder is free only once nothing of this start is left
    const letGo = release;
    release = () => {};
    try { hc?.close(); }
    finally {
      clearRun();
      letGo();
    }
  }

  function clearRun(): void {
    connection = null;
    marker = null;
    terminalEnvironment = {};
    serveRuntime(null);
    reached = null;
    found = null;
    search = null;
    lost = false;
    searchedAt = 0;
  }
}
