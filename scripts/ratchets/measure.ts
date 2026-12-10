// What the ratchet records in ratchets/ measure, read one way for the conventions test, which holds each value at or
// below its record, and for tighten.ts, which lowers each record to the value measured.
import { posix } from "node:path";
import { scanImports } from "../layer-scan.ts";
import { HOME, SOURCE_EXTENSIONS, isTestCode, lineOf, read, resolveSource, stripComments, under } from "../source-scan.ts";

const { web, host, shared, hc, scripts } = HOME;

export const LONG_FILES = `${scripts}/ratchets/long-files.json`;
export const VIOLATIONS = `${scripts}/ratchets/layer-violations.json`;
export const AGENT_FOLDERS = `${scripts}/ratchets/agent-folders.json`;
export const CYCLES = `${scripts}/ratchets/import-cycles.json`;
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
