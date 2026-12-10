import type { ObservedIngress } from "../../../packages/protocol/protocol.ts";
import type { Access } from "../services/access/access.ts";
import type { DeviceMatch } from "../services/access/devices.ts";
import type { JoinViewer } from "../services/access/join-notices.ts";
import { tailscaleBinary } from "../services/access/tailscale.ts";
import type { ServerContext } from "./dispatch.ts";

/** A route group's answer when none of its routes is the one asked: the dispatcher asks the next group. */
export const NO_ROUTE: unique symbol = Symbol("no route");
/** A response, undefined for a socket upgraded, or NO_ROUTE. */
export type RouteAnswer = Response | undefined | typeof NO_ROUTE;

/**
 * A request as handleRequest (dispatch.ts) has decided it, handed to each route group in turn. `pathname` is the one
 * field a group changes: a PC's own route (/api/machines/local/...) is asked again under the path it names.
 */
export interface RouteRequest {
  readonly request: Request;
  readonly url: URL;
  pathname: string;
  /** the response headers of an upgrade, which the request log also reads */
  readonly headers: Headers;
  readonly ctx: ServerContext;
  readonly relayPeer: DeviceMatch | undefined;
  readonly windowPcAction: string | undefined;
  readonly access: Access;
  readonly bridgeAuthorized: boolean;
  readonly bridgeUpdatePath: boolean;
  readonly loopback: boolean;
  readonly forwarded: boolean;
  readonly funnel: boolean;
  readonly requestHost: string | null;
  readonly client: string | null;
  readonly pairedDevice: DeviceMatch | null;
  readonly requestIngress: (portalShape: boolean) => ObservedIngress;
  readonly ownWindow: boolean;
  readonly windowCredential: boolean;
  readonly joinViewer: JoinViewer;
  readonly tailscaleControl: boolean;
  readonly authenticated: boolean;
  readonly untilRefused: ((close: () => void) => () => void) | undefined;
  readonly profileRoster: boolean;
  readonly engineRefusal: string | null | undefined;
  readonly readOnly: boolean;
  readonly loginOwner: string | null;
  readonly vouchedPeerDevice: DeviceMatch | null;
  readonly portalRecheckMs: number | undefined;
}

/** the tailscale CLI this server reads and, for its own window, runs: the one it was handed (tests), else this PC's */
export const tailscaleCli = (ctx: ServerContext): string | null => ctx.services.tailscaleBinary !== undefined ? ctx.services.tailscaleBinary : tailscaleBinary();
