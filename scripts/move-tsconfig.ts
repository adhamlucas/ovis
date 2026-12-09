import { posix } from "node:path";
import type { MoveTree } from "./move-map.ts";

/** Unlike source scans, tsconfig globs are relative to the project and do not take brace alternatives. */
export function moveTsconfig(file: string, text: string, { at, trackedSet, byHand }: MoveTree): string {
  const config = JSON.parse(text);
  const from = posix.dirname(file), to = posix.dirname(at(file));
  const relative = (path: string) => posix.relative(to, path) || ".";
  const pathAt = (path: string) => {
    const absolute = posix.join(from, path);
    const next = relative(at(absolute));
    return path.startsWith("./") && !next.startsWith(".") ? `./${next}` : next;
  };
  let changed = false;
  function adjust(path: string) {
    const next = pathAt(path);
    if (next !== path) changed = true;
    return next;
  }
  if (typeof config.extends === "string" && config.extends.startsWith(".")) config.extends = adjust(config.extends);
  for (const ref of config.references ?? []) ref.path = adjust(ref.path);
  for (const key of Object.keys(config.compilerOptions?.paths ?? {})) config.compilerOptions.paths[key] = config.compilerOptions.paths[key].map(adjust);
  const matches = (pattern: string) => {
    const glob = new Bun.Glob(pattern);
    return (file: string) => file.startsWith(`${pattern}/`) || glob.match(file);
  };
  const includes = (base: string, paths: string[]) => {
    const selectors = paths.map((path) => matches(posix.join(base, path)));
    return (file: string) => selectors.some((select) => select(file));
  };
  const membership = (base: string) => {
    const explicit = new Set<string>((config.files ?? []).map((path: string) => posix.join(base, path)));
    const included = includes(base, config.include ?? (config.files ? [] : ["**/*"]));
    const excluded = includes(base, config.exclude ?? []);
    return (path: string) => explicit.has(path) || (included(path) && !excluded(path));
  };
  const before = membership(from);
  const tracked = [...trackedSet];
  for (const key of ["files", "include", "exclude"]) {
    const paths: string[] | undefined = config[key];
    if (!paths) continue;
    config[key] = [...new Set(paths.flatMap((path) => {
      const next = adjust(path);
      if (key === "files") return [next];
      const before = posix.join(from, path), after = posix.join(to, next);
      const old = matches(before), moved = matches(after);
      const missing = tracked.filter((file) => old(file) && !moved(at(file))).map((file) => relative(at(file)));
      if (missing.length) changed = true;
      return [next, ...missing];
    }))];
  }
  // Two old roots can become neighbours under one new include (host now contains integrations).
  // Don't silently start checking the neighbour with the wrong environment's libs.
  const projected = membership(to);
  const extra = tracked.filter((path) => !before(path) && projected(at(path)));
  if (extra.length) {
    changed = true;
    config.exclude = [...(config.exclude ?? []), ...extra.map((path) => relative(at(path)))];
  }
  const after = membership(to);
  for (const path of tracked) {
    const wasIncluded = before(path), isIncluded = after(at(path));
    if (wasIncluded !== isIncluded) byHand.push(`${at(file)}: ${at(path)} ${isIncluded ? "enters" : "falls out of"} the project's include/exclude membership`);
  }
  return changed ? `${JSON.stringify(config, null, 2)}\n` : text;
}
