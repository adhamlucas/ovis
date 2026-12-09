import { ENTRIES, type EntryName, ROOT } from "../host/platform/entries.ts";

const RUN: Record<EntryName, () => Promise<unknown>> = {
  serve: () => import("../host/index.ts").then((entry) => entry.serve()),
  managed: () => import("../host/managed.ts").then((entry) => entry.runManaged()),
  supervisor: () => import("../host/supervisor.ts").then((entry) => entry.runSupervisor(process.env["OVIS_SOURCE_ROOT"] || ROOT)),
  "launch-plan": () => import("../host/launch-plan.ts").then((entry) => entry.runLaunchPlan()),
  remote: () => import("../host/remote-entry.ts"),
  machine: () => import("../host/machine-entry.ts"),
  plugin: () => import("./plugin-entry.ts").then((entry) => entry.runPluginEntry()),
  askpass: () => import("../host/ssh-askpass.ts"),
  "windows-launch": () => import("../host/windows-launch.ts"),
  "approval-hook": () => import("../host/approvals/relay.ts").then((entry) => entry.runApprovalRelay()),
  tui: () => import("./tui-entry.ts"),
};

const USAGE = `usage: ovis-server <${Object.keys(ENTRIES).join("|")}> [arguments]`;
// these answer -h and --help themselves, each with its own usage; askpass's argument is the prompt ssh asks, never a flag
const OWN_HELP: ReadonlySet<string> = new Set<EntryName>(["askpass", "plugin", "remote", "tui"]);
const isHelp = (argument: string | undefined) => argument === "-h" || argument === "--help";

const name = process.argv[2];
if (name === undefined || !Object.hasOwn(ENTRIES, name)) {
  console.error(USAGE);
  process.exit(2);
}
const rest = process.argv.slice(3);
if (!OWN_HELP.has(name) && (name === "serve" ? rest.some(isHelp) : isHelp(rest[0]))) {
  console.log(USAGE);
  process.exit(0);
}
if (name === "serve") {
  const unknown = (await import("../host/account/local-confirm.ts")).unknownServeArgument(rest);
  if (unknown !== undefined) {
    console.error(`ovis-server serve: unknown argument ${unknown}\n${USAGE}`);
    process.exit(2);
  }
}
process.argv.splice(2, 1);
await RUN[name as EntryName]();
