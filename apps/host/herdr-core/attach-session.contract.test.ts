import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { corePids, isolatedHcEnv, stopTestCores } from "../../../scripts/test-hc.ts";
import type { ServerMessage } from "../../../packages/protocol/protocol.ts";
import { connectionData } from "../core/connections.ts";
import { createTerminalRegistry } from "../core/terminals.ts";
import { ping, workspaceCreate } from "../herdr/client.ts";
import { resetPtyHostForTests, rustSidecar } from "../pty/host.ts";
import { attachableIdentity, sidecarAvailable } from "../pty/sidecar.ts";
import { CoreAttachSession } from "./attach-session.ts";
import { hcVersion } from "./discovery.ts";
import { startRuntime } from "./runtime.ts";

/**
 * On herdr-core a pane's live terminal is a stream on the server's own hc connection, so it needs no PTY host:
 * with the host's lookup finding none (its binary named where nothing is), the server still offers the live
 * terminal, and an attach through its terminal registry shows what runs in the pane.
 */
const bin = process.env["OVIS_TEST_HC_BIN"];
const TEST_MS = 60_000;
const WAIT_MS = 10_000;
const MARK = "H05-ready";

describe.skipIf(!bin || process.platform === "win32")("a herdr-core attach where no PTY host can run", () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "an-")));
  let env: Record<string, string> = {};
  let pids: number[] = [];
  let runtime: Awaited<ReturnType<typeof startRuntime>> = null;
  const saved = Object.fromEntries(["OVIS_HC_ENV", "OVIS_HC_BIN", "OVIS_RUNTIME", "HERDR_SOCKET", "OVIS_PTY_SIDECAR_BIN"].map((name) => [name, process.env[name]]));

  beforeAll(async () => {
    const version = await hcVersion(bin!, process.env, 10_000);
    if (version === null) throw new Error(`${bin} --version named no hc version`);
    for (const sub of ["state", "config", "run", "home", "ovis-state"]) mkdirSync(join(root, sub), { mode: 0o700 });
    env = isolatedHcEnv(root, { PATH: "/usr/bin:/bin", SHELL: "/bin/sh" });
    process.env["OVIS_HC_ENV"] = JSON.stringify(env);
    process.env["OVIS_HC_BIN"] = bin!;
    process.env["OVIS_RUNTIME"] = "herdr-core";
    // the host's lookup runs its check on this path, which holds nothing: no PTY host
    process.env["OVIS_PTY_SIDECAR_BIN"] = join(root, "no-pty-host");
    resetPtyHostForTests();
    runtime = await startRuntime(join(root, "ovis-state"), async () => ({ bin: bin!, version }));
    if (!runtime) throw new Error("the herdr-core runtime did not start");
    pids = await corePids(bin!, env);
  }, TEST_MS);

  afterAll(async () => {
    // each stop is tried whatever the other did; the folder goes only when no core was made in it, or its stop
    // proved nothing left there: a core whose stop did not answer keeps its socket and folder for a later cleanup
    const coreMade = Boolean(env["HC_SOCKET"]);
    let stopped: Awaited<ReturnType<typeof stopTestCores>> | null = null;
    let failed: unknown = null;
    try { await runtime?.stop(); } catch (error) { failed = error; }
    try { if (coreMade) stopped = await stopTestCores(bin!, [{ env, pids }]); } catch (error) { failed ??= error; }
    for (const [name, value] of Object.entries(saved)) if (value === undefined) delete process.env[name]; else process.env[name] = value;
    resetPtyHostForTests();
    if (!coreMade || (stopped !== null && stopped.unproven.length === 0 && stopped.socketsLeft.length === 0)) rmSync(root, { recursive: true, force: true });
    if (failed !== null) throw failed;
    if (stopped !== null) expect({ killed: stopped.killed, unproven: stopped.unproven, socketsLeft: stopped.socketsLeft }).toEqual({ killed: [], unproven: [], socketsLeft: [] });
  }, TEST_MS);

  it("finds no PTY host", () => {
    expect(rustSidecar()).toBeNull();
    expect(sidecarAvailable()).toBe(false);
  });

  it("offers the live terminal and streams a pane's screen through the terminal registry", async () => {
    // as the server core decides it (apps/host/core/server-core.ts terminalAttach)
    const identity = attachableIdentity(await ping(), sidecarAvailable());
    expect(identity.terminal_attach).not.toBe(false);
    expect(identity.terminal_mirror).not.toBe(true);

    const made = await workspaceCreate({ cwd: join(root, "home"), label: "no-host" });
    const paneId = made.root_pane.pane_id;
    // one deadline for its exit and its error output, read while it runs; past it the process is killed
    const typed = Bun.spawn([bin!, "send", paneId, `printf 'H05-%s\\n' ready`], { env, stdout: "ignore", stderr: "pipe" });
    const late = Promise.withResolvers<never>();
    const deadline = setTimeout(() => { typed.kill("SIGKILL"); late.reject(new Error(`hc send did not end within ${WAIT_MS}ms`)); }, WAIT_MS);
    try {
      const [exit, stderr] = await Promise.race([Promise.all([typed.exited, new Response(typed.stderr).text()]), late.promise]);
      expect({ exit, stderr }).toEqual({ exit: 0, stderr: "" });
    } finally { clearTimeout(deadline); }

    const frames: ServerMessage[] = [];
    const painted = () => frames.flatMap((frame) => frame.type === "pty-data" ? [frame.data] : []).join("");
    const shown = Promise.withResolvers<void>();
    const client = {
      data: connectionData({ deviceId: undefined, readOnly: false }), readyState: WebSocket.OPEN, getBufferedAmount: () => 0,
      send(raw: string) {
        const frame = JSON.parse(raw) as ServerMessage;
        frames.push(frame);
        if (frame.type === "pty-data" && frame.flow) registry.terminalFrames["pty-ack"](client, { type: "pty-ack", pane_id: paneId, stream_id: frame.flow.stream_id, offset: frame.flow.offset });
        if (painted().includes(MARK)) shown.resolve();
        return raw.length;
      },
      close() {},
    };
    const registry = createTerminalRegistry({
      options: {}, clients: new Set([client]), stopped: () => false,
      terminalAttach: async () => identity.terminal_attach !== false,
      holdFor: 0, heldRetry: 0, retryFor: 0, relookupFor: 5_000,
      holdPending() {}, holdPendingPane() {}, attached() {}, inputReady() {}, end() {},
    });
    try {
      await registry.terminalFrames.attach(client, { type: "attach", pane_id: paneId, cols: 80, rows: 24, flow_control: "ack" });
      const deadline = setTimeout(() => shown.reject(new Error(`no ${MARK} within ${WAIT_MS}ms; painted: ${JSON.stringify(painted().slice(-400))}`)), WAIT_MS);
      try { await shown.promise; } finally { clearTimeout(deadline); }
      expect(frames.filter((frame) => frame.type === "error" || frame.type === "pty-exit")).toEqual([]);
      // a stream on the server's hc connection, not a mirror of the pane's screen, which would show the same text
      expect(registry.sight(client, paneId).pty).toBeInstanceOf(CoreAttachSession);
    } finally {
      registry.closeAttachment(paneId);
      registry.conversations.stop();
    }
  }, TEST_MS);
});
