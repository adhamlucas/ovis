import { closeSync, existsSync, openSync, readdirSync, readFileSync, readSync, readlinkSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { userHome } from "../../../../packages/protocol/user-home.ts";
import { cleanGeminiPrompt } from "./transcript.ts";
import { jobProcessesBelow } from "../../platform/foreground-job.ts";

function readHeadText(path: string, maxBytes: number): string | null {
  let fd: number | null = null;
  try {
    fd = openSync(path, "r");
    const buf = Buffer.alloc(maxBytes);
    const bytesRead = readSync(fd, buf, 0, maxBytes, 0);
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
  return join(userHome(), ".gemini");
}

const GEMINI_EXECUTABLE = /(^|[\\/])gemini(?:\.exe|\.cmd|\.[cm]?js)?$/i;

export function isGeminiProcess(argv: readonly string[]): boolean {
  const first = argv[0] ?? "";
  if (GEMINI_EXECUTABLE.test(first)) return true;
  const second = argv[1] ?? "";
  if (
    /(^|[\\/])(?:bun|node)(?:\.exe)?$/i.test(first) &&
    (GEMINI_EXECUTABLE.test(second) || second.includes("@google/gemini-cli") || second.includes("gemini-cli"))
  ) {
    return true;
  }
  return false;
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

  // Pre-normalize registered keys for cross-platform robustness
  const normalizedMap = new Map<string, string>();
  for (const [key, slug] of Object.entries(projects)) {
    if (typeof slug === "string") {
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

export function geminiSessionFiles(chatsDir: string): { path: string; mtimeMs: number }[] {
  let entries: string[];
  try {
    entries = readdirSync(chatsDir);
  } catch {
    return [];
  }

  const results: { path: string; mtimeMs: number }[] = [];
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

interface BoundSession {
  path: string;
  slug: string;
  pid?: number | undefined;
}

const boundSessions = new Map<string, BoundSession>();

export function forgetGeminiPane(paneId: string): void {
  boundSessions.delete(paneId);
}

export function forgetGeminiState(): void {
  boundSessions.clear();
}

/**
 * Discovers and binds the active Gemini session transcript for a Herdr pane.
 */
export async function geminiTranscriptPath(
  paneId: string,
  cwd: string,
  options?: { geminiHome?: string | undefined; pid?: number | undefined; processStartTimeMs?: number | undefined; sessionId?: string | undefined },
): Promise<{ path: string } | { unwritten: { id: string; path: string } } | null> {
  const geminiHome = options?.geminiHome ?? defaultGeminiHome();

  // 1. Resolve project slug
  const slug = geminiProjectSlug(cwd, geminiHome);
  if (!slug) return null;

  // 2. Check sticky binding
  const cached = boundSessions.get(paneId);
  if (cached) {
    const isSameProcess = options?.pid === undefined || cached.pid === undefined || cached.pid === options.pid;
    const isSameProject = cached.slug === slug;
    if (isSameProcess && isSameProject) {
      try {
        const stat = statSync(cached.path);
        if (stat.isFile()) return { path: cached.path };
      } catch {
        boundSessions.delete(paneId);
      }
    } else {
      boundSessions.delete(paneId);
    }
  }

  // 3. Scan chats directory
  const chatsDir = geminiChatsDir(slug, geminiHome);
  const files = geminiSessionFiles(chatsDir);
  if (files.length === 0) return null;

  // 4. Correlate with resume id, process start time, or select newest
  const first = files[0];
  if (!first) return null;
  let selected = first;
  if (options?.sessionId) {
    const selector = options.sessionId.trim();
    if (selector === "latest") {
      selected = first;
    } else {
      const idx = parseInt(selector, 10);
      if (!isNaN(idx) && idx >= 1 && idx <= files.length) {
        selected = files[idx - 1] ?? first;
      } else {
        const match = files.find((f) => {
          if (f.path.includes(selector)) return true;
          try {
            const head = readHeadText(f.path, 1024);
            if (head) {
              const parsed = JSON.parse(head.split("\n")[0] ?? "{}");
              if (typeof parsed?.sessionId === "string" && (parsed.sessionId === selector || parsed.sessionId.startsWith(selector))) {
                return true;
              }
            }
          } catch {}
          return false;
        });
        if (match) selected = match;
      }
    }
  } else if (options?.processStartTimeMs !== undefined) {
    let closestDiff = Infinity;
    for (const file of files) {
      // Check first line startTime
      let fileStartMs = file.mtimeMs;
      try {
        const head = readHeadText(file.path, 1024);
        if (head !== null) {
          const firstNewline = head.indexOf("\n");
          const firstLine = firstNewline === -1 ? head : head.slice(0, firstNewline);
          const parsed = JSON.parse(firstLine);
          if (parsed?.startTime) {
            const parsedMs = new Date(parsed.startTime).getTime();
            if (!isNaN(parsedMs)) fileStartMs = parsedMs;
          }
        }
      } catch {}
      const diff = Math.abs(fileStartMs - options.processStartTimeMs);
      if (diff < closestDiff) {
        closestDiff = diff;
        selected = file;
      }
    }
  }

  // 5. Inspect candidate session file for unwritten status
  let hasUserTurn = false;
  let sessionId = "";
  const preview = readHeadText(selected.path, 256 * 1024);
  if (preview === null) return null;
  try {
    const lines = preview.split("\n");
    for (const line of lines) {
      if (!line.trim()) continue;
      try {
        const obj = JSON.parse(line);
        if (obj.sessionId && !sessionId) {
          sessionId = obj.sessionId;
        }
        if (obj.$set && typeof obj.$set === "object" && Array.isArray(obj.$set.messages)) {
          for (const msg of obj.$set.messages) {
            if (msg && typeof msg === "object" && msg.type === "user" && msg.content) {
              const raw = typeof msg.content === "string" ? msg.content : Array.isArray(msg.content) ? msg.content.map((p: { text?: unknown }) => (p && typeof p.text === "string" ? p.text : "")).join("") : "";
              if (cleanGeminiPrompt(raw).length > 0) {
                hasUserTurn = true;
                break;
              }
            }
          }
          if (hasUserTurn) break;
        }
        if (obj.type === "user") {
          // If it contains genuine human text or displayContent
          if (Array.isArray(obj.displayContent) && obj.displayContent.length > 0) {
            hasUserTurn = true;
            break;
          }
          if (typeof obj.content === "string") {
            const cleaned = cleanGeminiPrompt(obj.content);
            if (cleaned.length > 0) {
              hasUserTurn = true;
              break;
            }
          } else if (Array.isArray(obj.content)) {
            const parts = obj.content as { text?: unknown; functionResponse?: unknown }[];
            const hasToolResponse = parts.some((p) => p && typeof p === "object" && "functionResponse" in p);
            if (!hasToolResponse) {
              const text = parts.map((p) => (p && typeof p.text === "string" ? p.text : "")).join("");
              const cleaned = cleanGeminiPrompt(text);
              if (cleaned.length > 0) {
                hasUserTurn = true;
                break;
              }
            }
          }
        }
      } catch {
        // Line was truncated by 256KB boundary. If it starts a user turn, it's an active session with a large prompt.
        if (line.includes('"type":"user"') && !line.includes('"functionResponse"')) {
          hasUserTurn = true;
          break;
        }
      }
    }
    if (!sessionId) {
      const sMatch = preview.match(/"sessionId":\s*"([^"]+)"/);
      if (sMatch?.[1]) sessionId = sMatch[1];
    }
  } catch {
    return null;
  }

  if (!sessionId) {
    // Extract short id from filename: session-YYYY-MM-DDTHH-mm-<id>.jsonl
    const match = selected.path.match(/session-.*-([a-f0-9]+)\.jsonl$/);
    sessionId = match?.[1] ?? "unknown-gemini-session";
  }

  if (!hasUserTurn) {
    return { unwritten: { id: sessionId, path: selected.path } };
  }

  // 6. Lock sticky binding
  boundSessions.set(paneId, { path: selected.path, slug, pid: options?.pid });
  return { path: selected.path };
}

export async function geminiResolveTranscript(
  paneId: string,
  cwd: string,
  known?: { foreground_processes?: { pid?: number; argv?: string[] | null; cwd?: string | null }[] } | null,
  title?: string | null,
) {
  let gProc = known?.foreground_processes?.find((p) => Array.isArray(p.argv) && isGeminiProcess(p.argv));

  // If the direct foreground process is a wrapper tool (e.g. source-pending or custom scripts),
  // inspect processes below it in the foreground job.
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

  const argv = (Array.isArray(gProc?.argv) ? gProc.argv : []).map(String);

  // 1. Direct --resume <sessionId> argument
  let resumeId: string | undefined;
  const resumeIdx = argv.findIndex((arg) => arg === "--resume");
  if (resumeIdx !== -1 && argv[resumeIdx + 1]) {
    resumeId = argv[resumeIdx + 1];
  }

  // 2. Direct --session-file argument
  const sessionFileIdx = argv.findIndex((arg) => arg === "--session-file");
  const explicit = sessionFileIdx !== -1 ? argv[sessionFileIdx + 1] : undefined;
  const sessionFilePath = explicit && existsSync(explicit) ? explicit : undefined;

  // 3. Process cwd takes precedence over pane root cwd (e.g. git worktrees)
  let effectiveCwd = (typeof gProc?.cwd === "string" && gProc.cwd.length > 0) ? gProc.cwd : cwd;
  if (!geminiProjectSlug(effectiveCwd) && sessionFilePath) {
    const projectDir = dirname(dirname(sessionFilePath));
    if (geminiProjectSlug(projectDir)) effectiveCwd = projectDir;
  }

  // 4. Only if effectiveCwd does not match any registered project slug, check if the pane title mentions a project
  if (!geminiProjectSlug(effectiveCwd) && title) {
    const match = title.match(/\(([^)]+)\)/);
    const candidateName = (match?.[1] ?? title).trim();
    if (candidateName) {
      const home = defaultGeminiHome();
      try {
        const projectsFile = join(home, "projects.json");
        if (existsSync(projectsFile)) {
          const content = JSON.parse(readFileSync(projectsFile, "utf8"));
          const projects = (content?.projects ?? {}) as Record<string, string>;
          for (const [projPath, pSlug] of Object.entries(projects)) {
            if (projPath.includes(candidateName) || pSlug.includes(candidateName.toLowerCase())) {
              effectiveCwd = projPath;
              break;
            }
          }
        }
      } catch {}
    }
  }

  const resolved = await geminiTranscriptPath(paneId, effectiveCwd, {
    pid: typeof gProc?.pid === "number" ? gProc.pid : undefined,
    sessionId: resumeId,
  });

  return resolved;
}
