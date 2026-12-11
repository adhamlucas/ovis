/**
 * The PC's resumable relay sessions (docs/relay.md "Resume"), shared by the relay links and the direct carriers as
 * SignedInSessions is, so a session can come back on another route. Each entry holds the session's two candidate
 * secrets (packages/crypto/resume-keys.ts), the highest accepted generation, the deadline of its suspension and the one
 * carrier attached to it. This is the only place that retires a carrier or ends a suspension, and so the one place of
 * the gate: every request and every first record on an unconfirmed carrier is judged against one reading of the clock
 * before it changes anything or draws an answer. The timers only clean up.
 */
import type { MuxClock } from "../../../packages/mux/relay-mux-engine.ts";
import { openKeyedChannel, retiredClose } from "../../../packages/mux/relay-e2ee.ts";
import type { SecureChannel, Transport } from "../../../packages/mux/relay-e2ee.ts";
import { isReceipt, RESUME_CONFIRM_MS, RESUME_WINDOW_MS } from "../../../packages/mux/relay-resume.ts";
import { encodeResumeRefusal, parseResumeRequest, RESUME_UNKNOWN_SESSION, toBase64url } from "../../../packages/crypto/resume-keys.ts";
import type { AcceptedResume, ResumeCandidates, ResumeCounts, ResumeRefusalCode } from "../../../packages/crypto/resume-keys.ts";

/** What the table asks of a session it holds. */
export interface ResumeHost {
  readonly deviceId: string | undefined;
  /** The rekey interval both ends switched to on the first carrier: each resumed carrier rekeys at the same boundaries. */
  readonly rekeyEvery: number | undefined;
  /** The adapter's counts: acknowledged by the client, received, submitted. */
  counts(): ResumeCounts;
  /** The session's confirmed carrier went: its engine parks and its clock stops, and its sockets read away. */
  suspend(): void;
  /** A resume was confirmed on `channel`: the proof goes first, then every frame above the client's `received`. */
  confirm(channel: SecureChannel, peerReceived: bigint, peerSubmitted: bigint): void;
  /** A record of the session's live carrier. */
  receive(data: string | ArrayBuffer): void;
  /** The table ended the session: its deadline passed, or a request with a valid tag carried impossible counts. */
  end(): void;
}

/** What the table reports, for logs and tests. */
export type ResumeEvent =
  | { readonly type: "suspended"; readonly deadline: number }
  | { readonly type: "accepted"; readonly gen: number; readonly under: "base" | "pending" }
  | { readonly type: "refused"; readonly code: ResumeRefusalCode }
  | { readonly type: "confirmed"; readonly gen: number }
  | { readonly type: "unresolved"; readonly gen: number }
  | { readonly type: "retired"; readonly gen: number }
  | { readonly type: "ended"; readonly why: "deadline" | "counts" | "failed" | "stopped" };

export interface ResumeTableOptions {
  readonly clock: MuxClock;
  /** WELCOME's `resume_window_ms`: RESUME_WINDOW_MS by default. */
  readonly windowMs?: number;
  readonly observe?: (event: ResumeEvent) => void;
}

interface Attached {
  readonly gen: number;
  channel: SecureChannel;
  confirmed: boolean;
  /** Unconfirmed only: the reading at the accept plus RESUME_CONFIRM_MS. */
  readonly cutoff: number;
  readonly resume?: AcceptedResume;
  /** The client's `received` in the request this carrier was accepted on. */
  readonly peerReceived: bigint;
  /** The client's `submitted` in that request: what it sends again above this end's count. */
  readonly peerSubmitted: bigint;
  cancelConfirm?: (() => void) | undefined;
}

interface Entry {
  readonly rid: string;
  readonly host: ResumeHost;
  readonly candidates: ResumeCandidates;
  carrier: Attached | undefined;
  /** Set once for a suspension, when its last confirmed carrier was retired; cleared only by a confirmation. */
  deadline: number | undefined;
  /** Rises each time a deadline is set: the deadline's timer acts only for the window it was started for. */
  window: number;
  cancelDeadline?: (() => void) | undefined;
  /** The live carrier a session that unregistered itself still reads until it closes; it never suspends again. */
  teardown?: Attached | undefined;
}

/** A session's place in the table. */
export interface ResumeRegistration {
  /** The session's first carrier, the one of its handshake, closed. */
  carrierClosed(channel: SecureChannel): void;
  /** The session closed for any other reason: it leaves the table, and its secrets are zeroed. */
  remove(): void;
  /** No confirmed carrier is attached. */
  readonly suspended: boolean;
}

export class ResumeTable {
  readonly windowMs: number;
  private readonly entries = new Map<string, Entry>();

  constructor(private readonly options: ResumeTableOptions) {
    this.windowMs = options.windowMs ?? RESUME_WINDOW_MS;
  }

  get size(): number { return this.entries.size; }

  /** What a test reads of one session: its accepted generation, deadline and attached carrier. */
  inspect(host: ResumeHost): { accepted: number; deadline: number | undefined; carrier: { gen: number; confirmed: boolean } | undefined } | undefined {
    const entry = [...this.entries.values()].find((candidate) => candidate.host === host);
    return entry && { accepted: entry.candidates.accepted, deadline: entry.deadline,
      carrier: entry.carrier && { gen: entry.carrier.gen, confirmed: entry.carrier.confirmed } };
  }

  /** A resumable session that opened a stream, live on `channel`, the carrier of its handshake (generation 0). */
  register(host: ResumeHost, candidates: ResumeCandidates, channel: SecureChannel): ResumeRegistration {
    const entry: Entry = { rid: toBase64url(candidates.rid), host, candidates, window: 0, deadline: undefined,
      carrier: { gen: 0, channel, confirmed: true, cutoff: Infinity, peerReceived: 0n, peerSubmitted: 0n } };
    this.entries.set(entry.rid, entry);
    return {
      carrierClosed: (closed) => {
        const attached = entry.carrier;
        if (attached && attached.channel === closed) this.carrierClosed(entry, attached);
      },
      remove: () => this.remove(entry),
      get suspended() { return !entry.carrier?.confirmed; },
    };
  }

  /**
   * An `e2ee_resume` as the first message of a new carrier, which the table takes over (PC steps 0 to 7, one
   * synchronous step). `accepted` is told the session's device once the request is accepted.
   */
  request(text: string, transport: Transport, accepted?: (deviceId: string | undefined) => void): void {
    // 0. the gate: one reading, and every session whose time is up ends before anything is looked at
    const now = this.options.clock.now();
    this.gate(now);
    // 1. and 2. parse and find; the candidates verify the tag, pending first, in constant time
    const parsed = parseResumeRequest(text);
    const entry = parsed && this.entries.get(toBase64url(parsed.rid));
    if (!entry) { this.refuse(transport, RESUME_UNKNOWN_SESSION); return; }
    let result: ReturnType<ResumeCandidates["accept"]>;
    try { result = entry.candidates.accept(text, entry.host.counts()); }
    catch {
      this.end(entry, "failed");
      this.refuse(transport, RESUME_UNKNOWN_SESSION);
      return;
    }
    // 3. and 4. an authenticated old request is 4010; impossible counts under a valid tag end the session
    if (result.kind === "refused") {
      if (result.ended) this.end(entry, "counts");
      this.refuse(transport, result.code);
      return;
    }
    // 5. settled by the candidates; the attached carrier is detached first, then closed
    const previous = entry.carrier;
    if (previous) {
      this.detach(entry, previous);
      this.options.observe?.({ type: "retired", gen: previous.gen });
      if (previous.confirmed) this.suspend(entry, now);
      this.close(previous, 4000, "resumed on another carrier");
    }
    const resume = result.resume;
    this.options.observe?.({ type: "accepted", gen: resume.gen, under: result.under });
    // 6. the new carrier, its cutoff from the same reading, and the answer; 7. nothing else is sent on it yet
    const carrier: Attached = { gen: resume.gen, channel: undefined as unknown as SecureChannel, confirmed: false,
      cutoff: now + RESUME_CONFIRM_MS, resume, peerReceived: parsed.received, peerSubmitted: parsed.submitted };
    carrier.channel = openKeyedChannel(transport, {
      // the handle hands its keys to the channel's cipher states, which replace them at each rekey and clear them at its
      // close: no epoch-0 key outlives its cipher state
      role: "daemon", keys: resume.keys,
      events: {
        onmessage: (data) => this.record(entry, carrier, data),
        onclose: () => this.carrierClosed(entry, carrier),
        // its socket failed, a send on it was dropped, or this end retired it (relay-e2ee.ts retireCarrier): retired
        // here before the socket is asked to close
        onerror: (error) => this.carrierFailed(entry, carrier, error),
      },
      onText: (repeat) => this.repeat(entry, carrier, transport, repeat),
    });
    // from its first record, as the client's keyed channel does: both count from zero under the new keys
    if (entry.host.rekeyEvery !== undefined) carrier.channel.enableRekey(entry.host.rekeyEvery);
    entry.carrier = carrier;
    carrier.cancelConfirm = this.options.clock.setTimeout(() => this.confirmTimer(entry, carrier), RESUME_CONFIRM_MS);
    void transport.send(resume.answer);
    accepted?.(entry.host.deviceId);
  }

  /** Ends every session whose deadline is at or before `now`. */
  private gate(now: number): void {
    for (const entry of [...this.entries.values()]) if (entry.deadline !== undefined && now >= entry.deadline) this.end(entry, "deadline");
  }

  /** A text message on an accepted carrier: the same request bytes again get the same answer, behind the gate. */
  private repeat(entry: Entry, carrier: Attached, transport: Transport, text: string): void {
    if (entry.carrier !== carrier || carrier.confirmed || !carrier.resume) { carrier.channel.close(1011, "Unexpected text message"); return; }
    const now = this.options.clock.now();
    this.gate(now);
    if (entry.carrier !== carrier) return;
    if (now >= carrier.cutoff) { this.retireUnconfirmed(entry, carrier); return; }
    const answer = carrier.resume.repeat(text);
    if (answer === null) { this.retireUnconfirmed(entry, carrier); return; }
    void transport.send(answer);
  }

  /** A record that authenticated on `carrier` (PC step 8): the first one on an unconfirmed carrier passes the gate and confirms. */
  private record(entry: Entry, carrier: Attached, data: string | ArrayBuffer): void {
    if (entry.carrier !== carrier) {
      // a session that unregistered itself still reads its live carrier until that closes: the peer's close replies
      if (entry.teardown === carrier) entry.host.receive(data);
      return;
    }
    if (carrier.confirmed) { entry.host.receive(data); return; }
    const now = this.options.clock.now();
    if (entry.deadline !== undefined && now >= entry.deadline) { this.end(entry, "deadline"); return; }
    if (now >= carrier.cutoff) { this.retireUnconfirmed(entry, carrier); return; }
    // the client's receipt and nothing else confirms: a protected RECEIVED frame
    if (!isReceipt(data) || !carrier.resume || !entry.candidates.confirm(carrier.resume)) { this.retireUnconfirmed(entry, carrier); return; }
    entry.deadline = undefined;
    entry.cancelDeadline?.();
    entry.cancelDeadline = undefined;
    carrier.cancelConfirm?.();
    carrier.cancelConfirm = undefined;
    carrier.confirmed = true;
    this.options.observe?.({ type: "confirmed", gen: carrier.gen });
    entry.host.confirm(carrier.channel, carrier.peerReceived, carrier.peerSubmitted);
    // a carrier that died in the proof or the replay was retired and the session is held again: its record goes nowhere
    if (entry.carrier !== carrier) return;
    entry.host.receive(data);
  }

  /** The confirm timer of `carrier`: it acts only while that carrier is attached and still unconfirmed. */
  private confirmTimer(entry: Entry, carrier: Attached): void {
    if (entry.carrier !== carrier || carrier.confirmed) return;
    this.retireUnconfirmed(entry, carrier);
  }

  /** The close of `carrier`: an unconfirmed one goes and leaves the session unresolved; a confirmed one starts a suspension. */
  private carrierClosed(entry: Entry, carrier: Attached): void {
    if (entry.teardown === carrier) {
      // the last carrier of a session that is no longer resumable: its loss ends the session, never a suspension
      entry.teardown = undefined;
      entry.host.end();
      return;
    }
    if (entry.carrier !== carrier) return;
    if (!carrier.confirmed) { this.retireUnconfirmed(entry, carrier); return; }
    this.detach(entry, carrier);
    this.suspend(entry, this.options.clock.now());
  }

  /**
   * The socket under `carrier` failed: a carrier this end retires, not one the network already closed. It leaves the
   * table as at its close (an unconfirmed one unresolved, a confirmed one into a suspension, both candidates kept), then
   * its keys are zeroed, and only then is its socket asked to close.
   */
  private carrierFailed(entry: Entry, carrier: Attached, error: unknown): void {
    if (entry.carrier === carrier) {
      if (!carrier.confirmed) { this.retireUnconfirmed(entry, carrier); return; }
      this.detach(entry, carrier);
      this.suspend(entry, this.options.clock.now());
    }
    // detached already, or the last carrier of a session no longer resumable: its close (carrierClosed) ends that session
    this.close(carrier, ...retiredClose(error, 4000, "relay carrier failed"));
  }

  /** PC step 9: the carrier goes with its keys and the kept bytes; both candidates and the deadline stay. */
  private retireUnconfirmed(entry: Entry, carrier: Attached): void {
    this.detach(entry, carrier);
    this.close(carrier, 4000, "resume not confirmed");
    this.options.observe?.({ type: "unresolved", gen: carrier.gen });
  }

  /**
   * A detached carrier goes: its channel, the one holder of its keys, clears its cipher states before it closes the
   * socket, the first call that leaves this table, and then its key handle is retired.
   */
  private close(carrier: Attached, code: number | undefined, reason: string): void {
    carrier.channel.close(code, reason);
    carrier.resume?.retire();
  }

  private detach(entry: Entry, carrier: Attached): void {
    if (entry.carrier === carrier) entry.carrier = undefined;
    carrier.cancelConfirm?.();
    carrier.cancelConfirm = undefined;
  }

  /** The last confirmed carrier was retired: the deadline is set, once for the suspension, and the session parks. */
  private suspend(entry: Entry, now: number): void {
    if (entry.deadline === undefined) {
      entry.deadline = now + this.windowMs;
      const window = ++entry.window;
      entry.cancelDeadline = this.options.clock.setTimeout(() => this.expire(entry, window), this.windowMs);
      this.options.observe?.({ type: "suspended", deadline: entry.deadline });
    }
    entry.host.suspend();
  }

  /** The deadline's timer: ends the session only for the window it was started for, and only once the clock says so. */
  private expire(entry: Entry, window: number): void {
    if (this.entries.get(entry.rid) !== entry || entry.window !== window || entry.deadline === undefined) return;
    if (this.options.clock.now() >= entry.deadline) this.end(entry, "deadline");
  }

  /** The table ends a session: out of the table first, the carrier detached and closed, every secret zeroed, then the session. */
  private end(entry: Entry, why: "deadline" | "counts" | "failed" | "stopped"): void {
    if (!this.forget(entry)) return;
    this.options.observe?.({ type: "ended", why });
    entry.host.end();
  }

  /**
   * The relay service stops: every held session ends now, live, suspended or unconfirmed, and every secret is zeroed.
   * A device that comes back opens a fresh channel.
   */
  endAll(): void {
    for (const entry of [...this.entries.values()]) this.end(entry, "stopped");
  }

  /**
   * The session closed itself (a revocation, a role change, an internal failure): its secrets go now. A live confirmed
   * carrier is left to the session, whose last frames (the policy close) still go out on it before it closes it.
   */
  private remove(entry: Entry): void {
    this.forget(entry, true);
  }

  /**
   * Every terminal path of an entry, in one order: out of the table and its carrier detached, then every secret the entry
   * owned zeroed (base, pending, RID, MAC keys and the carrier's keys), and only then the carrier's close.
   */
  private forget(entry: Entry, keepLive = false): boolean {
    if (this.entries.get(entry.rid) !== entry) return false;
    this.entries.delete(entry.rid);
    entry.cancelDeadline?.();
    entry.cancelDeadline = undefined;
    const carrier = entry.carrier;
    if (carrier) this.detach(entry, carrier);
    // a live confirmed carrier is the session's to close, after its last frames
    const closing = carrier && !(keepLive && carrier.confirmed) ? carrier : undefined;
    if (carrier && !closing) entry.teardown = carrier;
    entry.candidates.end();
    if (closing) this.close(closing, 4000, "relay session ended");
    return true;
  }

  private refuse(transport: Transport, code: ResumeRefusalCode): void {
    this.options.observe?.({ type: "refused", code });
    void Promise.resolve(transport.send(encodeResumeRefusal(code))).catch(() => {});
    transport.close(code, code === RESUME_UNKNOWN_SESSION ? "unknown_session" : "stale_generation");
  }
}
