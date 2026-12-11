import { describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, posix } from "node:path";
import { parse, printParseErrorCode, type ParseError } from "jsonc-parser";
import { repo } from "../source-scan.ts";

/**
 * Every project `bun run typecheck` checks has these four compiler flags on, through its own options or its `extends`
 * chain. A project still without one is listed in scripts/guards/tsconfig-flags.json: exactOptionalPropertyTypes by
 * name, any other flag with the reason it stays off. The list only shrinks: a listed project that has the flag fails
 * until its entry goes, an unlisted project without it fails until the flag is on, and an exception the base commit
 * did not list fails too, so a change cannot turn a flag off and list it in one go. A tsconfig typecheck does not reach
 * is under notRun, held to the base the same way, with a reason naming the workflow that checks it.
 */
const FLAGS = ["strict", "noUncheckedIndexedAccess", "verbatimModuleSyntax", "exactOptionalPropertyTypes"] as const;
const RECORD = "scripts/guards/tsconfig-flags.json";

type FlagRecord = {
  /** The projects still without exactOptionalPropertyTypes. */
  withoutExactOptionalPropertyTypes: string[];
  /** The projects still without another of the flags, and why. */
  withoutOtherFlags: Record<string, { flags: string[]; why: string }>;
  /** The tracked tsconfig files `bun run typecheck` does not check, and what does. */
  notRun: Record<string, string>;
};

type Config = { extends?: string | string[]; compilerOptions?: Record<string, unknown>; references?: { path: string }[]; files?: unknown; include?: unknown };

function readConfig(root: string, file: string): Config {
  const errors: ParseError[] = [];
  const config = parse(readFileSync(join(root, file), "utf8"), errors, { allowTrailingComma: true, disallowComments: false }) as Config;
  if (errors.length > 0) throw new SyntaxError(`${file}: ${errors.map(({ error, offset }) => `${printParseErrorCode(error)} at ${offset}`).join(", ")}`);
  return config;
}

/** The tracked tsconfig files under `root`, and new ones git does not ignore. */
function trackedConfigs(root: string): string[] {
  const listed = spawnSync("git", ["ls-files", "-z", "--cached", "--others", "--exclude-standard"], { cwd: root, encoding: "utf8" });
  if (listed.status !== 0) throw new Error(`git ls-files failed: ${listed.stderr}`);
  return listed.stdout.split("\0").filter((file) => /(?:^|\/)tsconfig(?:\.[\w-]+)?\.json$/.test(file)).sort();
}

/** The file a reference or an `extends` names: a folder means its tsconfig.json. */
function configAt(from: string, path: string, folderMeansConfig: boolean): string {
  if (!path.startsWith(".")) throw new Error(`${from} extends ${path}: only relative paths are read here`);
  const file = posix.normalize(posix.join(posix.dirname(from), path));
  if (file.endsWith(".json")) return file;
  return folderMeansConfig ? posix.join(file, "tsconfig.json") : `${file}.json`;
}

/** The options `file` checks with, its `extends` chain applied as tsc applies it: the nearer config wins per option. */
function effective(root: string, file: string): { options: Record<string, unknown>; files: unknown; include: unknown } {
  const config = readConfig(root, file);
  const parents = config.extends === undefined ? [] : [config.extends].flat().map((path) => effective(root, configAt(file, path, false)));
  const merged = parents.reduce((base, parent) => ({
    options: { ...base.options, ...parent.options },
    files: parent.files ?? base.files,
    include: parent.include ?? base.include,
  }), { options: {}, files: undefined, include: undefined } as { options: Record<string, unknown>; files: unknown; include: unknown });
  return { options: { ...merged.options, ...config.compilerOptions }, files: config.files ?? merged.files, include: config.include ?? merged.include };
}

/** A solution checks no file of its own (`"files": []`, no include): it only lists the projects it builds. */
const isSolution = (root: string, file: string): boolean => {
  const { files, include } = effective(root, file);
  return Array.isArray(files) && files.length === 0 && include === undefined;
};

/**
 * Every tsconfig `bun run typecheck` reaches: the ones scripts/typecheck.ts and the declaration build it runs
 * (scripts/declarations.ts) name, then their references, which `tsc -b` builds first.
 */
function reached(root: string): string[] {
  const text = ["scripts/typecheck.ts", "scripts/declarations.ts"].map((file) => readFileSync(join(root, file), "utf8")).join("\n");
  const queue = [...text.matchAll(/"([^"\s]*tsconfig[^"\s]*\.json)"/g)].map((match) => match[1]!);
  const seen = new Set<string>();
  for (let file = queue.shift(); file !== undefined; file = queue.shift()) {
    if (seen.has(file)) continue;
    seen.add(file);
    for (const { path } of readConfig(root, file).references ?? []) queue.push(configAt(file, path, true));
  }
  return [...seen].sort();
}

/** What is wrong between the projects' flags and the record, one line per change to make. */
function offenders(root: string, record: FlagRecord): string[] {
  const run = reached(root);
  const projects = run.filter((file) => !isSolution(root, file));
  const out: string[] = [];
  for (const project of projects) {
    const { options } = effective(root, project);
    const listed = [
      ...(record.withoutExactOptionalPropertyTypes.includes(project) ? ["exactOptionalPropertyTypes"] : []),
      ...(record.withoutOtherFlags[project]?.flags ?? []),
    ];
    for (const flag of FLAGS) {
      const on = options[flag] === true;
      if (on && listed.includes(flag)) out.push(`${project} has ${flag} on: take it off its list in ${RECORD}, which only shrinks.`);
      if (!on && !listed.includes(flag)) out.push(`${project} lacks ${flag}: turn it on and fix the errors it shows (the record in ${RECORD} takes no new entries).`);
    }
  }
  const entries = [...record.withoutExactOptionalPropertyTypes, ...Object.keys(record.withoutOtherFlags)];
  for (const entry of new Set(entries)) {
    if (!projects.includes(entry)) out.push(`${entry} is listed in ${RECORD}, but bun run typecheck does not check it as a project: remove the entry.`);
  }
  for (const [project, { flags }] of Object.entries(record.withoutOtherFlags)) {
    for (const flag of flags) {
      if (flag === "exactOptionalPropertyTypes" || !FLAGS.includes(flag as (typeof FLAGS)[number])) out.push(`${project} lists ${flag} under withoutOtherFlags in ${RECORD}: list only ${FLAGS.slice(0, 3).join(", ")} there.`);
    }
  }
  const tracked = trackedConfigs(root);
  for (const file of tracked) {
    if (!run.includes(file) && record.notRun[file] === undefined) out.push(`${file} is a tsconfig bun run typecheck does not reach: check it from scripts/typecheck.ts, or say under notRun in ${RECORD} what checks it.`);
  }
  for (const [file, why] of Object.entries(record.notRun)) {
    if (run.includes(file) || !tracked.includes(file)) out.push(`${file} is under notRun in ${RECORD}, but bun run typecheck reaches it or it is gone: remove the entry.`);
    else if (!checkedBy(root, file, why)) out.push(`${file} is under notRun in ${RECORD} without the workflow that checks it: name that .github/workflows file in its reason; the workflow must name ${file} or its folder.`);
  }
  return out;
}

/** Whether `why` names a workflow file that exists and names `file` or its folder. */
function checkedBy(root: string, file: string, why: string): boolean {
  const folder = posix.dirname(file);
  return (why.match(/\.github\/workflows\/[\w.-]+\.ya?ml/g) ?? []).some((workflow) => {
    if (!existsSync(join(root, workflow))) return false;
    const text = readFileSync(join(root, workflow), "utf8");
    return text.includes(file) || (folder !== "." && text.includes(folder));
  });
}

const parseRecord = (text: string): FlagRecord => JSON.parse(text) as FlagRecord;
const readRecord = (root: string): FlagRecord => parseRecord(readFileSync(join(root, RECORD), "utf8"));

/** The record's exceptions, one `<project> <flag>` each, and one `<tsconfig> notRun` per tsconfig typecheck does not reach. */
const exceptions = (record: FlagRecord): string[] => [
  ...record.withoutExactOptionalPropertyTypes.map((project) => `${project} exactOptionalPropertyTypes`),
  ...Object.entries(record.withoutOtherFlags).flatMap(([project, { flags }]) => flags.map((flag) => `${project} ${flag}`)),
  ...Object.keys(record.notRun).map((file) => `${file} notRun`),
];

type Git = (...args: string[]) => { status: number | null; stdout: string; stderr: string };
const gitAt = (cwd: string): Git => (...args) => spawnSync("git", args, { cwd, encoding: "utf8" });
const realGit = gitAt(repo);

// The exceptions the record was introduced with; a base commit without the record holds it to these.
const INTRODUCED = [
  "apps/tui/tsconfig.json exactOptionalPropertyTypes",
  "apps/web/tsconfig.web.json exactOptionalPropertyTypes",
  "packages/crypto/vendor/paseo-e2ee/tsconfig.json exactOptionalPropertyTypes",
  "packages/tsconfig.bun.json exactOptionalPropertyTypes",
  "packages/tsconfig.web.json exactOptionalPropertyTypes",
  "tsconfig.json exactOptionalPropertyTypes",
  "tsconfig.server.json exactOptionalPropertyTypes",
  "tsconfig.tools.json exactOptionalPropertyTypes",
  "packages/crypto/vendor/paseo-e2ee/tsconfig.json noUncheckedIndexedAccess",
  "packages/crypto/vendor/paseo-e2ee/tsconfig.json verbatimModuleSyntax",
  "apps/desktop/tsconfig.json notRun",
];

/**
 * The exceptions of the base commit: RATCHET_BASE when set, else the merge base with origin/main. A RATCHET_BASE that is
 * not a commit here, or a base it cannot read, fails. With neither (a one-commit checkout, as release-validate.yml's),
 * there is none and the record compares with nothing, as the ratchets of scripts/conventions.test.ts do.
 */
function baseAccepted(env: Record<string, string | undefined> = process.env, git: Git = realGit): Set<string> | null {
  const named = env["RATCHET_BASE"];
  let at: string | null = null;
  if (named) {
    if (git("cat-file", "-e", `${named}^{commit}`).status !== 0) throw new Error(`RATCHET_BASE ${named} is not a commit in this checkout: fetch it first`);
    at = named;
  } else {
    const found = git("merge-base", "HEAD", "origin/main");
    if (found.status === 0) at = found.stdout.trim();
  }
  if (at === null) {
    if (env["CI"]) console.log("No base for the ratchets here (no RATCHET_BASE, no origin/main): they compare with nothing.");
    return null;
  }
  const listed = git("ls-tree", "--name-only", at, "--", RECORD);
  if (listed.status !== 0) throw new Error(`git ls-tree ${at} failed: ${listed.stderr}`);
  if (listed.stdout.trim() === "") return new Set(INTRODUCED);
  const shown = git("show", `${at}:${RECORD}`);
  if (shown.status !== 0) throw new Error(`git show ${at}:${RECORD} failed: ${shown.stderr}`);
  return new Set(exceptions(parseRecord(shown.stdout)));
}

/** The exceptions `record` lists that the base did not. */
const grown = (record: FlagRecord, before: ReadonlySet<string>): string[] => exceptions(record).filter((entry) => !before.has(entry));

describe("the typecheck projects' compiler flags", () => {
  it(`are on in every project, but for what ${RECORD} lists`, () => {
    const projects = reached(repo).filter((file) => !isSolution(repo, file));
    // the read found the projects the build and the two checks name, the leaves' own included
    for (const project of ["tsconfig.json", "tsconfig.tools.json", "tsconfig.server.json", "packages/fap-link/tsconfig.bun.json"]) expect(projects).toContain(project);
    expect(offenders(repo, readRecord(repo))).toEqual([]);
  });

  it("list no exception the base commit did not, or the ones the record was introduced with", () => {
    const before = baseAccepted();
    if (before === null) return;
    expect(grown(readRecord(repo), before), `${RECORD} lists exceptions the base did not: turn the flag on, or check the tsconfig from scripts/typecheck.ts, instead; the list only shrinks`).toEqual([]);
  });

  it("read a real base commit without the record as the introduction, and one with it as its exceptions", () => {
    // built in a repository of its own: CI's checkout is one commit deep, so no commit of this one is sure to predate the record
    const root = mkdtempSync(join(tmpdir(), "ovis-tsconfig-flags-base-"));
    try {
      const git = gitAt(root);
      const commit = (files: Record<string, string>): string => {
        for (const [file, text] of Object.entries(files)) {
          mkdirSync(dirname(join(root, file)), { recursive: true });
          writeFileSync(join(root, file), text);
        }
        git("add", "-A");
        git("-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", "commit", "-q", "-m", "c");
        return git("rev-parse", "HEAD").stdout.trim();
      };
      expect(git("init", "-q").status).toBe(0);
      const before = commit({ "tsconfig.json": "{}\n" });
      const after = commit({ [RECORD]: JSON.stringify({ withoutExactOptionalPropertyTypes: ["tsconfig.json"], withoutOtherFlags: {}, notRun: {} }) });
      expect(baseAccepted({ RATCHET_BASE: before }, git)).toEqual(new Set(INTRODUCED));
      expect(baseAccepted({ RATCHET_BASE: after }, git)).toEqual(new Set(["tsconfig.json exactOptionalPropertyTypes"]));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("have no base with neither RATCHET_BASE nor origin/main, and fail a base they cannot read", () => {
    const answer = (over: Record<string, { status: number; stdout?: string }>): Git => (...args) => ({ stdout: "", stderr: "failed", ...over[args[0]!] ?? { status: 0 } });
    const base = { RATCHET_BASE: "abc" };
    const seen = { withoutExactOptionalPropertyTypes: ["a/tsconfig.json"], withoutOtherFlags: { "b/tsconfig.json": { flags: ["strict"], why: "r" } }, notRun: { "d/tsconfig.json": "r" } };
    expect(baseAccepted({}, answer({ "merge-base": { status: 1 } }))).toBeNull();
    expect(() => baseAccepted(base, answer({ "cat-file": { status: 1 } }))).toThrow("RATCHET_BASE abc is not a commit");
    expect(baseAccepted(base, answer({ "ls-tree": { status: 0, stdout: "" } }))).toEqual(new Set(INTRODUCED));
    expect(() => baseAccepted(base, answer({ "ls-tree": { status: 128 } }))).toThrow("git ls-tree abc failed");
    expect(() => baseAccepted(base, answer({ "ls-tree": { status: 0, stdout: RECORD }, show: { status: 128 } }))).toThrow(`git show abc:${RECORD} failed`);
    const readable = baseAccepted(base, answer({ "ls-tree": { status: 0, stdout: RECORD }, show: { status: 0, stdout: JSON.stringify(seen) } }));
    if (readable === null) throw new Error("a readable base has a record to compare with");
    expect(readable).toEqual(new Set(["a/tsconfig.json exactOptionalPropertyTypes", "b/tsconfig.json strict", "d/tsconfig.json notRun"]));
    expect(grown(seen, readable)).toEqual([]);
    // the round 1 hole: a flag turned off and listed in the same change
    expect(grown({ ...seen, withoutExactOptionalPropertyTypes: ["a/tsconfig.json", "c/tsconfig.json"] }, readable)).toEqual(["c/tsconfig.json exactOptionalPropertyTypes"]);
    expect(grown({ ...seen, withoutOtherFlags: { "b/tsconfig.json": { flags: ["strict", "verbatimModuleSyntax"], why: "r" } } }, readable)).toEqual(["b/tsconfig.json verbatimModuleSyntax"]);
    // the round 2 hole: a project dropped from typecheck and put under notRun
    expect(grown({ ...seen, notRun: { ...seen.notRun, "e/tsconfig.json": "" } }, readable)).toEqual(["e/tsconfig.json notRun"]);
  });

  describe("on a planted checkout", () => {
    const FILES: Record<string, string> = {
      "scripts/declarations.ts": 'export const DECLARATION_BUILD = ["-b", "tsconfig.build.json"];\n',
      "scripts/typecheck.ts": 'await run(DECLARATION_BUILD);\nfor (const [project] of [["tsconfig.json", "base"]]) await run(["-p", project!]);\n',
      // JSONC, as tsc reads it: a comment and a trailing comma
      "tsconfig.json": '// the base\n{ "compilerOptions": { "strict": true, "noUncheckedIndexedAccess": true, "verbatimModuleSyntax": true, }, "include": ["a", "b"] }\n',
      "tsconfig.build.json": '{ "files": [], "references": [{ "path": "./a" }, { "path": "./b/tsconfig.b.json" }] }\n',
      "a/tsconfig.json": '{ "extends": "../tsconfig.json", "compilerOptions": { "exactOptionalPropertyTypes": true }, "include": ["."] }\n',
      "b/tsconfig.b.json": '{ "extends": "../tsconfig", "include": ["."] }\n',
      "stray/tsconfig.json": "{}\n",
      // named like a tsconfig, but not one: this guard's own record
      [RECORD]: "{}\n",
      ".github/workflows/stray.yml": "jobs:\n  check:\n    steps:\n      - working-directory: stray\n        run: tsc -p .\n",
      ".github/workflows/other.yml": "jobs:\n  check:\n    steps:\n      - run: echo\n",
    };
    const CLEAN: FlagRecord = {
      withoutExactOptionalPropertyTypes: ["b/tsconfig.b.json", "tsconfig.json"],
      withoutOtherFlags: {},
      notRun: { "stray/tsconfig.json": "Checked by its own job in .github/workflows/stray.yml." },
    };
    const planted = (files: Record<string, string>, record: FlagRecord): string[] => {
      const root = mkdtempSync(join(tmpdir(), "ovis-tsconfig-flags-"));
      try {
        for (const [file, text] of Object.entries(files)) {
          mkdirSync(join(root, dirname(file)), { recursive: true });
          writeFileSync(join(root, file), text);
        }
        expect(spawnSync("git", ["init", "-q"], { cwd: root }).status).toBe(0);
        return offenders(root, record);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    };

    it("passes as recorded, its extends chains and references followed", () => {
      expect(planted(FILES, CLEAN)).toEqual([]);
    });

    it("fails a listed project that already has exactOptionalPropertyTypes", () => {
      expect(planted(FILES, { ...CLEAN, withoutExactOptionalPropertyTypes: [...CLEAN.withoutExactOptionalPropertyTypes, "a/tsconfig.json"] }))
        .toEqual([`a/tsconfig.json has exactOptionalPropertyTypes on: take it off its list in ${RECORD}, which only shrinks.`]);
    });

    it("fails an unlisted project without exactOptionalPropertyTypes", () => {
      expect(planted(FILES, { ...CLEAN, withoutExactOptionalPropertyTypes: ["tsconfig.json"] }))
        .toEqual([`b/tsconfig.b.json lacks exactOptionalPropertyTypes: turn it on and fix the errors it shows (the record in ${RECORD} takes no new entries).`]);
    });

    it("fails a project that turns another flag off unlisted, and a listed one that has it", () => {
      const off = { ...FILES, "b/tsconfig.b.json": '{ "extends": "../tsconfig.json", "compilerOptions": { "verbatimModuleSyntax": false }, "include": ["."] }\n' };
      expect(planted(off, CLEAN)).toEqual([`b/tsconfig.b.json lacks verbatimModuleSyntax: turn it on and fix the errors it shows (the record in ${RECORD} takes no new entries).`]);
      expect(planted(off, { ...CLEAN, withoutOtherFlags: { "b/tsconfig.b.json": { flags: ["verbatimModuleSyntax"], why: "planted" } } })).toEqual([]);
      expect(planted(FILES, { ...CLEAN, withoutOtherFlags: { "b/tsconfig.b.json": { flags: ["verbatimModuleSyntax"], why: "planted" } } }))
        .toEqual([`b/tsconfig.b.json has verbatimModuleSyntax on: take it off its list in ${RECORD}, which only shrinks.`]);
    });

    it("fails a tsconfig typecheck does not reach unless notRun says what checks it, and stale entries", () => {
      expect(planted(FILES, { ...CLEAN, notRun: {} }))
        .toEqual([`stray/tsconfig.json is a tsconfig bun run typecheck does not reach: check it from scripts/typecheck.ts, or say under notRun in ${RECORD} what checks it.`]);
      expect(planted(FILES, { ...CLEAN, withoutExactOptionalPropertyTypes: [...CLEAN.withoutExactOptionalPropertyTypes, "gone/tsconfig.json"], notRun: { ...CLEAN.notRun, "a/tsconfig.json": "planted" } })).toEqual([
        `gone/tsconfig.json is listed in ${RECORD}, but bun run typecheck does not check it as a project: remove the entry.`,
        `a/tsconfig.json is under notRun in ${RECORD}, but bun run typecheck reaches it or it is gone: remove the entry.`,
      ]);
    });

    it("fails a notRun reason that names no workflow, a missing one, or one that does not check that tsconfig", () => {
      const unchecked = `stray/tsconfig.json is under notRun in ${RECORD} without the workflow that checks it: name that .github/workflows file in its reason; the workflow must name stray/tsconfig.json or its folder.`;
      for (const why of ["", "checked by its own job", "see .github/workflows/missing.yml", "see .github/workflows/other.yml"]) {
        expect(planted(FILES, { ...CLEAN, notRun: { "stray/tsconfig.json": why } })).toEqual([unchecked]);
      }
    });

    it("fails a project dropped from typecheck that notRun takes with an empty reason", () => {
      const dropped = { ...FILES, "tsconfig.build.json": '{ "files": [], "references": [{ "path": "./a" }] }\n' };
      expect(planted(dropped, { ...CLEAN, withoutExactOptionalPropertyTypes: ["tsconfig.json"], notRun: { ...CLEAN.notRun, "b/tsconfig.b.json": "" } }))
        .toEqual([`b/tsconfig.b.json is under notRun in ${RECORD} without the workflow that checks it: name that .github/workflows file in its reason; the workflow must name b/tsconfig.b.json or its folder.`]);
    });
  });
});
