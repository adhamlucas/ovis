import { describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import { appendFileSync, copyFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { repo } from "./source-scan.ts";

/**
 * What `bun run typecheck` promises each environment, shown on a copy of the checkout: each planted use of what an
 * environment lacks fails the project of that environment, and the project of the other environment still builds.
 */
/** What the typecheck reads: every source and JSON file of the checkout, wherever it sits (the tests reach across every root). */
const COPIED = /\.(?:[cm]?[jt]sx?|json)$/;

type Plant = { what: string; file: string; code: string; fails: string; builds?: string; error: string };

const PLANTS: Plant[] = [
  { what: "a package file the server imports uses the DOM", file: "packages/mux/relay-mux.ts", code: "export const planted = () => document.title;",
    fails: "packages/tsconfig.bun.json", builds: "packages/tsconfig.web.json", error: "TS2584" },
  { what: "a package file the browser imports calls Bun", file: "packages/protocol/pane-tokens.ts", code: "export const planted = () => Bun.version;",
    fails: "packages/tsconfig.web.json", builds: "packages/tsconfig.bun.json", error: "TS2868" },
  { what: "server code uses the DOM", file: "apps/host/index.ts", code: "export const planted = () => document.title;",
    fails: "tsconfig.server.json", error: "TS2584" },
  { what: "browser code calls Bun", file: "apps/web/src/main.tsx", code: "export const planted = () => Bun.version;",
    fails: "apps/web/tsconfig.web.json", error: "TS2868" },
  { what: "browser code imports a package file that needs Node", file: "apps/web/src/main.tsx", code: 'import "../../../packages/protocol/user-home.ts";',
    fails: "apps/web/tsconfig.web.json", error: "TS6307" },
  { what: "a browser file the terminal screen imports uses the DOM", file: "apps/web/src/lib/status.ts", code: "export const planted = () => document.title;",
    fails: "apps/tui/tsconfig.json", builds: "apps/web/tsconfig.web.json", error: "TS2584" },
];

// a bare typecheck: the PC row rule is left to `bun run check` (scripts/typecheck.ts), whatever the caller's environment
const { OVIS_PC_ROW_RULE: _rule, ...inherited } = process.env;
const env = { ...inherited, GOGC: "off", GOMEMLIMIT: "4GiB", GOMAXPROCS: "4" };
const run = (cwd: string, args: string[]) => {
  const result = spawnSync(process.execPath, args, { cwd, env, encoding: "utf8" });
  return { status: result.status, output: `${result.stdout}${result.stderr}` };
};
// --force: each build checks every file again, so no state an earlier build left (file times included) can call a planted project up to date
const build = (cwd: string, project: string) => run(cwd, ["--bun", "tsc", "-b", project, "--force", "--emitDeclarationOnly", "--pretty", "false"]);
/**
 * `tsc -b` hashes a known file only when its time is newer than the project's .tsbuildinfo, so a content change whose
 * time is not newer (two writes inside one coarse clock tick, or a tool that keeps or sets back file times) leaves the
 * project up to date with the change unchecked. Plant and take out each violation that way, keeping the file's time.
 */
const keepTime = (path: string, write: () => void): void => {
  const { atime, mtime } = statSync(path);
  write();
  utimesSync(path, atime, mtime);
};

describe("bun run typecheck's environments", () => {
  it("fail the project of the environment each planted violation breaks, and only that one", () => {
    const root = mkdtempSync(join(tmpdir(), "ovis-typecheck-plants-"));
    try {
      const tracked = spawnSync("git", ["ls-files", "-z", "--cached", "--others", "--exclude-standard"], { cwd: repo, encoding: "utf8" }).stdout.split("\0").filter((file) => COPIED.test(file));
      expect(tracked.length).toBeGreaterThan(1000);
      for (const file of tracked) {
        mkdirSync(join(root, dirname(file)), { recursive: true });
        copyFileSync(join(repo, file), join(root, file));
      }
      symlinkSync(join(repo, "node_modules"), join(root, "node_modules"), "dir");
      const clean = run(root, [join(root, "scripts", "typecheck.ts")]);
      // a bare typecheck leaves the PC row rule to `bun run check` and says so in one line (scripts/typecheck.ts)
      expect([clean.status, clean.output], "bun run typecheck passes on the copy before anything is planted").toEqual([0, "PC-row rule: run by bun run check\n"]);
      const vendorOut = join(root, "packages", "crypto", "vendor", "paseo-e2ee", "dist");
      expect(readdirSync(vendorOut, { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile() && !/\.d\.ts(?:\.map)?$|\.tsbuildinfo$/.test(entry.name)).map((entry) => entry.name),
        "the vendor's dist/ holds declarations only: the build cache (scripts/build-cache.ts) is bypassed for anything else").toEqual([]);

      for (const plant of PLANTS) {
        const path = join(root, plant.file);
        const before = readFileSync(path, "utf8");
        keepTime(path, () => appendFileSync(path, `\n${plant.code}\n`));
        const failed = build(root, plant.fails);
        const built = plant.builds === undefined ? undefined : build(root, plant.builds);
        keepTime(path, () => writeFileSync(path, before));
        expect([plant.what, failed.status === 0, failed.output.includes(`error ${plant.error}`)], failed.output).toEqual([plant.what, false, true]);
        if (built !== undefined) expect([plant.what, plant.builds, built.status], built.output).toEqual([plant.what, plant.builds, 0]);
      }

      expect(build(root, "tsconfig.build.json").status, "the copy builds again once every plant is taken out").toBe(0);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 180_000);
});
