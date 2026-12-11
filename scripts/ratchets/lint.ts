// The lint script: oxlint on the folders package.json names, with each file's diagnostics of a ceiling category (an
// oxlint category .oxlintrc.json turned on with old violations left) held to its count in that category's record. A
// file above its ceiling, a file the record leaves out with any, and every diagnostic of another rule fail the run.
// The records are ceilings: tighten.ts lowers them, nothing raises them.
//
//   bun scripts/ratchets/lint.ts <oxlint flags> <folders>   what package.json's lint script runs
//   bun scripts/ratchets/lint.ts --measure <category>       prints each file's count in that category, as a record is written
import { existsSync, readFileSync } from "node:fs";
import { join, posix } from "node:path";
import { repo } from "../source-scan.ts";
import { LINT_CORRECTNESS, codeIn, lintArguments, lintFolderList } from "./measure.ts";

export type Diagnostic = { code: string; filename: string; message: string; severity: string; labels?: { span: { line: number; column: number } }[] };
export type Rule = { scope: string; value: string; category: string };
export type Ceiling = { record: string; category: string };

/** The categories held by a record, each with the record that holds it. */
export const CEILINGS: readonly Ceiling[] = [{ record: LINT_CORRECTNESS, category: "correctness" }];

/** A rule as oxlint names it in a diagnostic's code: `eslint(no-unused-vars)`, `typescript(unbound-method)`. */
const codeOf = (scope: string, value: string): string => `${scope}(${value})`;

/** A rule as .oxlintrc.json names it (`typescript/no-floating-promises`, or a bare eslint rule) in a diagnostic's code. */
const configuredCode = (name: string): string => name.includes("/") ? codeOf(name.slice(0, name.indexOf("/")), name.slice(name.indexOf("/") + 1)) : codeOf("eslint", name);

/**
 * The diagnostic codes of the rules in `category`, less those .oxlintrc.json's `rules` names one by one: a rule turned
 * on by name has no old violations, and stays at none like the rest of lint.
 */
export function ceilingCodes(rules: readonly Rule[], category: string, configured: Iterable<string>): Set<string> {
  const named = new Set([...configured].map(configuredCode));
  return new Set(rules.filter((rule) => rule.category === category).map((rule) => codeOf(rule.scope, rule.value)).filter((code) => !named.has(code)));
}

/** How many of `diagnostics` each file makes among `codes`, a file that makes none left out. */
export function countCodes(diagnostics: readonly Diagnostic[], codes: ReadonlySet<string>): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const { filename, code } of diagnostics) if (codes.has(code)) counts[filename] = (counts[filename] ?? 0) + 1;
  return counts;
}

export type Over = { file: string; count: number; ceiling: number; record: string; diagnostics: Diagnostic[] };

/**
 * What fails: the diagnostics no ceiling holds, and each file whose diagnostics of a held category outnumber its entry
 * in that category's record (no entry is a ceiling of none).
 */
export type Seed = { file: string; count: number; ceiling: number; record: string };
export type Held = { record: string; codes: ReadonlySet<string>; counts: Readonly<Record<string, number>>; introduced?: boolean; exists?: (file: string) => boolean };

/**
 * What fails: the diagnostics no ceiling holds, each file whose diagnostics of a held category outnumber its entry in
 * that category's record (no entry is a ceiling of none), and, for a record this change introduces (`introduced`: the
 * base has none), each entry not equal to its file's count, or given to a file with none: the first record is the
 * measure itself, so no ceiling starts with room for a new violation. An entry for a file the tree no longer has
 * (`exists`), which main took out since the record was measured, holds no violation and is left to tighten. Later, an
 * entry above its file's count is the tighten job's to lower.
 */
export function judge(diagnostics: readonly Diagnostic[], ceilings: readonly Held[]): { others: Diagnostic[]; over: Over[]; seed: Seed[] } {
  const others = diagnostics.filter(({ code }) => !ceilings.some(({ codes }) => codes.has(code)));
  const over = ceilings.flatMap(({ record, codes, counts }) => Object.entries(countCodes(diagnostics, codes))
    .filter(([file, count]) => count > (counts[file] ?? 0))
    .map(([file, count]) => ({ file, count, ceiling: counts[file] ?? 0, record, diagnostics: diagnostics.filter((found) => found.filename === file && codes.has(found.code)) })));
  const seed = ceilings.filter(({ introduced }) => introduced).flatMap(({ record, codes, counts, exists }) => {
    const found = countCodes(diagnostics, codes);
    return Object.entries(counts).filter(([file, ceiling]) => (exists?.(file) ?? true) && (ceiling > (found[file] ?? 0) || !found[file]))
      .map(([file, ceiling]) => ({ file, count: found[file] ?? 0, ceiling, record }));
  });
  return { others, over, seed };
}

/**
 * A lint run that cannot be judged: oxlint did not finish as it does when it lints (a crash, a signal, an exit code it
 * does not give for findings, a report cut short), or a ceiling record is not a record. The lint script exits 2 on
 * one, and no measure is taken from it, so tighten.ts never lowers a record from an incomplete run.
 */
export class LintSetupError extends Error {}

export type OxlintRun = { stdout: string; stderr: string; exitCode: number | null; signalCode: string | null };

/** The oxlint the checkout at `root` installs: lint runs from the repository's own node_modules. */
function oxlint(args: readonly string[], cwd: string): OxlintRun {
  const bin = Bun.which("oxlint", { PATH: join(repo, "node_modules", ".bin") });
  if (bin === null) throw new LintSetupError("no oxlint in node_modules/.bin: run bun install");
  const run = Bun.spawnSync([bin, ...args], { cwd, stdout: "pipe", stderr: "pipe" });
  return { stdout: run.stdout.toString(), stderr: run.stderr.toString(), exitCode: run.exitCode, signalCode: run.signalCode ? String(run.signalCode) : null };
}

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const ended = (run: OxlintRun): string => run.signalCode ? `signal ${run.signalCode}` : `exit ${run.exitCode}`;

/** Every rule oxlint knows, with its category, from a `--rules --format json` run that exited 0 with a list of rules. */
export function readRules(run: OxlintRun): Rule[] {
  if (run.signalCode || run.exitCode !== 0) throw new LintSetupError(`oxlint --rules failed (${ended(run)}):\n${run.stderr}`);
  let rules: unknown;
  try {
    rules = JSON.parse(run.stdout);
  } catch {
    throw new LintSetupError(`oxlint --rules printed no list of rules:\n${run.stdout.slice(0, 2000)}`);
  }
  if (!Array.isArray(rules) || rules.length === 0 || !rules.every((rule) => isObject(rule) && ["scope", "value", "category"].every((key) => typeof rule[key] === "string")))
    throw new LintSetupError("oxlint --rules gave no list of rules, each with its scope, name and category");
  return rules as Rule[];
}

export const oxlintRules = (): Rule[] => readRules(oxlint(["--rules", "--format", "json"], repo));

/**
 * The diagnostics of a finished `--format json` run. oxlint exits 0 with no error and 1 with findings; any other end
 * (a signal, another code, 1 with nothing found, 0 with an error found) and a report that is not whole (no file read,
 * a diagnostic without its file, rule or message) throw, though the report holds diagnostics a ceiling allows.
 */
export function readReport(run: OxlintRun): Diagnostic[] {
  const fail = (why: string): never => { throw new LintSetupError(`oxlint did not finish its run (${ended(run)}): ${why}\n${run.stderr}`); };
  if (run.signalCode || (run.exitCode !== 0 && run.exitCode !== 1)) fail("that is no end oxlint gives for a lint run");
  let report: unknown;
  try {
    report = JSON.parse(run.stdout);
  } catch {
    fail(`it printed no whole report:\n${run.stdout.slice(0, 2000)}`);
  }
  if (!isObject(report) || !Array.isArray(report["diagnostics"]) || typeof report["number_of_files"] !== "number" || typeof report["number_of_rules"] !== "number") fail("the report lacks its diagnostics, file count or rule count");
  const { diagnostics, number_of_files: files } = report as { diagnostics: unknown[]; number_of_files: number };
  if (files <= 0) fail("it read no file");
  if (!diagnostics.every((found) => isObject(found) && ["filename", "code", "message", "severity"].every((key) => typeof found[key] === "string"))) fail("a diagnostic lacks its file, rule, message or severity");
  const found = diagnostics as Diagnostic[];
  if (run.exitCode === 1 && found.length === 0) fail("it exited 1 with nothing found");
  if (run.exitCode === 0 && found.some(({ severity }) => severity === "error")) fail("it exited 0 with an error found");
  return found;
}

/** oxlint's diagnostics for `args` in the checkout at `root`, from a run that finished (readReport). */
export const lintDiagnostics = (args: readonly string[], root: string = repo): Diagnostic[] => readReport(oxlint([...args, "--format", "json"], root));

/**
 * A ceiling record's counts from its text: one JSON object whose every value is a non-negative safe integer and whose
 * every key is a code file the lint run reads (`reads`, given), named from the repository's root with forward slashes.
 * Anything else throws: a count that is no number would compare as neither above nor below, and allow without limit.
 */
export function readCeilingRecord(text: string, path: string, reads?: (file: string) => boolean): Record<string, number> {
  let record: unknown;
  try {
    record = JSON.parse(text);
  } catch {
    throw new LintSetupError(`${path} is not JSON`);
  }
  if (!isObject(record)) throw new LintSetupError(`${path} is not one object of file paths and counts`);
  const wrong = Object.entries(record).flatMap(([file, count]) => [
    ...Number.isSafeInteger(count) && (count as number) >= 0 ? [] : [`${file}: ${JSON.stringify(count)} is no count (a whole number, 0 or more)`],
    ...file !== posix.normalize(file) || file.startsWith("/") || file.startsWith("../") || file.includes("\\") || file === "." ? [`${file}: no path from the repository's root`]
      : reads && !reads(file) ? [`${file}: no code file the lint run reads`] : [],
  ]);
  if (wrong.length) throw new LintSetupError(`${path} holds entries that are no ceilings:\n${wrong.join("\n")}`);
  return record as Record<string, number>;
}

const text = (root: string, file: string): string => {
  try {
    return readFileSync(join(root, file), "utf8");
  } catch (error) {
    throw new LintSetupError(`cannot read ${file}: ${(error as Error).message}`);
  }
};

const configuredRules = (root: string): string[] =>
  Object.keys((JSON.parse(text(root, ".oxlintrc.json")) as { rules?: Record<string, unknown> }).rules ?? {});

/**
 * Whether a path from the repository's root is a code file the lint run reads, from package.json's and .oxlintrc.json's
 * text: in a folder the lint script names, matching none of the ignore patterns. Every reader of a ceiling record
 * (lint, tighten) holds its keys to it.
 */
export const lintReads = (manifest: string, oxlintrc: string): ((file: string) => boolean) => codeIn(lintFolderList(manifest), oxlintrc);

export type Git = (...args: string[]) => { status: number | null; stdout: string; stderr: string };

/** git in the checkout at `root`. */
export const gitAt = (root: string): Git => (...args) => {
  const run = Bun.spawnSync(["git", ...args], { cwd: root, stdout: "pipe", stderr: "pipe" });
  return { status: run.exitCode, stdout: run.stdout.toString(), stderr: run.stderr.toString() };
};

/** A ceiling record at the ratchets' base: its counts, "introduced" when the base's tree has none, null when there is no base. */
export type BaseRecord = Record<string, number> | "introduced" | null;

/**
 * The ceiling record at `path` as the ratchets' base holds it: RATCHET_BASE, or where HEAD left origin/main. With no
 * base to compare with (neither is there) it is null. A named base that is not in the checkout, or a tree or record
 * git cannot read, throws: only a successful listing that names no record is an introduction.
 */
export function baseRecord(path: string, env: Record<string, string | undefined> = process.env, git: Git = gitAt(repo)): BaseRecord {
  const named = env["RATCHET_BASE"];
  let at: string;
  if (named) {
    if (git("cat-file", "-e", `${named}^{commit}`).status !== 0) throw new LintSetupError(`RATCHET_BASE ${named} is not in this checkout: fetch it first`);
    at = named;
  } else {
    const found = git("merge-base", "HEAD", "origin/main");
    if (found.status !== 0) return null;
    at = found.stdout.trim();
  }
  const listed = git("ls-tree", "--name-only", at, "--", path);
  if (listed.status !== 0) throw new LintSetupError(`git ls-tree ${at} failed: ${listed.stderr}`);
  if (listed.stdout.trim() === "") return "introduced";
  const shown = git("show", `${at}:${path}`);
  if (shown.status !== 0) throw new LintSetupError(`git show ${at}:${path} failed: ${shown.stderr}`);
  return readCeilingRecord(shown.stdout, `${path} at ${at}`);
}

/**
 * The ceilings of the checkout at `root`, each with the codes it holds, its record's counts (read by readCeilingRecord)
 * and whether this change introduces the record, which `base` tells.
 */
export function ceilingsAt(root: string, rules: readonly Rule[] = oxlintRules(), base: (record: string) => BaseRecord = (record) => baseRecord(record, process.env, gitAt(root))): Held[] {
  const configured = configuredRules(root);
  const reads = lintReads(text(root, "package.json"), text(root, ".oxlintrc.json"));
  return CEILINGS.map(({ record, category }) => ({ record, codes: ceilingCodes(rules, category, configured), counts: readCeilingRecord(text(root, record), record, reads), introduced: base(record) === "introduced", exists: (file) => existsSync(join(root, file)) }));
}

/** The failure report of a lint run, one line per diagnostic; empty when the run passes. */
export function report({ others, over, seed }: ReturnType<typeof judge>): string[] {
  const line = (found: Diagnostic): string => {
    const at = found.labels?.[0]?.span;
    return `${found.filename}${at ? `:${at.line}:${at.column}` : ""} ${found.code} ${found.message}`;
  };
  return [
    ...others.map(line),
    ...over.flatMap(({ file, count, ceiling, record, diagnostics }) => [
      `${file}: ${count} diagnostics its ceiling in ${record} holds, ceiling ${ceiling}. Fix the one this change added (the file's list follows); never raise ${record}.`,
      ...diagnostics.map((found) => `  ${line(found)}`),
    ]),
    ...seed.map(({ file, count, ceiling, record }) => `${file}: ${record}, which this change introduces, gives it ${ceiling} where it has ${count}. A new record is the measure itself: write it with \`bun scripts/ratchets/lint.ts --measure <category>\` after typecheck.`),
  ];
}

/** Lints the checkout at `root` with `args` and gives what fails; `base` tells each record at the ratchets' base. */
export function lint(args: readonly string[], root: string = repo, base?: (record: string) => BaseRecord): string[] {
  return report(judge(lintDiagnostics(args, root), ceilingsAt(root, oxlintRules(), base)));
}

/**
 * Each file's count in `category` as the lint script reads the checkout at `root`, after typecheck: the type-aware rules
 * read the vendor declarations it builds, and give other counts without them.
 */
export function lintCounts(category: string, root: string = repo): Record<string, number> {
  const typecheck = Bun.spawnSync([process.execPath, join(root, "scripts", "typecheck.ts")], { cwd: root, stdout: "pipe", stderr: "pipe" });
  if (typecheck.exitCode !== 0) throw new LintSetupError(`typecheck failed, so lint cannot be measured:\n${typecheck.stdout.toString()}${typecheck.stderr.toString()}`);
  const counts = countCodes(lintDiagnostics(lintArguments(readFileSync(join(root, "package.json"), "utf8")), root), ceilingCodes(oxlintRules(), category, configuredRules(root)));
  return Object.fromEntries(Object.entries(counts).sort(([a], [b]) => a.localeCompare(b)));
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  /** What `run` gives, or exit 2 when the run cannot be judged. */
  const judged = <T>(run: () => T): T => {
    try {
      return run();
    } catch (error) {
      if (!(error instanceof LintSetupError)) throw error;
      console.error(`lint: ${error.message}`);
      process.exit(2);
    }
  };
  if (args[0] === "--measure") {
    if (!CEILINGS.some(({ category }) => category === args[1])) throw new Error(`--measure takes a held category: ${CEILINGS.map(({ category }) => category).join(", ")}`);
    console.log(JSON.stringify(judged(() => lintCounts(args[1]!)), null, 2));
  } else {
    const failures = judged(() => lint(args));
    for (const failure of failures) console.error(failure);
    console.log(failures.length ? `lint: ${failures.length} lines of failures` : "lint: clean (each file at or under its ceiling)");
    process.exit(failures.length ? 1 : 0);
  }
}
