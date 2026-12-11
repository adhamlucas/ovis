import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";

const repo = join(import.meta.dir, "..", "..");
/** The web's folder, as the repository's roles name it, so a move of the web changes nothing here. */
const WEB = (JSON.parse(readFileSync(join(repo, "scripts/ratchets/roots.json"), "utf8")) as { web: string }).web;
const LIB_FAP = `${WEB}/lib/fap/`;
const ROOTS = JSON.parse(readFileSync(join(repo, "scripts/ratchets/roots.json"), "utf8")) as { shared: string[] };

function tracked(folder: string): string[] {
  // tracked files and new ones not yet committed (git ignores neither), so a file is checked before it is committed
  const listed = Bun.spawnSync(["git", "ls-files", "-z", "--cached", "--others", "--exclude-standard", "--", folder], { cwd: repo, stdout: "pipe", stderr: "pipe" });
  if (listed.exitCode !== 0) throw new Error(`git ls-files failed: ${listed.stderr.toString()}`);
  return listed.stdout.toString().split("\0").filter((file) => file !== "");
}

/**
 * Each web file outside lib/fap that names the agent link's socket path or its package, in code or in a comment: the
 * rest of the web reaches the link only through lib/fap, so it has no reason to name either.
 */
function reachesLink(sources: readonly { file: string; code: string }[]): string[] {
  // the app's manifest lists the package as its dependency, and its browser project references the package's: that is
  // how the web may import it at all, and have the import checked
  const allowed = [`${dirname(WEB)}/package.json`, `${dirname(WEB)}/tsconfig.web.json`];
  return sources.filter(({ file, code }) => !file.startsWith(LIB_FAP) && !allowed.includes(file) && /\/ws\/fap\b|fap-link/.test(code)).map(({ file }) => file);
}

describe("the web's way to the agent link", () => {
  it("is lib/fap alone: no other web file names /ws/fap or fap-link, and a planted one is reported", () => {
    // every text file of the web app: its source, its page, its public scripts and service worker
    const web = tracked(dirname(WEB))
      .map((file) => ({ file, code: readFileSync(join(repo, file), "utf8") }))
      .filter(({ code }) => !code.includes("\0"));
    // the scan read the real web: its socket client, and lib/fap naming both
    const scanned = new Map(web.map(({ file, code }) => [file, code]));
    expect(scanned.has(`${WEB}/lib/ws.ts`)).toBe(true);
    expect(/\/ws\/fap/.test(scanned.get(`${LIB_FAP}link.ts`) ?? "")).toBe(true);
    expect(/fap-link/.test(scanned.get(`${LIB_FAP}link.ts`) ?? "")).toBe(true);
    expect(reachesLink(web)).toEqual([]);
    expect(reachesLink([
      { file: `${WEB}/components/AgentPanel.tsx`, code: "const socket = getTransport().openSocket(\"/ws/fap\");\n" },
      { file: `${WEB}/lib/agents.ts`, code: "import type { Link } from \"../../../../packages/fap-link/link.ts\";\n" },
      { file: `${LIB_FAP}support.ts`, code: "import { socketLink } from \"./link.ts\"; // /ws/fap\n" },
    ])).toEqual([`${WEB}/components/AgentPanel.tsx`, `${WEB}/lib/agents.ts`]);
  });

  it("is not re-exported by another package the web may import", () => {
    const others = ROOTS.shared.filter((folder) => folder !== "packages/fap-link");
    expect(others.length).toBeGreaterThan(0);
    const named = others.flatMap((folder) => tracked(folder)).filter((file) => /fap-link/.test(readFileSync(join(repo, file), "utf8")));
    expect(named).toEqual([]);
  });
});
