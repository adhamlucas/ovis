import { describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { repo } from "../source-scan.ts";
import { type BaseRecord, type Diagnostic, type Git, LintSetupError, type OxlintRun, baseRecord, ceilingCodes, gitAt, countCodes, judge, lint, lintDiagnostics, readCeilingRecord, readReport, readRules } from "../ratchets/lint.ts";
import { LINT_CORRECTNESS, lintArguments } from "../ratchets/measure.ts";
import { tightenCounts } from "../ratchets/tighten.ts";

const diagnostic = (filename: string, code: string): Diagnostic => ({ filename, code, message: "planted", severity: "error" });

describe("the lint ceilings", () => {
  const rules = [
    { scope: "eslint", value: "no-control-regex", category: "correctness" },
    { scope: "typescript", value: "await-thenable", category: "correctness" },
    { scope: "eslint", value: "no-console", category: "restriction" },
  ];
  const codes = ceilingCodes(rules, "correctness", ["typescript/await-thenable"]);
  const held = (counts: Record<string, number>) => [{ record: LINT_CORRECTNESS, codes, counts }];

  it("holds the category's rules, less those .oxlintrc.json turns on by name", () => {
    expect([...codes]).toEqual(["eslint(no-control-regex)"]);
  });

  it("fails a file above its ceiling and a file the record leaves out, and passes one at or under it", () => {
    const at = [diagnostic("a.ts", "eslint(no-control-regex)"), diagnostic("a.ts", "eslint(no-control-regex)")];
    expect(judge(at, held({ "a.ts": 2 }))).toEqual({ others: [], over: [], seed: [] });
    expect(judge(at.slice(1), held({ "a.ts": 2 }))).toEqual({ others: [], over: [], seed: [] });
    expect(judge([...at, diagnostic("a.ts", "eslint(no-control-regex)")], held({ "a.ts": 2 })).over.map(({ file, count, ceiling }) => [file, count, ceiling])).toEqual([["a.ts", 3, 2]]);
    expect(judge([diagnostic("b.ts", "eslint(no-control-regex)")], held({ "a.ts": 2 })).over.map(({ file, ceiling }) => [file, ceiling])).toEqual([["b.ts", 0]]);
  });

  it("fails every diagnostic no ceiling holds, a rule turned on by name included, in a file with room under its ceiling", () => {
    const found = [diagnostic("a.ts", "eslint(no-console)"), diagnostic("a.ts", "typescript(await-thenable)")];
    expect(judge(found, held({ "a.ts": 5 })).others).toEqual(found);
  });

  it("reads the lint script as the wrapper or as plain oxlint, and nothing else", () => {
    const manifest = (lint: string) => JSON.stringify({ scripts: { lint } });
    expect(lintArguments(manifest("bun scripts/ratchets/lint.ts --type-aware apps scripts"))).toEqual(["--type-aware", "apps", "scripts"]);
    expect(lintArguments(manifest("oxlint src"))).toEqual(["src"]);
    expect(() => lintArguments(manifest("eslint src"))).toThrow("the lint script is not");
  });
});

describe("lint with planted violations", () => {
  /** A checkout with correctness on and no-console and no-debugger turned on by name, src/recorded.ts given two in its record. */
  const checkout = (files: Record<string, string>, record: Record<string, unknown> = { "src/recorded.ts": 2 }) => {
    const root = mkdtempSync(join(tmpdir(), "ovis-lint-ceiling-"));
    const config = { plugins: ["typescript"], categories: { correctness: "error" }, rules: { "no-console": "error", "no-debugger": "error" } };
    const manifest = { scripts: { lint: "bun scripts/ratchets/lint.ts src" } };
    for (const [file, text] of Object.entries({ "package.json": JSON.stringify(manifest), ".oxlintrc.json": JSON.stringify(config), [LINT_CORRECTNESS]: JSON.stringify(record), ...files })) {
      mkdirSync(dirname(join(root, file)), { recursive: true });
      writeFileSync(join(root, file), text);
    }
    return root;
  };
  const regex = (name: string) => `export const ${name} = /\\x01/;\n`;
  /** Lints a checkout of `files`; `base` is the record at the ratchets' base, its counts by default (a record already there). */
  const run = (files: Record<string, string>, record?: Record<string, unknown>, base: BaseRecord = {}): string[] => {
    const root = checkout(files, record);
    try {
      return lint(["src"], root, () => base);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  };
  const recorded = regex("a") + regex("b");

  it("passes the files at their ceilings", () => {
    expect(run({ "src/recorded.ts": recorded, "src/clean.ts": "export const clean = 1;\n" })).toEqual([]);
  });

  it("fails a new violation in a clean file", () => {
    const failures = run({ "src/recorded.ts": recorded, "src/clean.ts": regex("c") });
    expect(failures[0]).toStartWith("src/clean.ts: 1 diagnostics its ceiling");
    expect(failures.slice(1).every((line) => line.includes("src/clean.ts:1:") && line.includes("eslint(no-control-regex)"))).toBe(true);
  });

  it("fails one more violation in a recorded file", () => {
    expect(run({ "src/recorded.ts": recorded + regex("c") })[0]).toStartWith("src/recorded.ts: 3 diagnostics its ceiling");
  });

  it("fails a rule outside the category, and one turned on by name, in a recorded file under its ceiling", () => {
    const failures = run({ "src/recorded.ts": `${regex("a")}console.log(a);\nexport function stop(): void {\n  debugger;\n}\n` });
    expect(failures.map((line) => line.split(" ")[1]).sort()).toEqual(["eslint(no-console)", "eslint(no-debugger)"]);
  });

  it("refuses a record whose count is no number, which would allow the file any number of violations", () => {
    const many = recorded + regex("c") + regex("d");
    expect(() => run({ "src/recorded.ts": many }, { "src/recorded.ts": "9" })).toThrow(LintSetupError);
    expect(() => run({ "src/recorded.ts": many }, { "src/recorded.ts": 2, "src/gone/../other.ts": 1 })).toThrow("no path from the repository's root");
  });

  it("passes a fixed violation, and tighten lowers the record to what is left", () => {
    expect(run({ "src/recorded.ts": regex("a") })).toEqual([]);
    const root = checkout({ "src/recorded.ts": regex("a") });
    try {
      const now = countCodes(lintDiagnostics(["src"], root), new Set(["eslint(no-control-regex)"]));
      expect(tightenCounts({ "src/recorded.ts": 2 }, now)).toEqual({ "src/recorded.ts": 1 });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("an oxlint run that did not finish", () => {
  const budgeted = { filename: "src/recorded.ts", code: "eslint(no-control-regex)", message: "m", severity: "error" };
  const whole = JSON.stringify({ diagnostics: [budgeted], number_of_files: 2, number_of_rules: 300 });
  const run = (over: Partial<OxlintRun>): OxlintRun => ({ stdout: whole, stderr: "", exitCode: 1, signalCode: null, ...over });

  it("reads the report of a run that ended with findings or none", () => {
    expect(readReport(run({}))).toEqual([budgeted]);
    expect(readReport(run({ exitCode: 0, stdout: JSON.stringify({ diagnostics: [], number_of_files: 2, number_of_rules: 300 }) }))).toEqual([]);
  });

  it("fails a crash, a signal or an unknown exit code, though the report holds only a diagnostic the ceiling allows", () => {
    expect(() => readReport(run({ exitCode: 101 }))).toThrow(LintSetupError);
    expect(() => readReport(run({ exitCode: null, signalCode: "SIGKILL" }))).toThrow("signal SIGKILL");
    expect(() => readReport(run({ exitCode: 2 }))).toThrow("no end oxlint gives");
  });

  it("fails a report cut short or not whole, and an exit code the report does not bear out", () => {
    expect(() => readReport(run({ stdout: whole.slice(0, -5) }))).toThrow("no whole report");
    expect(() => readReport(run({ stdout: JSON.stringify({ diagnostics: [budgeted] }) }))).toThrow("lacks its diagnostics, file count or rule count");
    expect(() => readReport(run({ stdout: JSON.stringify({ diagnostics: [], number_of_files: 0, number_of_rules: 300 }), exitCode: 0 }))).toThrow("read no file");
    expect(() => readReport(run({ stdout: JSON.stringify({ diagnostics: [{ code: "x" }], number_of_files: 2, number_of_rules: 300 }) }))).toThrow("lacks its file");
    expect(() => readReport(run({ stdout: JSON.stringify({ diagnostics: [], number_of_files: 2, number_of_rules: 300 }) }))).toThrow("exited 1 with nothing found");
    expect(() => readReport(run({ exitCode: 0 }))).toThrow("exited 0 with an error found");
  });

  it("fails a list of rules from a run that failed or printed none", () => {
    const rules = JSON.stringify([{ scope: "eslint", value: "no-control-regex", category: "correctness" }]);
    expect(readRules({ stdout: rules, stderr: "", exitCode: 0, signalCode: null })).toHaveLength(1);
    expect(() => readRules({ stdout: rules, stderr: "", exitCode: 1, signalCode: null })).toThrow(LintSetupError);
    expect(() => readRules({ stdout: "[]", stderr: "", exitCode: 0, signalCode: null })).toThrow(LintSetupError);
  });

  it("makes the lint script exit 2, not 0 or 1, when oxlint cannot run as asked", () => {
    const failed = spawnSync(process.execPath, [join(repo, "scripts", "ratchets", "lint.ts"), "--no-such-oxlint-flag", "scripts/guards"], { cwd: repo, encoding: "utf8" });
    expect(failed.status).toBe(2);
    expect(failed.stderr).toContain("lint: ");
  });
});

describe("a ceiling record", () => {
  const reads = (file: string) => file.startsWith("src/") && file.endsWith(".ts");

  it("reads a plain object of non-negative whole counts by code file", () => {
    expect(readCeilingRecord('{"src/a.ts": 2, "src/b.ts": 0}', "r.json", reads)).toEqual({ "src/a.ts": 2, "src/b.ts": 0 });
  });

  it("refuses a count that is no non-negative safe integer, and a key that is no code file the lint run reads", () => {
    for (const count of ['"2"', "-1", "1.5", "null", "true", "[1]", "1e300"]) expect(() => readCeilingRecord(`{"src/a.ts": ${count}}`, "r.json", reads)).toThrow("is no count");
    for (const file of ["/src/a.ts", "../src/a.ts", "src/./a.ts", "src\\\\a.ts"]) expect(() => readCeilingRecord(JSON.stringify({ [file]: 1 }), "r.json", reads)).toThrow("no path from the repository's root");
    expect(() => readCeilingRecord('{"docs/a.md": 1}', "r.json", reads)).toThrow("no code file the lint run reads");
    for (const text of ["[]", "null", "3", "{"]) expect(() => readCeilingRecord(text, "r.json", reads)).toThrow(LintSetupError);
  });
});

describe("a ceiling record this change introduces", () => {
  const a = { filename: "src/a.ts", code: "eslint(no-control-regex)", message: "m", severity: "error" };
  const held = (counts: Record<string, number>, introduced: boolean) => [{ record: LINT_CORRECTNESS, codes: new Set([a.code]), counts, introduced }];
  const seeds = (counts: Record<string, number>, introduced: boolean) => judge([a, a], held(counts, introduced)).seed.map(({ file, ceiling, count }) => `${file} ${ceiling}/${count}`);

  it("must equal the measure: an entry above its file's count, or for a file with none, fails, and the exact record passes", () => {
    expect(seeds({ "src/a.ts": 2 }, true)).toEqual([]);
    expect(seeds({ "src/a.ts": 3 }, true)).toEqual(["src/a.ts 3/2"]);
    expect(seeds({ "src/a.ts": 2, "src/b.ts": 1 }, true)).toEqual(["src/b.ts 1/0"]);
    expect(seeds({ "src/a.ts": 2, "src/b.ts": 0 }, true)).toEqual(["src/b.ts 0/0"]);
  });

  it("leaves an entry above its count to the tighten job once the base has the record", () => {
    expect(seeds({ "src/a.ts": 3, "src/b.ts": 1 }, false)).toEqual([]);
  });
});

describe("lint against the record at the base", () => {
  const regex = (name: string) => `export const ${name} = /\\x01/;\n`;
  /** Lints a checkout holding one violation in src/a.ts, with `record` and `base` as the record now and at the base. */
  const run = (record: Record<string, number>, base: BaseRecord): string[] => {
    const root = mkdtempSync(join(tmpdir(), "ovis-lint-seed-"));
    const files = {
      "package.json": JSON.stringify({ scripts: { lint: "bun scripts/ratchets/lint.ts src" } }),
      ".oxlintrc.json": JSON.stringify({ plugins: ["typescript"], categories: { correctness: "error" } }),
      [LINT_CORRECTNESS]: JSON.stringify(record),
      "src/a.ts": regex("a"),
      "src/b.ts": "export const b = 1;\n",
    };
    try {
      for (const [file, text] of Object.entries(files)) {
        mkdirSync(dirname(join(root, file)), { recursive: true });
        writeFileSync(join(root, file), text);
      }
      return lint(["src"], root, () => base);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  };

  it("fails an introduced record inflated above the measure, or with an entry for a clean file, and passes the exact one", () => {
    expect(run({ "src/a.ts": 1 }, "introduced")).toEqual([]);
    expect(run({ "src/a.ts": 2 }, "introduced")[0]).toStartWith(`src/a.ts: ${LINT_CORRECTNESS}, which this change introduces, gives it 2 where it has 1.`);
    expect(run({ "src/a.ts": 1, "src/b.ts": 1 }, "introduced")[0]).toStartWith(`src/b.ts: ${LINT_CORRECTNESS}, which this change introduces, gives it 1 where it has 0.`);
  });

  it("leaves an introduced entry for a file main took out since the measure to tighten, and still fails a new violation main added", () => {
    expect(run({ "src/a.ts": 1, "src/gone.ts": 2 }, "introduced")).toEqual([]);
    expect(run({}, "introduced")[0]).toStartWith("src/a.ts: 1 diagnostics its ceiling");
  });

  it("allows an entry above the count once the base has the record, or with no base to compare with, until tighten lowers it", () => {
    expect(run({ "src/a.ts": 2, "src/b.ts": 1 }, { "src/a.ts": 2, "src/b.ts": 1 })).toEqual([]);
    expect(run({ "src/a.ts": 2 }, null)).toEqual([]);
  });
});

describe(LINT_CORRECTNESS, () => {
  it("never rises above the one at the ratchets' base: tighten.ts lowers it, and a new violation is fixed instead", () => {
    const before = baseRecord(LINT_CORRECTNESS);
    const now = readCeilingRecord(readFileSync(join(repo, LINT_CORRECTNESS), "utf8"), LINT_CORRECTNESS);
    if (before === null) throw new Error("no base commit to compare with: set RATCHET_BASE or fetch origin/main");
    if (before === "introduced") return;
    expect(Object.entries(now).filter(([file, count]) => count > (before[file] ?? 0)).map(([file, count]) => `${file}: ${count}, the base has ${before[file] ?? 0}`)).toEqual([]);
  });

  it("reads a real base commit without the record as its introduction, and one with it as its counts", () => {
    // built in a repository of its own: CI's checkout is one commit deep, so no commit of this one is sure to predate the record
    const root = mkdtempSync(join(tmpdir(), "ovis-lint-base-"));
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
      git("init", "-q");
      const before = commit({ "src/a.ts": "export const a = 1;\n" });
      const after = commit({ [LINT_CORRECTNESS]: '{"src/a.ts": 2}' });
      expect(baseRecord(LINT_CORRECTNESS, { RATCHET_BASE: before }, git)).toBe("introduced");
      expect(baseRecord(LINT_CORRECTNESS, { RATCHET_BASE: after }, git)).toEqual({ "src/a.ts": 2 });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("has none with no base, and fails a base it cannot read", () => {
    const answer = (over: Record<string, { status: number; stdout?: string }>): Git => (...args) => ({ stdout: "", stderr: "failed", ...over[args[0]!] ?? { status: 0 } });
    const base = { RATCHET_BASE: "abc" };
    expect(baseRecord(LINT_CORRECTNESS, base, answer({ "ls-tree": { status: 0, stdout: "" } }))).toBe("introduced");
    expect(() => baseRecord(LINT_CORRECTNESS, base, answer({ "cat-file": { status: 128 } }))).toThrow("is not in this checkout");
    expect(() => baseRecord(LINT_CORRECTNESS, base, answer({ "ls-tree": { status: 128 } }))).toThrow("git ls-tree abc failed");
    expect(() => baseRecord(LINT_CORRECTNESS, base, answer({ "ls-tree": { status: 0, stdout: LINT_CORRECTNESS }, show: { status: 128 } }))).toThrow("git show abc");
    expect(() => baseRecord(LINT_CORRECTNESS, base, answer({ "ls-tree": { status: 0, stdout: LINT_CORRECTNESS }, show: { status: 0, stdout: '{"src/a.ts": "many"}' } }))).toThrow("is no count");
    expect(baseRecord(LINT_CORRECTNESS, base, answer({ "ls-tree": { status: 0, stdout: LINT_CORRECTNESS }, show: { status: 0, stdout: '{"src/a.ts": 3}' } }))).toEqual({ "src/a.ts": 3 });
    expect(baseRecord(LINT_CORRECTNESS, {}, answer({ "merge-base": { status: 1 } }))).toBeNull();
  });
});
