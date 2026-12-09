import { describe, expect, it } from "bun:test";
import { existsSync } from "node:fs";
import { join, posix } from "node:path";
import ts from "typescript-api";
import { HOME, fail, files, folders, importClosure, isTestCode, lineOf, read, relativeImports, repo, stripComments, under } from "../../scripts/source-scan.ts";

const serverCode = (): string[] => [...new Set(["apps/host/agents/**/*.{ts,mjs,js}", "apps/host/services/**/*.{ts,mjs,js}", "apps/host/account/**/*.{ts,mjs,js}", "apps/host/panes/**/*.{ts,mjs,js}", "apps/host/platform/**/*.{ts,mjs,js}", "apps/host/dialogs/**/*.{ts,mjs,js}", "apps/host/core/**/*.{ts,mjs,js}", "apps/host/*.{ts,mjs,js}", "apps/host/routes/**/*.{ts,mjs,js}", "apps/host/relay/**/*.{ts,mjs,js}", "apps/host/herdr-core/**/*.{ts,mjs,js}", "apps/host/skills/**/*.{ts,mjs,js}", "server/**/*.{ts,mjs,js}", "apps/host/approvals/**/*.{ts,mjs,js}", "apps/host/terminal/**/*.{ts,mjs,js}", "apps/host/herdr-host/**/*.{ts,mjs,js}", "apps/host/pane-models/**/*.{ts,mjs,js}", "apps/host/herdr/**/*.{ts,mjs,js}", "apps/host/pty/**/*.{ts,mjs,js}", "apps/host/skill-invocations/**/*.{ts,mjs,js}", "apps/host/fixtures/**/*.{ts,mjs,js}", "apps/host/runtime/**/*.{ts,mjs,js}", "apps/cli/main.ts"].flatMap((pattern) => files(pattern)))].sort().filter((file) => !/\.test\.ts$|\.fake\.ts$/.test(file));

function matches(fileList: string[], pattern: RegExp): { file: string; at: string; index: number; code: string }[] {
  return fileList.flatMap((file) => {
    const code = stripComments(read(file));
    return [...code.matchAll(new RegExp(pattern.source, pattern.flags.includes("g") ? pattern.flags : `${pattern.flags}g`))].map((match) => {
      const line = lineOf(code, match.index);
      return { file, index: match.index, code, at: `${file}:${line}: ${code.split("\n")[line - 1]!.trim().slice(0, 160)}` };
    });
  });
}

describe("PTY sidecar boundary", () => {
  // node-pty panics Bun (oven-sh/bun#18546); terminals run on the Rust PTY host instead
  const LOAD = /\bfrom\s*["'](?:@lydell\/)?node-pty[^"']*["']|\bimport\s*\(?\s*["'](?:@lydell\/)?node-pty[^"']*["']|\b(?:require|createRequire\s*\([^()]*(?:\([^()]*\))?[^()]*\))\s*\(\s*["'](?:@lydell\/)?node-pty[^"']*["']/;

  // every folder that runs under Bun, by role, so a move of the host, the hc package or the plugin keeps them scanned
  const scanned = (): string[] => [...under([HOME.host, HOME.hc, HOME.web, HOME.shared, HOME.scripts, HOME.site, HOME.telemetry, HOME.tui], "**/*.{ts,tsx,mjs,cjs,js}"), "vite.config.ts"]
    .filter((file) => file !== "apps/host/conventions.test.ts");

  it("reads the PTY host's code and the plugin wherever they sit", () => {
    const code = scanned();
    expect([`${HOME.host}/pty/session.ts`, ...folders(HOME.scripts).map((folder) => `${folder}/plugin-launch.ts`).filter((file) => existsSync(join(repo, file)))].filter((file) => !code.includes(file))).toEqual([]);
  });

  it("never loads node-pty", () => {
    const code = scanned();
    const loads = matches(code, LOAD);
    fail(loads.map((load) => load.at),
      "node-pty must never load inside Bun: it panics the runtime (oven-sh/bun#18546). PTY work goes through PtySession (apps/host/pty/session.ts) on the Rust PTY host (crates/pty-sidecar).");
  });

  it("knows an import from a mention", () => {
    expect(LOAD.test("import * as pty from \"@lydell/node-pty\";")).toBe(true);
    expect(LOAD.test("Bun.resolveSync(\"@lydell/node-pty\", import.meta.dir);")).toBe(false);
  });
});

describe("web push", () => {
  // web-push's sendNotification goes through node:https, which Bun does not carry the way it
  // needs; push.ts builds each request with generateRequestDetails and sends it with fetch.
  it("never calls sendNotification", () => {
    fail(matches([...new Set(["{server,src,shared,scripts,telemetry}/**/*.{ts,tsx,mjs,js}", "apps/host/agents/**/*.{ts,tsx,mjs,js}", "apps/host/services/**/*.{ts,tsx,mjs,js}", "apps/host/account/**/*.{ts,tsx,mjs,js}", "apps/host/panes/**/*.{ts,tsx,mjs,js}", "apps/host/platform/**/*.{ts,tsx,mjs,js}", "apps/host/dialogs/**/*.{ts,tsx,mjs,js}", "apps/host/core/**/*.{ts,tsx,mjs,js}", "apps/host/*.{ts,tsx,mjs,js}", "apps/host/routes/**/*.{ts,tsx,mjs,js}", "apps/host/relay/**/*.{ts,tsx,mjs,js}", "apps/host/herdr-core/**/*.{ts,tsx,mjs,js}", "apps/host/skills/**/*.{ts,tsx,mjs,js}", "apps/cli/*.{ts,tsx,mjs,js}", "apps/host/approvals/**/*.{ts,tsx,mjs,js}", "apps/host/terminal/**/*.{ts,tsx,mjs,js}", "apps/host/herdr-host/**/*.{ts,tsx,mjs,js}", "apps/host/pane-models/**/*.{ts,tsx,mjs,js}", "apps/host/herdr/**/*.{ts,tsx,mjs,js}", "apps/host/pty/**/*.{ts,tsx,mjs,js}", "apps/host/skill-invocations/**/*.{ts,tsx,mjs,js}", "apps/host/fixtures/**/*.{ts,tsx,mjs,js}", "apps/host/runtime/**/*.{ts,tsx,mjs,js}"].flatMap((pattern) => files(pattern)))].sort().filter((file) => !file.endsWith(".test.ts")), /\bsendNotification\b/).map((match) => match.at),
      "Web push requests are built with webpush.generateRequestDetails and sent with fetch (apps/host/services/notify/push.ts); never call sendNotification.");
  });
});

describe("usage", () => {
  // Claude, Codex, Cursor and Grok rotate refresh tokens: a refresh this server made would sign
  // the user's CLI out. An expired sign-in is reported as `expired` and left to the CLI (apps/host/services/usage/usage.ts).
  const GRANT = /\brefresh_token\b|\bgrant_type\b|\brefreshToken\b/;

  it("reads a sign-in and never refreshes it", () => {
    fail(matches(files("apps/host/services/usage/usage*.ts").filter((file) => !file.endsWith(".test.ts")), GRANT).map((match) => match.at),
      "Usage is read with the token the CLI already holds. Never send a refresh grant: the CLIs rotate refresh tokens, so ours signs the user's CLI out. Report `expired` and let the CLI refresh its own file.");
  });

  it("knows a refresh grant from the word refresh", () => {
    expect(GRANT.test("body: new URLSearchParams({ grant_type: \"refresh_token\", refresh_token: token })")).toBe(true);
    expect(GRANT.test("if (!refresh || this.pendingRefresh) return this.pending;")).toBe(false);
  });
});

describe("account service fake", () => {
  it("is imported by tests and their helpers only", () => {
    const shipped = [...new Set(["{server,src,shared,app}/**/*.{ts,tsx,mjs,js}", "apps/host/agents/**/*.{ts,tsx,mjs,js}", "apps/host/services/**/*.{ts,tsx,mjs,js}", "apps/host/account/**/*.{ts,tsx,mjs,js}", "apps/host/panes/**/*.{ts,tsx,mjs,js}", "apps/host/platform/**/*.{ts,tsx,mjs,js}", "apps/host/dialogs/**/*.{ts,tsx,mjs,js}", "apps/host/core/**/*.{ts,tsx,mjs,js}", "apps/host/*.{ts,tsx,mjs,js}", "apps/host/routes/**/*.{ts,tsx,mjs,js}", "apps/host/relay/**/*.{ts,tsx,mjs,js}", "apps/host/herdr-core/**/*.{ts,tsx,mjs,js}", "apps/host/skills/**/*.{ts,tsx,mjs,js}", "apps/host/approvals/**/*.{ts,tsx,mjs,js}", "apps/host/terminal/**/*.{ts,tsx,mjs,js}", "apps/host/herdr-host/**/*.{ts,tsx,mjs,js}", "apps/host/pane-models/**/*.{ts,tsx,mjs,js}", "apps/host/herdr/**/*.{ts,tsx,mjs,js}", "apps/host/pty/**/*.{ts,tsx,mjs,js}", "apps/host/skill-invocations/**/*.{ts,tsx,mjs,js}", "apps/host/fixtures/**/*.{ts,tsx,mjs,js}", "apps/host/runtime/**/*.{ts,tsx,mjs,js}", "apps/cli/main.ts"].flatMap((pattern) => files(pattern)))].sort().filter((file) => !/\.test\.tsx?$|\.test-helpers\.ts$/.test(file) && file !== "shared/account-service-fake.ts" && !file.includes("/node_modules/"));
    fail(matches(shipped, /(?:from|import)\s*\(?\s*["'][^"']*account-service-fake(?:\.ts)?["']/).map((match) => match.at),
      "shared/account-service-fake.ts is test support: import it from a test or a *.test-helpers.ts file only.");
  });
});

function braces(code: string, open: number): string {
  let depth = 0;
  for (let i = open; i < code.length; i++) {
    const ch = code[i]!;
    if (ch === "\"" || ch === "'" || ch === "`") {
      for (i += 1; i < code.length && code[i] !== ch; i += code[i] === "\\" ? 2 : 1);
      continue;
    }
    if (ch === "{") depth += 1;
    else if (ch === "}" && --depth === 0) return code.slice(open, i + 1);
  }
  return code.slice(open);
}

describe("error bodies", () => {
  it("builds JSON answers only through apps/host/platform/http.ts", () => {
    fail(matches(serverCode().filter((file) => file !== "apps/host/platform/http.ts"), /\bResponse\.json\s*\(|new Response\s*\(\s*JSON\.stringify/).map((match) => match.at),
      "Answer JSON with jsonResponse, errorResponse, badRequest or conflictResponse from apps/host/platform/http.ts, not Response.json or new Response(JSON.stringify(…)).");
  });

  const ANSWER = /\b(?:jsonResponse|reply|fail)\s*\(\s*\{/;
  const errorValue = (object: string): string | null => {
    for (let i = 1, depth = 0; i < object.length; i++) {
      const ch = object[i]!;
      if ("{[(".includes(ch)) depth += 1;
      else if ("}])".includes(ch)) depth -= 1;
      else if (depth === 0 && /^(?<![\w$.])error\s*:/.test(object.slice(i)) && !/[\w$.]/.test(object[i - 1]!)) {
        return object.slice(i).replace(/^error\s*:\s*/, "");
      }
    }
    return null;
  };
  const malformed = (code: string, at: number): boolean => {
    const blank = stripComments(code.slice(at), { strings: true });
    const object = braces(blank, blank.indexOf("{"));
    const value = errorValue(object);
    if (value === null) return false;
    if (!value.startsWith("{")) return true;
    const body = braces(value, 0);
    return !/\bcode\s*[:,}]/.test(body) || !/\bmessage\s*[:,}]/.test(body);
  };

  it("gives every error body both a code and a message", () => {
    const bodies = matches(serverCode(), ANSWER).filter((match) => errorValue(braces(stripComments(match.code.slice(match.index), { strings: true }), match.code.indexOf("{", match.index) - match.index)) !== null);
    expect(bodies.length).toBeGreaterThan(30);
    fail(bodies.filter((match) => malformed(match.code, match.index)).map((match) => match.at),
      "An error body is { error: { code, message } } with a snake_case code: use badRequest(code, message) or conflictResponse(code, message) from apps/host/platform/http.ts, errorResponse(error) for a thrown error, or jsonResponse({ error: { code, message } }, status) for another status.");
  });

  it("reads an error body's shape", () => {
    expect(malformed("return jsonResponse({ error: \"nope\" }, 400);", 7)).toBe(true);
    expect(malformed("return reply({ error: { code: \"x\" } }, 400);", 7)).toBe(true);
    expect(malformed("return jsonResponse({ error: { code, message: a ? b : \"c\" } }, 503);", 7)).toBe(false);
    expect(malformed("return jsonResponse({ error: { message: \"invalid pairing code\" } }, 400);", 7)).toBe(true);
    expect(malformed("return jsonResponse({ ok: false, error: \"nope\" }, 400);", 7)).toBe(true);
    expect(malformed("return jsonResponse({ ok: true, data: { error: \"kept\" } });", 7)).toBe(false);
    expect(ANSWER.test("this.patch({ phase: \"error\", error: \"failed\" });")).toBe(false);
  });
});

function unixConnects(file: string, code: string): { file: string; at: string; bun: boolean }[] {
  const at = (index: number) => `${file}:${lineOf(code, index)}: ${code.split("\n")[lineOf(code, index) - 1]!.trim().slice(0, 160)}`;
  const argument = (open: number): string => {
    const rest = code.slice(open).trimStart();
    return rest.startsWith("{") ? braces(rest, 0) : /^[^,)]*/.exec(rest)![0].trim();
  };
  const found: { file: string; at: string; bun: boolean }[] = [];
  for (const match of code.matchAll(/\bBun\.connect\s*(?:<[^>]*>)?\s*\(/g)) {
    const arg = argument(match.index + match[0].length);
    if (!arg.startsWith("{") || /\bunix\s*:/.test(arg)) found.push({ file, at: at(match.index), bun: true });
  }
  const names: string[] = [];
  for (const match of code.matchAll(/\bimport\s*\{([^}]*)\}\s*from\s*["'](?:node:)?net["']/g)) {
    for (const item of match[1]!.matchAll(/\b(connect|createConnection)\b(?:\s+as\s+(\w+))?/g)) names.push(item[2] ?? item[1]!);
  }
  for (const match of code.matchAll(/\bimport\s+(?:\*\s*as\s+)?(\w+)\s*(?:,\s*\{[^}]*\}\s*)?from\s*["'](?:node:)?net["']|\b(?:const|let|var)\s+(\w+)\s*=\s*(?:require|await\s+import)\s*\(\s*["'](?:node:)?net["']\s*\)/g)) {
    const space = match[1] ?? match[2]!;
    names.push(`${space}.connect`, `${space}.createConnection`);
  }
  if (!names.length) return found;
  for (const match of code.matchAll(new RegExp(`(?<![\\w.])(?:${names.map((name) => name.replace(".", "\\.")).join("|")})\\s*\\(`, "g"))) {
    const arg = argument(match.index + match[0].length);
    if (arg.startsWith("{") ? /\bpath\s*:/.test(arg) : !/^\d|port/i.test(arg)) found.push({ file, at: at(match.index), bun: false });
  }
  return found;
}

describe("herdr-core's socket transport", () => {
  // The terminal screen reaches herdr-core through this file so that no core is ever started (hc
  // connect starts one when none runs). A PATH stand-in sees only a spawn by name; this rule also
  // sees one by absolute path, and every file the transport imports, however deep.
  const ENTRY = "server/herdr-core/socket-transport.ts";
  const RUNS_HC_OR_HERDR = new Set(["apps/host/herdr-core/hc-connect.ts", "apps/host/herdr-core/discovery.ts", "apps/host/herdr/client.ts"]);
  /**
   * child_process, and any value import of "bun" (named, default, namespace, re-export or dynamic), spaces or none
   * around the braces and `from`: only `import type` passes
   */
  const PROCESS_START = /["'](?:node:)?child_process["']|(?<![\w$.])(?:import|export)(?![\w$])(?!\s*type(?:\s*[{*]|\s+(?!from[\s"'])[\w$]))[^;]*?(?<![\w$])from\s*["']bun["']|\b(?:import|require)\s*\(\s*["']bun["']\s*\)/g;
  /** the global Bun's members the closure uses; any other use of `Bun` (Bun.spawn, Bun.$, Bun["spawn"], `const B = Bun`) could start a process */
  const BUN_MEMBERS = ["connect", "Socket", "TOML"];
  const OTHER_BUN = new RegExp(`(?<![\\w$])Bun(?![\\w$])(?!\\s*\\.\\s*(?:${BUN_MEMBERS.join("|")})(?![\\w$]))`, "g");
  const repoSource = (path: string) => (existsSync(join(repo, path)) ? read(path) : undefined);

  /** Each import of a file that runs hc or herdr in `entry`'s import closure, and each process start there, as `file:line: text`. */
  function processStarts(entry: string, source: (path: string) => string | undefined): string[] {
    const { reached, offenders } = importClosure(entry, source, (path) => !RUNS_HC_OR_HERDR.has(path));
    const starts = reached.filter((file) => /\.(?:ts|tsx|mjs|js)$/.test(file)).flatMap((file) => {
      const code = stripComments(source(file) ?? "");
      // `Bun` inside a string counts too: a template literal's `${...}` is code
      const offsets = [...code.matchAll(PROCESS_START), ...code.matchAll(OTHER_BUN)].map((match) => match.index + match[0].search(/\S/));
      return [...new Set(offsets.map((at) => lineOf(code, at)))].sort((a, b) => a - b).map((line) => `${file}:${line}: ${code.split("\n")[line - 1]!.trim().slice(0, 160)}`);
    });
    return [...offenders, ...starts];
  }

  it("starts no process anywhere in its import closure", () => {
    expect(importClosure(ENTRY, repoSource).reached).toContain("server/herdr-core/connection.ts");
    fail(processStarts(ENTRY, repoSource),
      "server/herdr-core/socket-transport.ts must never start a core: nothing in its import closure may start a process (Bun.spawn, Bun.spawnSync, Bun.$, child_process, a value import of \"bun\", or Bun used as anything but Bun.connect, Bun.Socket or Bun.TOML) or import hc-connect.ts, discovery.ts or apps/host/herdr/client.ts, which run hc or herdr. Take the process start out of the file named, or import what the transport needs from a file that starts nothing.");
  });

  it("finds a process start in a transitive import but not a socket connection", () => {
    const graph: Record<string, string> = {
      [ENTRY]: "import { open } from \"./connection.ts\";",
      "server/herdr-core/connection.ts": "import \"../../shared/x.ts\";\nBun.connect({ unix: path, socket });",
      "shared/x.ts": "Bun.spawn([\"hc\"]);",
    };
    expect(processStarts(ENTRY, (path) => graph[path])).toEqual([
      "shared/x.ts:1: Bun.spawn([\"hc\"]);",
    ]);
  });
});

describe("herdr socket", () => {
  // herdr closes the socket after each answer, so every RPC opens its own connection in
  // apps/host/herdr/client.ts (no pooling), and only apps/host/herdr-host/collector.ts holds a status
  // subscription: a second subscribe on an open one is ignored, so it reopens with the full set.
  const UNIX_CONNECT_ALLOWED: Record<string, string> = {
    "apps/host/herdr/client.ts": "the one herdr RPC client: one connection per call, plus subscribeEvents",
    "apps/host/herdr-host/herdr-marker.ts": "a liveness probe: connects and ends at once, sends no request",
    "apps/host/account/recovery.ts": "ovis recover's own private recovery socket in this PC's state folder, not herdr's",
    "server/herdr-core/socket-transport.ts": "herdr-core's socket, not herdr's: a line that never starts a core, for a client that must not",
    "apps/host/agents/prime/prime.ts": "Prime Agent's daemon socket, not herdr's: one read-only `list` per connection, named by the kernel as the pane's TUI's peer",
  };
  const NET_CONNECT_ALLOWED: Record<string, string> = {
    "apps/host/ssh-askpass.ts": "the SSH askpass helper's own private socket, not herdr's",
    "apps/host/approvals/relay.ts": "an agent's approval hook reaching the approval hub's own socket or pipe, not herdr's",
    "apps/host/approvals/extension.ts": "the generated pi, omp and omo extension reaching the approval hub's own socket or pipe for live stream deltas, not herdr's",
    "apps/host/herdr-core/adapter.ts": "a liveness probe of the core adapter's own socket before startup: sends no request",
    "apps/host/herdr-core/runtime.ts": "a liveness probe of herdr-core's socket, not herdr's: connects and closes, sends nothing",
    "apps/host/services/machines/runtime-move-lock.ts": "the herdr-core move's own lock socket, not herdr's: asks which Ovis server holds it",
    "apps/host/agents/omo/omo-control.ts": "OmO's own terminal-control socket, the one the pane's OmO process listens on, not herdr's: one request per connection",
  };

  it("opens herdr's socket only in apps/host/herdr/client.ts", () => {
    const uses = serverCode().flatMap((file) => unixConnects(file, stripComments(read(file))));
    expect(uses.map((use) => use.file)).toContain("apps/host/herdr/client.ts");
    fail(uses.filter((use) => !(use.file in (use.bun ? UNIX_CONNECT_ALLOWED : NET_CONNECT_ALLOWED))).map((use) => use.at),
      "Call herdr through the typed wrappers in apps/host/herdr/client.ts: one connection per call, never a pooled or second client. A unix socket that is not herdr's gets an entry with its reason in UNIX_CONNECT_ALLOWED (Bun.connect) or NET_CONNECT_ALLOWED (node:net) in apps/host/conventions.test.ts. A TCP connection (`{ host, port }`) is not flagged.");
  });

  it("tells a unix socket from a TCP one", () => {
    const found = (code: string) => unixConnects("example.ts", code).length;
    expect(found("Bun.connect({ unix: path, socket })")).toBe(1);
    expect(found("Bun.connect({ hostname: \"127.0.0.1\", port, socket })")).toBe(0);
    expect(found("import net from \"node:net\";\nnet.createConnection({ path: socketPath });")).toBe(1);
    expect(found("import { connect as tcpConnect, createServer } from \"node:net\";\ntcpConnect({ host, port });\ntcpConnect(port, host);")).toBe(0);
  });

  it("calls herdrRpc only inside apps/host/herdr/", () => {
    const uses = matches(serverCode().filter((file) => !file.startsWith("apps/host/herdr/")), /\bherdrRpc\b/);
    fail(uses.map((use) => use.at),
      "Do not call herdrRpc outside apps/host/herdr/: add a typed wrapper in apps/host/herdr/client.ts (its method in HerdrMethods, apps/host/herdr/methods.ts) and call that; for pane status use the apps/host/herdr-host/collector.ts listeners.");
  });

  it("subscribes to status only in apps/host/herdr-host/collector.ts", () => {
    const subscribers = matches(serverCode(), /\bsubscribeEvents\b/).filter((match) => match.file !== "apps/host/herdr/client.ts" && match.file !== "apps/host/herdr-host/collector.ts");
    // server/herdr-core/core.fake.ts is the tests' stand-in for hc, answering the method as hc does
    // server/herdr-core/event-stream.ts opens that hc stream for the adapter (and the terminal screen)
    const HC_STREAM_TYPES = ["apps/host/herdr-core/adapter.ts", "server/herdr-core/event-stream.ts", "server/herdr-core/hc-api.generated.ts", "scripts/hc-types.ts", "server/herdr-core/connection.ts", "apps/host/herdr-core/pin-label.ts", "apps/host/herdr-core/machine-scope.ts", "server/herdr-core/core.fake.ts"];
    const raw = matches([...new Set(["{server,src,shared,scripts}/**/*.{ts,tsx,mjs,js}", "apps/host/agents/**/*.{ts,tsx,mjs,js}", "apps/host/services/**/*.{ts,tsx,mjs,js}", "apps/host/account/**/*.{ts,tsx,mjs,js}", "apps/host/panes/**/*.{ts,tsx,mjs,js}", "apps/host/platform/**/*.{ts,tsx,mjs,js}", "apps/host/dialogs/**/*.{ts,tsx,mjs,js}", "apps/host/core/**/*.{ts,tsx,mjs,js}", "apps/host/*.{ts,tsx,mjs,js}", "apps/host/routes/**/*.{ts,tsx,mjs,js}", "apps/host/relay/**/*.{ts,tsx,mjs,js}", "apps/host/herdr-core/**/*.{ts,tsx,mjs,js}", "apps/host/skills/**/*.{ts,tsx,mjs,js}", "apps/cli/*.{ts,tsx,mjs,js}", "apps/host/approvals/**/*.{ts,tsx,mjs,js}", "apps/host/terminal/**/*.{ts,tsx,mjs,js}", "apps/host/herdr-host/**/*.{ts,tsx,mjs,js}", "apps/host/pane-models/**/*.{ts,tsx,mjs,js}", "apps/host/herdr/**/*.{ts,tsx,mjs,js}", "apps/host/pty/**/*.{ts,tsx,mjs,js}", "apps/host/skill-invocations/**/*.{ts,tsx,mjs,js}", "apps/host/fixtures/**/*.{ts,tsx,mjs,js}", "apps/host/runtime/**/*.{ts,tsx,mjs,js}"].flatMap((pattern) => files(pattern)))].sort().filter((file) => !file.endsWith(".test.ts")), /["']events\.subscribe["']/).filter((match) => match.file !== "apps/host/herdr/client.ts" && !HC_STREAM_TYPES.includes(match.file));
    fail([...subscribers, ...raw].map((match) => match.at),
      "apps/host/herdr-host/collector.ts is the only status subscription (startStatusCollector), and `events.subscribe` is sent only by subscribeEvents in apps/host/herdr/client.ts: take pane status from the collector's callbacks (onStatus, onPaneEnded, onBaseline) in apps/host/index.ts instead of subscribing again.");
  });
});

describe("runtime gates", () => {
  const NAMED = /[!=]== ?"herdr-core"|\bcase "herdr-core"\s*:|\bcapabilities\(\)\.runtime\b|\bruntime\(\)\s*[!=]==/;

  const RUNTIME_NAMED: Record<string, string> = {
    "apps/host/services/machines/runtime-move.ts": "the move goes from herdr to herdr-core",
    "apps/host/services/machines/runtime-move-run.ts": "the move goes from herdr to herdr-core",
    "apps/host/services/machines/runtime-move-service.ts": "the move goes from herdr to herdr-core",
    "apps/host/index.ts": "a saved choice of herdr-core falls back to herdr when no hc is found",
    "apps/host/services/machines/machines.ts": "a remote PC's own Ovis is taken by the runtime its identity names",
    "apps/host/panes/conversation.ts": "the name of hc's program in an attach client's argv",
    "apps/host/routes/agents-routes.ts": "herdr itself starts two agent kinds without a manifest",
    "apps/host/services/updates/herdr-update.ts": "`herdr update` updates herdr, no other runtime",
  };

  it("asks the runtime for an ability, never for its name", () => {
    // herdr-core is the runtime itself, wherever its files sit while they move: the host's folder or the hc package's
    const herdrCore = [...folders(HOME.host), ...folders(HOME.hc)].map((folder) => `${folder}/herdr-core/`);
    const named = matches([...serverCode(), ...files("shared/**/*.ts")].filter((file) => !herdrCore.some((folder) => file.startsWith(folder)) && file !== "apps/host/runtime/capabilities.ts"), NAMED);
    fail(named.filter((use) => !(use.file in RUNTIME_NAMED)).map((use) => use.at),
      "Do not branch on the runtime's name: read the ability the code needs from capabilities() (apps/host/runtime/capabilities.ts), adding a field to RuntimeCapabilities and to each runtime's record when none fits.");
    const users = new Set(named.map((use) => use.file));
    fail(Object.keys(RUNTIME_NAMED).filter((file) => !users.has(file)),
      "These files no longer compare the runtime's name: remove them from RUNTIME_NAMED in apps/host/conventions.test.ts.");
  });

  it("knows a gate on the runtime's name from another use of the word", () => {
    expect(NAMED.test('if (runtime() === "herdr-core") start();')).toBe(true);
    expect(NAMED.test('if (capabilities().attach === "pty-cli") watch();')).toBe(false);
  });
});

describe("conversations told by their text", () => {
  // a pane's conversation chosen by matching what it shows (codexTranscriptPath's `inferred`) is a guess: these may
  // be named where they are now, and fewer times, never more or anywhere else. Every mention counts (a definition, an
  // import, an alias, `?.(`, `["..."]`), so none reaches a new caller unseen
  const TEXT_MATCHED = /\b(?:matchCodexTranscript|matchCodexFirstExchange|loadedConversation|matchShortCodexAnswers|lastTurnConversation|opencodeTitled|opencodeSessionsTitled)\b/;
  const NAMED: Record<string, number> = {
    "apps/host/agents/codex/codex.ts": 21,
    "apps/host/herdr-core/adapter.ts": 3,
    "apps/host/herdr-core/runtime.ts": 3,
    "apps/host/agents/opencode/opencode.ts": 1,
  };

  it("names the text matchers no more often and nowhere new", () => {
    const found = matches(serverCode(), TEXT_MATCHED);
    const count = (file: string) => found.filter((use) => use.file === file).length;
    fail(found.filter((use) => count(use.file) > (NAMED[use.file] ?? 0)).map((use) => use.at),
      "Do not tie a pane to a conversation by its text: take what the agent or the pane's own process tells (served or held in codexTranscriptPath), or open the terminal.");
    fail(Object.entries(NAMED).filter(([file, pinned]) => count(file) < pinned).map(([file]) => file),
      "These files name the text matchers less often now: lower their count in NAMED in apps/host/conventions.test.ts.");
  });
});

describe("remote PC bundle boundary", () => {
  // scripts/build-remote-bundle.ts ships server/, shared/ and apps/host/integrations/ but not src/ or relay/: code
  // there that imports either loads from a checkout, where every check runs, and not on a remote PC (#2220)
  // every import that climbs out of its folder; leavesBundle then decides by role whether it leaves the bundle
  const SRC_IMPORT = /(?:\bfrom\s*|\bimport\s*\(?\s*)["']((?:\.\.\/)+[^"']+)["']/;
  const outsideBundle = [...folders(HOME.web), ...folders(HOME.relay)];
  const leavesBundle = (file: string, spec: string) => {
    const path = posix.normalize(posix.join(posix.dirname(file), spec));
    return outsideBundle.some((folder) => path === folder || path.startsWith(`${folder}/`));
  };

  it("never imports src/ or relay/ from code the remote bundle carries", () => {
    const shipped = [...serverCode(), ...under([HOME.shared, HOME.integrations], "**/*.{ts,mjs,js}").filter((file) => !file.endsWith(".test.ts"))];
    fail(matches(shipped, SRC_IMPORT).filter((found) => leavesBundle(found.file, SRC_IMPORT.exec(found.code.slice(found.index))![1]!)).map((found) => found.at),
      "The remote PC bundle (scripts/build-remote-bundle.ts) carries server/, shared/ and apps/host/integrations/, not src/ or relay/: move what this code needs into shared/, as shared/markdown.ts was.");
  });

  it("knows an import of src/ from a mention", () => {
    expect(SRC_IMPORT.test("import { parseInline } from \"../src/lib/markdown.ts\";")).toBe(true);
    expect(SRC_IMPORT.test("import { a } from \"./markdown.ts\";")).toBe(false);
    // from the integrations' folder, wherever it sits, to the browser code is out of the bundle; to the shared code is not
    expect(leavesBundle(`${HOME.integrations}/pi-ask.ts`, posix.relative(HOME.integrations, `${HOME.web}/lib/markdown.ts`))).toBe(true);
    expect(leavesBundle(`${HOME.integrations}/pi-ask.ts`, posix.relative(HOME.integrations, `${HOME.shared}/markdown.ts`))).toBe(false);
    // the specifier from the host's relay/ folder to the top-level relay/, however deep the host sits
    expect(leavesBundle(`${HOME.host}/relay/pair-code.ts`, posix.relative(`${HOME.host}/relay`, `${HOME.relay}/pair-room.ts`))).toBe(true);
    expect(leavesBundle(`${HOME.host}/account/mailbox.ts`, "../relay/identity.ts")).toBe(false);
  });
});

describe("server entries", () => {
  // The compiled binary (scripts/build-server.ts) has no .ts files: a child started by a source file's
  // path works only from a checkout.
  const START_BY_PATH = /\bprocess\.execPath\s*,\s*\[?\s*(?:join\s*\(|resolve\s*\(|["'`][^"'`\n]*\.(?:ts|tsx|js|mjs)["'`])/;
  const ALLOWED: Record<string, string> = {
    "apps/host/services/updates/rust-host-install.ts": "installs the Rust PTY host with the script of a release checked out from source, which only the source updater makes",
    "apps/host/services/updates/updater.ts": "builds a release checked out from source with that release's own scripts",
  };

  it("starts the server's own entries only through entryCommand", () => {
    // a *.test-helpers.ts is test support, as a test is: it runs from a checkout, never in the compiled binary
    const starts = matches([...serverCode(), "apps/cli/plugin.ts", "apps/cli/plugin-tui.ts"].filter((file) => file !== "apps/host/platform/entries.ts" && !file.endsWith(".test-helpers.ts")), START_BY_PATH);
    fail(starts.filter((start) => !(start.file in ALLOWED)).map((start) => start.at),
      "Start the server's own code with entryCommand(name) from apps/host/platform/entries.ts (add the entry to ENTRIES), never with process.execPath and a .ts path: the compiled binary has no such file.");
    const users = new Set(starts.map((start) => start.file));
    fail(Object.keys(ALLOWED).filter((file) => !users.has(file)), "These files no longer start a file by path: remove them from ALLOWED in apps/host/conventions.test.ts.");
  });

  it("knows a start by path from other uses of process.execPath", () => {
    expect(START_BY_PATH.test("Bun.spawn([process.execPath, \"apps/host/index.ts\"], {")).toBe(true);
    expect(START_BY_PATH.test("Bun.spawn(entryCommand(\"machine\"), {")).toBe(false);
  });
});

describe("apps/host/core/", () => {
  // apps/host/core/index.ts is the one way in, so what stands behind it can move or split without its callers changing.
  const pastTheDoor = (file: string, code: string): string[] => relativeImports(file, code)
    .filter(({ target }) => target.startsWith("apps/host/core/") && target !== "apps/host/core/index.ts").map(({ line, specifier }) => `${file}:${line}: ${specifier}`);

  it("is imported from outside only through apps/host/core/index.ts", () => {
    const outside = [...new Set(["{server,src,shared,scripts,site,telemetry,integrations,tui}/**/*.{ts,tsx,mjs,js}", "apps/host/agents/**/*.{ts,tsx,mjs,js}", "apps/host/services/**/*.{ts,tsx,mjs,js}", "apps/host/account/**/*.{ts,tsx,mjs,js}", "apps/host/panes/**/*.{ts,tsx,mjs,js}", "apps/host/platform/**/*.{ts,tsx,mjs,js}", "apps/host/dialogs/**/*.{ts,tsx,mjs,js}", "apps/host/core/**/*.{ts,tsx,mjs,js}", "apps/host/*.{ts,tsx,mjs,js}", "apps/host/routes/**/*.{ts,tsx,mjs,js}", "apps/host/relay/**/*.{ts,tsx,mjs,js}", "apps/host/herdr-core/**/*.{ts,tsx,mjs,js}", "apps/host/skills/**/*.{ts,tsx,mjs,js}", "apps/cli/*.{ts,tsx,mjs,js}", "apps/host/approvals/**/*.{ts,tsx,mjs,js}", "apps/host/terminal/**/*.{ts,tsx,mjs,js}", "apps/host/herdr-host/**/*.{ts,tsx,mjs,js}", "apps/host/pane-models/**/*.{ts,tsx,mjs,js}", "apps/host/herdr/**/*.{ts,tsx,mjs,js}", "apps/host/integrations/**/*.{ts,tsx,mjs,js}", "apps/host/pty/**/*.{ts,tsx,mjs,js}", "apps/host/skill-invocations/**/*.{ts,tsx,mjs,js}", "apps/host/fixtures/**/*.{ts,tsx,mjs,js}", "apps/host/runtime/**/*.{ts,tsx,mjs,js}"].flatMap((pattern) => files(pattern)))].sort().filter((file) => !file.startsWith("apps/host/core/") && !isTestCode(file));
    fail(outside.flatMap((file) => {
      const code = read(file);
      return code.includes("/core/") ? pastTheDoor(file, code) : [];
    }), "Import apps/host/core/ through apps/host/core/index.ts: export what you need there (`export { … } from \"./status.ts\"`) and import it from \"…/core/index.ts\", never from a file behind it. A type counts as well.");
  });

  it("tells an import through apps/host/core/index.ts from one past it", () => {
    expect(pastTheDoor("apps/host/x/y.ts", "import { a } from \"../core/index.ts\";\nimport type { B } from \"../core/status.ts\";\nimport { c } from \"../herdr-core/core.ts\";\nconst d = require(\"../core/pending.ts\");")).toEqual(["apps/host/x/y.ts:2: ../core/status.ts", "apps/host/x/y.ts:4: ../core/pending.ts"]);
  });
});

describe("process.env writes", () => {
  // A write changes what every later read in the process sees: only these starts and the modules they run first make one.
  const WRITERS: Record<string, string> = {
    "apps/host/index.ts": "the server's start: points HERDR_SOCKET at no socket for a machine without herdr, and keeps the window's secret from what it starts",
    "apps/host/remote-entry.ts": "a remote PC's start: sets OVIS_REMOTE, HOME on Windows, PATH to the bundle's bin, and HERDR_SOCKET to the chosen session",
    "apps/host/supervisor.ts": "the supervisor's start: keeps OVIS_TS_LAUNCHER from the update chain it starts",
    "apps/host/platform/launcher-channel.ts": "imported first by the server: keeps the Rust launcher's channel and token from what it starts",
    "apps/host/services/machines/machine-profile.ts": "picks the herdr socket a machine serves (HERDR_SOCKET) while the server starts",
    "apps/host/herdr-core/runtime.ts": "points HERDR_SOCKET at herdr-core's adapter, for the herdr client and what the server starts",
  };
  const WRITE_CALL = /^(?:Object\.(?:assign|defineProperty|defineProperties)|Reflect\.(?:set|deleteProperty|defineProperty))$/;
  /** Each assignment to process.env (or Bun.env) or one of its keys, delete of a key, and Object.assign or Reflect write to it. */
  function envWrites(file: string, code: string): string[] {
    const source = ts.createSourceFile(file, code, ts.ScriptTarget.Latest);
    const isEnv = (node: ts.Node): boolean =>
      ts.isPropertyAccessExpression(node) && node.name.text === "env" && ts.isIdentifier(node.expression) && /^(?:process|Bun)$/.test(node.expression.text);
    const inEnv = (node: ts.Node): boolean =>
      isEnv(node) || ((ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) && isEnv(node.expression));
    /** `x = default` elements of the destructuring targets read so far: the target they sit in reports them. */
    const defaults = new Set<ts.Node>();
    // a destructuring target writes each env key it assigns to, ({ X: process.env.X } = v), [process.env.Y] = w, and
    // only those: a default value and a computed key are read
    const writesEnv = (target: ts.Expression): boolean => {
      if (ts.isParenthesizedExpression(target)) return writesEnv(target.expression);
      if (ts.isBinaryExpression(target) && target.operatorToken.kind === ts.SyntaxKind.EqualsToken) {
        defaults.add(target);
        return writesEnv(target.left);
      }
      const destinations = ts.isObjectLiteralExpression(target)
        ? target.properties.flatMap((property) => ts.isPropertyAssignment(property) ? [property.initializer] : ts.isSpreadAssignment(property) ? [property.expression] : [])
        : ts.isArrayLiteralExpression(target) ? target.elements.map((element) => ts.isSpreadElement(element) ? element.expression : element) : null;
      // every destination, so that each default in the target is known before the walk reaches it
      return destinations === null ? inEnv(target) : destinations.map(writesEnv).includes(true);
    };
    const found: string[] = [];
    const visit = (node: ts.Node): void => {
      if ((ts.isBinaryExpression(node) && node.operatorToken.kind >= ts.SyntaxKind.FirstAssignment && node.operatorToken.kind <= ts.SyntaxKind.LastAssignment && !defaults.has(node) && writesEnv(node.left))
        || (ts.isDeleteExpression(node) && inEnv(node.expression))
        || (ts.isCallExpression(node) && WRITE_CALL.test(node.expression.getText(source)) && node.arguments[0] !== undefined && isEnv(node.arguments[0]))) {
        found.push(`${file}:${source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1}: ${node.getText(source).slice(0, 120)}`);
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
    return found;
  }

  it("happen only in the listed starts", () => {
    const product = [...new Set(["apps/host/agents/**/*.{ts,tsx,mjs,js}", "apps/host/services/**/*.{ts,tsx,mjs,js}", "{server,shared}/**/*.{ts,tsx,mjs,js}", "apps/host/account/**/*.{ts,tsx,mjs,js}", "apps/host/panes/**/*.{ts,tsx,mjs,js}", "apps/host/platform/**/*.{ts,tsx,mjs,js}", "apps/host/dialogs/**/*.{ts,tsx,mjs,js}", "apps/host/core/**/*.{ts,tsx,mjs,js}", "apps/host/*.{ts,tsx,mjs,js}", "apps/host/routes/**/*.{ts,tsx,mjs,js}", "apps/host/relay/**/*.{ts,tsx,mjs,js}", "apps/host/herdr-core/**/*.{ts,tsx,mjs,js}", "apps/host/skills/**/*.{ts,tsx,mjs,js}", "apps/host/approvals/**/*.{ts,tsx,mjs,js}", "apps/host/terminal/**/*.{ts,tsx,mjs,js}", "apps/host/herdr-host/**/*.{ts,tsx,mjs,js}", "apps/host/pane-models/**/*.{ts,tsx,mjs,js}", "apps/host/herdr/**/*.{ts,tsx,mjs,js}", "apps/host/pty/**/*.{ts,tsx,mjs,js}", "apps/host/skill-invocations/**/*.{ts,tsx,mjs,js}", "apps/host/fixtures/**/*.{ts,tsx,mjs,js}", "apps/host/runtime/**/*.{ts,tsx,mjs,js}", "apps/cli/main.ts"].flatMap((pattern) => files(pattern)))].sort().filter((file) => !isTestCode(file));
    const writes = product.flatMap((file) => {
      const code = read(file);
      return /\b(?:process|Bun)\.env\b/.test(code) ? envWrites(file, code) : [];
    });
    fail(writes.filter((write) => !(write.slice(0, write.indexOf(":")) in WRITERS)),
      "Read process.env, do not write it: pass the value to what needs it (an option, an argument, the env of the child you spawn: `Bun.spawn(cmd, { env: { ...process.env, X: value } })`). Only the starts in WRITERS (apps/host/conventions.test.ts) write it.");
    fail(Object.keys(WRITERS).filter((file) => !writes.some((write) => write.startsWith(`${file}:`))),
      "These files no longer write process.env: take them out of WRITERS in apps/host/conventions.test.ts.");
  });

  it("tells a write from a read", () => {
    const code = [
      "process.env.A = \"1\";", "process.env[\"B\"] ??= \"2\";", "delete process.env.C;", "Object.assign(process.env, { D: \"4\" });", "Bun.env.E = \"5\";",
      "const f = process.env.F;", "const g = Object.entries(process.env);", "spawn(cmd, { env: { ...process.env, H: \"8\" } });",
      "({ I: process.env.I } = v);", "[process.env.J] = w;", "const { K } = process.env;",
      "({ value = process.env.L } = options);", "({ [process.env.M]: m } = v);", "[n = process.env.N] = w;",
      "({ o: process.env.O = \"15\" } = v);", "[...process.env.P] = w;", "({ q: { r: process.env.R } } = v);",
      "({ s = (process.env.S = \"18\") } = v);",
    ].join("\n");
    expect(envWrites("apps/host/x.ts", code).map((write) => write.split(":")[1])).toEqual(["1", "2", "3", "4", "5", "9", "10", "15", "16", "17", "18"]);
  });
});

describe("herdr focus", () => {
  const SENDS: Record<string, number> = { "apps/host/herdr/client.ts": 3 };
  const CALLERS: Record<string, string> = {
    "apps/host/routes/pane-routes.ts": "POST /api/pane/focus, the request a person's own action sends",
  };
  const RULE = "Selecting a pane or tab in the browser never moves herdr's own focus. `pane.focus` is sent by paneFocus (POST /api/pane/focus) and by the two restores in apps/host/herdr/client.ts that put herdr's focus back after a swap or a move took it.";

  it("sends pane.focus only from the focus route and the two restores", () => {
    const code = [...new Set(["apps/host/agents/**/*.{ts,mjs,js}", "apps/host/services/**/*.{ts,mjs,js}", "{server,shared}/**/*.{ts,mjs,js}", "apps/host/account/**/*.{ts,mjs,js}", "apps/host/panes/**/*.{ts,mjs,js}", "apps/host/platform/**/*.{ts,mjs,js}", "apps/host/dialogs/**/*.{ts,mjs,js}", "apps/host/core/**/*.{ts,mjs,js}", "apps/host/*.{ts,mjs,js}", "apps/host/routes/**/*.{ts,mjs,js}", "apps/host/relay/**/*.{ts,mjs,js}", "apps/host/herdr-core/**/*.{ts,mjs,js}", "apps/host/skills/**/*.{ts,mjs,js}", "apps/host/approvals/**/*.{ts,mjs,js}", "apps/host/terminal/**/*.{ts,mjs,js}", "apps/host/herdr-host/**/*.{ts,mjs,js}", "apps/host/pane-models/**/*.{ts,mjs,js}", "apps/host/herdr/**/*.{ts,mjs,js}", "apps/host/pty/**/*.{ts,mjs,js}", "apps/host/skill-invocations/**/*.{ts,mjs,js}", "apps/host/fixtures/**/*.{ts,mjs,js}", "apps/host/runtime/**/*.{ts,mjs,js}", "apps/cli/main.ts"].flatMap((pattern) => files(pattern)))].sort().filter((file) => !/\.test\.ts$|\.fake\.ts$|\.generated\.ts$/.test(file));
    const sends = matches(code, /["']pane\.focus["']/);
    const counts = new Map<string, number>();
    for (const send of sends) counts.set(send.file, (counts.get(send.file) ?? 0) + 1);
    fail(sends.filter((send) => counts.get(send.file) !== SENDS[send.file]).map((send) => send.at),
      `${RULE} A new sender is an explicit action that needs herdr to show the pane: route it through paneFocus, or raise the file's count in SENDS in apps/host/conventions.test.ts with that reason in the pull request.`);
    fail(Object.keys(SENDS).filter((file) => counts.get(file) !== SENDS[file]),
      "These files no longer send pane.focus that many times: set their count in SENDS in apps/host/conventions.test.ts.");
  });

  it("calls paneFocus only from the focus route", () => {
    const calls = matches(serverCode().filter((file) => file !== "apps/host/herdr/client.ts"), /\bpaneFocus\s*\(/);
    fail(calls.filter((call) => !(call.file in CALLERS)).map((call) => call.at),
      `${RULE} A new caller is an explicit action that needs herdr to show the pane: list its file in CALLERS in apps/host/conventions.test.ts with that action.`);
    const users = new Set(calls.map((call) => call.file));
    fail(Object.keys(CALLERS).filter((file) => !users.has(file)),
      "These files no longer call paneFocus: remove them from CALLERS in apps/host/conventions.test.ts.");
  });
});

describe("herdr update", () => {
  const REAL = "apps/host/index.ts";
  const STAND_IN = /^new HerdrUpdater\(\s*\{(?:[^}]*,)?\s*bin\s*[:,}]/;

  it("builds a HerdrUpdater for the real herdr only in the server's own start", () => {
    const code = [...new Set(["{server,scripts,src,shared}/**/*.{ts,tsx,mjs,js}", "apps/host/agents/**/*.{ts,tsx,mjs,js}", "apps/host/services/**/*.{ts,tsx,mjs,js}", "apps/host/account/**/*.{ts,tsx,mjs,js}", "apps/host/panes/**/*.{ts,tsx,mjs,js}", "apps/host/platform/**/*.{ts,tsx,mjs,js}", "apps/host/dialogs/**/*.{ts,tsx,mjs,js}", "apps/host/core/**/*.{ts,tsx,mjs,js}", "apps/host/*.{ts,tsx,mjs,js}", "apps/host/routes/**/*.{ts,tsx,mjs,js}", "apps/host/relay/**/*.{ts,tsx,mjs,js}", "apps/host/herdr-core/**/*.{ts,tsx,mjs,js}", "apps/host/skills/**/*.{ts,tsx,mjs,js}", "apps/cli/*.{ts,tsx,mjs,js}", "apps/host/approvals/**/*.{ts,tsx,mjs,js}", "apps/host/terminal/**/*.{ts,tsx,mjs,js}", "apps/host/herdr-host/**/*.{ts,tsx,mjs,js}", "apps/host/pane-models/**/*.{ts,tsx,mjs,js}", "apps/host/herdr/**/*.{ts,tsx,mjs,js}", "apps/host/pty/**/*.{ts,tsx,mjs,js}", "apps/host/skill-invocations/**/*.{ts,tsx,mjs,js}", "apps/host/fixtures/**/*.{ts,tsx,mjs,js}", "apps/host/runtime/**/*.{ts,tsx,mjs,js}"].flatMap((pattern) => files(pattern)))].sort().filter((file) => file !== REAL && file !== "apps/host/conventions.test.ts");
    const builds = matches(code, /new HerdrUpdater\(/).filter((build) => !STAND_IN.test(build.code.slice(build.index, build.index + 400)));
    fail(builds.map((build) => build.at),
      "A test never runs the real `herdr update`: it would update the herdr of whoever runs the tests. Give the updater a stand-in, `new HerdrUpdater({ bin: <a script the test wrote> })`, as apps/host/services/updates/herdr-update.test.ts does. Only apps/host/index.ts builds one for the real herdr.");
  });

  it("knows a stand-in binary from the real herdr", () => {
    expect(STAND_IN.test("new HerdrUpdater({ bin: herdr.path, socketPath: \"/srv/herdr.sock\" })")).toBe(true);
    expect(STAND_IN.test("new HerdrUpdater()")).toBe(false);
  });
});

describe("test servers", () => {
  const FROM_INDEX = /import\s*\{[^}]*\bcreateServer\b[^}]*\}\s*from\s*["'](?:\.\.?\/)+(?:server\/)?index\.ts["']/;
  const CALL = /(?<![.\w$])createServer\(/g;
  const OWN: Record<string, { calls: number; why: string }> = {
    "apps/host/agents/copilot/copilot.contract.test.ts": { calls: 1, why: "node's net.createServer, inside the text of the stand-in Copilot script" },
    "apps/host/device-access.contract.test.ts": { calls: 1, why: "the default state folder, under an XDG_CONFIG_HOME the test made" },
    "apps/host/ipv6-loopback.contract.test.ts": { calls: 1, why: "a port the test took itself, to see the start fail" },
  };

  function closing(code: string, open: number): number {
    let depth = 1;
    let end = open + 1;
    for (; depth > 0 && end < code.length; end++) depth += "({[".includes(code[end]!) ? 1 : ")}]".includes(code[end]!) ? -1 : 0;
    return end;
  }

  function ownProperties(object: string): string {
    let depth = 0;
    let own = "";
    for (const char of object) {
      if ("({[".includes(char)) depth += 1;
      if (depth <= 1) own += char;
      if (")}]".includes(char)) depth -= 1;
    }
    return own;
  }

  function serverCalls(file: string, code: string): { at: string; isolated: boolean }[] {
    if (!FROM_INDEX.test(code)) return [];
    return [...code.matchAll(CALL)].map((match) => {
      const open = match.index + match[0].length - 1;
      const args = code.slice(open + 1, closing(code, open) - 1).trim();
      const before = code.slice(0, match.index);
      const declared = (name: string): string => {
        const at = before.lastIndexOf(`const ${name} = {`);
        return at < 0 ? "" : ownProperties(code.slice(code.indexOf("{", at), closing(code, code.indexOf("{", at))));
      };
      const literal = args.startsWith("{") ? ownProperties(args) : "";
      const named = literal ? [...literal.matchAll(/\.\.\.([A-Za-z_$][\w$]*)/g)].map((spread) => declared(spread[1]!)).join("") : /^[A-Za-z_$][\w$]*$/.test(args) ? declared(args) : "";
      const port = /\bport:\s*([^,}\s]+)/.exec(literal) ?? /\bport:\s*([^,}\s]+)/.exec(named);
      const line = lineOf(code, match.index);
      return { at: `${file}:${line}: ${code.split("\n")[line - 1]!.trim().slice(0, 160)}`, isolated: port?.[1] === "0" && /(?<![\w$.])stateDir\b/.test(literal + named) };
    });
  }

  it("start on a free port with a state folder of their own", () => {
    const tests = [...new Set(["{server,scripts,src,shared}/**/*.{ts,tsx}", "apps/host/agents/**/*.{ts,tsx}", "apps/host/services/**/*.{ts,tsx}", "apps/host/account/**/*.{ts,tsx}", "apps/host/panes/**/*.{ts,tsx}", "apps/host/platform/**/*.{ts,tsx}", "apps/host/dialogs/**/*.{ts,tsx}", "apps/host/core/**/*.{ts,tsx}", "apps/host/*.{ts,tsx}", "apps/host/routes/**/*.{ts,tsx}", "apps/host/relay/**/*.{ts,tsx}", "apps/host/herdr-core/**/*.{ts,tsx}", "apps/host/skills/**/*.{ts,tsx}", "apps/cli/*.{ts,tsx}", "apps/host/approvals/**/*.{ts,tsx}", "apps/host/terminal/**/*.{ts,tsx}", "apps/host/herdr-host/**/*.{ts,tsx}", "apps/host/pane-models/**/*.{ts,tsx}", "apps/host/herdr/**/*.{ts,tsx}", "apps/host/pty/**/*.{ts,tsx}", "apps/host/skill-invocations/**/*.{ts,tsx}", "apps/host/fixtures/**/*.{ts,tsx}", "apps/host/runtime/**/*.{ts,tsx}"].flatMap((pattern) => files(pattern)))].sort().filter((file) => /\.test\.tsx?$|test-helpers\.ts$/.test(file) || file.startsWith("scripts/"));
    const open = tests.flatMap((file) => serverCalls(file, stripComments(read(file))).filter((call) => !call.isolated).map((call) => ({ file, at: call.at })));
    const counts = new Map<string, number>();
    for (const call of open) counts.set(call.file, (counts.get(call.file) ?? 0) + 1);
    fail(open.filter((call) => counts.get(call.file) !== OWN[call.file]?.calls).map((call) => call.at),
      "A test's createServer takes `port: 0` and a `stateDir` the test made (`mkdtempSync(join(tmpdir(), \"ovis-…\"))`), in the call or in the `const` object it passes or spreads: without them it binds the port and reads and writes the state folder of whoever runs the tests. A call that cannot is counted in OWN in apps/host/conventions.test.ts with its reason.");
    fail(Object.keys(OWN).filter((file) => counts.get(file) !== OWN[file]!.calls),
      "These files no longer hold that many createServer calls without port: 0 and a stateDir: set their count in OWN in apps/host/conventions.test.ts, or remove them.");
  });

  it("checks for a free port and state folder in test server options", () => {
    const from = "import { createServer } from \"./index.ts\";\n";
    const isolated = (code: string): boolean[] => serverCalls("x.test.ts", from + code).map((call) => call.isolated);
    expect(isolated("createServer({ port: 0, stateDir: dir, token: \"\" });")).toEqual([true]);
    expect(isolated("createServer({ port: 7317, stateDir: dir });")).toEqual([false]);
  });
});
