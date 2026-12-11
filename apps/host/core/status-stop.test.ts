import { expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "../index.ts";
import { bounded, deferred } from "../relay/test-helpers.ts";
import { LOCAL_MACHINE, type Machine } from "../../../packages/protocol/machines.ts";

const result = { snapshot: { panes: [], agents: [], workspaces: [], tabs: [], layouts: [], protocol: 1, version: "fixture" } };

/** A herdr socket that answers each request through `handle`, which may hold the reply. */
function fixture(path: string, handle: (method: string, reply: () => void) => void) {
  return Bun.listen<{ buffer: string }>({
    unix: path,
    socket: {
      open(socket) { socket.data = { buffer: "" }; },
      data(socket, chunk) {
        socket.data.buffer += chunk.toString();
        const end = socket.data.buffer.indexOf("\n");
        if (end < 0) return;
        const request = JSON.parse(socket.data.buffer.slice(0, end)) as { id: string; method: string };
        socket.data.buffer = socket.data.buffer.slice(end + 1);
        handle(request.method, () => {
          if (request.method === "events.subscribe") return;
          socket.end(`${JSON.stringify({ id: request.id, result })}\n`);
        });
      },
    },
  });
}

// The machine list reads the local snapshot while the hub is still being built: that first read must succeed, not fail
// until the next poll (MachineManager polls every 5 s, so the bound below sees only the first read).
it("a host's first local machine refresh reads the snapshot", async () => {
  const root = mkdtempSync(join(tmpdir(), "ovis-status-start-"));
  const original = process.env["HERDR_SOCKET"];
  const path = join(root, "herdr.sock");
  const herdr = fixture(path, (_method, reply) => reply());
  let app: ReturnType<typeof createServer> | undefined;
  let unsubscribe = () => {};
  try {
    process.env["HERDR_SOCKET"] = path;
    app = createServer({ port: 0, hostname: "127.0.0.1", token: "", machines: true, sidecar: false, registerBridge: false, tailscaleOwner: null, stateDir: join(root, "state") });
    const settled = deferred<Machine>();
    unsubscribe = app.context.services.core.machines!.subscribe((event) => {
      const local = event.type === "machines" ? event.machines.find((machine) => machine.id === LOCAL_MACHINE) : undefined;
      if (local !== undefined && local.state !== "connecting") settled.resolve(local);
    });
    const local = await bounded(settled.promise, 2_000, "the first local machine refresh");
    expect({ state: local.state, error: local.error }).toEqual({ state: "connected", error: null });
  } finally {
    unsubscribe();
    await app?.stop();
    herdr.stop(true);
    if (original === undefined) delete process.env["HERDR_SOCKET"];
    else process.env["HERDR_SOCKET"] = original;
    rmSync(root, { recursive: true, force: true });
  }
});

// A snapshot read still waiting on herdr when the host stops must not read again: the retry would go to whatever
// socket is configured by then (the next host's, or the next test's), not to the herdr the stopped host served.
for (const replaced of [false, true]) it(`a snapshot read under way when the host stops sends no snapshot afterwards (socket replaced: ${replaced})`, async () => {
  const root = mkdtempSync(join(tmpdir(), "ovis-status-stop-"));
  const original = process.env["HERDR_SOCKET"];
  const oldPath = join(root, "old.sock");
  const newPath = join(root, "new.sock");
  const held = deferred<() => void>();
  let hold = false;
  let stopped = false;
  const afterStop: string[] = [];
  const first = fixture(oldPath, (method, reply) => {
    if (stopped) afterStop.push(method);
    if (hold && method === "session.snapshot") {
      hold = false;
      held.resolve(reply);
    } else reply();
  });
  const requests: string[] = [];
  const second = fixture(newPath, (method, reply) => { requests.push(method); reply(); });
  let app: ReturnType<typeof createServer> | undefined;
  try {
    process.env["HERDR_SOCKET"] = oldPath;
    app = createServer({ port: 0, hostname: "127.0.0.1", token: "", machines: false, sidecar: false, registerBridge: false, tailscaleOwner: null, stateDir: join(root, "state") });
    const core = app.context.services.core;
    await bounded(core.clientSnapshot(), 1_000, "the first client snapshot");
    hold = true;
    const read = core.clientSnapshot().then(() => "returned", () => "rejected");
    const release = await bounded(held.promise, 1_000, "the old socket holding the client snapshot");
    await app.stop();
    app = undefined;
    stopped = true;
    if (replaced) process.env["HERDR_SOCKET"] = newPath;
    release();
    await bounded(read, 1_000, "the stopped host's snapshot read settling");
    expect({ original: afterStop.includes("session.snapshot"), replacement: requests.includes("session.snapshot") }).toEqual({ original: false, replacement: false });
  } finally {
    await app?.stop();
    first.stop(true);
    second.stop(true);
    if (original === undefined) delete process.env["HERDR_SOCKET"];
    else process.env["HERDR_SOCKET"] = original;
    rmSync(root, { recursive: true, force: true });
  }
});
