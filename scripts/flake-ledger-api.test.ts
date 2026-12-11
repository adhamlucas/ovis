import { describe, expect, it } from "bun:test";
import { BOT, CUT_MARK, LEDGER_LABEL, OWNER_LABEL, commentBody, issueBody, record, runSightings, sightingsIn, sightingsOf, type Api, type LedgerIssue, type Sighting } from "./flake-ledger.ts";
import { flakeRecord, recordLines } from "./queue-flakes.ts";

const REPO = "o/r";
const AT = "2026-12-10T12:00:00Z";

interface Comment { body: string; user: { login: string }; author_association: string }

/** GitHub as the ledger asks it, in memory: issues, comments, labels, and runs with their jobs, warnings and logs. */
class FakeGitHub {
  issues: LedgerIssue[] = [];
  comments = new Map<number, Comment[]>();
  labels = new Set<string>();
  writes: string[] = [];
  unreadable = new Set<number>();
  unlisted = new Set<number>();
  runs = new Map<string, unknown>();
  jobs = new Map<string, unknown[]>();
  annotations = new Map<number, unknown[] | Error>();
  logs = new Map<number, string>();
  next = 100;

  api: Api = async (args, options = {}) => {
    const [, first, second, third] = args;
    const [method, path] = first === "-X" ? [second!, third!] : ["GET", first!];
    const route = path.split("?")[0]!;
    const input = options.input === undefined ? undefined : JSON.parse(options.input) as Record<string, unknown>;
    const slurp = (list: unknown[]) => JSON.stringify([list]);
    let match: RegExpExecArray | null;
    if (method !== "GET") this.writes.push(`${method} ${route}`);
    if (route === `repos/${REPO}/issues` && method === "GET") return slurp(this.issues.filter((issue) => !this.unlisted.has(issue.number)));
    if (route === `repos/${REPO}/issues` && method === "POST") {
      const made: LedgerIssue = { number: this.next++, state: "open", title: String(input!["title"]), body: String(input!["body"]), created_at: AT, user: { login: BOT }, labels: (input!["labels"] as string[]).map((name) => ({ name })) };
      this.issues.push(made);
      return JSON.stringify(made);
    }
    if ((match = new RegExp(`^repos/${REPO}/issues/(\\d+)$`).exec(route)) && method === "PATCH") {
      const issue = this.issues.find((candidate) => candidate.number === Number(match![1]))!;
      Object.assign(issue, input);
      return "";
    }
    if ((match = new RegExp(`^repos/${REPO}/issues/(\\d+)/comments$`).exec(route))) {
      const number = Number(match[1]);
      if (method === "POST") { this.comments.set(number, [...(this.comments.get(number) ?? []), { body: String(input!["body"]), user: { login: BOT }, author_association: "NONE" }]); return ""; }
      if (this.unreadable.has(number)) throw new Error("HTTP 502");
      return slurp(this.comments.get(number) ?? []);
    }
    if (route === `repos/${REPO}/labels`) {
      if (method === "POST") { this.labels.add(String(input!["name"])); return ""; }
      return slurp([...this.labels].map((name) => ({ name })));
    }
    if ((match = new RegExp(`^repos/${REPO}/actions/runs/(\\d+)$`).exec(route))) return JSON.stringify(this.runs.get(match[1]!));
    if ((match = new RegExp(`^repos/${REPO}/actions/runs/(\\d+)/attempts/(\\d+)/jobs$`).exec(route))) return JSON.stringify([{ jobs: this.jobs.get(`${match[1]}/${match[2]}`) ?? [] }]);
    if ((match = new RegExp(`^repos/${REPO}/check-runs/(\\d+)/annotations$`).exec(route))) {
      const found = this.annotations.get(Number(match[1])) ?? [];
      if (found instanceof Error) throw found;
      return JSON.stringify(found);
    }
    if ((match = new RegExp(`^repos/${REPO}/actions/jobs/(\\d+)/logs$`).exec(route))) return this.logs.get(Number(match[1])) ?? "";
    throw new Error(`no route for ${method} ${path}`);
  };
}

const origin = (run: number) => ({ run: `https://github.com/${REPO}/actions/runs/${run}/attempts/1`, attempt: 1, event: "push", sha: "abc", runner: "vm-pen-cc-03", at: AT });
const sighting = (test: string, run = 9): Sighting => sightingsOf(flakeRecord("unit", test, [], {}), "ci", origin(run))[0]!;
const quiet = () => {};
const owned = (gh: FakeGitHub, number: number, test: string, by = BOT): LedgerIssue => {
  const issue: LedgerIssue = { number, state: "open", title: `Flaky: ${test}`, body: issueBody(sighting(test)), created_at: AT, user: { login: by }, labels: [{ name: LEDGER_LABEL }] };
  gh.issues.push(issue);
  return issue;
};

describe("recording sightings", () => {
  it("opens one issue with both labels for a new test, puts its first sighting on it, and writes nothing more when recorded again", async () => {
    const gh = new FakeGitHub();
    const one = sighting("scripts/a.test.ts");
    expect(await record(REPO, [one], { dryRun: false, cap: 20 }, quiet, gh.api)).toBe(0);
    expect(gh.issues.map(({ number, labels }) => [number, labels.map(({ name }) => name)])).toEqual([[100, [LEDGER_LABEL, OWNER_LABEL]]]);
    expect(sightingsIn(gh.comments.get(100)!, "scripts/a.test.ts")).toEqual([one]);
    const writes = gh.writes.length;
    expect(await record(REPO, [one], { dryRun: false, cap: 20 }, quiet, gh.api)).toBe(0);
    expect(gh.writes.length).toBe(writes);
  });

  it("comments on the issue it just opened even when the list does not show it yet", async () => {
    const gh = new FakeGitHub();
    gh.unlisted.add(100);
    await record(REPO, [sighting("scripts/a.test.ts")], { dryRun: false, cap: 20 }, quiet, gh.api);
    expect(gh.comments.get(100)?.length).toBe(1);
  });

  it("keeps the oldest of twin issues, closes a newer open one an earlier run left, and comments on the oldest", async () => {
    const gh = new FakeGitHub();
    owned(gh, 41, "scripts/a.test.ts");
    owned(gh, 45, "scripts/a.test.ts");
    expect(await record(REPO, [sighting("scripts/a.test.ts")], { dryRun: false, cap: 20 }, quiet, gh.api)).toBe(0);
    expect(gh.issues.find(({ number }) => number === 45)?.state).toBe("closed");
    expect(gh.issues.find(({ number }) => number === 41)?.state).toBe("open");
    expect(gh.comments.get(41)?.length).toBe(1);
    expect(gh.comments.has(45)).toBe(false);
  });

  it("moves a twin's own sightings to the issue kept before closing it, so that each is held once", async () => {
    const gh = new FakeGitHub();
    owned(gh, 41, "scripts/a.test.ts");
    owned(gh, 45, "scripts/a.test.ts");
    const replayed = sighting("scripts/a.test.ts", 9);
    const historical = sighting("scripts/a.test.ts", 8);
    gh.comments.set(45, [replayed, historical].map((one) => ({ body: commentBody(one, REPO), user: { login: BOT }, author_association: "NONE" })));
    expect(await record(REPO, [replayed], { dryRun: false, cap: 20 }, quiet, gh.api)).toBe(0);
    expect(sightingsIn(gh.comments.get(41)!, "scripts/a.test.ts").map(({ run }) => run).sort()).toEqual([historical.run, replayed.run].sort());
    expect(gh.issues.find(({ number }) => number === 45)?.state).toBe("closed");
  });

  it("leaves a twin open when its comments cannot be read", async () => {
    const gh = new FakeGitHub();
    owned(gh, 41, "scripts/a.test.ts");
    owned(gh, 45, "scripts/a.test.ts");
    gh.unreadable.add(45);
    expect(await record(REPO, [sighting("scripts/a.test.ts")], { dryRun: false, cap: 20 }, quiet, gh.api)).toBe(1);
    expect(gh.issues.find(({ number }) => number === 45)?.state).toBe("open");
  });

  it("takes no issue it did not open, however it is labelled, and opens its own", async () => {
    const gh = new FakeGitHub();
    owned(gh, 41, "scripts/a.test.ts", "someone");
    await record(REPO, [sighting("scripts/a.test.ts")], { dryRun: false, cap: 20 }, quiet, gh.api);
    expect(gh.comments.has(41)).toBe(false);
    expect(gh.comments.get(100)?.length).toBe(1);
  });

  it("writes nothing on an issue whose comments it cannot read, counts it, and still records the others", async () => {
    const gh = new FakeGitHub();
    owned(gh, 41, "scripts/a.test.ts");
    owned(gh, 42, "scripts/b.test.ts");
    gh.unreadable.add(41);
    expect(await record(REPO, [sighting("scripts/a.test.ts"), sighting("scripts/b.test.ts")], { dryRun: false, cap: 20 }, quiet, gh.api)).toBe(1);
    expect(gh.comments.has(41)).toBe(false);
    expect(gh.comments.get(42)?.length).toBe(1);
  });

  it("comments each seed that broke a property file on its one issue, and nothing more when the run is recorded again", async () => {
    const gh = new FakeGitHub();
    const seeded = (seed: string) => sightingsOf({ ...flakeRecord("unit", "apps/tui/model/keymap.property.test.ts", ["keymap > holds"], {}), retry: "not-rerun", seed }, "soak", origin(9))[0]!;
    const both = [seeded("MODEL_SEED=1"), seeded("MODEL_SEED=2")];
    expect(await record(REPO, both, { dryRun: false, cap: null }, quiet, gh.api)).toBe(0);
    expect(gh.issues.length).toBe(1);
    expect(sightingsIn(gh.comments.get(100)!, "apps/tui/model/keymap.property.test.ts").map(({ seed }) => seed)).toEqual(["MODEL_SEED=1", "MODEL_SEED=2"]);
    await record(REPO, both, { dryRun: false, cap: null }, quiet, gh.api);
    expect(gh.comments.get(100)!.length).toBe(2);
  });

  it("writes no sighting on an issue it could not reopen, so that a replay reopens it and writes it then", async () => {
    const gh = new FakeGitHub();
    Object.assign(owned(gh, 41, "scripts/a.test.ts"), { state: "closed" });
    const api: Api = async (args, options) => { if (args.includes("PATCH")) throw new Error("HTTP 502"); return gh.api(args, options); };
    expect(await record(REPO, [sighting("scripts/a.test.ts")], { dryRun: false, cap: 20 }, quiet, api)).toBe(1);
    expect(gh.comments.has(41)).toBe(false);
    await record(REPO, [sighting("scripts/a.test.ts")], { dryRun: false, cap: 20 }, quiet, gh.api);
    expect([gh.issues[0]!.state, gh.comments.get(41)?.length]).toEqual(["open", 1]);
  });

  it("reopens a closed issue seen again", async () => {
    const gh = new FakeGitHub();
    Object.assign(owned(gh, 41, "scripts/a.test.ts"), { state: "closed" });
    await record(REPO, [sighting("scripts/a.test.ts")], { dryRun: false, cap: 20 }, quiet, gh.api);
    expect(gh.issues[0]!.state).toBe("open");
  });
});

describe("reading a run", () => {
  const job = (id: number, name: string, conclusion = "success") => ({ id, name, conclusion, runner_name: "vm-pen-cc-05", completed_at: "2026-12-10T10:00:00Z" });
  const warning = (...records: ReturnType<typeof flakeRecord>[]) => [{ title: "Flaky test recorded", message: ["head", ...records.flatMap(recordLines)].join("\n") }];
  const run = (overrides: Record<string, unknown> = {}) => ({ id: 7, name: "CI", event: "pull_request", head_sha: "def", head_branch: "fix", created_at: AT, repository: { full_name: REPO }, head_repository: { full_name: REPO }, ...overrides });

  it("takes each sighting's run, attempt, event, commit, runner and time from GitHub, and keeps the jobs it could read", async () => {
    const gh = new FakeGitHub();
    gh.runs.set("7", run());
    gh.jobs.set("7/1", [job(1, "Fast checks"), job(2, "Integration tests (1/3)")]);
    gh.annotations.set(1, warning({ ...flakeRecord("unit", "scripts/a.test.ts", ["t"], {}), run: "https://github.com/evil/x/actions/runs/1", runner: "@who", sha: "forged" }));
    gh.annotations.set(2, new Error("HTTP 502"));
    const { sightings, partial } = await runSightings(REPO, "7", 1, quiet, gh.api);
    expect(partial).toBe(1);
    expect(sightings).toEqual([expect.objectContaining({
      test: "scripts/a.test.ts > t", run: `https://github.com/${REPO}/actions/runs/7/attempts/1`, attempt: 1, event: "pull_request", sha: "def", runner: "vm-pen-cc-05", hostType: "pen-vm", at: "2026-12-10T10:00:00Z", source: "ci",
    })]);
  });

  it("takes a failed soak job's records from its log when its warnings cannot be read", async () => {
    const gh = new FakeGitHub();
    gh.runs.set("7", run({ name: "Soak", event: "workflow_dispatch", head_branch: "main" }));
    gh.jobs.set("7/1", [...Array.from({ length: 10 }, (_, n) => job(20 + n, `Soak (browser ${n})`, "failure")), job(11, "Soak (zoom card)", "failure")]);
    for (let n = 0; n < 10; n++) gh.logs.set(20 + n, "nothing recorded");
    gh.annotations.set(11, new Error("HTTP 502"));
    gh.logs.set(11, `2026-12-10T00:00:00Z [zoom] ${recordLines(flakeRecord("browser", "scripts/composer-draft-demo-regression.ts", [], {}, null, "failed"))[0]}`);
    const { sightings, partial, soak } = await runSightings(REPO, "7", 1, quiet, gh.api);
    expect([soak, partial]).toEqual([true, 1]);
    expect(sightings.map(({ test, source }) => [test, source])).toEqual([["scripts/composer-draft-demo-regression.ts", "soak"]]);
  });

  it("reads no log of a soak part cancelled before it started, and keeps the records of one cancelled while it ran", async () => {
    const gh = new FakeGitHub();
    gh.runs.set("7", run({ name: "Soak", event: "workflow_dispatch", head_branch: "main" }));
    gh.jobs.set("7/1", [{ ...job(30, "Soak (browser 1)", "cancelled"), started_at: null }, { ...job(31, "Soak (tui seeds)", "cancelled"), started_at: AT }]);
    gh.logs.set(31, `2026-12-10T00:00:00Z ${recordLines(flakeRecord("unit", "apps/tui/model/keymap.property.test.ts", ["keymap > holds"], {}, null, "failed"))[0]}`);
    // GitHub has no log of a job that never started
    const api: Api = async (args, options) => { if (args[1] === `repos/${REPO}/actions/jobs/30/logs`) throw new Error("HTTP 404"); return gh.api(args, options); };
    const { sightings, partial } = await runSightings(REPO, "7", 1, quiet, api);
    expect(partial).toBe(0);
    expect(sightings.map(({ test }) => test)).toEqual(["apps/tui/model/keymap.property.test.ts > keymap > holds"]);
  });

  it("reads nothing of a fork's run, nor of a soak run that is not main's", async () => {
    const gh = new FakeGitHub();
    gh.runs.set("7", run({ head_repository: { full_name: "someone/r" } }));
    expect((await runSightings(REPO, "7", 1, quiet, gh.api)).sightings).toEqual([]);
    gh.runs.set("7", run({ name: "Soak", event: "workflow_dispatch", head_branch: "fix" }));
    gh.jobs.set("7/1", [job(1, "Soak (unit)")]);
    gh.annotations.set(1, warning(flakeRecord("unit", "scripts/a.test.ts", ["t"], {})));
    expect((await runSightings(REPO, "7", 1, quiet, gh.api)).sightings).toEqual([]);
    gh.runs.set("7", run({ name: "Soak", event: "workflow_dispatch", head_branch: "main" }));
    expect((await runSightings(REPO, "7", 1, quiet, gh.api)).sightings.map(({ source }) => source)).toEqual(["soak"]);
  });

  it("keeps the warnings' records when the job's log was cut before its record lines, and counts the cut", async () => {
    const gh = new FakeGitHub();
    gh.runs.set("7", run());
    gh.jobs.set("7/1", [job(1, "Fast checks")]);
    gh.annotations.set(1, [...warning(flakeRecord("unit", "scripts/a.test.ts", ["t"], {})), { title: "Flaky test recorded", message: "ovis-flake-more: 3 more records are in the job's log" }]);
    gh.logs.set(1, `2026-12-10T00:00:00Z lots of output\n${CUT_MARK}`);
    const { sightings, partial } = await runSightings(REPO, "7", 1, quiet, gh.api);
    expect(sightings.map(({ test }) => test)).toEqual(["scripts/a.test.ts > t"]);
    expect(partial).toBe(1);
  });

  it("downloads a job's log once for its records and its FAILED lines", async () => {
    const gh = new FakeGitHub();
    gh.runs.set("7", run());
    gh.jobs.set("7/1", [job(1, "Fast checks", "failure")]);
    gh.jobs.set("7/2", [job(11, "Fast checks")]);
    gh.annotations.set(1, [{ title: "Flaky test recorded", message: "ovis-flake-more: 3 more records are in the job's log" }]);
    gh.logs.set(1, "2026-12-10T00:00:00Z FAILED scripts/a.test.ts");
    let downloads = 0;
    const api: Api = async (args, options) => { if (/\/jobs\/1\/logs$/.test(args[1] ?? "")) downloads++; return gh.api(args, options); };
    const { sightings } = await runSightings(REPO, "7", 2, quiet, api);
    expect([downloads, sightings.map(({ test }) => test)]).toEqual([1, ["scripts/a.test.ts"]]);
  });

  it("counts a job that passed rerun once: not again for a browser script its failed attempt recorded", async () => {
    const gh = new FakeGitHub();
    gh.runs.set("7", run());
    gh.jobs.set("7/1", [job(1, "Browser regression (other scripts 1/4)", "failure"), job(2, "Fast checks", "failure")]);
    gh.jobs.set("7/2", [job(11, "Browser regression (other scripts 1/4)"), job(12, "Fast checks")]);
    gh.annotations.set(1, warning(flakeRecord("browser", "scripts/x-regression.ts", [], {})));
    gh.logs.set(1, "2026-12-10T00:00:00Z FLAKY scripts/x-regression.ts: failed, then passed when run again");
    gh.logs.set(2, "2026-12-10T00:00:00Z FAILED scripts/a.test.ts");
    const { sightings } = await runSightings(REPO, "7", 2, quiet, gh.api);
    expect(sightings.map(({ test, attempt }) => [test, attempt])).toEqual([["scripts/a.test.ts", 1]]);
  });
});
