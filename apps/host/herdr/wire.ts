import type { HerdrSubscription, SubscribeHandlers, Subscription } from "./client.ts";

/** A runtime's answer to one call, as herdr's socket carries it: the result, or the runtime's own refusal. */
export type WireReply = { result: unknown } | { error: { code: string; message: string } };

/**
 * A runtime that answers herdr's calls inside this process (herdr-core). The client (client.ts) reaches it by the
 * address it is served under, where herdr's own server is reached over its socket, so a caller names a runtime the
 * same way for both and never learns which one answers.
 *
 * `call` answers one request; a throw is a failure of the runtime itself, not its refusal. `subscribe` streams events
 * as herdr's `events.subscribe` does: `onStarted` once the stream is open, then `onEvent`, and an end is `onError`
 * (if it failed) then `onClose`. The client keeps the caller's side as it does over herdr's socket: the time limit,
 * the sender's confirm and guard only once the caller's code has returned, the copies of params, answers and events,
 * and every handler called later, in order. No handler runs on the runtime's stack. None runs before `subscribe`
 * returns. None runs after `close` returns. Events told together may reach their handlers in one go, as lines read in
 * one chunk do over the socket.
 */
export interface HerdrWire {
  call(method: string, params: Record<string, unknown>): Promise<WireReply>;
  subscribe(subscriptions: HerdrSubscription[], handlers: SubscribeHandlers): Subscription;
}

const served = new Map<string, { wire: HerdrWire }>();

/**
 * Serves `wire` under `address` until the returned function is called; an address serves one wire at a time. Each
 * registration ends only itself: a stale call does not end a later one of the same wire.
 */
export function serveWire(address: string, wire: HerdrWire): () => void {
  if (served.has(address)) throw new Error(`a herdr runtime is served at ${address} already`);
  const registration = { wire };
  served.set(address, registration);
  return () => { if (served.get(address) === registration) served.delete(address); };
}

/** Whether any runtime is served in this process: none on herdr, so its calls look nothing up. */
export function anyServed(): boolean {
  return served.size > 0;
}

export function wireAt(address: string): HerdrWire | null {
  return served.get(address)?.wire ?? null;
}

/**
 * The registration serving `address` now, to hold until a call is handed over: a call handed nothing once the
 * registration it looked up ended (or another took its place). Ending a registration hands nothing more to its wire;
 * a call already handed over runs to its answer, and a subscription already open stays until its runtime or its
 * subscriber ends it.
 */
export function registrationAt(address: string): { readonly wire: HerdrWire } | null {
  return served.get(address) ?? null;
}
