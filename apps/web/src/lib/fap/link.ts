import type { Delivered, FapError, Hello, Json, JsonObject, Link, Result, StopSignal, SubscribeParams } from "../../../../../packages/fap-link/link.ts";
import type { FapSocketPath, SocketErrorCode, SocketErrorData, SocketHello, Unavailable } from "../../../../../packages/fap-link/socket.ts";
import type { WebSocketLike } from "../transport.ts";

const FAP_SOCKET_PATH: FapSocketPath = "/ws/fap";

/** The events granted at a time, and how few may be left before more are granted: the spec's 64 and 32. */
const WINDOW = 64;
const TOP_UP_AT = 32;

/** This app's version of the /ws/fap subset; a host that answers a higher one asks for an app update. */
export const WIRE = 1;

/**
 * Why the agent link is not there. `not_offered`: this PC's Ovis has no /ws/fap (support.ts decides it). `app_outdated`:
 * the host speaks a newer subset, so this app needs an update. `link_version`: the agent host on the PC speaks another
 * link version, so omo-harness there needs an update. `lost`: the socket ended. `closed`: this link was closed. Else the
 * reason the host gave (error 101).
 */
export type LinkUnavailable =
  | { readonly reason: "not_offered" | "app_outdated" | "link_version" | "lost" | "closed" }
  | { readonly reason: Unavailable; readonly detail?: string };

/** The refusal as the Link contract shapes it (packages/fap-link): a closed link is device_unavailable, link_closed. */
function asFapError(why: LinkUnavailable): FapError {
  const reason = why.reason === "closed" ? "link_closed" : why.reason;
  const code = why.reason === "app_outdated" || why.reason === "link_version" || why.reason === "link_serve_missing" ? "unsupported" : "device_unavailable";
  return { code, message: `The agent link is not available here (${reason}).`, details: { reason, ...("detail" in why && why.detail !== undefined ? { detail: why.detail } : {}) } };
}

export class LinkUnavailableError extends Error {
  readonly error: FapError;
  constructor(readonly why: LinkUnavailable) {
    const error = asFapError(why);
    super(error.message);
    this.error = error;
  }
}

/** A stream the host or the socket ended with an error, kept whole so a caller can resume after `details.seq`. */
export class StreamEndedError extends Error {
  constructor(readonly error: FapError) { super(error.message); }
}

type Reply = { id: number; result?: JsonObject; error?: { code: SocketErrorCode; message: string; data?: SocketErrorData } };

/** A failure made on the browser's side, in the Link's own error shape. */
const local = (reason: string, phase: "not_reached" | "unanswered", message: string, code: FapError["code"] = "device_unavailable"): Result =>
  ({ kind: "error", error: { code, message, details: { reason, link: { phase, route: "socket" } } } });

const SUBSCRIBE_KEYS = ["thread", "from_seq", "from_turn", "replay", "until_idle", "vocabulary"] as const;

/**
 * The agent link over one /ws/fap socket, opened by `open` (the page's transport, so it rides the relay when the page
 * does). It opens on first use and serves one host until `close()` or until the socket ends; after that it answers
 * `closed` or `lost`, and a fresh link is made for a retry. `opened` tells whether the socket ever opened.
 */
export function socketLink(open: (path: FapSocketPath) => WebSocketLike): Link & { readonly ended: Promise<LinkUnavailable>; opened(): boolean } {
  let socket: WebSocketLike | undefined;
  let wasOpen = false;
  let nextId = 1;
  let greeting: Promise<SocketHello> | undefined;
  let finished: LinkUnavailable | undefined;
  let markEnded: (why: LinkUnavailable) => void = () => undefined;
  const ended = new Promise<LinkUnavailable>((resolve) => { markEnded = resolve; });
  const waiting = new Map<number, (reply: Reply | undefined) => void>();
  /** Requests whose frame went out: only these are cancelled on the wire; one not yet sent is dropped. */
  const sent = new Set<number>();
  /** Requests waiting for the socket to open; released by its open or by the link's end. */
  let opening: (() => void)[] = [];
  const release = () => { const waiters = opening; opening = []; for (const resolve of waiters) resolve(); };
  const streams = new Map<number, { push(event: Delivered): void; end(error?: FapError): void }>();

  const finish = (why: LinkUnavailable) => {
    if (finished !== undefined) return;
    finished = why;
    for (const settle of waiting.values()) settle(undefined);
    waiting.clear();
    for (const stream of streams.values()) stream.end({ code: "device_unavailable", message: "The link to this PC ended.", details: { reason: "link_lost" } });
    streams.clear();
    markEnded(why);
    release();
  };

  const send = (frame: object) => { if (socket !== undefined && socket.readyState === socket.OPEN) socket.send(JSON.stringify(frame)); };

  const connected = (): Promise<void> => new Promise((resolve) => {
    if (wasOpen || finished !== undefined) { resolve(); return; }
    opening.push(resolve);
    if (socket !== undefined) return;
    let ws: WebSocketLike;
    try {
      ws = open(FAP_SOCKET_PATH);
    } catch {
      // an opener that throws is a socket that never opened: the link ends, and everything waiting is answered
      finish({ reason: "lost" });
      return;
    }
    socket = ws;
    ws.onopen = () => { wasOpen = true; release(); };
    ws.onmessage = (event) => {
      let frame: { id?: unknown; method?: unknown; params?: unknown };
      try { frame = JSON.parse(String(event.data)) as typeof frame; } catch { return; }
      if (typeof frame.id === "number") {
        const settle = waiting.get(frame.id);
        waiting.delete(frame.id);
        settle?.(frame as Reply);
        return;
      }
      const params = frame.params as { sub?: number; event?: Delivered; error?: FapError } | undefined;
      const stream = params?.sub === undefined ? undefined : streams.get(params.sub);
      if (frame.method === "event" && params?.event !== undefined) stream?.push(params.event);
      else if (frame.method === "end" && params?.sub !== undefined) { streams.delete(params.sub); stream?.end(params.error); }
    };
    ws.onclose = () => { finish({ reason: "lost" }); };
    ws.onerror = () => undefined;
  });

  /** Fixes the request's id at once (so a cancel names it), then sends it once the socket is open, in id order. */
  const request = (method: string, params: object): { id: number; answer: Promise<Reply | undefined> } => {
    const id = nextId++;
    const answer = new Promise<Reply | undefined>((resolve) => {
      waiting.set(id, resolve);
      void connected().then(() => {
        if (finished !== undefined) { waiting.delete(id); resolve(undefined); return; }
        if (waiting.has(id)) { sent.add(id); send({ jsonrpc: "2.0", id, method, params }); }
      }).catch(() => { waiting.delete(id); resolve(undefined); });
    });
    return { id, answer };
  };

  const hello = (): Promise<SocketHello> => {
    if (finished?.reason === "closed") return Promise.reject(new LinkUnavailableError({ reason: "closed" }));
    greeting ??= (async () => {
      const reply = await request("hello", { versions: [1] }).answer;
      if (reply?.result !== undefined) {
        const answered = reply.result as unknown as SocketHello;
        if (answered.wire > WIRE) throw new LinkUnavailableError({ reason: "app_outdated" });
        return answered;
      }
      if (reply?.error?.code === 101 && reply.error.data?.reason !== undefined) {
        throw new LinkUnavailableError(reply.error.data.detail === undefined ? { reason: reply.error.data.reason } : { reason: reply.error.data.reason, detail: reply.error.data.detail });
      }
      if (reply?.error?.code === 3) throw new LinkUnavailableError({ reason: "app_outdated" });
      throw new LinkUnavailableError(finished ?? { reason: "lost" });
    })();
    return greeting;
  };

  const call = async (op: string, params: Json, limits?: { readonly signal?: StopSignal }): Promise<Result> => {
    if (finished !== undefined) return local(finished.reason === "closed" ? "link_closed" : "link_lost", "not_reached", "This link is closed.");
    if (typeof params !== "object" || params === null || Array.isArray(params)) return local("params_not_object", "not_reached", "A call's params are an object.", "invalid_arguments");
    // one JSON snapshot, taken now and sent as it is: what was checked is what goes out, whatever the caller does later
    let snapshot: JsonObject;
    try {
      snapshot = JSON.parse(JSON.stringify(params)) as JsonObject;
    } catch {
      return local("params_not_json", "not_reached", "A call's params must be plain JSON.", "invalid_arguments");
    }
    const stopped = () => local("aborted", "not_reached", "The call was stopped before it was sent.");
    if (limits?.signal?.aborted) return stopped();
    // this caller's wait for hello ends with its own signal; hello itself goes on for the others
    let offered: SocketHello | "aborted";
    let onWaitAbort: (() => void) | undefined;
    try {
      offered = await Promise.race([
        hello(),
        new Promise<"aborted">((resolve) => { onWaitAbort = () => resolve("aborted"); limits?.signal?.addEventListener("abort", onWaitAbort, { once: true }); }),
      ]);
    } catch (error) {
      return local(error instanceof LinkUnavailableError ? error.why.reason : "hello_failed", "not_reached", "The agent link is not available here.");
    } finally {
      if (onWaitAbort !== undefined) limits?.signal?.removeEventListener("abort", onWaitAbort);
    }
    if (offered === "aborted" || limits?.signal?.aborted) return stopped();
    // an op this host does not offer is refused here: the socket would take it as a protocol error and close
    if (op === "" || !offered.ops.includes(op)) return local("op_not_offered", "not_reached", `This PC's agent link does not offer ${op || "an empty op"}.`, "unsupported");
    const { id, answer } = request("call", { op, params: snapshot });
    const onAbort = () => { send({ jsonrpc: "2.0", method: "cancel", params: { id } }); const settle = waiting.get(id); waiting.delete(id); settle?.(undefined); };
    limits?.signal?.addEventListener("abort", onAbort, { once: true });
    try {
      const reply = await answer;
      if (reply?.result !== undefined) return reply.result as unknown as Result;
      if (reply?.error !== undefined) {
        const reason = reply.error.code === 103 ? "busy" : reply.error.code === 104 ? "too_large" : "refused";
        return { kind: "error", error: { code: reply.error.code === 102 ? "unsupported" : "device_unavailable", message: reply.error.message, details: { ...(reply.error.data ?? {}), reason } } };
      }
      return limits?.signal?.aborted
        ? local("aborted", "unanswered", "The call was stopped after it was sent: read the thread before calling again.")
        : local("link_lost", "unanswered", "The link to this PC ended before this call was answered.");
    } finally {
      limits?.signal?.removeEventListener("abort", onAbort);
    }
  };

  function subscribe({ signal, ...params }: SubscribeParams): AsyncIterable<Delivered> {
    // only the keys the socket takes: anything else would close the whole socket (a protocol error)
    const wire: Record<string, unknown> = {};
    for (const key of SUBSCRIBE_KEYS) if (params[key] !== undefined) wire[key] = params[key];
    return {
      [Symbol.asyncIterator](): AsyncIterator<Delivered> {
        const queue: Delivered[] = [];
        const waiters: { resolve: (r: IteratorResult<Delivered>) => void; reject: (e: unknown) => void }[] = [];
        let over: { error?: FapError } | undefined;
        let sub: number | undefined;
        let done = false;
        let granted = WINDOW;
        let consumed = 0;
        const settle = () => {
          while (waiters.length > 0) {
            const value = queue.shift();
            if (value !== undefined) {
              consumed += 1;
              if (granted - consumed <= TOP_UP_AT && sub !== undefined && !done) {
                const n = WINDOW - (granted - consumed);
                granted += n;
                send({ jsonrpc: "2.0", method: "credit", params: { sub, n } });
              }
              waiters.shift()?.resolve({ done: false, value });
              continue;
            }
            if (over === undefined) return;
            done = true;
            signal?.removeEventListener("abort", stop);
            for (const waiter of waiters.splice(0)) {
              if (over.error !== undefined) waiter.reject(new StreamEndedError(over.error)); else waiter.resolve({ done: true, value: undefined });
            }
            return;
          }
        };
        const stop = () => {
          if (done) return;
          done = true;
          queue.length = 0;
          if (sub !== undefined) {
            streams.delete(sub);
            if (sent.has(sub)) { if (over === undefined) send({ jsonrpc: "2.0", method: "cancel", params: { id: sub } }); }
            else { const settle = waiting.get(sub); waiting.delete(sub); settle?.(undefined); }
          }
          signal?.removeEventListener("abort", stop);
          for (const waiter of waiters.splice(0)) waiter.resolve({ done: true, value: undefined });
        };
        if (finished?.reason === "closed") {
          over = { error: { code: "device_unavailable", message: "This link is closed.", details: { reason: "link_closed" } } };
        } else if (signal?.aborted) done = true;
        else signal?.addEventListener("abort", stop, { once: true });
        if (!done && over === undefined) {
          void (async () => {
            try {
              await hello();
            } catch (error) {
              const reason = error instanceof LinkUnavailableError ? error.why.reason : "hello_failed";
              over = { error: { code: "device_unavailable", message: error instanceof Error ? error.message : String(error), details: { reason: reason === "closed" ? "link_closed" : reason } } };
              settle();
              return;
            }
            if (done) return;
            if (finished !== undefined) { over = { error: { code: "device_unavailable", message: "This link is closed.", details: { reason: finished.reason === "closed" ? "link_closed" : "link_lost" } } }; settle(); return; }
            const { id, answer } = request("subscribe", wire);
            sub = id;
            streams.set(id, { push: (event) => { queue.push(event); settle(); }, end: (error) => { over = error === undefined ? {} : { error }; settle(); } });
            void connected().then(() => { if (!done && sent.has(id)) send({ jsonrpc: "2.0", method: "credit", params: { sub: id, n: WINDOW } }); });
            const reply = await answer;
            if (reply?.error !== undefined && !done) {
              streams.delete(id);
              over = { error: { code: "device_unavailable", message: reply.error.message, details: { ...(reply.error.data ?? {}), reason: reply.error.code === 103 ? "busy" : "refused" } } };
              settle();
            }
          })();
        }
        return {
          next: () => done && queue.length === 0 ? Promise.resolve({ done: true, value: undefined }) : new Promise((resolve, reject) => { waiters.push({ resolve, reject }); settle(); }),
          return: () => { stop(); return Promise.resolve({ done: true, value: undefined }); },
        };
      },
    };
  }

  return {
    ended,
    opened: () => wasOpen,
    hello: hello as () => Promise<Hello>,
    call,
    subscribe,
    async close() {
      if (finished?.reason === "closed") return;
      const live = finished === undefined;
      finished = undefined;
      finish({ reason: "closed" });
      if (live) socket?.close(1000, "Closed");
    },
  };
}
