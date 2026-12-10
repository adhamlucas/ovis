import { availableParallelism } from "node:os";

export {};

// Native TypeScript uses Go's GC. Trade RAM for CPU: no proportional collection, only a
// memory limit (a check peaks near 1.7 GiB, so it rarely collects; 12 runs measured 14% less
// CPU than GOGC=400). Bound its scheduler width on large hosts. Caller settings stay in force.
const env = {
  ...process.env,
  GOGC: process.env["GOGC"] ?? "off",
  GOMEMLIMIT: process.env["GOMEMLIMIT"] ?? "8GiB",
  GOMAXPROCS: process.env["GOMAXPROCS"] ?? String(Math.min(32, availableParallelism())),
};
const tsc = [process.execPath, "--bun", "tsc"];

const run = async (args: string[]): Promise<void> => {
  const code = await Bun.spawn([...tsc, ...args], { env, stdin: "inherit", stdout: "inherit", stderr: "inherit" }).exited;
  if (code !== 0) process.exit(code);
};

// One composite project per environment, built with `tsc -b` into .tsbuild/ (tsconfig.build.json lists them). The
// browser code (apps/web/tsconfig.web.json) has no Bun or Node types: what runs in a browser must not call them; its
// ES2024.Promise is Promise.withResolvers, which apps/web/src/lib/builtins.ts fills in where Safari lacks it. The
// server (tsconfig.server.json) and the terminal screen (apps/tui/tsconfig.json) have no DOM library: what runs on Bun
// must not use document or window. A package file is checked once per environment that imports it: the browser's
// packages/tsconfig.web.json and Bun's packages/tsconfig.bun.json hold the same files, less those that cannot run there,
// and an app reaches a package only through its environment's project (a browser import of a Bun-only file fails).
// The build starts with the vendor boundary, so importing it does not recheck upstream sources with the application's
// noUncheckedIndexedAccess policy. Declarations only: the vendor's own config emits JavaScript, and the build cache
// (scripts/build-cache.ts) accepts nothing but declarations in its dist/.
await run(["-b", "tsconfig.build.json", "--emitDeclarationOnly"]);

// The tests, fixtures, fakes and test helpers of every root run on Bun beside the DOM, and reach into the code under
// test, so tsconfig.json checks them with the sources (a built declaration drops a private member's type); so does
// apps/cli/main.ts, whose plugin and TUI entries reach browser code. tsconfig.tools.json checks the scripts. Each keeps
// what it learned in .tsbuild/, so a run after a small change rechecks only what the change can reach. One at a time:
// in a check run typecheck shares the machine with the build and the unit tests.
for (const [project, name] of [["tsconfig.json", "base"], ["tsconfig.tools.json", "tools"]]) {
  await run(["-p", project!, "--noEmit", "--incremental", "--tsBuildInfoFile", `.tsbuild/${name}.tsbuildinfo`]);
}
