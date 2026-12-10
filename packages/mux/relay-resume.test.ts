import { describe, expect, it, spyOn } from "bun:test";
import type { MuxClock } from "./relay-mux-engine.ts";
import { MUX_FLIGHT, MuxEngine } from "./relay-mux-engine.ts";
import { decodeFrame, encodeFrame, FrameType } from "./relay-mux.ts";
import { ClientResume, receiptFrame, RESUME_ANSWER_MS, RESUME_MAX_FRAMES, RESUME_TIMER_GRACE_MS, ResumeAdapter, ResumeClock } from "./relay-resume.ts";
import { ResumeClient } from "../crypto/resume-keys.ts";
import * as vendor from "../crypto/vendor/paseo-e2ee/e2ee.ts";
import { exportPublicKey, generateKeyPair, openClientSecureChannel, openDaemonCarrier } from "./relay-e2ee.ts";
import type { Transport } from "./relay-e2ee.ts";

class Clock implements MuxClock {
  time = 0;
  readonly tasks = new Map<number, { at: number; callback: () => void }>();
  private next = 0;
  now(): number { return this.time; }
  setTimeout(callback: () => void, ms: number): () => void {
    const id = ++this.next;
    this.tasks.set(id, { at: this.time + ms, callback });
    return () => { this.tasks.delete(id); };
  }
  advance(ms: number): void {
    const target = this.time + ms;
    for (;;) {
      const due = [...this.tasks].filter(([, task]) => task.at <= target).sort((a, b) => a[1].at - b[1].at)[0];
      if (!due) break;
      this.tasks.delete(due[0]);
      this.time = due[1].at;
      due[1].callback();
    }
    this.time = target;
  }
}

const ping = (n: number): Uint8Array => encodeFrame({ type: FrameType.PING, flags: 0, stream_id: 0, payload: BigInt(n) });
const pingOf = (data: ArrayBuffer): bigint => {
  const frame = decodeFrame(new Uint8Array(data));
  if (frame.type !== FrameType.PING) throw new Error("not a ping");
  return frame.payload;
};

/** An engine as far as the adapter reads it: what the peer acknowledged, and the receipts the adapter hands it. */
function engine() {
  const received: bigint[] = [];
  const stub = { stats: { acknowledged: 0n }, receive(bytes: Uint8Array) {
    const frame = decodeFrame(bytes);
    if (frame.type === FrameType.RECEIVED) { received.push(frame.payload); stub.stats.acknowledged = frame.payload; }
  }, reconcile(through: bigint) { received.push(through); stub.stats.acknowledged = through; },
  receiveBurst: 8192, restAfterSuspension() {} };
  return { stub, received, engine: stub as unknown as MuxEngine };
}

function carrier() {
  const sent: ArrayBuffer[] = [];
  return { sent, send: async (data: ArrayBuffer) => { sent.push(data); } };
}

describe("the resume clock", () => {
  it("stops while frozen: now() stays, and a pending timer keeps its remaining time", () => {
    const base = new Clock();
    const clock = new ResumeClock(base);
    let fired = 0;
    clock.setTimeout(() => fired++, 5_000);
    base.advance(2_000);
    clock.freeze();
    base.advance(60_000);
    expect(clock.now()).toBe(2_000);
    expect(fired).toBe(0);
  });

  it("Thaw grace (m3): a timer 1 s from firing at the freeze gets RESUME_TIMER_GRACE_MS after the thaw, and fires then", () => {
    const base = new Clock();
    const clock = new ResumeClock(base);
    let fired = 0;
    clock.setTimeout(() => fired++, 60_000);
    base.advance(59_000);
    clock.freeze();
    base.advance(30_000);
    clock.thaw();
    base.advance(RESUME_TIMER_GRACE_MS - 1);
    expect(fired).toBe(0);
    base.advance(1);
    expect(fired).toBe(1);
    expect(clock.now()).toBe(59_000 + RESUME_TIMER_GRACE_MS);
  });

  it("keeps a timer's longer remaining time through a thaw", () => {
    const base = new Clock();
    const clock = new ResumeClock(base);
    let fired = 0;
    clock.setTimeout(() => fired++, 30_000);
    clock.freeze();
    clock.thaw();
    base.advance(29_999);
    expect(fired).toBe(0);
    base.advance(1);
    expect(fired).toBe(1);
  });
});

describe("the resume adapter", () => {
  it("counts every frame but RECEIVED and SESSION_ERROR, as the engine counts submitted, and as records decrypt", () => {
    const adapter = new ResumeAdapter(new Clock(), true);
    const { engine: bound } = engine();
    const out = carrier();
    adapter.bind(bound, out);
    void adapter.send(ping(1));
    void adapter.send(receiptFrame(1n));
    void adapter.send(encodeFrame({ type: FrameType.SESSION_ERROR, flags: 0, stream_id: 0, payload: { code: "timeout", message: "" } }));
    void adapter.send(ping(2));
    expect(adapter.submitted).toBe(2n);
    expect(adapter.kept).toBe(2);
    adapter.inbound(ping(9).slice().buffer);
    adapter.inbound(receiptFrame(3n).slice().buffer);
    expect(adapter.received).toBe(1n);
    expect(out.sent).toHaveLength(4);
  });

  it("parks the engine while suspended, then sends again exactly the frames above the peer's count, in order, before the parked send returns", async () => {
    const adapter = new ResumeAdapter(new Clock(), true);
    const { engine: bound, received } = engine();
    const first = carrier();
    adapter.bind(bound, first);
    for (const n of [1, 2, 3]) void adapter.send(ping(n));
    adapter.suspend();
    let returned = false;
    const parked = adapter.send(ping(4)).then(() => { returned = true; });
    await Promise.resolve();
    expect(returned).toBe(false);
    expect(adapter.clock.frozen).toBe(true);
    const next = carrier();
    adapter.acknowledge(2n);
    expect(received).toEqual([2n]);
    adapter.resume(next, 2n);
    await parked;
    expect(next.sent.map(pingOf)).toEqual([3n, 4n]);
    expect(adapter.clock.frozen).toBe(false);
    expect(adapter.kept).toBe(2);
  });

  it("drops a copy once the peer acknowledged it, never when its send returned", async () => {
    const adapter = new ResumeAdapter(new Clock(), true);
    const { engine: bound, stub } = engine();
    adapter.bind(bound, carrier());
    await adapter.send(ping(1));
    await adapter.send(ping(2));
    expect(adapter.kept).toBe(2);
    stub.stats.acknowledged = 1n;
    expect(adapter.kept).toBe(1);
  });

  it("turns resume off, never drops a frame quietly, once its copies pass the engine's flight", () => {
    const adapter = new ResumeAdapter(new Clock(), true);
    const { engine: bound } = engine();
    adapter.bind(bound, carrier());
    const big = encodeFrame({ type: FrameType.HTTP_DATA, flags: 0, stream_id: 1, payload: new Uint8Array(16_000) });
    for (let i = 0; i * big.byteLength <= MUX_FLIGHT.total; i++) void adapter.send(big);
    expect(adapter.resumable).toBe(false);
    expect(adapter.kept).toBe(0);
  });

  it("Exactly once (frame-rate cap): a flight of tiny frames up to the peer's burst stays resumable, and one past it turns resume off", () => {
    const adapter = new ResumeAdapter(new Clock(), true);
    adapter.bind(engine().engine, carrier());
    for (let n = 1; n <= RESUME_MAX_FRAMES; n++) void adapter.send(ping(n));
    expect(adapter.resumable).toBe(true);
    expect(adapter.kept).toBe(RESUME_MAX_FRAMES);
    void adapter.send(ping(RESUME_MAX_FRAMES + 1));
    expect(adapter.resumable).toBe(false);
  });

  it("fails a write as before when the session is not resumable", async () => {
    const adapter = new ResumeAdapter(new Clock(), false);
    adapter.bind(engine().engine, { send: async () => { throw new Error("closed"); } });
    await expect(adapter.send(ping(1))).rejects.toThrow("closed");
    adapter.suspend();
    await expect(adapter.send(ping(2))).rejects.toThrow();
  });
});

describe("a lane's assignment", () => {
  it("M4 one reading: on a clock that moves at every reading, a direct lane that sends its request has opened in time", async () => {
    let time = 0;
    let stepping = false;
    const clock: MuxClock = { now: () => (stepping ? time++ : time), setTimeout: () => () => {} };
    const keys = ResumeClient.fromHandshake(new Uint8Array(32).fill(7), new Uint8Array(32).fill(9));
    const adapter = new ResumeAdapter(clock, true);
    adapter.bind(engine().engine, carrier());
    const session = new ClientResume(keys, adapter, clock, 60_000);
    expect(session.lose()).toBe(true);
    const attempt = session.attempt(0)!;
    const lane = attempt.lane("direct")!;
    lane.bind({ readyState: 1, close: () => {} });
    // the first reading is a millisecond before the deadline, any later one at it
    time = RESUME_ANSWER_MS - 1;
    stepping = true;
    const request = lane.assigned(undefined);
    stepping = false;
    attempt.over();
    const report = await attempt.report;
    expect(request).not.toBeNull();
    expect(report.lanes[0]?.direct).toBe("open");
  });
});

describe("the PC's end of a carrier", () => {
  it("4 handoff: a handshake that fails after its split never hands the resume key over, and zeroes it", async () => {
    const keys = generateKeyPair();
    const hello = Promise.withResolvers<string>();
    const client: Transport = { send: async (data) => { if (typeof data === "string") hello.resolve(data); }, close: () => {}, onmessage: null, onclose: null, onerror: null };
    void openClientSecureChannel(client, { daemonPublicKeyB64: exportPublicKey(keys.publicKey) }).catch(() => {});
    const text = await hello.promise;
    let exported: Uint8Array | undefined;
    const real = vendor.openDaemonSecureChannel;
    const spy = spyOn(vendor, "openDaemonSecureChannel").mockImplementation((transport, options) => real(transport, {
      ...options, onResumeKey: (key) => { exported = key; options.onResumeKey?.(key); },
    }));
    try {
      let handed: Uint8Array | undefined;
      const pc: Transport = { send: async () => {}, close: () => { pc.onclose?.(1011, "closed"); }, onmessage: null, onclose: null, onerror: null };
      const opening = openDaemonCarrier(pc, { daemonKeyPair: keys, onResumeKey: (key) => { handed = key; }, onResume: () => {} });
      // the hello and, in the same turn, a record that cannot open: the PC replays it right after its split, and fails
      void pc.onmessage?.({ data: text, isBinary: false });
      void pc.onmessage?.({ data: new Uint8Array(64).buffer, isBinary: true });
      await expect(opening).rejects.toThrow();
      expect(exported).toBeDefined();
      expect(exported!.every((byte) => byte === 0)).toBe(true);
      expect(handed).toBeUndefined();
    } finally { spy.mockRestore(); }
  });
});

describe("the receive allowance at a resume", () => {
  /** A real server engine whose frame allowance the peer spent to its last token, on a clock that does not move. */
  function spentEngine() {
    const clock = new Clock();
    const adapter = new ResumeAdapter(clock, true);
    const failures: string[] = [];
    const engine = new MuxEngine({
      role: "server", clock: adapter.clock, send: adapter.send, close: () => {}, onClose: (error) => failures.push(error.code),
      outboundWireByteLength: (bytes) => bytes.byteLength + 32, routingOverhead: 0, maxWireMessageBytes: 256 * 1024,
    });
    engine.authenticate("0123456789abcdef");
    adapter.bind(engine, carrier());
    // the peer's burst, all of it, at one instant: frames that cost a token each and change nothing else
    for (let n = 1; n <= 8192; n++) engine.receive(receiptFrame(0n));
    expect(engine.active).toBe(true);
    return { clock, adapter, engine, failures };
  }

  it("reconciles an authenticated count without spending the peer's allowance", async () => {
    const { adapter, engine } = spentEngine();
    // one frame of this end's own on the wire, for the count to name
    engine.enqueueControl({ type: FrameType.PING, flags: 0, stream_id: 0, payload: 1n });
    await engine.flush();
    adapter.acknowledge(1n);
    expect(engine.active).toBe(true);
    expect(engine.stats.acknowledged).toBe(1n);
  });

  it("takes exactly the frames a resume's counts grant on top of a spent allowance, and fails the next one", () => {
    const { adapter, engine } = spentEngine();
    adapter.grantReplay(5n);
    // the proof or receipt and five replayed frames
    for (let n = 0; n < 6; n++) engine.receive(receiptFrame(0n));
    expect(engine.active).toBe(true);
    engine.receive(receiptFrame(0n));
    expect(engine.active).toBe(false);
  });

  it("refills the peer's allowance for the time the session was held, and only up to its burst", () => {
    const { clock, adapter, engine } = spentEngine();
    adapter.suspend();
    clock.advance(1_000);
    adapter.resume(carrier(), 0n);
    // a second held refilled 4096 frames: they go, and the next one is over the limit
    for (let n = 0; n < 4096; n++) engine.receive(receiptFrame(0n));
    expect(engine.active).toBe(true);
    engine.receive(receiptFrame(0n));
    expect(engine.active).toBe(false);
  });
});
