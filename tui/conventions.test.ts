import { describe, expect, it } from "bun:test";
import { existsSync } from "node:fs";
import { join, posix } from "node:path";
import { fail, files, importClosure, lineOf, read, relativeImports, repo, stripComments } from "../scripts/source-scan.ts";

// Rules for the terminal screen under tui/. Each failure says what to change; repo-wide rules are
// in scripts/conventions.test.ts.

/** The screen's shipped code: not tests, and not the test tooling under tui/testing/. */
const productCode = (): string[] => files("tui/**/*.{ts,tsx,mjs,js}").filter((file) => !file.startsWith("tui/testing/") && !/\.test\.tsx?$/.test(file));

/** Every match of `pattern` in each file's code (comments removed), as `file:line: text`. */
function matches(fileList: string[], pattern: RegExp): string[] {
  return fileList.flatMap((file) => {
    const code = stripComments(read(file));
    return [...code.matchAll(new RegExp(pattern.source, pattern.flags.includes("g") ? pattern.flags : `${pattern.flags}g`))].map((match) => {
      const line = lineOf(code, match.index);
      return `${file}:${line}: ${code.split("\n")[line - 1]!.trim().slice(0, 160)}`;
    });
  });
}

describe("import closure of tui/main.ts", () => {
  // The screen starts small and holds none of the server's module state: what it runs is tui/,
  // shared/ and the files packages/hc and packages/protocol take from server/ (scripts/ratchets/package-files.json),
  // which carry no server state of their own.
  const rows = JSON.parse(read("scripts/ratchets/package-files.json")) as Record<string, string[]>;
  const OUTSIDE_ALLOWED = new Set([...rows["packages/hc"] ?? [], ...rows["packages/protocol"] ?? [], "package.json"]);
  const allowed = (path: string) => path.startsWith("tui/") || path.startsWith("shared/") || OUTSIDE_ALLOWED.has(path);
  const closure = (entry: string, source: (path: string) => string | undefined) => importClosure(entry, source, allowed);

  it("stays inside tui/, shared/ and the files packages/hc and packages/protocol take from server/", () => {
    const { reached, offenders } = closure("tui/main.ts", (path) => existsSync(join(repo, path)) ? read(path) : undefined);
    expect(reached).toContain("package.json");
    fail(offenders, "tui/main.ts reaches these files outside tui/, shared/ and the packages/hc and packages/protocol rows of scripts/ratchets/package-files.json: move what the screen needs into shared/ or an hc file that carries no server state, and import it from there. Add a row only for a file that carries no server state (scripts/workspace-dag.test.ts then holds what it may import).");
  });

  it("refuses a reachable import that TypeScript cannot parse", () => {
    const graph: Record<string, string> = {
      "tui/main.ts": 'import "./invalid.mjs";',
      "tui/invalid.mjs": "import {",
    };
    expect(() => closure("tui/main.ts", (path) => graph[path])).toThrow(/^tui\/invalid\.mjs:\d+: /);
  });

  it("follows listed server files and reports what they reach, type imports included", () => {
    const graph: Record<string, string> = {
      "tui/main.ts": "import { a } from \"./model/a.ts\";\nimport { version } from \"../package.json\";",
      "tui/model/a.ts": "export * from \"../../shared/x.ts\";\nimport \"../../apps/host/herdr-core/not-written-yet.ts\";",
      "shared/x.ts": "import { snapshot } from \"../server/herdr-core/snapshot.ts\";\nimport { ops } from \"../server/herdr-core/layout-ops.ts\";",
      "server/herdr-core/snapshot.ts": "import { w } from \"./worktrees.ts\";\nimport { info } from \"./worktree-info.ts\";\n// import \"../herdr/commented.ts\";\nimport { call } from \"../herdr/client.ts\";\nimport type { JobProcess } from \"../foreground-job.ts\";",
      "server/herdr-core/worktrees.ts": "",
      "server/herdr-core/worktree-info.ts": "import \"../../src/lib/status.ts\";",
    };
    const { reached, offenders } = closure("tui/main.ts", (path) => graph[path]);
    expect(reached).toEqual(expect.arrayContaining(["server/herdr-core/worktree-info.ts", "server/herdr-core/layout-ops.ts"]));
    expect(offenders).toEqual([
      "tui/model/a.ts:2: ../../apps/host/herdr-core/not-written-yet.ts (apps/host/herdr-core/not-written-yet.ts)",
      "server/herdr-core/snapshot.ts:4: ../herdr/client.ts (server/herdr/client.ts)",
      "server/herdr-core/snapshot.ts:5: ../foreground-job.ts (server/foreground-job.ts)",
      "server/herdr-core/worktree-info.ts:1: ../../src/lib/status.ts (src/lib/status.ts)",
    ]);
  });
});

describe("the screen's product code", () => {
  it("starts no process and never imports tui/testing/", () => {
    const testing = productCode().flatMap((file) => relativeImports(file, read(file))
      .filter(({ target }) => target.startsWith("tui/testing/")).map(({ line, specifier }) => `${file}:${line}: ${specifier}`));
    fail([...matches(productCode(), /\bBun\s*\.\s*(?:spawnSync|spawn|\$)|["'](?:node:)?child_process["']/), ...testing],
      "The screen starts no process (no Bun.spawn, Bun.spawnSync, Bun.$ or node:child_process) and never imports tui/testing/: the launcher starts the core, and only test files and the tooling under tui/testing/ start processes.");
  });

  it("touches the terminal, environment and arguments only in tui/main.ts and tui/host/", () => {
    const outside = productCode().filter((file) => file !== "tui/main.ts" && !file.startsWith("tui/host/"));
    fail(matches(outside, /\bprocess\s*\.\s*(?:stdin|stdout|env|argv)\b/),
      "Only tui/main.ts and tui/host/ read process.stdin, process.stdout, process.env or process.argv: pass what this code needs in as a value or through the host's interface.");
  });

  it("reads no clock and arms no timer in tui/input/ and tui/model/", () => {
    // their waits are deadlines on the caller's clock, named in tui/model/deadlines.ts; the loop owns the one timer
    const pure = productCode().filter((file) => file.startsWith("tui/input/") || file.startsWith("tui/model/"));
    fail(matches(pure, /\b(?:setTimeout|setInterval|setImmediate|queueMicrotask)\b|\bDate\s*\.\s*now\b|\bnew\s+Date\b|\bperformance\s*\.\s*now\b|\bBun\s*\.\s*(?:sleep|sleepSync|nanoseconds)\b/),
      "tui/input/ and tui/model/ read no clock and arm no timer: take the time as an argument from the caller, and name every wait or limit in tui/model/deadlines.ts.");
  });

  it("reaches the Ovis server only through tui/core/ovis-server.ts, and only its worktree routes", () => {
    // herdr's New worktree and Delete worktree checkout... run git, which only the Ovis server does: that one
    // file may call it, on the two checked worktree routes and nothing else
    const door = "tui/core/ovis-server.ts";
    const routes = [...read(door).matchAll(/\/api\/[^`"'\s)]*/g)].map((match) => match[0]);
    fail([
      ...matches(productCode().filter((file) => file !== door), /\bfetch\s*\(|\/api\//),
      ...routes.filter((route) => route !== "/api/worktree/${route}-checked").map((route) => `${door}: ${route}`),
    ], "The screen talks to herdr-core, and to the Ovis server only in tui/core/ovis-server.ts for the checked worktree calls.");
    expect(routes).toEqual(["/api/worktree/${route}-checked"]);
  });

  it("never names the Ovis server's settings", () => {
    // spelled in pieces so that this file does not hold the old name the repo-wide scan looks for
    const settings = ["OVIS_TOKEN", "OVIS_URL", ["HERDR", "WEB", "TOKEN"].join("_")];
    fail(matches(productCode(), new RegExp(`\\b(?:${settings.join("|")})\\b`)),
      "The screen holds no Ovis server token or address: remove these settings from tui/. It reaches herdr-core through its own socket and needs neither.");
  });
});

describe("the tui/ type-check project", () => {
  it("has no DOM library", () => {
    // read as plain JSON, so a comment in a tsconfig fails here instead of hiding an entry
    const config = (path: string) => JSON.parse(read(path)) as { extends?: string; compilerOptions?: { lib?: string[] } };
    let path = "tui/tsconfig.json";
    let lib = config(path).compilerOptions?.lib;
    for (let base = config(path).extends; lib === undefined && base !== undefined; base = config(path).extends) {
      path = posix.normalize(posix.join(posix.dirname(path), base));
      lib = config(path).compilerOptions?.lib;
    }
    expect(lib).toBeDefined();
    fail((lib ?? []).filter((entry) => entry.toLowerCase().startsWith("dom")).map((entry) => `${path}: lib ${entry}`),
      "tui/tsconfig.json sets its own \"lib\" without DOM: the screen runs in a terminal, so a DOM type in its closure is a mistake to fix in that code, not a library to add.");
  });
});
