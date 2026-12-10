/**
 * Whether CI's own push run of main may take the merge queue run that passed its exact commit as its CI (ci.yml's Detect
 * changes): prints `run=<id>` for $GITHUB_OUTPUT when release-ci-reuse.ts's queueCovers says yes, and nothing else on
 * stdout. Only for ci.yml's own run (GITHUB_WORKFLOW_REF names this repository's .github/workflows/ci.yml on main) of a
 * push to main; any other run, a no, or a check that fails prints nothing, and the push run then validates in full.
 *
 *   GITHUB_REPOSITORY, GITHUB_SHA, GITHUB_EVENT_NAME, GITHUB_REF, GITHUB_WORKFLOW_REF   the run, as the runner names it
 *   GH_TOKEN                                                                           reads the Actions API and pull requests
 *   GITHUB_API_URL                                                                     that API (default https://api.github.com)
 *   LAST_GREEN                                                                         main's last commit CI passed (Detect changes' ratchet step)
 *
 * The queue run compared its group with the main commit the group was built on; main's push skips that comparison only
 * when main's last passed commit is that commit or one after it, so no commit of main goes uncompared.
 */
import { spawnSync } from "node:child_process";
import { writeSync } from "node:fs";
import { type Get, queueCovers, reader } from "./release-ci-reuse.ts";

const gitIsAncestor = (older: string, newer: string): boolean => spawnSync("git", ["merge-base", "--is-ancestor", older, newer]).status === 0;

/** Whether main's last passed commit is the group's base or comes after it, so nothing between them went uncompared. */
export function lastGreenProblem(base: string, lastGreen: string | undefined, isAncestor = gitIsAncestor): string | null {
  if (!lastGreen || !/^[0-9a-f]{40}$/.test(lastGreen)) return "main has no passed commit to start from";
  return isAncestor(base, lastGreen) ? null : `main's last passed commit ${lastGreen} comes before ${base}, the commit the merge queue group was built on`;
}

export async function coveringRun(env: Record<string, string | undefined>, get: Get = fetch, isAncestor = gitIsAncestor): Promise<{ run: number | null; why: string }> {
  const repository = env["GITHUB_REPOSITORY"] ?? "";
  const sha = env["GITHUB_SHA"] ?? "";
  if (!/^[\w.-]+\/[\w.-]+$/.test(repository) || !/^[0-9a-f]{40}$/.test(sha)) return { run: null, why: "GITHUB_REPOSITORY or GITHUB_SHA does not name a commit" };
  if (env["GITHUB_EVENT_NAME"] !== "push" || env["GITHUB_REF"] !== "refs/heads/main") return { run: null, why: "not a push to main" };
  if (env["GITHUB_WORKFLOW_REF"] !== `${repository}/.github/workflows/ci.yml@refs/heads/main`) return { run: null, why: "not ci.yml's own run on main" };
  const finding = await queueCovers({ repository, sha }, reader(env["GITHUB_API_URL"] || "https://api.github.com", env["GH_TOKEN"] || undefined, get));
  if (finding.answer !== "yes") return { run: null, why: finding.answer === "wait" ? "the merge queue run is not done" : finding.why };
  const gap = lastGreenProblem(finding.base!, env["LAST_GREEN"], isAncestor);
  return gap ? { run: null, why: gap } : { run: finding.run, why: `merge queue run ${finding.run} passed this commit` };
}

if (import.meta.main) {
  const found = await coveringRun(process.env).catch((error: unknown) => ({ run: null, why: `the check itself failed (${String(error).replace(/\s+/g, " ")})` }));
  console.error(found.run === null ? `Validating in full: ${found.why}.` : `${found.why}: the heavy jobs do not run again.`);
  if (found.run !== null) writeSync(1, `run=${found.run}\n`);
  process.exit(0);
}
