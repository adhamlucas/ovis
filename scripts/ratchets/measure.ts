// What the ratchet records in ratchets/ measure, read one way for the conventions test, which holds each value at or
// below its record, and for tighten.ts, which lowers each record to the value measured.
import { existsSync, statSync } from "node:fs";
import { join, posix } from "node:path";
import { scanImports } from "../layer-scan.ts";
import ts from "typescript-api";
import { FOLDERS, HOME, SOURCE_EXTENSIONS, isTestCode, lineOf, read, repo, resolveSource, stripComments, under } from "../source-scan.ts";

const { web, host, shared, hc, scripts } = HOME;

export const LONG_FILES = `${scripts}/ratchets/long-files.json`;
export const VIOLATIONS = `${scripts}/ratchets/layer-violations.json`;
export const AGENT_FOLDERS = `${scripts}/ratchets/agent-folders.json`;
export const CYCLES = `${scripts}/ratchets/import-cycles.json`;
export const SUPPRESSIONS = `${scripts}/ratchets/suppressions.json`;
export const AGENTS = `${host}/agents`;

export type LongFiles = { limit: number; roles: string[]; files: Record<string, number> };

// A declaration never runs on into the next `import`: one that no semicolon ends would otherwise take the import
// after it for its own `from`, and that import's specifier would go unread.
const SPECIFIER = /(?:^|[\s;])(?:import|export)\s(?:(?!\bimport\b)[^;])*?\sfrom\s*["']([^"']+)["']|(?:^|[\s;])import\s*["']([^"']+)["']|\bimport\(\s*["']([^"']+)["']\s*\)/gm;

export const specifiersIn = (code: string): { specifier: string; line: number }[] =>
  [...code.matchAll(SPECIFIER)].map((match) => {
    const specifier = match[1] ?? match[2] ?? match[3]!;
    return { specifier, line: lineOf(code, match.index + match[0].lastIndexOf(specifier)) };
  });

/**
 * The imports of `agents`' folders that reach into another agent's: an agent's folder (`agents/<name>/`) imports its own
 * folder and `agents/common/` only, `agents/common/` imports no agent's folder, and a table that names several agents (a
 * file directly in `agents/`) is for the layers above. Read as the repository resolves them (a `.js` spelling, a
 * folder's index), type-only imports, re-exports and `import()` included; test code is left out.
 */
export function agentFolderImports(sources: readonly string[], source: (file: string) => string, agents: string): { from: string; line: number; to: string }[] {
  const known = new Set(sources);
  /** The folder under `agents` that holds `file`, or null for a file directly in it. */
  const agentOf = (file: string): string | null => {
    const rest = file.slice(agents.length + 1);
    return rest.includes("/") ? rest.slice(0, rest.indexOf("/")) : null;
  };
  return sources.filter((file) => file.startsWith(`${agents}/`) && agentOf(file) !== null && !isTestCode(file)).flatMap((file) =>
    specifiersIn(stripComments(source(file))).flatMap(({ specifier, line }) => {
      if (!specifier.startsWith(".")) return [];
      const to = resolveSource(posix.normalize(posix.join(posix.dirname(file), specifier.replace(/\?.*$/, ""))), known);
      if (to === undefined || !to.startsWith(`${agents}/`)) return [];
      const target = agentOf(to);
      return target === agentOf(file) || target === "common" ? [] : [{ from: file, line, to }];
    }));
}

/**
 * Each file's relative imports among `sources` that load the file they name, read by Bun's parser: `import type`,
 * an import of `type` names only and `import("./x.ts").T` load nothing, a dynamic import() does.
 */
export function valueImports(sources: readonly string[], source: (file: string) => string): Map<string, string[]> {
  const known = new Set(sources);
  const parsers = { ts: new Bun.Transpiler({ loader: "ts" }), tsx: new Bun.Transpiler({ loader: "tsx" }) };
  return new Map(sources.map((file) => [file, parsers[file.endsWith(".tsx") ? "tsx" : "ts"].scanImports(source(file))
    .filter(({ path, kind }) => path.startsWith(".") && kind !== "require-resolve")
    .map(({ path }) => posix.normalize(posix.join(posix.dirname(file), path.replace(/\?.*$/, ""))))
    .map((target) => resolveSource(target, known))
    .filter((target): target is string => target !== undefined)]));
}

/** The groups of two files or more that reach each other through `graph` (its strongly connected components), each sorted. */
export function importCycles(graph: ReadonlyMap<string, readonly string[]>): string[][] {
  const order = new Map<string, number>();
  const low = new Map<string, number>();
  const stack: string[] = [];
  const open = new Set<string>();
  const cycles: string[][] = [];
  const visit = (file: string): void => {
    order.set(file, order.size);
    low.set(file, order.get(file)!);
    stack.push(file);
    open.add(file);
    for (const next of graph.get(file) ?? []) {
      if (!order.has(next)) visit(next);
      if (open.has(next)) low.set(file, Math.min(low.get(file)!, low.get(next)!));
    }
    if (low.get(file) !== order.get(file)) return;
    const cycle = stack.splice(stack.indexOf(file)).sort();
    for (const member of cycle) open.delete(member);
    if (cycle.length > 1) cycles.push(cycle);
  };
  for (const file of graph.keys()) if (!order.has(file)) visit(file);
  return cycles;
}

/** How many entries of `list` each file makes. */
export const countByFile = (list: readonly { from: string }[]): Record<string, number> => {
  const byFile: Record<string, number> = {};
  for (const { from } of list) byFile[from] = (byFile[from] ?? 0) + 1;
  return byFile;
};

/** Each source file's lines, test code left out, in the folders of `roles`. */
export const fileLengths = (roles: readonly string[]): Map<string, number> =>
  new Map(under(roles.map((role) => HOME[role as keyof typeof HOME]), "**/*.{ts,tsx}").filter((file) => !isTestCode(file)).map((file) => {
    const text = read(file);
    return [file, text.split("\n").length - (text.endsWith("\n") ? 1 : 0)];
  }));

/** The server's imports of a higher layer. */
export const layerEdges = () => scanImports().wrongWay;

/** The imports of one agent's folder into another's. */
export const agentFolderCrossings = () =>
  agentFolderImports(under([host], `**/*.{${SOURCE_EXTENSIONS.map((ext) => ext.slice(1)).join(",")}}`), read, AGENTS);

/** The graph of value imports among the folders the cycle check reads. */
export const cycleGraph = () => valueImports(under([host, web, shared, hc], "**/*.{ts,tsx}").filter((file) => !isTestCode(file)), read);

const MENTIONS = /oxlint-disable|eslint-disable|@ts-ignore|@ts-expect-error|@ts-nocheck|biome-ignore/i;
const DIRECTIVE = /^(oxlint-disable(?:-next-line|-line)?|eslint-disable(?:-next-line|-line)?|@ts-ignore|@ts-expect-error|@ts-nocheck|biome-ignore(?:-all|-start)?)(?![\w-])/i;

/**
 * The comments in `code` that turn a lint or type check off: `oxlint-disable`, `eslint-disable` (each with its
 * `-next-line` and `-line` forms), `@ts-ignore`, `@ts-expect-error`, `@ts-nocheck` and `biome-ignore`, at the start of
 * a `//` comment or of a line of a block comment (after its `*`). Each comment counts once. Only real comments are read:
 * the file is parsed and every comment beside its tokens taken, so a directive inside a string, a template, a regular
 * expression or the text of another comment is no suppression.
 */
export function suppressions(code: string, file: string): { line: number; kind: string }[] {
  // most files name no directive at all: only those that do are parsed
  if (!MENTIONS.test(code)) return [];
  // the kind follows the extension (.js, .jsx, .ts, .tsx and their m/c forms), as the compiler reads them
  const source = ts.createSourceFile(file, code, ts.ScriptTarget.Latest, false);
  // JSX text is no trivia, though a raw scan from an element's end reads "//" in it as a comment
  const jsxText: [number, number][] = [];
  const seen = new Map<number, { line: number; kind: string }>();
  const take = (ranges: readonly ts.CommentRange[] | undefined): void => {
    for (const range of ranges ?? []) {
      if (seen.has(range.pos)) continue;
      if (jsxText.some(([from, to]) => range.pos < to && range.end > from)) continue;
      const text = code.slice(range.pos, range.end);
      // a line comment's third slash is allowed, as the compiler allows it for its directives
      const lines = range.kind === ts.SyntaxKind.SingleLineCommentTrivia ? [text.slice(2).replace(/^\//, "")] : text.slice(2, -2).split("\n").map((line) => line.replace(/^\s*\*?/, ""));
      const kind = lines.map((line) => DIRECTIVE.exec(line.trimStart())?.[1]).find((found) => found !== undefined);
      if (kind) seen.set(range.pos, { line: lineOf(code, range.pos), kind: kind.toLowerCase() });
    }
  };
  const collect = (node: ts.Node): void => {
    if (node.kind === ts.SyntaxKind.JsxText) jsxText.push([node.pos, node.end]);
    node.forEachChild(collect);
  };
  collect(source);
  const visit = (node: ts.Node): void => {
    take(ts.getLeadingCommentRanges(code, node.pos));
    take(ts.getTrailingCommentRanges(code, node.end));
    for (const child of node.getChildren(source)) visit(child);
  };
  visit(source);
  return [...seen.values()].sort((a, b) => a.line - b.line);
}

/**
 * The files the suppression count reads: every code file oxlint reads (the folders the lint script names) and every
 * role's folder from ratchets/roots.json (the typechecked relay, which lint skips), less the ignore patterns of
 * .oxlintrc.json, test code included. The lint script must stay `oxlint <flags> <folders>`: a word that is no folder
 * stops the count rather than widening or narrowing it unseen.
 */
export function suppressionFiles(): string[] {
  const lint = (JSON.parse(read("package.json")) as { scripts: Record<string, string> }).scripts["lint"]!;
  const [command, ...words] = lint.trim().split(/\s+/);
  if (command !== "oxlint") throw new Error(`the lint script is not \`oxlint <flags> <folders>\`: ${lint}`);
  const lintFolders = words.filter((word) => !word.startsWith("-"));
  for (const folder of lintFolders)
    if (!existsSync(join(repo, folder)) || !statSync(join(repo, folder)).isDirectory()) throw new Error(`the lint script names ${folder}, which is no folder: give suppressionFiles its roots another way`);
  const ignored = ((JSON.parse(read(".oxlintrc.json")) as { ignorePatterns?: string[] }).ignorePatterns ?? []).map((pattern) => new Bun.Glob(pattern));
  const extensions = SOURCE_EXTENSIONS.map((ext) => ext.slice(1)).join(",");
  const code = (folder: string) => [...new Bun.Glob(`${folder}/**/*.{${extensions}}`).scanSync({ cwd: repo })];
  const all = new Set([...lintFolders, ...FOLDERS].flatMap(code));
  return [...all].filter((file) => !file.split("/").includes("node_modules") && !ignored.some((glob) => glob.match(file))).sort();
}

/** Each code file's suppression comments, a file with none left out. */
export function suppressionCounts(): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const file of suppressionFiles()) {
    const found = suppressions(read(file), file).length;
    if (found > 0) counts[file] = found;
  }
  return counts;
}
