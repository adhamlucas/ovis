import { afterAll, describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

const MOVER = join(import.meta.dir, "server-move.ts");
const roots: string[] = [];
afterAll(() => { for (const root of roots) rmSync(root, { recursive: true, force: true }); });

const LAYERS = `export const LAYERS = ["platform", "herdr", "agents", "panes", "services", "core", "routes", "entry"] as const;
export const FOLDERS: Record<string, string> = { platform: "platform", panes: "panes", "": "entry" };
export const TOP_LEVEL = ["index.ts", "worker.ts", "layers.ts"];
export const PENDING: Record<string, string> = {
  "widget.ts": "platform",
  "gadget.ts": "panes",
};
`;

/** A small repository: two files to move, one with a test, and everything that names them. */
const FILES: Record<string, string> = {
  "server/layers.ts": LAYERS,
  "server/index.ts": 'import { widget } from "./widget.ts";\nexport const started = widget();\n',
  "server/worker.ts": "export {};\n",
  "server/data.json": "{}\n",
  "server/fixtures/w.txt": "w\n",
  "server/widget.ts": [
    'import { join } from "node:path";',
    'import { gadget } from "./gadget.ts";',
    'export const fixture = join(import.meta.dir, "fixtures", "w.txt");',
    'export const data = new URL("./data.json", import.meta.url);',
    "export const here = import.meta.dir;",
    "export const widget = () => gadget;",
    "",
  ].join("\n"),
  "server/widget.test.ts": 'import { mock } from "bun:test";\nmock.module("./gadget.ts", () => ({ gadget: 2 }));\nimport { widget } from "./widget.ts";\nwidget();\n',
  "server/gadget.ts": "export const gadget = 1;\n",
  ".github/workflows/ci.yml": "on:\n  pull_request:\n    paths:\n      - 'server/widget.ts'\n      - 'server/gad*'\n",
  ".claude/skills/verify-widget/pins.json": '{\n  "server/widget.ts#widget": "5f2b"\n}\n',
  "scripts/ratchets/long-files.json": '{\n  "limit": 1500,\n  "files": {\n    "server/gadget.ts": 1600\n  }\n}\n',
  "scripts/ratchets/import-cycles.json": '[\n  [\n    "server/gadget.ts",\n    "server/index.ts"\n  ]\n]\n',
  "scripts/build.ts": 'import { join } from "node:path";\nexport const source = (root: string) => join(root, "server", "widget.ts");\n',
  "docs/widget.md": "The [widget](../server/widget.ts) reads `server/gadget.ts`.\n",
  "CHANGELOG.md": "- server/widget.ts learned a trick.\n",
};

function repoOf(files: Record<string, string>): string {
  mkdirSync(tmpdir(), { recursive: true });
  const root = mkdtempSync(join(tmpdir(), "server-move-"));
  roots.push(root);
  for (const [file, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, file)), { recursive: true });
    writeFileSync(join(root, file), text);
  }
  git(root, "init", "-q", "-b", "main");
  git(root, "add", "-A");
  git(root, "commit", "-q", "-m", "base");
  return root;
}

function git(root: string, ...args: string[]): string {
  const run = Bun.spawnSync(["git", "-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", ...args], { cwd: root, stdout: "pipe", stderr: "pipe" });
  if (run.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${run.stderr.toString()}`);
  return run.stdout.toString();
}

function move(root: string, ...folders: string[]): { code: number; out: string } {
  const run = Bun.spawnSync([process.execPath, MOVER, ...folders, "--root", root], { stdout: "pipe", stderr: "pipe" });
  return { code: run.exitCode, out: run.stdout.toString() + run.stderr.toString() };
}

/** The tree the working copy holds, as git would commit it. */
const tree = (root: string): string => { git(root, "add", "-A"); return git(root, "write-tree").trim(); };
const read = (root: string, file: string): string => readFileSync(join(root, file), "utf8");

describe("server-move", () => {
  it("moves a folder's files with their tests, rewrites what names them, and deletes their rows", () => {
    const root = repoOf(FILES);
    const first = move(root, "platform");
    expect(first.out).toContain("moved 2 files (1 tests) for platform");
    expect(git(root, "status", "--short", "--", "server/platform")).toContain("server/platform/widget.test.ts");
    expect(read(root, "server/platform/widget.ts")).toContain('from "../gadget.ts"');

    const second = move(root, "panes");
    expect(second.code).toBe(0);
    expect(read(root, "server/platform/widget.ts")).toBe([
      'import { join } from "node:path";',
      'import { gadget } from "../panes/gadget.ts";',
      'export const fixture = join(import.meta.dir, "../fixtures/w.txt");',
      'export const data = new URL("../data.json", import.meta.url);',
      "export const here = import.meta.dir;",
      "export const widget = () => gadget;",
      "",
    ].join("\n"));
    expect(read(root, "server/platform/widget.test.ts")).toContain('mock.module("../panes/gadget.ts"');
    expect(read(root, "server/index.ts")).toContain('from "./platform/widget.ts"');
    expect(read(root, ".github/workflows/ci.yml")).toContain("- 'server/platform/widget.ts'\n      - 'server/panes/gad*'");
    expect(read(root, ".claude/skills/verify-widget/pins.json")).toContain('"server/platform/widget.ts#widget": "5f2b"');
    expect(read(root, "scripts/ratchets/long-files.json")).toContain('"server/panes/gadget.ts": 1600');
    expect(JSON.parse(read(root, "scripts/ratchets/import-cycles.json"))).toEqual([["server/index.ts", "server/panes/gadget.ts"]]);
    expect(read(root, "scripts/build.ts")).toContain('join(root, "server", "platform", "widget.ts")');
    expect(read(root, "docs/widget.md")).toBe("The [widget](../server/platform/widget.ts) reads `server/panes/gadget.ts`.\n");
    expect(read(root, "CHANGELOG.md")).toBe(FILES["CHANGELOG.md"]!);
    expect(read(root, "server/layers.ts")).toContain("export const PENDING: Record<string, string> = {\n};\n");
  });

  it("lists what it cannot rewrite, and leaves it as written", () => {
    const root = repoOf(FILES);
    const { code, out } = move(root, "platform", "panes");
    expect(code).toBe(2);
    expect(out).toContain("check by hand (1):\n  server/platform/widget.ts:5: import.meta.dir used in a way this tool does not read");
  });

  it("changes nothing on a second run, and gives the same tree in waves as in one run", () => {
    const waves = repoOf(FILES);
    move(waves, "platform");
    move(waves, "panes");
    const once = repoOf(FILES);
    move(once, "platform", "panes");
    expect(tree(waves)).toBe(tree(once));
    const again = move(once, "platform", "panes");
    expect(again.code).toBe(0);
    expect(again.out).toContain("moved 0 files");
    expect(tree(once)).toBe(tree(waves));
  });

  it("refuses a file that names a thread's entry from its own place, and changes nothing", () => {
    const root = repoOf({
      ...FILES,
      "server/layers.ts": LAYERS.replace('"widget.ts": "platform",', '"widget.ts": "platform",\n  "pool.ts": "platform",'),
      "server/pool.ts": 'export const worker = new URL("./worker.ts", import.meta.url);\n',
    });
    const before = tree(root);
    const { code, out } = move(root, "platform");
    expect(code).toBe(1);
    expect(out).toContain('server/pool.ts:1 names the thread entry server/worker.ts from its own place');
    expect(out).toContain('ask threadEntry("worker.ts") of server/entries.ts');
    expect(tree(root)).toBe(before);
  });

  it("never rewrites the text it keeps, though it names a moved file, and says where it kept it", () => {
    const mark = "Generated by the herdr web UI's status-line installer (server/statusline-install.ts); do not edit.";
    const root = repoOf({
      ...FILES,
      "server/layers.ts": LAYERS.replace('"widget.ts": "platform",', '"widget.ts": "platform",\n  "statusline-install.ts": "platform",'),
      // in two pieces, so that the moves of this repository's own files leave the fixture's path alone
      ["server/" + "statusline-install.ts"]: `// moves with server/widget.ts\nexport const GENERATED = ${JSON.stringify(mark)};\n`,
    });
    const { out } = move(root, "platform");
    expect(read(root, "server/platform/statusline-install.ts")).toBe(`// moves with server/platform/widget.ts\nexport const GENERATED = ${JSON.stringify(mark)};\n`);
    expect(out).toContain("kept as written (1):\n  server/platform/statusline-install.ts:2: the status line's mark");
  });

  it("lists a regular expression that matches a moved file at one of its places only", () => {
    const root = repoOf({
      ...FILES,
      "scripts/picks.ts": "export const old = /^server\\/widget\\.ts$/;\nexport const either = /^server\\/(?:[\\w-]+\\/)*widget\\.ts$/;\nexport const built = new RegExp(\"server/gadget\");\n",
    });
    const { out } = move(root, "platform", "panes");
    expect(out).toContain("scripts/picks.ts:1: a regular expression matches server/widget.ts on one side of its move only");
    expect(out).toContain("scripts/picks.ts:3: a regular expression matches server/gadget.ts on one side of its move only");
    expect(out).not.toContain("scripts/picks.ts:2:");
  });

  it("rewrites every text file but release history, and leaves binary files alone", () => {
    const binary = "PNG\u0000server/widget.ts";
    const root = repoOf({
      ...FILES,
      "server/layers.ts": `// server/widget.ts is pending\n${LAYERS}`,
      "app/Link.java": "/** as server/widget.ts does */\n",
      "app/Link.swift": "/// as server/widget.ts does\n",
      "app/icon.png": binary,
    });
    move(root, "platform");
    expect(read(root, "app/Link.java")).toBe("/** as server/platform/widget.ts does */\n");
    expect(read(root, "app/Link.swift")).toBe("/// as server/platform/widget.ts does\n");
    expect(read(root, "app/icon.png")).toBe(binary);
    expect(read(root, "server/layers.ts")).toStartWith("// server/platform/widget.ts is pending\n");
  });

  it("deletes a PENDING row however it is written, and refuses a table it cannot read", () => {
    const rows = "  'widget.ts': 'platform', // first\n  \"gadget.ts\":\"panes\", \"other.ts\": \"platform\",\n";
    const root = repoOf({
      ...FILES,
      "server/layers.ts": LAYERS.replace('  "widget.ts": "platform",\n  "gadget.ts": "panes",\n', rows),
      "server/other.ts": "export const other = 1;\n",
    });
    expect(move(root, "panes").code).toBe(0);
    expect(read(root, "server/layers.ts")).toContain("{\n  'widget.ts': 'platform', // first\n  \"other.ts\": \"platform\",\n};");
    // widget.ts's import.meta.dir is left to a person, which is no refusal
    expect(move(root, "platform").code).toBe(2);
    expect(read(root, "server/layers.ts")).toContain("export const PENDING: Record<string, string> = {\n};\n");

    const spread = repoOf({ ...FILES, "server/layers.ts": `const MORE = { "gadget.ts": "panes" };\n${LAYERS.replace('  "gadget.ts": "panes",\n', "  ...MORE,\n")}` });
    const before = tree(spread);
    const refused = move(spread, "platform");
    expect(refused.code).toBe(1);
    expect(refused.out).toContain("server/layers.ts PENDING, line 7: ...MORE");
    expect(tree(spread)).toBe(before);
  });

  it("refuses a target that any file in the working tree holds, and moves nothing", () => {
    const root = repoOf(FILES);
    // untracked, and the second of the run's moves: the first would be done when the second failed
    mkdirSync(join(root, "server/panes"), { recursive: true });
    writeFileSync(join(root, "server/panes/gadget.ts"), "export const mine = 1;\n");
    const { code, out } = move(root, "platform", "panes");
    expect(code).toBe(1);
    expect(out).toContain("server/gadget.ts -> server/panes/gadget.ts: a file is already there.");
    expect(git(root, "status", "--porcelain")).toBe("?? server/panes/\n");
  });

  it("rewrites a .js specifier of a moved .ts file, and keeps it .js", () => {
    const root = repoOf({
      ...FILES,
      "server/index.ts": 'import { widget } from "./widget.js";\nexport const started = widget();\n',
      "server/widget.ts": FILES["server/widget.ts"]!.replace('"./gadget.ts"', '"./gadget.js"'),
    });
    const { out } = move(root, "platform");
    expect(read(root, "server/index.ts")).toContain('from "./platform/widget.js"');
    expect(read(root, "server/platform/widget.ts")).toContain('from "../gadget.js"');
    expect(out).not.toContain(".js");
  });

  it("lists a moved file's own place handed to a call that builds no path from it", () => {
    const root = repoOf({
      ...FILES,
      "server/widget.ts": `${FILES["server/widget.ts"]!}import { readdirSync } from "node:fs";\nexport const listed = readdirSync(import.meta.dir);\nexport const folder = join(import.meta.dir);\n`,
    });
    const { code, out } = move(root, "platform");
    expect(code).toBe(2);
    expect(out).toContain("server/platform/widget.ts:8: import.meta.dir used in a way this tool does not read");
    expect(out).toContain("server/platform/widget.ts:9: import.meta.dir used in a way this tool does not read");
  });

  it("refuses a row whose file is gone", () => {
    const root = repoOf({ ...FILES, "server/layers.ts": LAYERS.replace('"widget.ts": "platform",', '"widget.ts": "platform",\n  "gone.ts": "platform",') });
    const { code, out } = move(root, "platform");
    expect(code).toBe(1);
    expect(out).toContain("server/layers.ts PENDING names server/gone.ts, which is not here: delete the row.");
  });
});
