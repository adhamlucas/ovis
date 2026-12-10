import { describe, expect, it } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ISSUE_AUTHOR } from "./ci-flakes-issue.ts";
import { ISSUE_TITLE, commentBody, morePastWarnings, newFlakes, oldestIssue, recordsInLog, recordsOf, seenKeys } from "./queue-flakes-issue.ts";
import { FLAKE_TITLE, MAX_MESSAGE, MAX_WARNINGS, cutName, failedTests, flakeRecord, flakeWarnings, passed, reportFlakes, type FlakeRecord } from "./queue-flakes.ts";
import { parseStat } from "./test-leftovers.ts";

const CI_TESTS = join(import.meta.dir, "ci-tests.ts");

/** What GitHub keeps of a `::warning title=T::data` line: the title and the message with its escapes undone. */
function annotationsIn(output: string): { title: string; message: string }[] {
  return [...output.matchAll(/^::warning title=([^:]+)::(.*)$/gm)].map(([, title, data]) => ({
    title: title!,
    message: data!.replaceAll("%0A", "\n").replaceAll("%0D", "\r").replaceAll("%25", "%"),
  }));
}

/**
 * scripts/ci-tests.ts's unit run, for real, over test files of a scratch checkout: `flaky` fails its first run and passes
 * after, `broken` always fails, `fine` always passes. The PTY host it checks for first is a stand-in that answers that
 * check; none of these files starts a terminal.
 */
/** The planted children a file recorded (`<pid> <start time>` lines), each with its start time. */
const plantedChildren = (planted: string): { pid: number; started: string }[] => existsSync(planted)
  ? readFileSync(planted, "utf8").split("\n").slice(0, -1).map((line) => ({ pid: Number(line.split(" ")[0]), started: line.split(" ")[1] ?? "" }))
  : [];

const stillRunning = (pid: number, started: string): boolean => {
  let stat: string | null = null;
  try { stat = readFileSync(`/proc/${pid}/stat`, "utf8"); } catch { return false; }
  const proc = parseStat(pid, stat);
  return proc !== null && proc.started === started && proc.state !== "Z" && proc.state !== "X";
};

/** The planted children still running once the runner has ended, each waited for within 5 s, as it may still be exiting. */
async function plantedSurvivors(planted: string): Promise<number[]> {
  const deadline = Date.now() + 5_000;
  let alive = plantedChildren(planted).filter(({ pid, started }) => stillRunning(pid, started));
  while (alive.length > 0 && Date.now() < deadline) {
    await Bun.sleep(25);
    alive = alive.filter(({ pid, started }) => stillRunning(pid, started));
  }
  return alive.map(({ pid }) => pid);
}

async function unitRun(event: string, names: readonly ("flaky" | "broken" | "fine" | "leaky")[], workers = "2") {
  const dir = mkdtempSync(join(tmpdir(), "queue-flakes-test-"));
  const mark = join(dir, "flaky-ran");
  // where the planted child writes its pid and start time, the harness's own record of it: its cleanup does not hang on
  // the runner's output reaching it
  const planted = join(dir, "planted");
  const bodies = {
    flaky: `import { describe, expect, test } from "bun:test";\nimport { existsSync, writeFileSync } from "node:fs";\ndescribe("grp", () => {\n  test("races", () => {\n    const first = !existsSync(${JSON.stringify(mark)});\n    if (first) writeFileSync(${JSON.stringify(mark)}, "");\n    expect(first).toBe(false);\n  });\n});\n`,
    broken: `import { expect, test } from "bun:test";\ntest("always fails", () => { expect(1).toBe(2); });\n`,
    fine: `import { expect, test } from "bun:test";\ntest("passes", () => { expect(1).toBe(1); });\n`,
    leaky: `import { appendFileSync, readFileSync } from "node:fs";\nimport { expect, test } from "bun:test";\ntest("leaves a detached child", () => {\n  const child = Bun.spawn(["sleep", "300"], { detached: true, stdin: "ignore", stdout: "ignore", stderr: "ignore" });\n  child.unref();\n  const stat = readFileSync(\`/proc/\${child.pid}/stat\`, "utf8");\n  appendFileSync(${JSON.stringify(planted)}, \`\${child.pid} \${stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19]}\\n\`);\n  console.log(\`LEAKED \${child.pid}\`);\n  expect(child.pid).toBeGreaterThan(0);\n});\n`,
  };
  mkdirSync(join(dir, "scripts"));
  for (const name of names) writeFileSync(join(dir, "scripts", `${name}.test.ts`), bodies[name]);
  const host = join(dir, "pty-host");
  writeFileSync(host, '#!/bin/sh\nif [ "$#" -eq 0 ]; then echo "pty-sidecar: usage: stand-in" >&2; exit 2; fi\nexit 0\n', { mode: 0o755 });
  const summary = join(dir, "summary.md");
  try {
    const child = Bun.spawn([process.execPath, CI_TESTS, "unit"], {
      cwd: dir,
      env: {
        PATH: process.env["PATH"], HOME: process.env["HOME"], TMPDIR: dir,
        OVIS_PTY_SIDECAR_BIN: host, UNIT_TEST_WORKERS: workers, CHECK_DIR: join(dir, ".ci"),
        GITHUB_ACTIONS: "true", GITHUB_EVENT_NAME: event, GITHUB_STEP_SUMMARY: summary,
        GITHUB_SERVER_URL: "https://github.com", GITHUB_REPOSITORY: "owner/repo", GITHUB_RUN_ID: "7", GITHUB_RUN_ATTEMPT: "1", RUNNER_NAME: "runner-1", GITHUB_JOB: "fast",
      },
      stdin: "ignore", stdout: "pipe", stderr: "pipe", timeout: 60_000,
    });
    const [text, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    const record = join(dir, ".ci", "queue-flakes", "unit.json");
    return {
      code, text: text + err, survivors: await plantedSurvivors(planted),
      records: existsSync(record) ? (JSON.parse(readFileSync(record, "utf8")) as { records: FlakeRecord[] }).records : null,
      summary: existsSync(summary) ? readFileSync(summary, "utf8") : "",
    };
  } finally {
    // a planted child the runner missed is this harness's to end, after it was counted: by its pid, only while its start
    // time is the one recorded
    for (const { pid, started } of plantedChildren(planted)) if (stillRunning(pid, started)) try { process.kill(pid, "SIGKILL"); } catch {}
    rmSync(dir, { recursive: true, force: true });
  }
}

const FLAKY_RECORD: Omit<FlakeRecord, "resources"> = {
  suite: "unit", file: "scripts/flaky.test.ts", tests: ["grp > races"],
  run: "https://github.com/owner/repo/actions/runs/7/attempts/1", runner: "runner-1", job: "fast",
};
/** The records without the runner's resources, which hold this host's own numbers. */
const bare = (records: readonly FlakeRecord[] | null) =>
  records?.map((record) => Object.fromEntries(Object.entries(record).filter(([key]) => key !== "resources"))) ?? null;

describe("a unit test file that passes only when run again", () => {
  it("does not fail a merge queue run, and is recorded in a file, a warning and the job summary", async () => {
    const run = await unitRun("merge_group", ["flaky", "fine"]);
    expect(run.code).toBe(0);
    expect(run.text).toContain("--- scripts/flaky.test.ts (run again alone,");
    expect(run.text).toContain("FLAKY scripts/flaky.test.ts: failed, then passed when run again alone (failed first: grp > races)");
    expect(bare(run.records)).toEqual([FLAKY_RECORD]);
    expect(run.records![0]!.resources).toMatchObject({ seconds: expect.any(Number), infraSuspect: expect.any(Boolean) });
    expect(annotationsIn(run.text).flatMap((annotation) => recordsOf(annotation).records)).toEqual(run.records!);
    expect(run.summary).toContain(`### ${FLAKE_TITLE}`);
    expect(run.summary).toContain("`scripts/flaky.test.ts`: `grp > races`");
    expect(run.summary).toContain("### Runner resources (unit)");
  }, 70_000);

  it("does not fail a merge queue run with one worker either", async () => {
    const run = await unitRun("merge_group", ["flaky", "fine"], "1");
    expect(run.code).toBe(0);
    expect(bare(run.records)).toEqual([FLAKY_RECORD]);
  }, 70_000);

  it("still fails a merge queue run when another file fails again when run alone, and records only the flake", async () => {
    const run = await unitRun("merge_group", ["flaky", "broken"]);
    expect(run.code).toBe(1);
    expect(run.text).toContain("FAILED AGAIN scripts/broken.test.ts");
    expect(run.text).toMatch(/^FAILED scripts\/broken\.test\.ts$/m);
    expect(run.text).not.toMatch(/^FAILED scripts\/flaky\.test\.ts$/m);
    expect(bare(run.records)).toEqual([FLAKY_RECORD]);
  }, 70_000);

  it("fails a pull request's run as before: nothing is run again or recorded", async () => {
    const run = await unitRun("pull_request", ["flaky", "fine"]);
    expect(run.code).toBe(1);
    expect(run.text).toMatch(/^FAILED scripts\/flaky\.test\.ts$/m);
    expect(run.text).not.toContain("run again alone");
    expect(run.records).toBeNull();
    expect(annotationsIn(run.text).filter((annotation) => annotation.title === FLAKE_TITLE)).toEqual([]);
  }, 70_000);
});

describe.skipIf(process.platform !== "linux")("a unit test file that leaves a process running", () => {
  const leaked = (text: string): number[] => [...text.matchAll(/^LEAKED (\d+)$/gm)].map((match) => Number(match[1]));
  it("fails the run naming the detached child's pid and command, and ends it", async () => {
    const run = await unitRun("pull_request", ["leaky", "fine"]);
    const pids = leaked(run.text);
    expect(run.code).toBe(1);
    expect(pids.length).toBe(1);
    expect(run.text).toContain(`pid ${pids[0]}: sleep 300`);
    expect(run.text).toMatch(/^FAILED scripts\/leaky\.test\.ts$/m);
    expect(run.text).not.toMatch(/^FAILED scripts\/fine\.test\.ts$/m);
    expect(run.survivors).toEqual([]);
  }, 70_000);

  it("still fails a merge queue run over a file that leaves one again when run alone", async () => {
    const run = await unitRun("merge_group", ["leaky", "fine"]);
    const pids = leaked(run.text);
    expect(run.code).toBe(1);
    expect(pids.length).toBe(2);
    expect(run.text).toContain("FAILED AGAIN scripts/leaky.test.ts");
    expect(run.records).toBeNull();
    expect(run.survivors).toEqual([]);
  }, 70_000);
});

describe("reading a file's run", () => {
  it("names each test bun reported as failed once, without its time", () => {
    expect(failedTests("(pass) a [1.00ms]\n\x1b[31m(fail)\x1b[0m grp > b [2.50ms]\n(fail) c\n(fail) grp > b [3.00ms]\n")).toEqual(["grp > b", "c"]);
  });

  it("counts a run as passed only with exit 0 and bun's counts saying no test failed", () => {
    expect(passed({ code: 0, output: " 3 pass\n 0 fail\n" })).toBe(true);
    expect(passed({ code: 0, output: "the process ended before bun printed anything" })).toBe(false);
    expect(passed({ code: 1, output: " 3 pass\n 0 fail\n" })).toBe(false);
  });
});

describe("the warnings that carry the records", () => {
  const long = (n: number) => `grp > case ${n} ${"x".repeat(400)}`;
  const keys = (records: readonly FlakeRecord[]) => records.flatMap((record) => record.tests.map((test) => `${record.file} > ${test}`));
  const readBack = (messages: readonly string[]) => messages.flatMap((message) => recordsOf({ title: FLAKE_TITLE, message }).records);

  it("carries every test of the records it has room for, a long name cut with a hash of the whole, and the file keeps whole names", () => {
    const records = Array.from({ length: 3 }, (_, file) => flakeRecord("unit", `scripts/f${file}.test.ts`, Array.from({ length: 12 }, (_, n) => long(n)), {}));
    expect(records[0]!.tests[11]).toBe(long(11));
    const messages = flakeWarnings(records);
    expect(messages.length).toBeLessThanOrEqual(MAX_WARNINGS);
    expect(messages.every((message) => message.length <= MAX_MESSAGE)).toBe(true);
    expect(keys(readBack(messages))).toEqual(keys(records.map((record) => ({ ...record, tests: record.tests.map(cutName) }))));
    expect(cutName(`${"y".repeat(400)}a`)).not.toBe(cutName(`${"y".repeat(400)}b`));
  });

  it("past GitHub's warnings a step, keeps to MAX_WARNINGS, and the tracking issue reads every test from the job's log", () => {
    const records = Array.from({ length: 12 }, (_, file) => flakeRecord("unit", `scripts/f${file}.test.ts`, Array.from({ length: 25 }, (_, n) => long(n)), {}));
    const dir = mkdtempSync(join(tmpdir(), "queue-flakes-test-"));
    try {
      const printed: string[] = [];
      reportFlakes("unit", records, { GITHUB_ACTIONS: "true", CHECK_DIR: dir }, (line) => printed.push(line));
      const warnings = annotationsIn(printed.join("\n")).filter((annotation) => annotation.title === FLAKE_TITLE);
      expect(warnings.length).toBe(MAX_WARNINGS);
      expect(warnings.every(({ message }) => message.length <= MAX_MESSAGE)).toBe(true);
      const carried = keys(warnings.flatMap((annotation) => recordsOf(annotation).records)).length;
      expect(warnings.at(-1)!.message).toEndWith(`\novis-flake-more: ${12 * 25 - carried}`);
      expect(morePastWarnings(warnings)).toBe(true);
      expect(morePastWarnings(warnings.slice(0, -1))).toBe(false);
      // the job's log as GitHub serves it: every printed line after the runner's timestamp
      const log = printed.map((line) => `2026-12-06T02:00:00.0000000Z ${line}`).join("\r\n");
      const fromLog = recordsInLog(log);
      expect(fromLog.unreadable).toBe(0);
      expect(keys(fromLog.records)).toEqual(keys(records.map((record) => ({ ...record, tests: record.tests.map(cutName) }))));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("cuts a long name between characters, never inside one, so its key can always be written", () => {
    const name = `${"a".repeat(286)}😀${"b".repeat(20)}`;
    expect(() => encodeURIComponent(cutName(name))).not.toThrow();
  });
});

describe("the tracking issue", () => {
  const record = flakeRecord("integration", "apps/host/a.contract.test.ts", ["one", "two"], { GITHUB_SERVER_URL: "https://github.com", GITHUB_REPOSITORY: "o/r", GITHUB_RUN_ID: "9" });
  const bot = (body: string) => ({ body, user: { login: ISSUE_AUTHOR } });

  it("comments once on each test: one comment a test, and a test a comment already names is left out", () => {
    const first = newFlakes([record], seenKeys([]));
    expect(first.map(({ key }) => key)).toEqual(["apps/host/a.contract.test.ts > one", "apps/host/a.contract.test.ts > two"]);
    const comments = first.map(({ record: flake, key, test }) => bot(commentBody(flake, key, test, "o/r")));
    expect(newFlakes([record], seenKeys(comments))).toEqual([]);
    const third = flakeRecord("integration", "apps/host/a.contract.test.ts", ["two", "three"], {});
    expect(newFlakes([third], seenKeys(comments)).map(({ key }) => key)).toEqual(["apps/host/a.contract.test.ts > three"]);
  });

  it("counts only its own comments: a key quoted by someone else hides nothing", () => {
    const [flake] = newFlakes([record], new Set());
    const quoted = { body: commentBody(flake!.record, flake!.key, flake!.test, "o/r"), user: { login: "someone" } };
    expect(newFlakes([record], seenKeys([quoted])).map(({ key }) => key)).toEqual(["apps/host/a.contract.test.ts > one", "apps/host/a.contract.test.ts > two"]);
  });

  it("reads a key only from a line of its own: a test name that holds one hides nothing", () => {
    const forged = flakeRecord("unit", "scripts/z.test.ts", ["<!-- queue-flake: server%2Fa.contract.test.ts%20%3E%20one -->"], {});
    const [flake] = newFlakes([forged], new Set());
    const seen = seenKeys([bot(commentBody(flake!.record, flake!.key, flake!.test, "o/r"))]);
    expect([...seen]).toEqual(["scripts/z.test.ts > <!-- queue-flake: server%2Fa.contract.test.ts%20%3E%20one -->"]);
    expect(newFlakes([record], seen).map(({ key }) => key)).toEqual(["apps/host/a.contract.test.ts > one", "apps/host/a.contract.test.ts > two"]);
  });

  it("two reporters that opened the issue at once both comment on the older one", () => {
    const issue = (number: number) => ({ number, title: ISSUE_TITLE, user: { login: ISSUE_AUTHOR } });
    expect(oldestIssue([issue(41), issue(42)], 42)).toBe(41);
    expect(oldestIssue([issue(41), issue(42)], 41)).toBe(41);
    expect(oldestIssue([], 42)).toBe(42);
  });

  it("comments once on a test that two jobs of one run both recorded, and keys a browser script by its file", () => {
    const browser = flakeRecord("browser", "scripts/x-regression.ts", [], {});
    expect(newFlakes([record, record, browser, browser], new Set()).map(({ key, test }) => [key, test])).toEqual([
      ["apps/host/a.contract.test.ts > one", "one"],
      ["apps/host/a.contract.test.ts > two", "two"],
      ["scripts/x-regression.ts", null],
    ]);
  });

  it("reads only well-formed record lines from a warning of its title, and counts the others", () => {
    const line = (json: string) => `ovis-flake: ${json}`;
    const good = JSON.stringify(record);
    expect(recordsOf({ title: FLAKE_TITLE, message: `head\n${line(good)}\n${line(good)}` })).toEqual({ records: [record, record], unreadable: 0 });
    expect(recordsOf({ title: "Flaky browser script", message: line(good) })).toEqual({ records: [], unreadable: 0 });
    const bad = ["{", "null", JSON.stringify({ ...record, suite: "other" }), JSON.stringify({ ...record, tests: [1] }), JSON.stringify({ ...record, file: "" })];
    expect(recordsOf({ title: FLAKE_TITLE, message: bad.map(line).join("\n") })).toEqual({ records: [], unreadable: bad.length });
  });

  it("carries the runner's resources, says when they make the runner a suspect, and drops numbers of another shape", () => {
    const resources = { seconds: 60, throttledPercent: 12.5, throttledSeconds: 7.5, memorySomeSeconds: 0.4, memoryFullSeconds: 0, memoryScope: "cgroup" as const, infraSuspect: true };
    const starved = { ...record, resources };
    expect(recordsOf({ title: FLAKE_TITLE, message: `ovis-flake: ${JSON.stringify(starved)}` }).records).toEqual([starved]);
    expect(commentBody(starved, "apps/host/a.contract.test.ts > one", "one", "o/r")).toContain("- Runner resources, as the runner reported them: CPU throttled in 12.5% of periods (7.5s); memory stalls 0.4s some, 0s full; over 60s; over 5% throttled: infra-suspect");
    const forged = { ...record, resources: { ...resources, throttledPercent: "12" } };
    expect(recordsOf({ title: FLAKE_TITLE, message: `ovis-flake: ${JSON.stringify(forged)}` }).records).toEqual([record]);
  });

  it("links only a run page of the repository, and keeps a test name to one code span", () => {
    const forged = { ...record, run: "javascript:alert(1)" };
    const body = commentBody(forged, "apps/host/a.contract.test.ts > a`b\nc", "a`b\nc", "o/r");
    expect(body).toContain("- Run: `javascript:alert(1)`");
    expect(body).toContain("- Test: `a'b c`");
    expect(commentBody(record, "apps/host/a.contract.test.ts > one", "one", "o/r")).toContain("- Run: https://github.com/o/r/actions/runs/9\n");
  });
});
