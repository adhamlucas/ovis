/**
 * Agents herdr's agent.start cannot launch (`herdr agent start --kind` lists its
 * kinds; omo, gjc, DeepSeek Harness's dsh-tui and Command Code are not among them). The pane's shell runs the command
 * instead, and the pane's process tree, not the prompt, says when it is up.
 *
 * A Windows pane differs in three ways, each live-verified on a Windows PC (herdr 0.9.3):
 * - its shell is PowerShell or cmd: a quoted path alone is a string there, not a call;
 * - a newline in sent text is a line break in PowerShell's editor (it waits at `>>`): the
 *   command is run by the Enter key;
 * - process_info names only the shell, so the shell's children say whether the agent runs.
 */
import { stat } from "node:fs/promises";
import { basename, isAbsolute, join } from "node:path";
import { HerdrError, paneProcessInfo, paneSendKeys, paneSendText } from "../../herdr/client.ts";
import { isCmdProcess, type SHELL_AGENT_KINDS } from "../../../../packages/hc/agent-identity.ts";
import { isDshProcess } from "../dsh/dsh.ts";
import { isGjcProcess } from "../gjc/gjc-runtime.ts";
import { isOmoProcess, omoProcessIdentity } from "../omo/omo.ts";
import { plainPosixShell, quote, shellCommandLine, type PaneShell } from "../../platform/shell-quote.ts";
import { descendantArgv, windowsProcessTable } from "../../platform/windows-processes.ts";
import { userHome } from "../../../../packages/protocol/user-home.ts";
import { isExecutableFile, loginPathProbe, loginShell, type LoginPathProbe, type LoginPathResult, type LoginShellOptions } from "../../platform/login-shell.ts";
import { AGENT_CATALOG } from "../../../../packages/protocol/agent-catalog.ts";

export const SHELL_AGENTS: Readonly<Record<string, (argv: readonly string[]) => boolean>> = Object.freeze({
  omo: isOmoProcess,
  gjc: isGjcProcess,
  // dsh-tui's host process (node …/@deepseek-harness-tui/dsh-tui/lib/…/host-entry.js), behind its launcher shims
  "dsh-tui": isDshProcess,
  // not on Windows (WINDOWS_SHELL_AGENTS), where `cmd` is cmd.exe
  cmd: isCmdProcess,
} satisfies Record<(typeof SHELL_AGENT_KINDS)[number], (argv: readonly string[]) => boolean>);
/** The shell-started agents known to start on Windows; the others are not offered there. */
const WINDOWS_SHELL_AGENTS = new Set(["omo", "gjc"]);

export function isShellAgentKind(kind: string): boolean { return Object.hasOwn(SHELL_AGENTS, kind); }

/** Where this server finds `kind` on its own PATH; the pane's shell is herdr's child and may carry another PATH. */
export function shellAgentExecutable(kind: string, platform: string = process.platform, path: string = process.env["PATH"] ?? ""): string | null {
  if (!shellAgentOnPlatform(kind, platform)) return null;
  return Bun.which(kind, { PATH: path });
}

function shellAgentOnPlatform(kind: string, platform: string): boolean {
  return platform !== "win32" || WINDOWS_SHELL_AGENTS.has(kind);
}

/** The agents' fixed names (the catalog's binaries) an interactive shell is asked for an alias of (#3727). */
const CATALOG_NAMES = [...new Set(AGENT_CATALOG.flatMap((entry) => entry.detect.binaries))];

/**
 * Set in the environment of every shell agentPathProbe runs: a profile line that starts something
 * that outlives the shell (`eval "$(ssh-agent -s)"`, `tmux new -d`) can skip it there:
 * `[ -n "$OVIS_PATH_PROBE" ] || eval "$(ssh-agent -s)"`.
 */
export const PATH_PROBE_MARKER = "OVIS_PATH_PROBE";

function shellProfiles(shell: string, env: Record<string, string | undefined>): string[] {
  const home = userHome(env);
  const files = (dir: string, names: readonly string[]): string[] => isAbsolute(dir) ? names.map((name) => join(dir, name)) : [];
  switch (basename(shell)) {
    case "zsh":
      return files(env["ZDOTDIR"] || home, [".zshenv", ".zprofile", ".zshrc", ".zlogin"]);
    case "bash":
      return files(home, [".bash_profile", ".bash_login", ".profile", ".bashrc"]);
    case "fish": {
      const config = env["XDG_CONFIG_HOME"];
      return files(config && isAbsolute(config) ? config : isAbsolute(home) ? join(home, ".config") : "", [
        "fish/config.fish", "fish/fish_variables", "fish/conf.d",
      ]);
    }
    default:
      return files(home, [".profile"]);
  }
}

/**
 * How long the interactive shell may take: a .zshrc that loads nvm, Oh My Zsh or conda often takes
 * over the plain login shell's 2 s, the more so while a Mac is still starting its apps.
 */
export const INTERACTIVE_TIMEOUT_MS = 10_000;

/**
 * The PATH a pane's shell starts an agent from: that of an interactive login shell (`-l -i -c`), which
 * also reads what only an interactive shell reads (zsh's .zshrc, where installers and nvm add their
 * folders), then the plain login shell's folders it does not name. A run that read no PATH is run
 * again behind a lookup that comes `rereadGapMs` or more after it ended, which gets the miss at once:
 * a slow first start must not hide the agents only .zshrc names until the server restarts, and a
 * .zshrc that is always slow must not hold every lookup up.
 */
export function agentPathProbe(options: LoginShellOptions & { rereadGapMs?: number; aliases?: readonly string[] }): LoginPathProbe & { reread: () => void; problem: () => string | null } {
  const env: Record<string, string | undefined> = { ...(options.env ?? process.env), [PATH_PROBE_MARKER]: "1" };
  // an alias is set where a pane's shell reads it, the interactive shell's profile (.zshrc, .bashrc)
  const interactive = loginPathProbe({ ...options, env, interactive: true, timeoutMs: options.timeoutMs ?? INTERACTIVE_TIMEOUT_MS, aliases: options.aliases ?? CATALOG_NAMES });
  const login = loginPathProbe({ ...options, env, aliases: [] });
  const gapMs = options.rereadGapMs ?? REREAD_GAP_MS;
  const profiles = shellProfiles(options.shell, env);
  const mtimes = new Map<string, number | null>();
  let revision = 0;
  let checking: Promise<number> | null = null;
  const profileRevision = (): Promise<number> => {
    if (checking !== null) return checking;
    const { promise, resolve } = Promise.withResolvers<number>();
    // A slow home mount must not hold up PATH lookup or queue up more stat calls.
    const timer = setTimeout(() => resolve(revision), 500);
    checking = promise;
    void Promise.all(profiles.map(async (file) => {
      let mtime: number | null;
      try { mtime = (await stat(file)).mtimeMs; }
      catch (error) {
        if ((error instanceof Error && "code" in error) && (error.code === "ENOENT" || error.code === "ENOTDIR")) mtime = null;
        else return; // an I/O failure is not evidence the file disappeared
      }
      const previous = mtimes.get(file);
      if (previous !== undefined && previous !== mtime) revision++;
      mtimes.set(file, mtime);
    })).then(() => {
      clearTimeout(timer);
      checking = null;
      resolve(revision);
    });
    return promise;
  };
  let kept: LoginPathResult | null = null;
  let reading: Promise<LoginPathResult> | null = null;
  let queued: Promise<LoginPathResult> | null = null;
  let stale = false;
  let startedAt = -Infinity;
  let endedAt = -Infinity;
  let readRevision = -1;
  let logged: string | null = null;
  const rc = (signal: AbortSignal, wanted: number | null, reread: boolean): Promise<LoginPathResult> => {
    if (reread || (wanted !== null && readRevision !== -1 && wanted > readRevision)) {
      if (queued !== null) return queued;
      const run: Promise<LoginPathResult> = (reading ?? Promise.resolve()).then(async () => {
        const wait = startedAt + gapMs - Date.now();
        // fixed wait: the gap is a rate limit on running the user's .zshrc, not a wait for a condition
        if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
        if (queued === run) queued = null;
        return start(signal);
      });
      queued = run;
      return run;
    }
    if (queued !== null) return queued;
    if (kept !== null && kept.path === null) {
      if (reading === null && Date.now() >= endedAt + gapMs) void start(signal);
      return Promise.resolve(kept);
    }
    if (reading !== null) return reading;
    if (kept !== null) return Promise.resolve(kept);
    if (wanted === null) {
      // Passive lookups may populate a cold cache, but never rerun a profile on an edit.
      reading = profileRevision().then(() => start(signal));
      return reading;
    }
    return start(signal);
  };
  const start = (signal: AbortSignal): Promise<LoginPathResult> => {
    // Compare with the revision at start, not at finish: the shell may already have read an edited file.
    readRevision = revision;
    startedAt = Date.now();
    const run = interactive(signal).then((result) => {
      endedAt = Date.now();
      if (signal.aborted) { stale = true; return result; }
      kept = result;
      const reason = result.path === null ? result.reason : null;
      if (reason !== null && reason !== logged) console.warn(`agents: interactive shell PATH not read (${reason}); agents only it puts on PATH are not offered`);
      if (reason === null && logged !== null) console.log("agents: interactive shell PATH read after an earlier miss");
      logged = reason;
      return result;
    }).finally(() => { if (reading === run) reading = null; });
    reading = run;
    return run;
  };
  const probe = async (signal: AbortSignal, wanted?: number | null): Promise<LoginPathResult> => {
    const reread = wanted !== null && stale;
    if (reread) stale = false;
    const interactivePath = wanted === undefined ? profileRevision().then((value) => rc(signal, value, reread)) : rc(signal, wanted, reread);
    const [shown, plain] = await Promise.all([interactivePath, login(signal)]);
    if (shown.path === null && plain.path === null) return { path: null, reason: `${plain.reason}; interactive: ${shown.reason}` };
    const named = new Set<string>();
    const path = [shown.path, plain.path].flatMap((part) => part?.split(":") ?? []).filter((dir) => !named.has(dir) && named.add(dir)).join(":");
    return shown.path !== null && shown.aliases !== undefined ? { path, aliases: shown.aliases } : { path };
  };
  return Object.assign(probe, {
    profileRevision,
    reread: () => { stale = true; },
    problem: () => kept !== null && kept.path === null ? kept.reason : null,
  });
}

export const REREAD_GAP_MS = 5_000;

let sharedProbe: { shell: string; probe: LoginPathProbe } | null = null;
export function defaultAgentPathProbe(shell: string): LoginPathProbe {
  if (sharedProbe?.shell !== shell) sharedProbe = { shell, probe: agentPathProbe({ shell }) };
  return sharedProbe.probe;
}

/** Only the fixed names of SHELL_AGENTS are looked up, and only absolute executable files are kept. */
export class ShellAgentLocator {
  readonly #platform: string;
  readonly #servicePath: () => string;
  readonly #probe: LoginPathProbe | null;
  readonly #ttlMs: number;
  readonly #now: () => number;
  #found = new Map<string, string>();
  #loginPath: string | null = null;
  #checkedAt: number | null = null;
  #checkedRevision = -1;
  #lookupId = 0;
  #running: Promise<void> | null = null;
  #latestLookup: Promise<void> | null = null;
  #queued: Promise<void> | null = null;
  #failure: string | null = null;
  #abort = new AbortController();
  #stopped = false;

  constructor(options: {
    platform?: string;
    servicePath?: () => string;
    probe?: LoginPathProbe | null;
    ttlMs?: number;
    now?: () => number;
  } = {}) {
    this.#platform = options.platform ?? process.platform;
    this.#servicePath = options.servicePath ?? (() => process.env["PATH"] ?? "");
    // Windows keeps its own PATH and allowlist: no Unix login shell is asked there
    const shell = this.#platform === "win32" || options.probe !== undefined ? null : loginShell();
    this.#probe = this.#platform === "win32" ? null : options.probe !== undefined ? options.probe : shell === null ? null : defaultAgentPathProbe(shell);
    this.#ttlMs = options.ttlMs ?? 60_000;
    this.#now = options.now ?? Date.now;
  }

  async #fresh(probe: LoginPathProbe, checkProfile: boolean): Promise<void> {
    const wanted = checkProfile && probe.profileRevision !== undefined ? await probe.profileRevision() : null;
    if (this.#stopped) return Promise.resolve();
    const changed = wanted !== null && wanted > this.#checkedRevision;
    if (!changed && this.#running !== null) return this.#running;
    if (!changed && this.#checkedAt !== null && this.#now() - this.#checkedAt < this.#ttlMs) return;
    const run: Promise<void> = this.#startLookup(probe, wanted).finally(() => { if (this.#running === run) this.#running = null; });
    this.#running = run;
    return run;
  }

  #startLookup(probe: LoginPathProbe, wanted: number | null): Promise<void> {
    const lookup = this.#lookup(probe, wanted);
    this.#latestLookup = lookup;
    return lookup;
  }

  async #lookup(probe: LoginPathProbe, wanted: number | null): Promise<void> {
    const id = ++this.#lookupId;
    if (wanted !== null) this.#checkedRevision = Math.max(this.#checkedRevision, wanted);
    const missing = Object.keys(SHELL_AGENTS).filter((kind) => shellAgentOnPlatform(kind, this.#platform) && shellAgentExecutable(kind, this.#platform, this.#servicePath()) === null);
    const found = new Map<string, string>();
    const result = missing.length === 0 ? null : await probe(this.#abort.signal, wanted).catch((error: unknown): LoginPathResult => ({ path: null, reason: `the login shell probe failed: ${error instanceof Error ? error.message : String(error)}` }));
    if (this.#stopped) return;
    // Follow only a newer lookup, not the scheduling promise, which can still wrap this lookup.
    if (id !== this.#lookupId) return this.#latestLookup ?? undefined;
    // only absolute entries: a relative one (`./node_modules/.bin`, common in .zshrc) would make
    // whatever is in this server's working folder an agent
    const loginPath = result?.path ? result.path.split(":").filter((entry) => isAbsolute(entry)).join(":") || null : null;
    if (loginPath !== null) {
      for (const kind of missing) {
        const executable = Bun.which(kind, { PATH: loginPath });
        if (executable !== null && isAbsolute(executable) && isExecutableFile(executable)) found.set(kind, executable);
      }
    }
    this.#found = found;
    this.#loginPath = loginPath;
    this.#checkedAt = this.#now();
    if (result === null) return;
    const failure = result.path === null ? result.reason : null;
    if (failure !== null && failure !== this.#failure) console.warn(`shell agents: no login-shell PATH (${failure}); shell-started agents are looked up on this server's PATH alone`);
    this.#failure = failure;
  }

  async executable(kind: string, checkProfile = true): Promise<string | null> {
    if (!isShellAgentKind(kind) || !shellAgentOnPlatform(kind, this.#platform)) return null;
    const own = shellAgentExecutable(kind, this.#platform, this.#servicePath());
    if (own !== null || this.#probe === null) return own;
    await this.#fresh(this.#probe, checkProfile);
    const found = this.#found.get(kind);
    if (found !== undefined) return isExecutableFile(found) ? found : null;
    const late = this.#loginPath === null ? null : Bun.which(kind, { PATH: this.#loginPath });
    if (late === null || !isAbsolute(late) || !isExecutableFile(late)) return null;
    this.#found.set(kind, late);
    return late;
  }

  refresh(interactive = true): Promise<void> {
    if (this.#probe === null || this.#stopped) return Promise.resolve();
    if (interactive) this.#probe.reread?.();
    if (this.#queued !== null) return this.#queued;
    const probe = this.#probe;
    const run: Promise<void> = (this.#running ?? Promise.resolve()).then(async () => {
      if (this.#queued === run) this.#queued = null;
      const wanted = probe.profileRevision === undefined ? null : await probe.profileRevision();
      return this.#startLookup(probe, wanted);
    }).finally(() => { if (this.#running === run) this.#running = null; });
    this.#queued = run;
    this.#running = run;
    return run;
  }

  async stop(): Promise<void> {
    this.#stopped = true;
    this.#abort.abort();
    await Promise.all([this.#running, this.#latestLookup]);
  }
}

const servicePathOnly = new ShellAgentLocator({ probe: null });

export function paneShell(argv0: string): PaneShell {
  const name = argv0.split(/[\\/]/).pop()!.toLowerCase();
  if (name === "powershell.exe" || name === "pwsh.exe" || name === "powershell" || name === "pwsh") return "powershell";
  if (name === "cmd.exe") return "cmd";
  return "posix";
}

const processInfo = (paneId: string) => paneProcessInfo(paneId).catch(() => null);

/**
 * Types the agent's absolute path and args into the pane's shell and resolves once
 * `kind` is its foreground process, with that process's pid; null on Windows, where it is
 * found among the shell's descendants and not in front. The path comes from the same
 * `locator` `/api/agents` asked, so the offer and the start agree whatever the pane shell's
 * PATH says.
 */
export async function startShellAgent(kind: string, paneId: string, args: string[] = [], options: { command?: string; timeoutMs?: number; locator?: ShellAgentLocator; env?: Record<string, string> } = {}): Promise<number | null> {
  const isProcess = SHELL_AGENTS[kind];
  if (!isProcess) throw new Error(`${kind} is not a shell-started agent`);
  const windows = process.platform === "win32";
  if (options.command !== undefined || !windows) {
    let command = options.command;
    if (command === undefined) {
      const executable = await (options.locator ?? servicePathOnly).executable(kind);
      if (!executable) throw new Error(`${kind} is not on this server's PATH or its login shell's`);
      command = shellCommandLine("posix", executable, []);
    }
    // through env(1), as the herdr-core adapter does: the shell's own `NAME=value` syntax differs between shells
    const env = options.env ? [shellCommandLine("posix", "/usr/bin/env", Object.entries(options.env).map(([name, value]) => `${name}=${value}`))] : [];
    if (kind === "cmd") {
      // Looking up the executable can run a login shell. Read the pane after that wait, just before writing.
      const info = await processInfo(paneId);
      const shellPid = info?.shell_pid;
      const processes = info?.foreground_processes ?? [];
      const [front] = processes;
      if (shellPid == null || shellPid !== info?.foreground_process_group_id || processes.length !== 1
        || front?.pid !== shellPid || !plainPosixShell(front.argv ?? [])) {
        throw new HerdrError("agent_pane_busy", `pane ${paneId} has no idle shell in front`);
      }
    }
    // ended by the Enter a person presses (CR), as the herdr-core adapter's own start line is: herdr-core reads a line
    // typed without it as a person's unsent draft, and holds every send behind it for up to a minute (`draft_wait`)
    await paneSendText(paneId, `${[...env, command, ...args.map(quote)].join(" ")}\r`);
  } else {
    const executable = await (options.locator ?? servicePathOnly).executable(kind);
    if (!executable) throw new Error(`${kind} is not on this server's PATH`);
    const shell = paneShell((await processInfo(paneId))?.foreground_processes?.[0]?.argv?.[0] ?? "powershell.exe");
    await paneSendText(paneId, shellCommandLine(shell, executable, args));
    await paneSendKeys(paneId, ["Enter"]);
  }
  const deadline = Date.now() + (options.timeoutMs ?? 60_000);
  while (Date.now() < deadline) {
    const info = await processInfo(paneId);
    const started = info?.foreground_processes?.find((entry) => kind === "omo" ? omoProcessIdentity(entry, "", userHome()) !== null : isProcess(entry.argv ?? []));
    if (started) return started.pid;
    const shellPid = info?.shell_pid;
    if (windows && typeof shellPid === "number" && descendantArgv(await windowsProcessTable(Math.max(500, Math.min(10_000, deadline - Date.now()))), shellPid).some(isProcess)) return null;
    await Bun.sleep(250);
  }
  throw new Error(`${kind} did not start in the pane`);
}
