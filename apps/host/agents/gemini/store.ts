import { closeSync, openSync, readdirSync, readFileSync, readSync, readlinkSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { userHome } from "../../../../packages/protocol/user-home.ts";
import { cleanGeminiPrompt } from "./transcript.ts";
import { processStartedAt } from "../../platform/process-start.ts";
import { windowsProcessStarted } from "../../platform/windows-processes.ts";
import { jobProcessesBelow } from "../../platform/foreground-job.ts";

function readPreview(path: string, maxBytes: number, offset = 0): string | null {
  let fd: number | null = null;
  try {
    fd = openSync(path, "r");
    const buf = Buffer.alloc(maxBytes);
    const bytesRead = readSync(fd, buf, 0, maxBytes, offset);
    return buf.subarray(0, bytesRead).toString("utf8");
  } catch {
    return null;
  } finally {
    if (fd !== null) {
      try { closeSync(fd); } catch {}
    }
  }
}

export function defaultGeminiHome(): string {
  const custom = process.env.GEMINI_HOME;
  if (custom && custom.trim().length > 0) return custom.trim();
  return join(process.env.GEMINI_CLI_HOME || userHome(), ".gemini");
}

const GEMINI_EXECUTABLE = /(^|[\\/])gemini(?:\.exe|\.cmd)?$/i;
const GEMINI_SCRIPT = /(^|[\\/])@google[\\/]gemini-cli[\\/](?:bundle|dist)[\\/](?:index|gemini)\.[cm]?js$/i;

export function isGeminiProcess(argv: readonly string[]): boolean {
  const first = argv[0] ?? "";
  if (GEMINI_EXECUTABLE.test(first)) return true;
  if (!/(^|[\\/])(?:bun|node)(?:\.exe)?$/i.test(first)) return false;
  const script = argv[1] ?? "";
  return GEMINI_EXECUTABLE.test(script) || GEMINI_SCRIPT.test(script);
}

function normalize(p: string): string {
  const resolved = resolve(p);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

/**
 * Maps working directory to project slug registered in ~/.gemini/projects.json.
 * If the exact cwd is not registered, traverses parent directories upward.
 */
export function geminiProjectSlug(cwd: string, geminiHome = defaultGeminiHome()): string | null {
  const registryPath = join(geminiHome, "projects.json");
  let projects: Record<string, string>;
  try {
    const raw = readFileSync(registryPath, "utf8");
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || !parsed.projects || typeof parsed.projects !== "object") {
      return null;
    }
    projects = parsed.projects;
  } catch {
    return null;
  }

  const normalizedMap = new Map<string, string>();
  for (const [key, slug] of Object.entries(projects)) {
    if (typeof slug === "string" && slug !== "." && slug !== ".." && !/[\\/]/.test(slug)) {
      normalizedMap.set(normalize(key), slug);
    }
  }

  let current = normalize(cwd);
  while (true) {
    const slug = normalizedMap.get(current);
    if (slug) return slug;
    const parent = dirname(current);
    if (parent === current) break;
    current = parent;
  }

  return null;
}

export function geminiChatsDir(slug: string, geminiHome = defaultGeminiHome()): string {
  return join(geminiHome, "tmp", slug, "chats");
}

export function geminiSessionFiles(chatsDir: string): SessionFile[] {
  let entries: string[];
  try {
    entries = readdirSync(chatsDir);
  } catch {
    return [];
  }

  const results: SessionFile[] = [];
  for (const name of entries) {
    if (!/^session-.*\.jsonl$/.test(name)) continue;
    const path = join(chatsDir, name);
    try {
      const stat = statSync(path);
      if (stat.isFile()) {
        results.push({ path, mtimeMs: stat.mtimeMs });
      }
    } catch {
      // File removed or inaccessible during scan
    }
  }

  return results.sort((a, b) => {
    if (b.mtimeMs !== a.mtimeMs) return b.mtimeMs - a.mtimeMs;
    return b.path.localeCompare(a.path);
  });
}

interface SessionFile {
  path: string;
  mtimeMs: number;
}

interface Session {
  path: string;
  id: string;
  started: number;
  written: boolean;
}

function hasMessage(message: { type?: string; content?: unknown; displayContent?: unknown; thoughts?: unknown[]; toolCalls?: unknown[] }): boolean {
  const content = Array.isArray(message.displayContent) && message.displayContent.length ? message.displayContent : message.content;
  const text = typeof content === "string" ? content : Array.isArray(content)
    ? content.map((part: { text?: unknown }) => typeof part?.text === "string" ? part.text : "").join("") : "";
  if (message.type === "gemini") return Boolean(text.trim() || message.toolCalls?.length || message.thoughts?.length);
  if (message.type !== "user") return false;
  const prompt = cleanGeminiPrompt(text);
  return prompt.length > 0 && !prompt.startsWith("/") && !prompt.startsWith("?");
}

function readSession(file: SessionFile): Session | null {
  const preview = readPreview(file.path, 4096);
  if (!preview) return null;
  let header: { sessionId?: string; startTime?: string; lastUpdated?: string; kind?: string };
  try {
    header = JSON.parse(preview.split("\n", 1)[0] ?? "");
  } catch {
    return null;
  }
  if (!header?.sessionId || typeof header.sessionId !== "string" || header.kind === "subagent") return null;
  const time = Date.parse(header.startTime ?? header.lastUpdated ?? "");
  const written = hasContent(preview) || (Buffer.byteLength(preview) >= 4096 && hasContent(readPreview(file.path, 256 * 1024) ?? ""));
  return { path: file.path, id: header.sessionId, started: Number.isFinite(time) ? time : file.mtimeMs, written };
}

function hasContent(preview: string): boolean {
  return preview.split("\n").some((line) => {
    if (!line) return false;
    try {
      const record = JSON.parse(line);
      return Array.isArray(record?.$set?.messages) ? record.$set.messages.some(hasMessage) : record && hasMessage(record);
    } catch {
      // A large user prompt can straddle the end of the bounded preview.
      return line.includes('"type":"user"') && !line.includes('"functionResponse"');
    }
  });
}

interface SessionOptions {
  geminiHome?: string | undefined;
  pid?: number | undefined;
  processStartTimeMs?: number | undefined;
  sessionId?: string | undefined;
}

// Gemini CLI's SessionSelector numbers resumable conversations in start order, regardless
// of which file was last edited. Fresh launches must never adopt an older conversation.
function selectSession(files: SessionFile[], { sessionId, processStartTimeMs }: SessionOptions): Session | null {
  if (sessionId === undefined && processStartTimeMs === undefined) return files[0] ? readSession(files[0]) : null;
  const byId = new Map<string, Session>();
  for (const file of files) {
    if (sessionId === undefined && processStartTimeMs !== undefined && file.mtimeMs < processStartTimeMs) continue;
    const session = readSession(file);
    if (!session || byId.has(session.id)) continue;
    if (session.id === sessionId) return session;
    if (sessionId !== undefined) {
      if (!session.written) continue;
    } else if (processStartTimeMs !== undefined && session.started < processStartTimeMs) continue;
    byId.set(session.id, session);
  }
  const sessions = [...byId.values()];
  if (sessionId === undefined) return sessions.length === 1 ? sessions[0]! : null;
  sessions.sort((a, b) => a.started - b.started || a.path.localeCompare(b.path));
  if (sessionId === "latest") return sessions.at(-1) ?? null;
  return /^[1-9]\d*$/.test(sessionId) ? sessions[Number(sessionId) - 1] ?? null : null;
}

interface BoundSession {
  path: string;
  pid: number | undefined;
  started: number | undefined;
  selector: string | undefined;
  id: string;
  logMtime?: number;
  cleared?: number;
}

// /clear and /new keep the same PID. Gemini writes the command under the previous
// session ID in the project log before creating the next chat.
function clearedAt(binding: BoundSession): number | undefined {
  const log = join(dirname(binding.path), "..", "logs.json");
  try {
    const stat = statSync(log, { throwIfNoEntry: false });
    if (!stat || stat.mtimeMs === binding.logMtime) return binding.cleared;
    const offset = Math.max(0, stat.size - 64 * 1024);
    const tail = readPreview(log, stat.size - offset, offset);
    if (!tail) return binding.cleared;
    const entries = JSON.parse(offset ? "[" + tail.slice(tail.indexOf("\n  {")) : tail);
    if (!Array.isArray(entries)) return binding.cleared;
    for (const entry of entries) {
      if (entry?.sessionId !== binding.id || entry.type !== "user" || !/^\/(?:clear|new)\s*$/.test(entry.message)) continue;
      const time = Date.parse(entry.timestamp);
      if (time >= (binding.started ?? 0)) binding.cleared = time;
    }
    binding.logMtime = stat.mtimeMs;
  } catch {
    // The CLI rewrites this array on each prompt.
  }
  return binding.cleared;
}

const boundSessions = new Map<string, BoundSession>();

export function forgetGeminiPane(paneId: string): void {
  boundSessions.delete(paneId);
}

export function forgetGeminiState(): void {
  boundSessions.clear();
}

export async function geminiTranscriptPath(
  paneId: string,
  cwd: string,
  options: SessionOptions = {},
): Promise<{ path: string } | { unwritten: { id: string; path: string } } | null> {
  const geminiHome = options.geminiHome ?? defaultGeminiHome();
  const slug = geminiProjectSlug(cwd, geminiHome);
  if (!slug) return null;
  const chatsDir = geminiChatsDir(slug, geminiHome);
  const { pid, processStartTimeMs: started, sessionId: selector } = options;
  const cached = boundSessions.get(paneId);
  let request = options;
  if (cached && dirname(cached.path) === chatsDir && cached.pid === pid && cached.started === started && cached.selector === selector) {
    const cleared = clearedAt(cached);
    if (cleared !== undefined) request = { processStartTimeMs: cleared };
    else if (statSync(cached.path, { throwIfNoEntry: false })?.isFile()) return { path: cached.path };
  } else {
    boundSessions.delete(paneId);
  }
  const selected = selectSession(geminiSessionFiles(chatsDir), request);
  if (!selected) return null;
  const { id, path } = selected;
  if (!selected.written) return { unwritten: { id, path } };
  boundSessions.set(paneId, { id, path, pid, started, selector });
  return { path };
}

function sessionSelector(argv: string[]): string | undefined {
  for (const [index, arg] of argv.entries()) {
    if (arg === "--") break;
    const option = /^(--resume|-r|--session-id)(?:=(.*))?$/.exec(arg);
    if (!option) continue;
    const value = (option[2] ?? argv[index + 1])?.trim();
    if (option[1] === "--session-id") return value;
    return value && !value.startsWith("-") ? value : "latest";
  }
  return undefined;
}

export async function geminiResolveTranscript(
  paneId: string,
  cwd: string,
  known?: { foreground_processes?: { pid?: number; argv?: string[] | null; cwd?: string | null }[] } | null,
) {
  let gProc = known?.foreground_processes?.find((p) => Array.isArray(p.argv) && isGeminiProcess(p.argv));

  if (!gProc && known?.foreground_processes) {
    for (const front of known.foreground_processes) {
      if (typeof front.pid !== "number") continue;
      const below = await jobProcessesBelow(front.pid);
      if (!below) continue;
      const found = below.find((p) => Array.isArray(p.argv) && isGeminiProcess(p.argv));
      if (found) {
        let childCwd: string | null = null;
        if (process.platform === "linux") {
          try { childCwd = readlinkSync(`/proc/${found.pid}/cwd`); } catch {}
        }
        gProc = { pid: found.pid, argv: found.argv, cwd: childCwd };
        break;
      }
    }
  }

  if (!gProc?.argv) return null;
  const { pid } = gProc;
  const sessionId = sessionSelector(gProc.argv);
  const started = pid === undefined ? undefined : process.platform === "win32" ? windowsProcessStarted(pid) : processStartedAt(pid) ?? undefined;
  if (sessionId === undefined && started === undefined) return null;
  return geminiTranscriptPath(paneId, gProc.cwd || cwd, { pid, sessionId, processStartTimeMs: started });
}
