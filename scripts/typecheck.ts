import { availableParallelism } from "node:os";
import { pcRowOffenders } from "./pc-row-convention.ts";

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
// A leaf package that already has a compiler flag the rest still lacks (scripts/guards/tsconfig-flags.json) is a
// project of its own as well, packages/fap-link with exactOptionalPropertyTypes, checked again beside its environments.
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

// The PC row rule asks the type checker about every PC surface (scripts/pc-row-convention.ts): it runs here, once the
// types are known to be sound, and not as a unit test, where its few seconds of type work raced a test's time limit
// on a busy runner. Its fixture tests stay in scripts/conventions.test.ts. It builds its own program (the native tsc
// above cannot lend it one), about 6 s, so `bun run check` (and CI, which runs it) asks for it; a bare typecheck says
// it was left out.
if (process.env["OVIS_PC_ROW_RULE"] !== "1") {
  console.log("PC-row rule: run by bun run check");
  process.exit(0);
}
const offenders = pcRowOffenders();
if (offenders.length > 0) {
  console.error([
    "Render pcRow's word, dot and open result in components; do not word Machine.state or interpret PcStatus. Use pcOpenability instead of inspecting MyPc.accountOpen directly.",
    ...offenders,
  ].join("\n"));
  process.exit(1);
}
