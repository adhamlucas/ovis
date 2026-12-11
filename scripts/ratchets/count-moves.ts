// How a count ratchet tells a move of what it counts from a new item: the files moved since the ratchets' base, the
// counted items each changed file had there and has now (each by its move key), and which items a file took in from
// another file that gave them up in the same change. The conventions ratchets (suppressions, fixed sleeps and waits)
// and the lint ceilings (lint.ts) judge moves with these same functions.
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, statSync } from "node:fs";
import { join, posix } from "node:path";
import { repo, resolveSource } from "../source-scan.ts";

export const gitIn = (cwd: string, ...args: string[]) => spawnSync("git", args, { cwd, encoding: "utf8" });

/** A git listing a move is told from that git could not give: what moved cannot be known, so nothing is judged from it. */
export class GitError extends Error {}

/** The NUL-separated fields git prints for `args` in `cwd`, raw paths unquoted; a GitError with git's stderr when it fails. */
function fields(cwd: string, ...args: string[]): string[] {
  const run = gitIn(cwd, ...args);
  if (run.status !== 0) throw new GitError(`git ${args.join(" ")} failed (exit ${run.status}): ${run.stderr.trim()}`);
  return run.stdout.split("\0").filter(Boolean);
}

/**
 * The text of the file at `path`, or null when there is no file there now: gone, or a folder in its place (a file that
 * became one, or a folder on its path that is a file now). Any other failure to read throws.
 */
export function fileText(path: string): string | null {
  try {
    return statSync(path).isFile() ? readFileSync(path, "utf8") : null;
  } catch (error) {
    if (error instanceof Error && "code" in error && (error.code === "ENOENT" || error.code === "ENOTDIR")) return null;
    throw error;
  }
}

/**
 * Whether the code file at `from` in the checkout at `cwd` loads `to` when it runs: a stub left at a moved file's old path.
 * Read by Bun's scanner, as the cycle rule reads imports: it lists only what loads, so a type import of any shape is left out.
 */
const loads = (cwd: string, from: string, to: string): boolean =>
  /\.[cm]?[jt]sx?$/.test(from) && existsSync(join(cwd, from))
  && new Bun.Transpiler({ loader: /x$/.test(from) ? "tsx" : "ts" }).scanImports(readFileSync(join(cwd, from), "utf8"))
    .some(({ path, kind }) => path.startsWith(".") && kind !== "require-resolve"
      && resolveSource(posix.normalize(posix.join(posix.dirname(from), path.replace(/\?.*$/, ""))), new Set([to])) === to);

/**
 * Each file moved since `base`, by its path now, to its path at `base`. A move is a rename, or one that leaves at the old
 * path a stub loading the new file, for what still runs the old path (an installed release): git sees that as a changed
 * file and a copy of it.
 */
export function renamesSince(base: string, cwd: string = repo): Map<string, string> {
  const changes = (...args: string[]): string[][] => {
    const listed = fields(cwd, "diff", "--name-status", "-z", ...args);
    const rows: string[][] = [];
    // a rename or a copy names two paths after its status, any other change one
    for (let at = 0; at < listed.length;) {
      const width = /^[RC]/.test(listed[at]!) ? 3 : 2;
      rows.push(listed.slice(at, at + width));
      at += width;
    }
    return rows;
  };
  const now = changes("-M", base);
  const moves = new Map(now.filter(([status]) => status!.startsWith("R")).map(([, from, to]) => [to!, from!]));
  const paths = (status: string): string[] => now.filter(([kind]) => kind === status).map(([, path]) => path!);
  const [added, changed] = [paths("A"), paths("M")];
  // a copy from a changed file to an added one: naming only those keeps the search small, so it runs with no rename limit
  if (added.length > 0 && changed.length > 0) {
    for (const [, from, to] of changes("-C", "-l0", "--diff-filter=C", base, "--", ...added, ...changed)) if (loads(cwd, from!, to!)) moves.set(to!, from!);
  }
  return moves;
}

/** The text of `file` at the commit `base`, null when it has none. */
export const atBase = (base: string, file: string, cwd: string = repo): string | null => {
  const shown = gitIn(cwd, "show", `${base}:${file}`);
  return shown.status === 0 ? shown.stdout : null;
};

/**
 * The paths that changed from `base` to the checkout at `cwd`, one not yet committed included, by their path now or,
 * when gone, at the base; with the files `renames` (renamesSince) names by their path now.
 */
export function changedSince(base: string, cwd: string, renames: ReadonlyMap<string, string>): Set<string> {
  return new Set([...fields(cwd, "diff", "-z", "--name-only", "--no-renames", base), ...fields(cwd, "ls-files", "-z", "--others", "--exclude-standard"), ...renames.keys()]);
}

/**
 * The changed files' counted items, each by its move key: each file's at the base and now, with the base path it comes
 * from (its own, or the one it was renamed or copied from), and each base path's at the base, for every base path the
 * count read at the base (only those may give items).
 */
export type CountChanges = {
  files: ReadonlyMap<string, { before: readonly string[]; after: readonly string[]; source: string }>;
  sources: ReadonlyMap<string, readonly string[]>;
};

/** `from` less one of its lines for each line of `less`: a difference of multisets. */
export const without = (from: readonly string[], less: readonly string[]): string[] => {
  const left = [...from];
  for (const line of less) {
    const at = left.indexOf(line);
    if (at >= 0) left.splice(at, 1);
  }
  return left;
};

/** How many times each line of `lines` comes. */
export const tally = (lines: readonly string[]): Map<string, number> => {
  const counts = new Map<string, number>();
  for (const line of lines) counts.set(line, (counts.get(line) ?? 0) + 1);
  return counts;
};

/** The most flow from `source` to `sink` through `edges` (from, to, capacity) among `size` nodes: Edmonds-Karp, each augmenting path found breadth first. */
export function maxFlow(size: number, edges: readonly (readonly [number, number, number])[], source: number, sink: number): number {
  const left = Array.from({ length: size }, () => new Array<number>(size).fill(0));
  for (const [from, to, capacity] of edges) left[from]![to]! += capacity;
  let flow = 0;
  for (;;) {
    const via = new Array<number>(size).fill(-1);
    via[source] = source;
    const queue = [source];
    while (queue.length > 0 && via[sink] === -1) {
      const at = queue.shift()!;
      for (let next = 0; next < size; next += 1) if (via[next] === -1 && left[at]![next]! > 0) {
        via[next] = at;
        queue.push(next);
      }
    }
    if (via[sink] === -1) return flow;
    let push = Infinity;
    for (let at = sink; at !== source; at = via[at]!) push = Math.min(push, left[via[at]!]![at]!);
    for (let at = sink; at !== source; at = via[at]!) {
      left[via[at]!]![at]! -= push;
      left[at]![via[at]!]! += push;
    }
    flow += push;
  }
}

/**
 * The files of `into` a move covers, each with the counted lines it took in. Every line such a file gained since the
 * base is, by its key, one that a base path of `changes` lost, each lost line given once. A base path is one donor
 * however many files now come from it (renamed, or copied out of it beside a stub): it loses what none of them still
 * has, and gives only when the count read it at the base and the base's record (`baseRecord`) had an entry for it, at
 * most as many lines as both its count over all of those files and their entries in `record` fell. Lines go to donors
 * by a maximum flow, so no order of reading rejects a valid move. A file with a line no donor can give takes nothing;
 * files drawing on a common donor are judged together, and when their lines cannot all be given, none of them takes anything.
 * With `partial`, a gained line whose key no donor lost at all is left out of what a file must cover, as a new item
 * the file's ceiling still holds, so a move beside one new item is credited the move and fails by the one.
 */
export function movesInto(into: readonly string[], changes: CountChanges, record: Readonly<Record<string, number>>, baseRecord: Readonly<Record<string, number>>, { partial = false }: { partial?: boolean } = {}): Map<string, number> {
  const { files, sources } = changes;
  const comeFrom = new Map<string, string[]>();
  for (const [file, { source }] of files) comeFrom.set(source, [...comeFrom.get(source) ?? [], file]);
  const lost = new Map<string, string[]>();
  const room = new Map<string, number>();
  for (const [source, before] of sources) {
    const entry = baseRecord[source] ?? 0;
    if (entry === 0) continue;
    const paths = new Set([source, ...comeFrom.get(source) ?? []]);
    const after = [...paths].flatMap((file) => files.get(file)?.after ?? []);
    const entryNow = [...paths].reduce((sum, file) => sum + (record[file] ?? 0), 0);
    const capacity = Math.min(before.length - after.length, entry - entryNow);
    if (capacity > 0) {
      lost.set(source, without(before, after));
      room.set(source, capacity);
    }
  }
  const sourceOf = (file: string): string => files.get(file)?.source ?? file;
  /** The lines of `lines` some donor other than `file`'s own base path lost, each kept as often as those donors lost it. */
  const givable = (file: string, lines: readonly string[]): string[] => {
    const lostElsewhere = tally([...lost].filter(([donor]) => donor !== sourceOf(file)).flatMap(([, gone]) => gone));
    return lines.filter((key) => {
      const left = lostElsewhere.get(key) ?? 0;
      lostElsewhere.set(key, left - 1);
      return left > 0;
    });
  };
  const gained = new Map(into.flatMap((file): [string, string[]][] => {
    const change = files.get(file);
    const all = change === undefined ? [] : without(change.after, change.before);
    const lines = partial ? givable(file, all) : all;
    return lines.length > 0 ? [[file, lines]] : [];
  }));
  const donorsOf = (file: string): string[] => [...lost].filter(([donor, lines]) => donor !== sourceOf(file) && gained.get(file)!.some((key) => lines.includes(key))).map(([donor]) => donor);
  const covers = (files: readonly string[]): boolean => {
    const ids = new Map<string, number>();
    const id = (...name: string[]): number => {
      const key = JSON.stringify(name);
      if (!ids.has(key)) ids.set(key, ids.size);
      return ids.get(key)!;
    };
    const [source, sink] = [id("source"), id("sink")];
    const edges: [number, number, number][] = [];
    let demand = 0;
    for (const file of files) for (const [key, count] of tally(gained.get(file)!)) {
      demand += count;
      edges.push([source, id("wants", file, key), count]);
      for (const [donor, lines] of lost) if (donor !== sourceOf(file) && lines.includes(key)) edges.push([id("wants", file, key), id("gives", donor, key), count]);
    }
    for (const [donor, lines] of lost) {
      for (const [key, count] of tally(lines)) edges.push([id("gives", donor, key), id("donor", donor), count]);
      edges.push([id("donor", donor), sink, room.get(donor)!]);
    }
    return maxFlow(ids.size, edges, source, sink) === demand;
  };
  let groups: { files: string[]; donors: Set<string> }[] = [];
  for (const file of [...gained.keys()].filter((one) => covers([one]))) {
    const donors = donorsOf(file);
    const joined = groups.filter((group) => donors.some((donor) => group.donors.has(donor)));
    groups = [...groups.filter((group) => !joined.includes(group)), { files: [file, ...joined.flatMap((group) => group.files)], donors: new Set([...donors, ...joined.flatMap((group) => [...group.donors])]) }];
  }
  const moved = new Map<string, number>();
  for (const { files } of groups) if (covers(files)) for (const file of files) moved.set(file, gained.get(file)!.length);
  return moved;
}

/** The files of those given that a move since the ratchets' base covers, each with how much it took in. */
export type MovedInto = (files: readonly string[]) => ReadonlyMap<string, number>;

/**
 * The entries of `record` above the base's `before` (a renamed file's under its old path) by more than `movedInto`
 * says moved into them, and a total above the base's. Entries that take one base entry (a file and a copy of it git
 * finds beside a stub or a runtime import, under the path it came from) share it: together they may rise above it only
 * by what moved into them.
 */
export function raisedAbove(record: Readonly<Record<string, number>>, before: Readonly<Record<string, number>>, renames: ReadonlyMap<string, string>, movedInto?: MovedInto): string[] {
  const was = (file: string): number => before[file] ?? before[renames.get(file) ?? ""] ?? 0;
  const total = (counts: Readonly<Record<string, number>>) => Object.values(counts).reduce((sum, count) => sum + count, 0);
  const takers = new Map<string, string[]>();
  for (const file of Object.keys(record)) {
    const from = renames.get(file) ?? file;
    if (from in before) takers.set(from, [...takers.get(from) ?? [], file]);
  }
  const shared = [...takers].filter(([, files]) => files.length > 1).map(([from, files]) => ({ from, files, count: files.reduce((sum, file) => sum + record[file]!, 0) }))
    .filter(({ from, count }) => count > before[from]!);
  const sharing = new Set([...takers].filter(([, files]) => files.length > 1).flatMap(([, files]) => files));
  const raised = Object.entries(record).filter(([file, count]) => !sharing.has(file) && count > was(file));
  const asked = [...raised.map(([file]) => file), ...shared.flatMap(({ files }) => files)];
  const moved = asked.length > 0 && movedInto ? movedInto(asked) : new Map<string, number>();
  return [
    ...raised.filter(([file, count]) => count - was(file) > (moved.get(file) ?? 0)).map(([file, count]) => `${file}: ${count}, the base has ${was(file)}`),
    ...shared.filter(({ from, files, count }) => count - before[from]! > files.reduce((sum, file) => sum + (moved.get(file) ?? 0), 0))
      .map(({ from, files, count }) => `${files.join(" and ")}: ${count} together, the base has ${before[from]} for ${from}`),
    ...total(record) > total(before) ? [`total: ${total(record)}, the base has ${total(before)}`] : [],
  ];
}
