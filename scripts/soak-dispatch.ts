/**
 * When a soak run of main (.github/workflows/soak.yml) may take the CI-only VM runners, and how many of them.
 *   bun scripts/soak-dispatch.ts dispatch --repo owner/name [--dry-run]
 *       a timer on the maintainer's PC, every 20 minutes: starts a soak run when the runners can spare it
 *   bun scripts/soak-dispatch.ts admit --repo owner/name --run <id>
 *       soak.yml's first job, on a Linux pool runner: asks again at the moment the run starts, prints `slots=<n>`
 *       for its matrix, `slots=0` when the runners cannot spare one (its soak jobs are then skipped, and a run whose soak
 *       jobs never started counts as no run, scripts/flake-ledger.ts ranTests)
 * Both read the VM heartbeat, the repository variable CI_VM_RUNNERS (`<epoch> <online> <idle> <idle CI-only>`, written
 * by the runners' heartbeat every few minutes), and the jobs GitHub has now that a CI-only VM may take, those asking for
 * its own label (ovis-vm-ci) or the Linux runners' common one (ovis-linux), which it carries too: those
 * queued, and those started since the heartbeat counted (since HEARTBEAT_AHEAD_S before its stamp, the most its clock may
 * run ahead of GitHub's), are taken from its idle count. A soak may run only when:
 * - the heartbeat is four whole numbers, idle CI-only <= idle <= online, at most HEARTBEAT_MAX_AGE_S old and not ahead
 *   of this clock by more than HEARTBEAT_AHEAD_S;
 * - at least MIN_IDLE CI-only runners are free, of which it takes half (its `slots`, the most soak jobs at once);
 * - no merge queue run of CI is queued or running (a queue batch is about to want those runners);
 * - no other soak run is queued or running.
 * The runs and jobs are read from GitHub's status lists and from its newest runs unfiltered, which list a run the
 * status lists can miss for a minute or two (scripts/ci-runner-route.sh). This is a check at two moments, not a
 * reservation: a merge queue batch that arrives after admission waits for the soak's jobs like any other job.
 */
import { parseArgs } from "node:util";
import { gh } from "./ci-flakes.ts";

export const HEARTBEAT_MAX_AGE_S = 600;
export const HEARTBEAT_AHEAD_S = 60;
export const MIN_IDLE = 4;
export const CI_ONLY_LABEL = "ovis-vm-ci";
/** The Linux runners' common label: the CI-only VMs carry it too, so a job asking for it may take one (scripts/ci-runner-route.sh). */
export const COMMON_LABEL = "ovis-linux";

export interface Heartbeat {
  readonly epoch: number;
  readonly online: number;
  readonly idle: number;
  readonly idleCi: number;
}

/** The heartbeat's four counts, or why it cannot be used. */
export function parseHeartbeat(text: string | null): Heartbeat | string {
  const fields = (text ?? "").trim().split(" ");
  if (fields.length !== 4 || !fields.every((field) => /^\d{1,12}$/.test(field))) return `no heartbeat of four whole numbers: ${JSON.stringify(text)}`;
  const [epoch, online, idle, idleCi] = fields.map(Number) as [number, number, number, number];
  if (!(idleCi <= idle && idle <= online)) return `a heartbeat that does not add up: ${JSON.stringify(text)}`;
  return { epoch, online, idle, idleCi };
}

/** What GitHub has now that the heartbeat does not count. */
export interface Activity {
  /** jobs for the CI-only label, queued */
  readonly ciQueued: number;
  /** jobs for the CI-only label that started at or after the heartbeat counted */
  readonly ciStartedSince: number;
  readonly queueRuns: number;
  readonly soakRuns: number;
}

export type Decision = { readonly start: true; readonly slots: number; readonly why: string } | { readonly start: false; readonly why: string };

export function decide(heartbeat: Heartbeat | string, nowMs: number, activity: Activity): Decision {
  if (typeof heartbeat === "string") return { start: false, why: heartbeat };
  const ageMs = nowMs - heartbeat.epoch * 1000;
  if (ageMs > HEARTBEAT_MAX_AGE_S * 1000) return { start: false, why: `the heartbeat is ${Math.floor(ageMs / 1000)}s old` };
  if (-ageMs > HEARTBEAT_AHEAD_S * 1000) return { start: false, why: `the heartbeat is ${Math.ceil(-ageMs / 1000)}s ahead of this clock` };
  if (activity.queueRuns > 0) return { start: false, why: `${activity.queueRuns} merge queue runs of CI queued or running` };
  if (activity.soakRuns > 0) return { start: false, why: "another soak run is queued or running" };
  const free = heartbeat.idleCi - activity.ciQueued - activity.ciStartedSince;
  if (free < MIN_IDLE) return { start: false, why: `${free} CI-only runners free (${heartbeat.idleCi} idle, ${activity.ciQueued} jobs queued for them, ${activity.ciStartedSince} started since), fewer than ${MIN_IDLE}` };
  return { start: true, slots: Math.floor(free / 2), why: `${free} CI-only runners free` };
}

export interface Run {
  readonly id: number;
  readonly path: string;
  readonly event: string;
  readonly status: string;
  readonly updated_at: string;
}

export interface JobInfo {
  readonly status: string;
  readonly labels: readonly string[];
  readonly started_at: string | null;
}


export type Gh = (args: string[]) => Promise<string>;

/**
 * Every run queued or in progress: the status lists, every page, and the newest page of runs unfiltered, which holds a
 * run the status lists can miss for a minute or two. A run they say is active counts however long ago it was updated.
 */
export async function activeRuns(repo: string, api: Gh = gh): Promise<Run[]> {
  const [running, queued, newest] = await Promise.all([
    api(["api", `repos/${repo}/actions/runs?status=in_progress&per_page=100`, "--paginate", "--slurp"]),
    api(["api", `repos/${repo}/actions/runs?status=queued&per_page=100`, "--paginate", "--slurp"]),
    api(["api", `repos/${repo}/actions/runs?per_page=100`]),
  ]);
  const pages = [...(JSON.parse(running) as { workflow_runs: Run[] }[]), ...(JSON.parse(queued) as { workflow_runs: Run[] }[]), JSON.parse(newest) as { workflow_runs: Run[] }];
  const runs = new Map<number, Run>();
  for (const run of pages.flatMap((page) => page.workflow_runs)) {
    if (run.status === "queued" || run.status === "in_progress") runs.set(run.id, run);
  }
  return [...runs.values()];
}

/**
 * The jobs a CI-only VM may take (its own label or the common one) the heartbeat did not count: those queued, and those that started at or after its stamp less
 * HEARTBEAT_AHEAD_S (its clock may run that far ahead of GitHub's, so a job it saw start may look later than its stamp).
 */
export function ciJobs(jobs: readonly JobInfo[], heartbeat: Heartbeat | string): { ciQueued: number; ciStartedSince: number } {
  const since = typeof heartbeat === "string" ? Number.NEGATIVE_INFINITY : (heartbeat.epoch - HEARTBEAT_AHEAD_S) * 1000;
  let ciQueued = 0;
  let ciStartedSince = 0;
  for (const job of jobs.filter((candidate) => candidate.labels.some((label) => [CI_ONLY_LABEL, COMMON_LABEL].includes(label.toLowerCase())))) {
    if (job.status === "queued") ciQueued++;
    else if (job.status === "in_progress" && job.started_at !== null && Date.parse(job.started_at) >= since) ciStartedSince++;
  }
  return { ciQueued, ciStartedSince };
}

/** What GitHub has now beside the heartbeat; the run `self` (an admitting soak run) is not counted. */
export async function activity(repo: string, heartbeat: Heartbeat | string, self: number | null = null, api: Gh = gh): Promise<Activity> {
  const runs = (await activeRuns(repo, api)).filter((run) => run.id !== self);
  const jobs: JobInfo[] = [];
  for (const run of runs) {
    jobs.push(...(JSON.parse(await api(["api", `repos/${repo}/actions/runs/${run.id}/jobs?filter=latest&per_page=100`, "--paginate", "--slurp"])) as { jobs: JobInfo[] }[]).flatMap((page) => page.jobs));
  }
  return {
    ...ciJobs(jobs, heartbeat),
    queueRuns: runs.filter((run) => run.path === ".github/workflows/ci.yml" && run.event === "merge_group").length,
    soakRuns: runs.filter((run) => run.path === ".github/workflows/soak.yml").length,
  };
}

async function main(): Promise<void> {
  const [command] = process.argv.slice(2);
  const { values } = parseArgs({ args: process.argv.slice(3), options: { repo: { type: "string" }, run: { type: "string" }, "dry-run": { type: "boolean", default: false } } });
  const repo = values.repo;
  if (!repo || (command !== "dispatch" && command !== "admit")) throw new Error("Usage: bun scripts/soak-dispatch.ts dispatch|admit --repo owner/name [--run <id>] [--dry-run]");
  const self = command === "admit" ? Number(values.run) : null;
  if (command === "admit" && !Number.isSafeInteger(self)) throw new Error("admit needs --run <this run's id>");
  // in a run, the variable is the workflow's own copy (the job token cannot read variables); on the PC it is asked for
  let text = process.env["CI_VM_RUNNERS"] ?? null;
  if (command === "dispatch") {
    try { text = (await gh(["api", `repos/${repo}/actions/variables/CI_VM_RUNNERS`, "--jq", ".value"])).trim(); } catch { text = null; }
  }
  const heartbeat = parseHeartbeat(text);
  // admission that cannot see the runners fails, and admits nothing
  const seen = await activity(repo, heartbeat, self);
  // the clock read after the lists, so that their time does not age the heartbeat unseen
  const decision = decide(heartbeat, Date.now(), seen);
  const stamp = new Date().toISOString();
  if (command === "admit") {
    if (decision.start) { console.log(`slots=${decision.slots}`); console.error(`soak: admitted with ${decision.slots} slots, ${decision.why}`); return; }
    console.error(`soak: refused, ${decision.why}; its soak jobs are skipped`);
    console.log("slots=0");
    return;
  }
  if (!decision.start) { console.log(`${stamp} soak: skipped, ${decision.why}`); return; }
  if (!values["dry-run"]) await gh(["workflow", "run", "soak.yml", "--repo", repo, "--ref", "main"], { attempts: 1 });
  console.log(`${stamp} soak: ${values["dry-run"] ? "would start" : "started"}, ${decision.why}`);
}

if (import.meta.main) {
  main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}
