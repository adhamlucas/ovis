import { describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

// ci.yml's CI verdict: the one required check. Its decision step runs here with each needed job's result planted.
type Step = { name?: string; if?: string; uses?: string; run?: string; env?: Record<string, string>; with?: Record<string, string> };
type Job = { name?: string; needs?: string[]; if?: string; uses?: string; permissions?: Record<string, string>; steps?: Step[] };
const root = fileURLToPath(new URL("../", import.meta.url));
const ci = Bun.YAML.parse(readFileSync(`${root}.github/workflows/ci.yml`, "utf8")) as { jobs: Record<string, Job> };
const verdict = ci.jobs["verdict"]!;
const decide = verdict.steps!.find((step) => step.name === "Check the needed jobs")!;
const titleStep = verdict.steps!.find((step) => step.name === "Check the pull request's current title and description")!;

const PASSED = { CHANGES_RESULT: "success", CODE: "true", FAST_RESULT: "success", INTEGRATION_BROWSER_RESULT: "success", WINDOWS_RESULT: "success", HOOK_RESULT: "success" };
function decided(results: Partial<typeof PASSED>): { status: number | null; output: string } {
  const result = spawnSync("bash", ["-e", "-o", "pipefail", "-c", decide.run!], { encoding: "utf8", env: { PATH: process.env.PATH ?? "", ...PASSED, ...results } });
  return { status: result.status, output: `${result.stdout}${result.stderr}` };
}

// the decision and title steps run in bash, as on the runner: a Windows unit run without bash skips them
describe.skipIf(process.platform === "win32")("CI verdict", () => {
  it("needs every job the old required checks covered, runs whatever became of them, and reads them by result", () => {
    expect(verdict.name).toBe("CI verdict");
    expect([...verdict.needs!].sort()).toEqual(["changes", "fast", "hook-kill-tests", "integration-browser", "windows-install"]);
    expect(verdict.if).toBe("always()");
    expect(decide.env).toEqual({
      CHANGES_RESULT: "${{ needs.changes.result }}",
      CODE: "${{ needs.changes.outputs.code }}",
      FAST_RESULT: "${{ needs.fast.result }}",
      INTEGRATION_BROWSER_RESULT: "${{ needs.integration-browser.result }}",
      WINDOWS_RESULT: "${{ needs.windows-install.result }}",
      HOOK_RESULT: "${{ needs.hook-kill-tests.result }}",
    });
    // the hook kill tests run in ci.yml itself, on GitHub's hosted runner, under the check's old name
    expect([ci.jobs["hook-kill-tests"]!.name, (ci.jobs["hook-kill-tests"] as { "runs-on"?: string })["runs-on"]]).toEqual(["Hook kill tests (container)", "ubuntu-24.04"]);
    expect(ci.jobs["windows-install"]!.if).toBe("needs.changes.outputs.code == 'true'");
  });

  it("passes when every needed job passed, and when Native Windows install was skipped because no code changed", () => {
    expect(decided({}).status).toBe(0);
    expect(decided({ CODE: "false", WINDOWS_RESULT: "skipped" }).status).toBe(0);
  });

  it("fails on any needed job that failed or was cancelled, and on a skip Detect changes did not make", () => {
    for (const [name, value] of [["CHANGES_RESULT", "failure"], ["FAST_RESULT", "failure"], ["FAST_RESULT", "cancelled"], ["FAST_RESULT", "skipped"], ["INTEGRATION_BROWSER_RESULT", "failure"], ["INTEGRATION_BROWSER_RESULT", "cancelled"], ["HOOK_RESULT", "failure"], ["HOOK_RESULT", "skipped"], ["WINDOWS_RESULT", "failure"], ["WINDOWS_RESULT", "cancelled"], ["WINDOWS_RESULT", "skipped"]] as const) {
      const { status, output } = decided({ [name]: value });
      expect([name, value, status]).toEqual([name, value, 1]);
      expect(output).toContain("not passed:");
    }
    // no code changed, yet the Windows install ran and failed: still a failure
    expect(decided({ CODE: "false", WINDOWS_RESULT: "failure" }).status).toBe(1);
    // Detect changes failed: no output says no code changed, so a skipped Windows install fails too
    expect(decided({ CHANGES_RESULT: "failure", CODE: "", WINDOWS_RESULT: "skipped" }).status).toBe(1);
  });

  it("checks the pull request's current title from the API whenever the run has a pull request, the merge queue's included", () => {
    expect(titleStep.if).toBe("needs.changes.outputs.pull != ''");
    expect(titleStep.run).toBe('node scripts/pr-title-check.mjs --pull "$PULL"');
    expect(titleStep.env).toEqual({ PULL: "${{ needs.changes.outputs.pull }}", GH_TOKEN: "${{ github.token }}" });
    expect(verdict.permissions).toEqual({ contents: "read", "pull-requests": "read" });
    const pullStep = ci.jobs["changes"]!.steps!.find((step) => step.run?.includes("gh-readonly-queue"))!;
    const number = (env: Record<string, string>): string => {
      const out = `${process.env.TMPDIR ?? "/tmp"}/verdict-pull-${process.pid}-${Math.random()}`;
      spawnSync("bash", ["-e", "-c", pullStep.run!], { env: { PATH: process.env.PATH ?? "", GITHUB_OUTPUT: out, ...env } });
      try { return readFileSync(out, "utf8").trim(); } catch { return ""; }
    };
    expect(number({ NUMBER: "5951", GITHUB_REF: "refs/pull/5951/merge" })).toBe("number=5951");
    expect(number({ NUMBER: "", GITHUB_REF: "refs/heads/gh-readonly-queue/main/pr-5902-0123abcdef" })).toBe("number=5902");
    expect(number({ NUMBER: "", GITHUB_REF: "refs/heads/main", GITHUB_EVENT_NAME: "push" })).toBe("");
    // a merge queue run whose ref names no pull request fails Detect changes, so CI verdict cannot pass unchecked
    const out = `${process.env.TMPDIR ?? "/tmp"}/verdict-pull-bad-${process.pid}`;
    const bad = spawnSync("bash", ["-e", "-c", pullStep.run!], { env: { PATH: process.env.PATH ?? "", GITHUB_OUTPUT: out, NUMBER: "", GITHUB_REF: "refs/heads/gh-readonly-queue/main/odd", GITHUB_EVENT_NAME: "merge_group" } });
    expect(bad.status).toBe(1);
  });

  it("is given pull-requests: read by every workflow that calls ci.yml, so the call is not refused", () => {
    const dir = `${root}.github/workflows`;
    const callers = readdirSync(dir).filter((name) => name.endsWith(".yml")).flatMap((name) => {
      const workflow = Bun.YAML.parse(readFileSync(`${dir}/${name}`, "utf8")) as { jobs: Record<string, Job> };
      return Object.entries(workflow.jobs).filter(([, job]) => job.uses === "./.github/workflows/ci.yml" || job.uses === "./.github/workflows/release-validate.yml").map(([id, job]) => [name, id, job.permissions?.["pull-requests"]]);
    });
    expect(callers.length).toBeGreaterThanOrEqual(4);
    for (const caller of callers) expect(caller).toEqual([caller[0], caller[1], "read"]);
  });

  it("fails a title edited after the pull request's CI when the run decides, and passes a good one", async () => {
    let title = "fix(chat): keep the finished turn finished after Send";
    let state = "open";
    const server = Bun.serve({ port: 0, fetch: (request) => new URL(request.url).pathname === "/repos/ovis-sh/ovis/pulls/7" ? Response.json({ title, body: "Opened by Dori lane test.", state, number: 7 }) : new Response("no", { status: 404 }) });
    try {
      const run = () => Bun.spawn(["node", `${root}scripts/pr-title-check.mjs`, "--pull", "7"], { env: { PATH: process.env.PATH ?? "", GITHUB_API_URL: `http://127.0.0.1:${server.port}`, GITHUB_REPOSITORY: "ovis-sh/ovis" }, stdout: "pipe", stderr: "pipe" }).exited;
      expect(await run()).toBe(0);
      title = "Fix the chat";
      expect(await run()).toBe(1);
      title = "fix(chat): 끝난 턴 유지";
      expect(await run()).toBe(1);
      // a good title on a closed pull request is no title of a queued run
      title = "fix(chat): keep the finished turn finished after Send";
      state = "closed";
      expect(await run()).toBe(1);
      state = "open";
      expect(await run()).toBe(0);
      const missing = await Bun.spawn(["node", `${root}scripts/pr-title-check.mjs`, "--pull", "8"], { env: { PATH: process.env.PATH ?? "", GITHUB_API_URL: `http://127.0.0.1:${server.port}`, GITHUB_REPOSITORY: "ovis-sh/ovis" }, stdout: "pipe", stderr: "pipe" }).exited;
      expect(missing).toBe(1);
    } finally {
      await server.stop(true);
    }
  });
});
