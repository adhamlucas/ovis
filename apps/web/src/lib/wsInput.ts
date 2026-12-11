import type { SocketPorts, SocketState } from "./wsState.ts";

/**
 * Typing, keys and their receipts, over the socket's state (wsState.ts): what HerdrSocket's sendInput and sendKeys
 * send, and what holds a key until a pong or an input-result confirms it.
 */

export function sendInput(conn: SocketState, ports: SocketPorts, paneId: string, text: string, stop = false, automatic = false, secret = false, typedAt?: number): boolean {
  if (!ports.takesKey(paneId, typedAt)) { traceProbeRefusal(conn, ports); return false; }
  // a password's too: its input-result proves the pane took it, where a pong proves only that the bridge read it
  const id = !automatic && (!conn.featuresKnown || conn.features.has("input-receipt")) ? conn.nextInput++ : undefined;
  try { ports.rawSend({ type: "input", pane_id: paneId, text, ...(stop ? { stop: true } : {}), ...(automatic ? { automatic: true } : {}), ...(id !== undefined ? { id } : {}) }); } catch { return false; }
  if (!secret && !automatic) awaitReceipt(conn, ports, paneId, text, id);
  if (secret && !automatic) awaitSecretReceipt(conn, ports, paneId, id);
  return true;
}

/**
 * Typing the socket took has not yet reached the server: a relay carrier can stop before its mux
 * writes the frame, and a socket can go half-open just after a send (#2587).
 */
function awaitReceipt(conn: SocketState, ports: SocketPorts, paneId: string, text: string, id?: number): void {
  if (id === undefined && conn.featuresKnown && !conn.features.has("ping")) return;
  const typed = conn.unconfirmed.get(paneId) ?? [];
  typed.push({ text, fence: conn.nextPing, ...(id !== undefined ? { id } : {}) });
  conn.unconfirmed.set(paneId, typed);
  if (conn.featuresKnown) fenceInput(conn, ports);
}

/** A key sent as a password is fenced as typing is, but only counted: a connection that ends first makes its terminal say a key may not have arrived (takeUnconfirmedSecrets). */
function awaitSecretReceipt(conn: SocketState, ports: SocketPorts, paneId: string, id?: number): void {
  if (id === undefined && conn.featuresKnown && !conn.features.has("ping")) return;
  conn.unconfirmedSecrets.set(paneId, [...(conn.unconfirmedSecrets.get(paneId) ?? []), { fence: conn.nextPing, ...(id !== undefined ? { id } : {}) }]);
  if (conn.featuresKnown) fenceInput(conn, ports);
}

function needsFence(conn: SocketState): boolean {
  for (const typed of [...conn.unconfirmed.values(), ...conn.unconfirmedSecrets.values()]) if (typed.some((entry) => entry.id === undefined)) return true;
  return [...conn.actions].some((action) => action.fence !== undefined);
}

/** Named keys a pong up to `pong` confirmed, or every one when the connection that sent them ends (Infinity): nothing of them is kept. */
export function settleKeys(conn: SocketState, pong: number): void { for (const action of conn.actions) if (action.fence !== undefined && action.fence <= pong) conn.actions.delete(action); }

/** `work`, an accepted action, held in `actions` until its outcome. */
export function owned<T>(conn: SocketState, work: () => Promise<T>): Promise<T> { const action = {}; conn.actions.add(action); return work().finally(() => conn.actions.delete(action)); }

export function fenceInput(conn: SocketState, ports: SocketPorts): void {
  if (conn.inputFence !== null || !needsFence(conn)) return;
  conn.inputFence = conn.nextPing++;
  try { ports.rawSend({ type: "ping", id: conn.inputFence }); } catch { /* see above */ }
}

export function confirmInput(conn: SocketState, ports: SocketPorts, pong: number): void {
  settleKeys(conn, pong);
  for (const [paneId, typed] of conn.unconfirmed) {
    const left = typed.filter((entry) => entry.id !== undefined || entry.fence > pong);
    if (left.length === 0) conn.unconfirmed.delete(paneId);
    else conn.unconfirmed.set(paneId, left);
  }
  for (const [paneId, fences] of conn.unconfirmedSecrets) {
    const left = fences.filter((entry) => entry.id !== undefined || entry.fence > pong);
    if (left.length === 0) conn.unconfirmedSecrets.delete(paneId);
    else conn.unconfirmedSecrets.set(paneId, left);
  }
  if (conn.inputFence !== null && pong >= conn.inputFence) {
    conn.inputFence = null;
    fenceInput(conn, ports);
  }
}

export function takeUnconfirmedSecrets(conn: SocketState, paneId: string): number {
  // as takeUnconfirmedInput: a new connection that has not proved its herdr yet may be another herdr's
  if (conn.socket !== null && conn.lifetime === null) return 0;
  const lost = conn.lostSecrets.get(paneId);
  conn.lostSecrets.delete(paneId);
  return lost?.count ?? 0;
}

export function takeUnconfirmedInput(conn: SocketState, paneId: string): string[] {
  // a new connection that has not proved its herdr yet may be another herdr's: it waits for that proof
  if (conn.socket !== null && conn.lifetime === null) return [];
  const lost = conn.lostInput.get(paneId);
  conn.lostInput.delete(paneId);
  return lost?.typed ?? [];
}

function traceProbeRefusal(conn: SocketState, ports: SocketPorts): void {
  if (!ports.probing() || conn.probeRefusalRecorded) return;
  conn.probeRefusalRecorded = true;
  ports.trace.record("probe_input_blocked", {}, true);
}

export function sendKeys(conn: SocketState, ports: SocketPorts, paneId: string, keys: string[], typedAt?: number): boolean {
  if (!ports.takesKey(paneId, typedAt)) { traceProbeRefusal(conn, ports); return false; }
  try { ports.rawSend({ type: "keys", pane_id: paneId, keys }); } catch { return false; }
  // named keys have no receipt: a pong after them confirms them; a bridge without ping is trusted
  if (!conn.featuresKnown || conn.features.has("ping")) { conn.actions.add({ fence: conn.nextPing }); if (conn.featuresKnown) fenceInput(conn, ports); }
  return true;
}

/** A connection ended: what it sent that the server did not confirm moves to the held lists (takeUnconfirmedInput, takeUnconfirmedSecrets). */
export function loseUnconfirmed(conn: SocketState): void {
  // typing no pong confirmed may never have reached the server: the panes' terminals hold it for review
  for (const [paneId, typed] of conn.unconfirmed) {
    const earlier = conn.lostInput.get(paneId);
    const kept = earlier !== undefined && earlier.lifetime === conn.lifetime ? earlier.typed : [];
    conn.lostInput.set(paneId, { lifetime: conn.lifetime, typed: [...kept, ...typed.map((entry) => entry.text)] });
  }
  conn.unconfirmed.clear();
  for (const [paneId, fences] of conn.unconfirmedSecrets) {
    const earlier = conn.lostSecrets.get(paneId);
    const kept = earlier !== undefined && earlier.lifetime === conn.lifetime ? earlier.count : 0;
    conn.lostSecrets.set(paneId, { lifetime: conn.lifetime, count: kept + fences.length });
  }
  conn.unconfirmedSecrets.clear();
  settleKeys(conn, Infinity);
  conn.inputFence = null;
}
