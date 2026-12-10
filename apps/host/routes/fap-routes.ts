import type { SocketOwner } from "../core/index.ts";
import { type Access, ownerAccess } from "../services/access/access.ts";
import { sameOrigin } from "../services/access/machine-security.ts";
import { type Bridge, hostBridge } from "../services/fap/bridge.ts";
import { FAP_SOCKET_PATH } from "../services/fap/ops.ts";
import { createSession } from "../services/fap/session.ts";
import { jsonResponse } from "../platform/http.ts";

export { FAP_SOCKET_PATH };

/** The most agent-link sockets one host holds; one more is answered 503 busy. */
export const MAX_SESSIONS = 32;
let open = 0;

/**
 * Who may reach this PC's agent link: the owner as ownerAccess says it (this PC, the token, the owner's Tailscale login,
 * a paired device that drives, through the relay too). A device that only watches is refused read_only; a visitor of
 * an open install or of Portal is refused owner_only, drive or not, since a thread started through the link outlives
 * that visit. Nobody known is refused before this, by the dispatcher's own gate (requiresAuth).
 */
export function fapRefusal(access: Access): { status: 401 | 403; code: "unauthorized" | "read_only" | "owner_only"; message: string } | null {
  if (access.level === "none") return { status: 401, code: "unauthorized", message: "pair this device, or use the token" };
  if (ownerAccess(access)) return null;
  if (access.role === "watch") return { status: 403, code: "read_only", message: "This device can only watch" };
  return { status: 403, code: "owner_only", message: "Only this PC's owner can use its agent link" };
}

/**
 * Upgrades `/ws/fap` to an agent-link session for the owner, or answers why not. `upgrade` hands the socket to its
 * owner in the core's place (the dispatcher builds the socket's data), so this route imports nothing of the core.
 */
export function handleFapSocket(request: Request, access: Access, upgrade: (owner: SocketOwner) => boolean, bridge: Bridge = hostBridge()): Response | undefined {
  if (!sameOrigin(request)) return new Response("invalid origin", { status: 403 });
  const machine = new URL(request.url).searchParams.get("machine_id");
  if (machine !== null && machine !== "local") return jsonResponse({ error: { code: "unsupported", message: "The agent link is this PC's own" } }, 400);
  const refusal = fapRefusal(access);
  if (refusal !== null) return jsonResponse({ error: { code: refusal.code, message: refusal.message } }, refusal.status);
  if (open >= MAX_SESSIONS) return jsonResponse({ error: { code: "busy", message: "Too many agent link sockets are open" } }, 503);
  const session = createSession(bridge);
  open += 1;
  let counted = true;
  const owner = {
    bind: session.bind,
    message: session.message,
    close(code?: number, reason?: string) {
      if (counted) { counted = false; open -= 1; }
      session.close(code, reason);
    },
  };
  if (upgrade(owner)) return undefined;
  owner.close();
  return new Response("websocket upgrade required", { status: 426 });
}
