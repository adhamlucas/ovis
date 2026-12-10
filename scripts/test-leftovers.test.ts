import { afterEach, describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { collectOutput, endLeftovers, fileExit, findLeftovers, leftoverReport, parseStat, RUN_TOKEN, type Leftover } from "./test-leftovers.ts";

// no process group has this number: Linux pids stop at 2^22
const NO_GROUP = 2 ** 30;
const started: Bun.Subprocess[] = [];
afterEach(() => {
  for (const child of started.splice(0)) child.kill("SIGKILL");
});

/**
 * A detached `sleep 30`, once it is one: until its exec, the forked child still shows this process's command and
 * environment, so a look before then would not find the token it is given.
 */
async function detachedSleep(token: string | null): Promise<Bun.Subprocess> {
  const env: Record<string, string | undefined> = { ...process.env };
  delete env[RUN_TOKEN];
  if (token !== null) env[RUN_TOKEN] = token;
  const child = Bun.spawn(["sleep", "30"], { env, detached: true, stdin: "ignore", stdout: "ignore", stderr: "ignore" });
  started.push(child);
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    let command = "";
    try { command = readFileSync(`/proc/${child.pid}/cmdline`, "utf8"); } catch {}
    if (command === "sleep\u000030\u0000") return child;
    await Bun.sleep(10);
  }
  throw new Error(`pid ${child.pid} did not become sleep 30 within 5 s`);
}

const pids = (list: readonly { pid: number }[] | null) => (list ?? []).map(({ pid }) => pid);

describe("parseStat", () => {
  it("reads the state, group and start time past a command name that holds a parenthesis and spaces", () => {
    const stat = "42 (a) b (c) S 1 777 777 0 -1 4194560 100 0 0 0 5 3 0 0 20 0 1 0 98765 1234567 300";
    expect(parseStat(42, stat)).toEqual({ pid: 42, state: "S", group: 777, started: "98765" });
    expect(parseStat(42, "42 (a) S 1 777")).toBeNull();
  });
});

describe.skipIf(process.platform !== "linux")("on Linux", () => {
  it("finds a detached child, which left the group, by the run's token and names its pid and command", async () => {
    const token = `leftovers-test-${crypto.randomUUID()}`;
    const child = await detachedSleep(token);
    expect(await findLeftovers(NO_GROUP, token)).toEqual([{ pid: child.pid, command: "sleep 30", started: expect.any(String), inGroup: false }]);
  });

  it("names a command as it was written, in UTF-8", async () => {
    const token = `leftovers-test-${crypto.randomUUID()}`;
    const env: Record<string, string | undefined> = { ...process.env, [RUN_TOKEN]: token };
    const child = Bun.spawn([process.execPath, "-e", "setTimeout(() => {}, 30000)", "café"], { env, detached: true, stdin: "ignore", stdout: "ignore", stderr: "ignore" });
    started.push(child);
    const deadline = Date.now() + 5_000;
    let found = await findLeftovers(2 ** 30, token);
    while (!(found ?? []).some(({ command }) => command.endsWith(" café")) && Date.now() < deadline) {
      await Bun.sleep(10);
      found = await findLeftovers(2 ** 30, token);
    }
    expect((found ?? []).map(({ pid, command }) => [pid, command.split(" ").at(-1)])).toEqual([[child.pid, "café"]]);
  });

  it("passes over a process that neither is in the group nor carries the token", async () => {
    const child = await detachedSleep(null);
    expect(pids(await findLeftovers(NO_GROUP, `leftovers-test-${crypto.randomUUID()}`))).not.toContain(child.pid);
  });

  it("passes over the processes it is told to, such as the group's anchor", async () => {
    const child = await detachedSleep(null);
    const token = `leftovers-test-${crypto.randomUUID()}`;
    expect(pids(await findLeftovers(child.pid, token, [process.pid, child.pid]))).toEqual([]);
    expect(pids(await findLeftovers(child.pid, token))).toEqual([child.pid]);
  });

  it("finds a process of the group with no token", async () => {
    const child = await detachedSleep(null);
    expect(await findLeftovers(child.pid, `leftovers-test-${crypto.randomUUID()}`)).toEqual([{ pid: child.pid, command: "sleep 30", started: expect.any(String), inGroup: true }]);
  });

  it("ends what is still running after the grace and reports it", async () => {
    const token = `leftovers-test-${crypto.randomUUID()}`;
    const child = await detachedSleep(token);
    const { left, unknown } = await endLeftovers(NO_GROUP, token, 0);
    expect([pids(left), unknown]).toEqual([[child.pid], false]);
    await child.exited;
    expect(child.signalCode).toBe("SIGKILL");
    expect(leftoverReport(left)).toContain(`pid ${child.pid}: sleep 30`);
  });

  // endLeftovers lists the processes before it returns to this test (the first look is synchronous on Linux), so the
  // child is alive when the grace starts and ends while it runs: a grace that did not look again would report it
  it("does not report a process that ends by itself within the grace", async () => {
    const token = `leftovers-test-${crypto.randomUUID()}`;
    const child = await detachedSleep(token);
    const ending = endLeftovers(NO_GROUP, token, 30_000);
    child.kill("SIGTERM");
    expect(await ending).toEqual({ left: [], unknown: false });
    await child.exited;
    expect(child.signalCode).toBe("SIGTERM");
  });
});

describe("a search that fails", () => {
  const seen: Leftover = { pid: 2 ** 30, command: "sleep 30", started: "1", inGroup: false };

  it("keeps what an earlier search found and says the processes could not be listed", async () => {
    let calls = 0;
    const find = async () => (calls++ === 0 ? [seen] : null);
    expect(await endLeftovers(1, "t", 5_000, find)).toEqual({ left: [seen], unknown: true });
  });

  it("fails a file whose test passed when it left a process, its output stayed open, or its processes could not be listed", () => {
    expect(fileExit(0, [], false, true)).toBe(0);
    expect(fileExit(0, [seen], false, true)).toBe(1);
    expect(fileExit(0, [], true, true)).toBe(1);
    expect(fileExit(0, [], false, false)).toBe(1);
    expect(fileExit(3, [], false, true)).toBe(3);
  });
});

describe("a file's output", () => {
  it("is read whole when the stream ends", async () => {
    const stream = new ReadableStream<Uint8Array>({ start(controller) { controller.enqueue(new TextEncoder().encode("3 pass\n")); controller.close(); } });
    expect(await collectOutput(stream).within(60_000)).toEqual({ text: "3 pass\n", complete: true });
  });

  it("keeps what was read when something holds the stream open past the limit", async () => {
    const stream = new ReadableStream<Uint8Array>({ start(controller) { controller.enqueue(new TextEncoder().encode("partial\n")); } });
    expect(await collectOutput(stream).within(50)).toEqual({ text: "partial\n", complete: false });
  });
});
