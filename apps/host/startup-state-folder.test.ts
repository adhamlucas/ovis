import { afterEach, expect, it } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { saveRuntime } from "./herdr-core/runtime-file.ts";

/** processes a test started, killed by the handle it recorded and awaited after it however it ended */
const started: { kill: () => Promise<void> }[] = [];
let cleanup = () => {};
afterEach(async () => {
  for (const child of started.splice(0)) await child.kill();
  cleanup();
  cleanup = () => {};
});

/**
 * An isolated PC under /tmp: a home with no herdr and no Herdr app, a PATH that holds only this PC's own bin (an hc
 * stand-in named in OVIS_HC_BIN that is not there until a test writes one, and a link to the bun running the tests), and
 * no HERDR_, HC_ or OVIS_ variable but the test's own. Nothing of the machine's PATH: a CI image keeps herdr beside bun in
 * /usr/local/bin, which would read as herdr's TUI on this PC. /tmp, as discovery runs an hc only where every folder
 * above it is safe, which a shared TMPDIR need not be.
 */
function pc() {
  const dir = mkdtempSync("/tmp/ovis-startup-state-");
  cleanup = () => rmSync(dir, { recursive: true, force: true });
  const bin = join(dir, "bin");
  const home = join(dir, "home");
  for (const folder of [bin, home, join(dir, "run")]) mkdirSync(folder, { recursive: true, mode: 0o700 });
  symlinkSync(process.execPath, join(bin, "bun"));
  const port = 20_000 + Math.floor(Math.random() * 40_000);
  const env = {
    PATH: bin, HOME: home, SHELL: "/bin/sh", LANG: "C.UTF-8",
    XDG_CONFIG_HOME: join(home, ".config"), XDG_STATE_HOME: join(home, ".local", "state"), XDG_RUNTIME_DIR: join(dir, "run"),
    OVIS_STATE_DIR: join(dir, "state"), OVIS_HC_BIN: join(bin, "hc"), HOST: "127.0.0.1", PORT: String(port),
  };
  return { dir, bin, port, env, state: join(dir, "state") };
}

/**
 * The real server, run until it exits or says it listens: whether it refused to start. One that listens is stopped by its
 * own handle there, or, with `stay`, left running until the test ends.
 */
async function serve(env: Record<string, string>, { stay = false } = {}): Promise<{ code: number | null; listened: boolean; stderr: string }> {
  const server = Bun.spawn([process.execPath, join(import.meta.dir, "index.ts")], { env, stdin: "ignore", stdout: "pipe", stderr: "pipe", timeout: 60_000 });
  started.push({ kill: async () => { server.kill(); await server.exited; } });
  const stderr = new Response(server.stderr).text();
  let said = "";
  const listening = (async () => {
    for await (const chunk of server.stdout) {
      said += new TextDecoder().decode(chunk);
      if (said.includes("Ovis listening on ")) return true;
    }
    return false;
  })();
  const listened = await Promise.race([listening, server.exited.then(() => false)]);
  if (listened && stay) return { code: null, listened, stderr: "" };
  if (listened) server.kill();
  return { code: await server.exited, listened, stderr: await stderr };
}

/** another process holding the folder's lock, as a server serving herdr-core from it does, until it is killed */
async function holding(folder: string): Promise<void> {
  const holder = Bun.spawn([process.execPath, "-e", `const { holdFolderForLife } = await import(${JSON.stringify(join(import.meta.dir, "platform", "owner-guard.ts"))});\nholdFolderForLife(${JSON.stringify(folder)});\nconsole.log("held");\nfor await (const _ of Bun.stdin.stream()) {}`], { stdin: "pipe", stdout: "pipe", stderr: "inherit" });
  started.push({ kill: async () => { holder.kill("SIGKILL"); await holder.exited; } });
  const reader = holder.stdout.getReader();
  let text = "";
  while (!text.includes("\n")) {
    const { value, done } = await reader.read();
    if (done) break;
    text += new TextDecoder().decode(value);
  }
  reader.releaseLock();
  expect(text).toBe("held\n");
}

const savedCore = (state: string, port: number) => saveRuntime(state, port, { runtime: "herdr-core", previous: "herdr" });

it.skipIf(process.platform === "win32")("exits, writing nothing, when another Ovis holds the state folder and the saved herdr-core is missing", async () => {
  const { port, env, state } = pc();
  mkdirSync(state, { mode: 0o700 });
  savedCore(state, port);
  await holding(state);
  const before = readdirSync(state);
  const run = await serve(env);
  expect({ code: run.code, listened: run.listened, entries: readdirSync(state) }).toEqual({ code: 1, listened: false, entries: before });
  expect(run.stderr).toContain("Another Ovis owns this state directory");
}, 90_000);

/**
 * A herdr-core found on the PC (the Herdr app's trace, and an hc that answers the server's first `--version`) that is
 * gone by the start; asked again, the stand-in runs `then` before it answers as no hc does.
 */
function foundThenGone(home: string, bin: string, then = ""): void {
  mkdirSync(join(home, ".local", "share", "herdr-app"), { recursive: true });
  const asked = join(bin, "asked");
  writeFileSync(join(bin, "hc"), `#!/bin/sh\nif [ "$1" = --version ] && [ ! -e '${asked}' ]; then : > '${asked}'; echo 'hc 0.1.23'; exit 0; fi\n${then}\nexit 1\n`, { mode: 0o700 });
}

it.skipIf(process.platform === "win32")("exits, writing nothing, when another Ovis holds the state folder and the herdr-core found on the PC is gone by the start", async () => {
  const { bin, env, state } = pc();
  mkdirSync(state, { mode: 0o700 });
  foundThenGone(env.HOME, bin);
  await holding(state);
  const run = await serve(env);
  // the server chose the herdr-core it found, and fell back only after its start found it gone
  expect(run.stderr).toContain("The herdr-core found on this PC");
  expect({ code: run.code, listened: run.listened, entries: readdirSync(state) }).toEqual({ code: 1, listened: false, entries: [] });
  expect(run.stderr).toContain("Another Ovis owns this state directory");
}, 90_000);

it.skipIf(process.platform === "win32")("exits, writing nothing through it, when the herdr-core found on the PC is gone by the start and the folder is a link by then", async () => {
  const { dir, bin, env, state } = pc();
  const target = join(dir, "target");
  mkdirSync(state, { mode: 0o700 });
  mkdirSync(target, { mode: 0o700 });
  foundThenGone(env.HOME, bin, `if [ ! -L '${state}' ]; then /bin/mv '${state}' '${state}.real' && /bin/ln -s '${target}' '${state}'; fi`);
  const run = await serve(env);
  // the server chose the herdr-core it found, its start asked the stand-in again, and the swap ran
  expect({ found: run.stderr.includes("The herdr-core found on this PC"), swapped: existsSync(`${state}.real`) }).toEqual({ found: true, swapped: true });
  expect({ code: run.code, listened: run.listened, entries: readdirSync(target) }).toEqual({ code: 1, listened: false, entries: [] });
}, 90_000);

it.skipIf(process.platform === "win32")("exits, writing nothing through it, when the state folder is a link by the time the first writer runs", async () => {
  const { dir, bin, port, env, state } = pc();
  const target = join(dir, "target");
  mkdirSync(state, { mode: 0o700 });
  mkdirSync(target, { mode: 0o700 });
  savedCore(state, port);
  // asked for its version by the start, it swaps the real folder for a link, then answers as no hc does
  writeFileSync(join(bin, "hc"), `#!/bin/sh\nif [ ! -L '${state}' ]; then /bin/mv '${state}' '${state}.real' && /bin/ln -s '${target}' '${state}'; fi\nexit 1\n`, { mode: 0o700 });
  const run = await serve(env);
  expect({ code: run.code, listened: run.listened, entries: readdirSync(target) }).toEqual({ code: 1, listened: false, entries: [] });
}, 90_000);

it.skipIf(process.platform === "win32")("exits, writing nothing through it, when herdr is chosen and the state folder is a link, however it is spelled", async () => {
  const { dir, env, state } = pc();
  const target = join(dir, "target");
  mkdirSync(target, { mode: 0o700 });
  symlinkSync(target, state);
  // a trailing slash names the folder a link points to: the link itself is what is refused, either way
  for (const spelling of [state, `${state}/`, `${state}//`]) {
    const run = await serve({ ...env, OVIS_STATE_DIR: spelling });
    expect({ spelling, code: run.code, listened: run.listened, entries: readdirSync(target) }).toEqual({ spelling, code: 1, listened: false, entries: [] });
  }
}, 90_000);

it.skipIf(process.platform === "win32")("exits, writing nothing anywhere, when the state folder's spelling names one folder to a lookup and another to a join", async () => {
  const { dir, env } = pc();
  const target = join(dir, "target");
  const deep = join(dir, "a", "b");
  mkdirSync(target, { mode: 0o700 });
  mkdirSync(deep, { recursive: true, mode: 0o700 });
  symlinkSync(deep, join(dir, "up"));
  symlinkSync(target, join(dir, "linked"));
  // a lookup follows `up` to a/b before its `..`, to a/state; a join drops `up/..` first, to <dir>/state. And a trailing
  // `/.` is looked up as the folder `linked` points to, where a join names the link itself
  for (const spelling of [`${join(dir, "up")}/../state`, `${join(dir, "linked")}/.`]) {
    const run = await serve({ ...env, OVIS_STATE_DIR: spelling });
    expect({ spelling, code: run.code, listened: run.listened, lookedUp: existsSync(join(dir, "a", "state")), joined: existsSync(join(dir, "state")), target: readdirSync(target) })
      .toEqual({ spelling, code: 1, listened: false, lookedUp: false, joined: false, target: [] });
  }
}, 90_000);

it.skipIf(process.platform === "win32")("exits, making nothing, when XDG_CONFIG_HOME names the state folder with a `..`, and takes it unused or without one", async () => {
  const { dir, env, port } = pc();
  const deep = join(dir, "a", "b");
  mkdirSync(deep, { recursive: true, mode: 0o700 });
  symlinkSync(deep, join(dir, "up"));
  const { OVIS_STATE_DIR: override, ...xdgOnly } = env;
  // a join drops `up/..` to <dir>/cfg, where a lookup goes through up to <dir>/a/cfg: neither may be made
  const refused = await serve({ ...xdgOnly, XDG_CONFIG_HOME: `${join(dir, "up")}/../cfg` });
  expect({ code: refused.code, listened: refused.listened, joined: existsSync(join(dir, "cfg")), lookedUp: existsSync(join(dir, "a", "cfg")) })
    .toEqual({ code: 1, listened: false, joined: false, lookedUp: false });
  expect(refused.stderr).toContain("XDG_CONFIG_HOME");
  // OVIS_STATE_DIR names the folder: an XDG_CONFIG_HOME it does not use is not looked at
  const overridden = await serve({ ...env, XDG_CONFIG_HOME: `${join(dir, "up")}/../cfg` });
  // a symlinked ancestor with no `.` or `..` stays a good spelling
  const linkedParent = await serve({ ...xdgOnly, PORT: String(port + 1), XDG_CONFIG_HOME: join(dir, "up", "cfg") });
  expect({ overridden: overridden.listened, override: existsSync(override), linkedParent: linkedParent.listened }).toEqual({ overridden: true, override: true, linkedParent: true });
}, 90_000);

it.skipIf(process.platform === "win32")("exits, writing nothing, when herdr is chosen and another Ovis serving herdr-core holds the state folder", async () => {
  const { env, state } = pc();
  mkdirSync(state, { mode: 0o700 });
  await holding(state);
  const run = await serve(env);
  expect({ code: run.code, listened: run.listened, entries: readdirSync(state) }).toEqual({ code: 1, listened: false, entries: [] });
  expect(run.stderr).toContain("Another Ovis owns this state directory");
}, 90_000);

it.skipIf(process.platform === "win32")("lets two servers that serve herdr share one state folder", async () => {
  const { env, port } = pc();
  const first = await serve(env, { stay: true });
  const second = await serve({ ...env, PORT: String(port + 1) }, { stay: true });
  expect({ first: first.listened, second: second.listened }).toEqual({ first: true, second: true });
}, 90_000);
