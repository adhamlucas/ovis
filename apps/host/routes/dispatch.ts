import { machineFailure, machineLayoutReason, machineReadError, machineRoster, machineRosterPath, machineRouteRestricted, machineTcpAnswer, machineUnauthorized } from "../services/machines/machine-profile.ts";
import { connectionData, type createCore, type SocketData } from "../core/index.ts";
import type { ClientConnectionLog } from "./client-connection-log.ts";
import type { RequestLog } from "./request-log.ts";
import type { OrderSequence } from "../platform/order-sequence.ts";
import { DEFAULT_PORT, type ObservedIngress, type SessionSnapshot } from "../../../packages/protocol/protocol.ts";
import { authClient, bearerMatches, deviceAuthorizationValue, deviceCookieValue, isAuthenticated, isSecureRequest, parseCookies, presentedToken, presentedTokenHeld, recordPresentedTokenFailure, requiresAuth, unauthorizedJson, windowSecretMatches } from "../services/access/auth.ts";
import { cameThroughProxy, decideAccess, decideMachineAccess, forwardingHeaders, inTailnet, isLoopbackAddress, isServeOwnerRequest, machineForwardingHeaders, observedIngress, ownerAccess } from "../services/access/access.ts";
import { type DeviceMatch, type DeviceStore, newStreamKey, streamCookie, streamKeys } from "../services/access/devices.ts";
import type { PreferenceStore } from "../services/preferences.ts";
import type { SeenStore } from "../services/notify/seen.ts";
import type { TailnetIdentity, TailnetNode } from "../services/access/tailscale.ts";
import { tailnetNodeGate, type TailnetNodes } from "../services/access/tailnet-nodes.ts";
import { TAILSCALE_CONTROLS } from "./dispatch-routes.ts";
import { badRequest, jsonResponse, setRequestRoute } from "../platform/http.ts";
import { errorResponse, wordHerdrFailures } from "../herdr/worded-errors.ts";
import { requestOrigin, serveStatic, staticSite } from "./static.ts";
import { compressResponse } from "./compress.ts";
import { AGENT_MODELS_PATH } from "../../../packages/protocol/agent-models.ts";
import type { ShellAgentLocator } from "../agents/shell-agents.ts";
import type { AgentDetector } from "../panes/agent-catalog-detect.ts";
import { type AgentInstaller, INSTALL_PATH, SIGN_IN_PATH } from "../panes/agent-catalog-install.ts";
import { textEditAllowed } from "../services/files/file-edit.ts";
import { RUNTIME_MOVE_ROUTE } from "../services/machines/runtime-move.ts";
import type { MoveService } from "../services/machines/runtime-move-service.ts";
import type { OpenCodePromptState } from "../agents/opencode/opencode-prompt.ts";
import type { ApprovalHub } from "../approvals/hub.ts";
import type { LocalConfirms } from "../account/local-confirm.ts";
import type { PendingRedemption, PendingRedemptions } from "../account/pending.ts";
import type { KeyProofPairings } from "../account/key-proof.ts";
import type { AccountMailbox } from "../account/mailbox.ts";
import type { AccountMove } from "../account/account-move.ts";
import type { accountRowsFor } from "../account/account-row-source.ts";
import type { RelayService } from "../relay/service.ts";
import type { SystemSampler } from "../services/system-stats.ts";
import type { UsageAccountList } from "../services/usage/usage-account-list.ts";
import type { PeerUsageSync } from "../services/usage/usage-peer.ts";
import { ACCOUNT_PC_OWNER_ONLY, type EventStreamBudget, handleMachineRequest, nonCanonicalPath, slowMachinePath, WINDOW_PC_PATH, windowPcOnly } from "./machine-api.ts";
import type { JoinNotices, JoinViewer } from "../services/access/join-notices.ts";
import { SESSION_HISTORY_PATH, SESSION_RESUME_PATH } from "./session-history-routes.ts";
import type { PiSessionReader } from "../agents/pi/pi-session-metadata.ts";
import type { HerdrSidebarConfig } from "../herdr-host/herdr-sidebar.ts";
import { MachineRelay, type RelayReceiptIds } from "../services/machines/machine-relay.ts";
import { sameOrigin } from "../services/access/machine-security.ts";
import { FAP_SOCKET_PATH, handleFapSocket } from "./fap-routes.ts";
import type { ServerOptions } from "./server-options.ts";
import type { CLIProxyRoutes } from "./cliproxy-routes.ts";
import type { UsageLoginService } from "../services/usage/usage-login.ts";
import type { UsageService } from "../services/usage/usage.ts";
import { handleVoiceRequest, type VoiceService } from "../services/voice.ts";
import { NO_ROUTE, type RouteAnswer, type RouteRequest } from "./route-request.ts";
import { deviceRoutes } from "./device-routes.ts";
import { runtimeRoutes, updateRoutes } from "./runtime-routes.ts";
import { moveSuggestionRoutes } from "./move-suggestion-routes.ts";
import { serviceRoutes, usageRoutes } from "./service-routes.ts";
import { healthRoutes } from "./health-routes.ts";
import { localRoutes } from "./local-routes.ts";
import { askedRoutes } from "./asked-routes.ts";
import { paneContext } from "../agents/common/pane-context.ts";
import { handleMachineFileRequest } from "../services/files/machine-files.ts";
import { bridgeIdentity } from "../services/machines/bridge.ts";
import { discoverHerdrSessions } from "../herdr-host/herdr-discovery.ts";
import type { MachineRoster } from "../../../packages/protocol/machines.ts";
import { pcLinks } from "../../../packages/protocol/pc-links.ts";
import { listedDevices } from "../services/access/listed-devices.ts";
import { machinePairingEvents } from "./machine-pairing-events.ts";
import { RECEIPT_RESUME_ID } from "../../../packages/protocol/receipt-resume.ts";
import { visitSurface } from "../services/telemetry-records.ts";
import type { TelemetryIngress } from "../../../packages/protocol/telemetry.ts";
import { handlePortalRequest } from "../services/access/portal.ts";
import { handleAccountRequest } from "../account/routes.ts";
import { handleRelayRequest } from "../relay/routes.ts";
import { handleAlertWebhookRequest } from "../services/notify/alert-webhook.ts";
import { handlePushRequest } from "../services/notify/push-requests.ts";

type PortalStartup = { ok: true } | { ok: false; error: unknown };

export interface RequestServices {
  readonly runtimeMove: MoveService | null;
  readonly relay: RelayService;
  readonly relayReceiptIds: RelayReceiptIds;
  /** this server's route table (handleRequest), which a relay session hands each request it does not refuse itself */
  readonly dispatch: typeof handleRequest;
  readonly options: ServerOptions;
  readonly hostname: string;
  readonly token: string;
  readonly bridgeToken: string;
  readonly bootId: string;
  readonly devices: DeviceStore;
  /** the desktop app's per-launch secret for its own window (packages/protocol/machines.ts WINDOW_SECRET_ENV); empty when none */
  readonly windowSecret: string;
  /** the joins no window of this PC has seen yet (apps/host/services/access/join-notices.ts) */
  readonly joins: JoinNotices;
  readonly accountMailbox: AccountMailbox;
  readonly accountMove: AccountMove | null;
  readonly accountHolds: { enrolling(): boolean };
  /** the account safety log; null while OVIS_ACCOUNT_OPENS_ALL is off */
  /** Step 2 (S2-27): the wait after a start for rows not paired at this PC; null with the release flag off. */
  /** Step 2 (S2-25): the account-joined rows of this PC's relay identity; null with the release flag off. */
  readonly accountRows: ReturnType<typeof accountRowsFor> | null;
  readonly preferences: PreferenceStore;
  readonly herdrSidebar: HerdrSidebarConfig;
  /** `loginPath`: the request states a Tailscale login, so the PC's own login must be known, not merely cached as unknown */
  readonly identityOf: (grantPath: boolean, host: string | null, loginPath?: boolean) => Promise<TailnetIdentity>;
  readonly serveOnly: boolean;
  /** the tailnet nodes this PC keeps out (apps/host/services/access/tailnet-nodes.ts), and the WhoIs read that names a request's node */
  readonly tailnetNodes: TailnetNodes;
  readonly whoisNode: (address: string) => Promise<TailnetNode | null>;
  readonly portalGuards: () => { tokenSet: boolean; serveOnly: boolean };
  readonly shellAgents: ShellAgentLocator;
  readonly agentDetector: AgentDetector;
  readonly agentOffered: (kind: string, checkProfile?: boolean) => Promise<boolean>;
  readonly agentInstaller: AgentInstaller;
  readonly openCodeState: OpenCodePromptState;
  readonly approvals: ApprovalHub;
  readonly cliProxyRoutes: CLIProxyRoutes;
  readonly usageLogin: UsageLoginService;
  readonly usage: UsageService;
  readonly usageAccounts: UsageAccountList;
  readonly peerUsageSync?: PeerUsageSync;
  readonly systemSampler: SystemSampler | null;
  /** the state folder's fonts/, served to every device that may read this PC (apps/host/services/user-fonts.ts) */
  readonly fontsDir: string;
  readonly voice: VoiceService;
  readonly browserSnapshot: <S extends SessionSnapshot>(snapshot: S) => S;
  readonly core: ReturnType<typeof createCore>;
  readonly seen: SeenStore;
  readonly piReader: PiSessionReader;
  readonly orderSequence: OrderSequence;
  readonly clientConnectionLog: ClientConnectionLog;
  readonly requestLog: RequestLog;
  /** acts waiting for this PC's screen (apps/host/account/local-confirm.ts); only with the Step 2 release flag */
  readonly localConfirms?: LocalConfirms | undefined;
  /** releases `ovis recover` made since this start (apps/host/account/recovery.ts); only with the release flag */
  /** devices waiting for this PC's screen to approve their key (apps/host/account/pending.ts); only with the release flag */
  readonly pendingRedemptions?: PendingRedemptions | undefined;
  /** pairings that prove their key and wait for this PC's screen (apps/host/account/key-proof.ts); Linux with the flag only */
  readonly keyProofPairings?: KeyProofPairings | undefined;
  /**
   * Opens this PC's local confirm page in a browser on its own desktop, as `ovis confirm` does, so its port stays in no
   * answer (R8). False when no page listens or there is no desktop to open it on.
   */
  readonly openConfirmPage?: (() => Promise<boolean>) | undefined;
  /** the tailscale CLI /api/access reads and POST /api/access/tailscale/serve runs; unset, the one this PC has */
  readonly tailscaleBinary?: string | null | undefined;
  /** puts a waiting key on this PC's screen */
  readonly askScreenForKey?: ((entry: PendingRedemption) => void) | undefined;
  readonly portalStartupResult: PortalStartup | undefined;
  readonly portalStartup: Promise<PortalStartup>;
}

export interface ServerContext {
  requestIP(request: Request): { address: string } | null;
  timeout(request: Request, seconds: number): void;
  upgrade(request: Request, options: { headers?: Bun.HeadersInit; data: SocketData }): boolean;
  readonly port: number | undefined;
  /** `serverId`: the relay identity the device signed in to, which a `link` must name (docs/account.md). */
  readonly peer: { kind: "socket" } | { kind: "relay"; device: DeviceMatch; sessionId: string; serverId: string; key: string };
  readonly services: RequestServices;
  readonly relayBodyBudget?: EventStreamBudget | undefined;
  /**
   * The request came in on the machine profile's owner socket (`<state folder>/serve.sock`): set by the
   * server for that listener alone, never read from the request. Only there is a local owner of the profile.
   */
  readonly ownerSocket?: boolean;
  /**
   * The request came to the opt-in LAN HTTPS listener (apps/host/services/access/lan-https.ts), from a private IPv4 peer:
   * it gets in only with the token or a paired device, never as an open install, by the bridge token,
   * and its wrong tokens share one budget with every other peer there.
   */
  readonly lanHttps?: boolean;
}

/** the route groups in the order handleRequest asks them */
const ROUTE_GROUPS: readonly ((route: RouteRequest) => RouteAnswer | Promise<RouteAnswer>)[] = [
  pcRoutes, deviceRoutes, updateRoutes, accountRoutes, serviceRoutes, usageRoutes, notifyRoutes, healthRoutes, runtimeRoutes, moveSuggestionRoutes,
  localRoutes, askedRoutes,
];

export async function handleRequest(request: Request, ctx: ServerContext): Promise<Response | undefined> {
  const { options, token, bridgeToken, devices, identityOf, serveOnly, requestLog, portalStartupResult, portalStartup } = ctx.services;
  const { machines } = ctx.services.core;
  return requestLog.handle(request, async (headers) => {
  if (options.profile === "machine") wordHerdrFailures(machineFailure, machineLayoutReason);
  const startup = portalStartupResult ?? await portalStartup;
  if (!startup.ok) {
    setRequestRoute("startup");
    return compressResponse(request, errorResponse(startup.error));
  }
  return compressResponse(request, await (async (): Promise<Response | undefined> => {
  const url = new URL(request.url);
  const { pathname } = url;
  const relayPeer = ctx.peer.kind === "relay" ? ctx.peer.device : undefined;
  const windowPcAction = WINDOW_PC_PATH.exec(pathname)?.[1];
  const machineAsked = /^\/api\/machines\/([^/]+)(?:\/|$)/.exec(pathname)?.[1];
  const mutating = !["GET", "HEAD", "OPTIONS"].includes(request.method);
  // an account-joined device has a paired device's rights while the account lists it with the key it signed in with
  if (ctx.peer.kind === "relay" && devices.isAccountRow(ctx.peer.device.id)) {
    const row = ctx.services.accountRows?.row(ctx.peer.device.id);
    if (!row || row.key !== ctx.peer.key || !devices.canDrive(row.id)) {
      return jsonResponse({ error: { code: "not_listed", message: "This device is not on this PC's account list" } }, 403);
    }
  }
  // A relay principal is never the own window.
  if (relayPeer && windowPcAction) {
    setRequestRoute(pathname);
    return windowPcOnly();
  }
  // the account PCs the own window opened are its alone: another device neither drives nor reads them
  if (relayPeer && machineAsked !== undefined && machines?.ownWindowDrives(machineAsked)) {
    setRequestRoute("window-pc-refusal");
    return windowPcOnly();
  }
  if (["/api/account/approval", "/api/account/lock", "/api/account/unlock"].includes(pathname)) {
    return jsonResponse({ error: { code: "not_found", message: `unknown endpoint ${pathname}` } }, 404);
  }
  // the machine profile on TCP: its liveness for every caller; no credential or header of the request is read
  if (options.profile === "machine" && relayPeer === undefined && ctx.ownerSocket !== true) return machineTcpAnswer(request, pathname);
  // an act waiting for this PC's screen is answered there alone (apps/host/account/local-confirm.ts): every caller of a
  // route gets the same refusal, before anything about it is decided
  if (/^\/api\/account\/local-confirm(?:\/|$)/.test(pathname) && ctx.services.localConfirms !== undefined) {
    setRequestRoute("/api/account/local-confirm");
    return jsonResponse({ error: { code: "local_required", message: "Confirm this on this PC's own screen." } }, 403);
  }
  const bridgeAuthorized = options.profile !== "machine" && relayPeer === undefined && ctx.lanHttps !== true && isAuthenticated(request, bridgeToken);
  // the connection server that reaches this one as its PC reads its update status and asks for the
  // update on offer: an Ovis run on this PC by itself is updated through its own updater, never
  // replaced (apps/host/services/machines/machines.ts ownOffer). An install still names the offered revision and the
  // custom header (update-api.ts), and whoever holds the token already drives every pane here. Only those two
  // requests, each by its own method and with no query: the token opens nothing else of these routes (#2054)
  const bridgeUpdatePath = url.search === "" && (pathname === "/api/updates" ? request.method === "GET" : (pathname === "/api/updates/install" || pathname === "/api/updates/cancel") && request.method === "POST");
  // the same server runs the move to herdr-core here for the person on its side (docs/runtime-move.md,
  // "On another PC"); each move route still asks for the app's own header and no query (updateRequestAllowed)
  const bridgeMovePath = RUNTIME_MOVE_ROUTE.test(pathname);
  const bridgePath = pathname === "/api/bridge" || pathname === "/api/session" || pathname === SESSION_HISTORY_PATH || pathname === SESSION_RESUME_PATH || pathname === "/api/agents" || pathname === "/api/agent-catalog" || pathname === INSTALL_PATH || pathname === SIGN_IN_PATH || pathname === "/api/agent/rename" || pathname === "/api/agent/commands" || pathname === "/api/integrations" || (pathname === "/api/system" && request.method === "GET") || (pathname === "/api/usage/peer" && request.method === "POST") || pathname === "/api/usage/statusline" || pathname === "/api/plugins/actions" || pathname === "/api/plugin/action" || pathname.startsWith("/api/pane/") || pathname.startsWith("/api/workspace/") || pathname.startsWith("/api/worktree/") || pathname.startsWith("/api/tab/") || pathname === "/api/layout/ratio" || pathname.startsWith("/api/fs/") || pathname === "/ws" || bridgeUpdatePath || bridgeMovePath;
  const ip = relayPeer === undefined ? ctx.requestIP(request) : null;
  const loopback = ip !== null && isLoopbackAddress(ip.address);
  const forwarded = relayPeer === undefined && cameThroughProxy(request.headers);
  const funnel = relayPeer === undefined && request.headers.has("tailscale-funnel-request");
  const tailscaleLogin = relayPeer === undefined ? request.headers.get("tailscale-user-login") : null;
  const forwardedFor = relayPeer === undefined ? request.headers.get("x-forwarded-for") : null;
  const requestHost = request.headers.get("host");
  // the guessing budget of the address that asks (auth.ts): a token presented while it waits is not compared
  // on the LAN listener `via lan-https` puts every peer in one shared budget too (auth.ts sharedKey)
  const client = relayPeer !== undefined ? `relay:${relayPeer.id}` : ctx.lanHttps === true && ip !== null ? `${ip.address} via lan-https` : authClient(ip?.address ?? null, request.headers);
  const presented = relayPeer === undefined ? presentedToken(request, token, client) : null;
  // counted at once, before any await below lets a concurrent guess pass the same check. Every
  // wrong token counts, a paired watch device's too (a right one would upgrade it to drive);
  // the connection server's own bridge token does not
  if (presented === "wrong" && !bridgeAuthorized) recordPresentedTokenFailure(client);
  const tokenMatched = presented === "match";
  let pairedDevice: DeviceMatch | null;
  try {
    // a script's `Authorization: Device` header stands for the cookie a browser holds (#2744)
    // the machine profile reads no device cookie: it lets in no device but through the relay
    pairedDevice = relayPeer ?? (options.profile === "machine" ? null : devices.match(deviceAuthorizationValue(request) ?? deviceCookieValue(parseCookies(request.headers.get("cookie")))));
  } catch (error) {
    // First-cookie confirmation is an authorization write, not best-effort telemetry.
    return errorResponse(error);
  }
  const requestShape = { loopback, forwarded, funnel, tailscaleLogin, forwardedFor, serveOnly };
  const apiPath = pathname === "/ws" || pathname === FAP_SOCKET_PATH || pathname.startsWith("/api/");
  const identity = relayPeer === undefined
    ? await identityOf(token === "" && pairedDevice === null && isServeOwnerRequest(requestShape) && apiPath, requestHost,
      // only the shape decideAccess could let in by login: from loopback, one tailnet address, not Funnel
      token === "" && pairedDevice === null && loopback && tailscaleLogin !== null && !funnel && inTailnet(forwardedFor) && apiPath)
    : { owner: null, tagged: false, soleLogin: null, dnsName: null, tailnetIp: null };
  // Portal reaches this server over loopback, never the LAN listener: its proof is not a way in there
  const portalProven = relayPeer === undefined && ctx.lanHttps !== true && (options.portal?.vouches(request.headers.get("x-portal-proof") ?? null) ?? false);
  // How this request came, for /api/health and the daily active message: the relay session it arrived on (any of
  // its carriers), Portal, else what the request itself proves (observedIngress). Portal's proof says so even when
  // the token or a paired device signed the request in. A Portal with no sign-in has no proof to send: for
  // /api/health (`portalShape`) a request from this PC in the shape it forwards (X-Forwarded-Proto https) to an
  // address it serves is taken as Portal's, since another program here could send the same and would only
  // mislabel its own answer. That shape is headers, so the counts never take it
  const requestIngress = (portalShape: boolean): ObservedIngress => {
    if (relayPeer !== undefined) return "relay";
    if (portalProven || (portalShape && loopback && request.headers.get("x-forwarded-proto") === "https" && (options.portal?.serves(requestHost) ?? false))) return "portal";
    return observedIngress({ ...requestShape, ...identity, peerKnown: ip !== null, forwardingHeaders: forwardingHeaders(request.headers) });
  };
  let access = options.profile === "machine" ? decideMachineAccess({ relayPeer, ownerSocket: ctx.ownerSocket === true, host: requestHost, forwarded: machineForwardingHeaders(request.headers) }) : decideAccess({
    relayPeer,
    ...requestShape,
    host: requestHost,
    tokenMatched,
    device: pairedDevice,
    ...identity,
    tokenConfigured: token !== "",
    gated: devices.gated || ctx.lanHttps === true,
    portal: {
      proven: portalProven,
      user: portalProven ? request.headers.get("x-portal-user") : null,
      auth: portalProven ? request.headers.get("x-portal-auth") : null,
      role: portalProven ? options.portal?.roleFor(request.headers.get("x-portal-user"), request.headers.get("x-portal-auth")) ?? "watch" : "watch",
    },
  });
  // a node the owner removed gets no Tailscale grant, and a device's own credential over the tailnet names its node on
  // its row (apps/host/services/access/tailnet-nodes.ts). Through Serve (loopback) only the address the local tailscaled wrote counts:
  // one source. A direct connection to a tailnet bind is named by its socket's peer, never by a header it sent
  let tailnetNode: string | null = null;
  if (options.profile !== "machine" && relayPeer === undefined) {
    const peer = ip?.address.replace(/^::ffff:/i, "") ?? null;
    ({ access, node: tailnetNode } = await tailnetNodeGate(access, {
      address: loopback ? (forwarded && !funnel && inTailnet(forwardedFor) ? forwardedFor : null) : inTailnet(peer) ? peer : null,
      owner: identity.owner, nodes: ctx.services.tailnetNodes, rows: devices, whois: ctx.services.whoisNode,
      locked: () => devices.failsClosed,
    }));
  }
  const ownWindow = access.level === "full" && (access.via === "local" || (access.via === "token" && loopback && !forwarded));
  // the desktop app's own window, by the secret it started this server with: any other program on this PC reaches
  // loopback too, so only this opens, signs for, drives and lists the account PCs that window opened
  const windowCredential = ownWindow && windowSecretMatches(request, ctx.services.windowSecret);
  if (!windowCredential && machineAsked !== undefined && machines?.ownWindowDrives(machineAsked) === true) {
    setRequestRoute("window-pc-refusal");
    return windowPcOnly();
  }
  if (!windowCredential && windowPcAction) {
    setRequestRoute(pathname);
    return windowPcOnly();
  }
  // who is told of a join that waits to be seen, and may mark it seen (apps/host/services/access/join-notices.ts shownTo)
  const joinViewer: JoinViewer = { ownWindow, since: access.level === "full" && access.device ? devices.addedAt(access.device.id) : undefined };
  // a key that waits for this PC's screen: its own window may have the confirm page opened, which decides it with its
  // own same-user check; any other window is told so (the page's port is never sent, R8)
  if (pathname === "/api/account/confirm-page" && ctx.services.openConfirmPage !== undefined) {
    setRequestRoute(pathname);
    const refuse = (code: string, message: string, status: number) => jsonResponse({ error: { code, message } }, status, { "cache-control": "no-store" });
    if (request.method !== "POST") return refuse("method_not_allowed", "use POST", 405);
    if (!ownWindow) return refuse("local_required", "Open the confirm page on this PC's own screen.", 403);
    if (!sameOrigin(request) || request.headers.get("x-herdr-machine") !== "1") return refuse("invalid_origin", "Open it from this app", 403);
    return await ctx.services.openConfirmPage() ? new Response(null, { status: 204, headers: { "cache-control": "no-store" } })
      : refuse("confirm_page_unavailable", "The confirm page could not be opened here. Run ovis confirm on this PC.", 409);
  }
  // a Tailscale change (serve Ovis on the tailnet, open the app) is asked only from this PC's own window: any other
  // caller, a relayed or account-joined one included, is told so before anything is read or run
  const tailscaleControl = pathname === TAILSCALE_CONTROLS.serve || pathname === TAILSCALE_CONTROLS.open;
  if (tailscaleControl && !ownWindow) {
    setRequestRoute(pathname);
    return jsonResponse({ error: { code: "local_required", message: "Set up Tailscale on this PC's own screen." } }, 403, { "cache-control": "no-store" });
  }
  const bridgeModelRead = pathname === AGENT_MODELS_PATH && request.method === "GET";
  const authenticated = access.level === "full" || ((bridgePath || bridgeModelRead) && bridgeAuthorized);
  // a connection or stream on a grant a lock would refuse ends when a lock is written (T46, S24); a row ends through
  // the store, and this PC's own programs keep working
  const node = tailnetNode;
  const untilRefused = node === null ? undefined : (close: () => void) => ctx.services.tailnetNodes.onBlocked(node, close);

  // on the owner's socket a request naming another host or showing a proxy gets nothing, its health included
  if (options.profile === "machine" && access.level !== "full") return machineUnauthorized(pathname);

  if (requiresAuth(pathname) && !authenticated) {
    setRequestRoute("auth-refusal");
    // a script's Bearer guess is told to wait; a browser's cookie gets the usual 401 and its sign-in form
    if (presented === "held" && pathname !== "/ws" && request.headers.has("authorization")) return presentedTokenHeld(client);
    // this PC's own window is told what it cannot read (the file, the folder), where any other caller hears the general words
    return pathname === "/ws" ? new Response("unauthorized", { status: 401 })
      : unauthorizedJson(access.level === "none" ? access.reason : "token_required", ownWindow ? devices.accountError : null);
  }

  if (options.profile === "machine" && machineRouteRestricted(pathname, request.method)) {
    setRequestRoute("machine-profile-refusal");
    return jsonResponse({ error: { code: "machine_profile", message: "This control is unavailable in the machine profile" } }, 409);
  }
  const profileRoster = options.profile === "machine" && machineRosterPath(pathname);
  const engineRefusal = profileRoster || (options.profile === "machine" && (pathname === "/api/session" || pathname === "/ws")) ? await options.machineRefusal?.() : undefined;

  const readOnly = access.level === "full" && access.role === "watch";
  // who started a followed sign-in: only that device (or that signed-in browser) reaches it again
  const loginOwner = access.level === "full" ? (access.device ? `device:${access.device.id}` : `${access.via}:${access.login ?? ""}`) : null;
  if (pathname.startsWith("/api/") && mutating && !sameOrigin(request)) {
    setRequestRoute("origin-refusal");
    return jsonResponse({ error: { code: "invalid_origin", message: "Use controls from this app" } }, 403);
  }
  // An empty segment ("//", or a trailing "/") or an encoded separator reads as another route to
  // the checks below, while the PC proxy drops empty segments before forwarding:
  // `/api/machines/<id>//fs/file` would pass as not a file read, `<id>/sessions/history/` as no history.
  if (pathname.startsWith("/api/") && nonCanonicalPath(pathname)) return jsonResponse({ error: { code: "not_found", message: "not found" } }, 404);
  // What a watching device must not reach, spelled out rather than inferred from the
  // method: file contents (those files include credentials) and a directory listing
  // (names and sizes are the shape of a repository the terminals never print), plus
  // every mutation except the two below.
  const fileRead = /^\/api\/(?:machines\/[^/]+\/)?fs\//.test(pathname);
  const directoryListing = /^\/api\/(?:machines\/[^/]+\/)?workspace\/directories$/.test(pathname);
  // Signing a device's own alerts in is a preference of that device, so `watch` keeps
  // it. The endpoint it registers is https-only (apps/host/services/notify/push-payload.ts), and that is the
  // protection: a watch device's subscription is delivered every status change anyway.
  // /api/push/test stays with a session that can drive only because it is a mutation; /api/push/status
  // is a POST only to keep the subscription out of the address, and answers the device about its own.
  // A watch device may report its own connection metadata, never terminal input or file data.
  const ownPreferences = pathname === "/api/auth" || pathname === "/api/push/subscribe" || pathname === "/api/push/status" || pathname === "/api/connection-diagnostics";
  // a repository's changes are file contents too: the patch of a credential file is that file; its
  // history (commit messages, branch names) is read the same way
  const repositoryDiff = /^\/api\/(?:machines\/[^/]+\/)?workspace\/(?:diff|git)\//.test(pathname);
  // a pull request's review comments and job logs are the repository's contents as well
  const pullRequest = /^\/api\/(?:machines\/[^/]+\/)?workspace\/pr(?:\/|$)/.test(pathname);
  // earlier sessions carry their first prompts
  const sessionHistory = /^\/api\/(?:machines\/[^/]+\/)?sessions\/history$/.test(pathname);
  // an agent's commands in a folder, and a pane's, are read from that folder's command files (each row
  // carries a file's first line and its path), as a directory listing and a file read are; the
  // composer's menu that lists them is a drive feature (#2132)
  const commandRows = /^\/api\/(?:machines\/[^/]+\/)?(?:agent|pane)\/commands$/.test(pathname);
  // the paths under a pane's folder that match a query are a directory listing too; they feed the
  // composer's @-mention picker, a drive feature (#2244); so are its Markdown files, which Files' Documents lists
  const paneFiles = /^\/api\/(?:machines\/[^/]+\/)?pane\/(?:files|docs)$/.test(pathname);
  // where a plugin action's run stands carries what its command printed when it failed, asked for by a
  // log id: only the device that started the run (a POST, which a watching device cannot send) asks it
  const pluginRun = /^\/api\/(?:machines\/[^/]+\/)?plugin\/action$/.test(pathname);
  // a repository's checkouts are its folders' paths and branches, those not open in herdr too; the worktree
  // dialog that lists them is a drive feature, and the sidebar names a branch only for a driving device (#2250)
  const worktreeList = /^\/api\/(?:machines\/[^/]+\/)?worktree\/(?:list|inventory)$/.test(pathname);
  // the digits of a waiting comparison are what approving it takes (docs/relay.md, "Who gets in")
  const pairingDigits = pathname === "/api/relay/pairings";
  // a device that waits to link (it paired with a code made for a PC in no account) has the role with the fewest
  // rights, and sends one mutation: its own link, which makes it a device (apps/host/account/routes.ts). Its relay
  // session refuses it every other call but the read of its own account status (apps/host/relay/session.ts)
  const ownLink = relayPeer?.provisional === true && request.method === "POST" && pathname === "/api/account/link";
  // a vouched peer PC connects with role "watch" for panes, yet is an authenticated peer PC for POST /api/usage/peer
  // only when the current relay session proved the row's registered key (never an unproved generic digit comparison)
  const vouchedPeerDevice = ctx.peer.kind === "relay" && access.level === "full" && access.device !== undefined && devices.isVouchedPeerPcSession(access.device.id, ctx.peer.key)
    ? access.device
    : null;
  const peerUsageSync = request.method === "POST" && pathname === "/api/usage/peer" && vouchedPeerDevice !== null;
  // asking an agent for its models starts it on the PC: a watching device asks none, here or through this PC
  const modelList = /^\/api\/(?:machines\/[^/]+\/)?agents\/models$/.test(pathname);
  if (readOnly && (modelList || fileRead || directoryListing || repositoryDiff || pullRequest || sessionHistory || commandRows || paneFiles || pluginRun || worktreeList || pairingDigits || mutating && !ownPreferences && !ownLink && !peerUsageSync)) {
    setRequestRoute("watch-refusal");
    return jsonResponse({ error: { code: "read_only", message: "this device can only watch" } }, 403);
  }
  // a text file is edited (read for it and saved) only by a device that drives this PC, here or through it on another PC (file-edit.ts)
  const textEdit = /^\/api\/(?:machines\/[^/]+\/)?fs\/text$/.test(pathname);
  if (textEdit && !textEditAllowed(access, bridgeAuthorized, pathname.startsWith("/api/machines/"))) {
    setRequestRoute("drive-refusal");
    return jsonResponse({ error: { code: "drive_only", message: "Only a device that drives this PC can edit its files" } }, 403);
  }
  // Portal visitors use the same watch checks above as paired watch devices. Even a Portal
  // identity explicitly given drive in local state cannot use these controls to leave access
  // behind: device changes (including redeeming a pairing code), relay controls (a relay offer
  // carries a pairing code), push subscriptions and their status, and Portal controls require
  // the owner's app credential.
  const standingAccess = mutating && (
    pathname.startsWith("/api/portal/")
    || pathname.startsWith("/api/devices/")
    || pathname === "/api/relay" || pathname.startsWith("/api/relay/")
    || pathname.startsWith("/api/account/")
    || (request.method === "POST" && (pathname === "/api/push/subscribe" || pathname === "/api/push/status"))
    // a destination keeps getting alerts after the visitor who set it lost access, as a push subscription would
    || pathname === "/api/alerts/webhook" || pathname === "/api/alerts/webhook/test"
  );
  // pairing without a code ends in an approval only a window that hears of it can give (relay-pairings below):
  // an ungated LAN window never does, so it neither makes such a link nor answers one
  // the account's members are standing access, like devices: never a Portal visitor's or an open LAN window's
  const postingAccountRecords = request.method === "POST" && pathname === "/api/account/records";
  if (access.level === "full" && pathname.startsWith("/api/account/") &&
      (postingAccountRecords && access.role === "drive" ? !ownerAccess(access) : access.via === "open" || access.via === "portal")) {
    setRequestRoute("owner-refusal");
    return jsonResponse({ error: { code: "owner_only", message: "Manage the account from this PC itself, or from a paired device." } }, 403);
  }
  // one press binds this PC to an account: only this PC's own window may ask it (security-triage), never another
  // device on the LAN, through the relay or with the access token from elsewhere
  // so does vouching for another PC with this PC's account over SSH (docs/account.md, "Adding a PC over SSH")
  if (pathname === "/api/account/ssh-add" && !ownWindow) {
    setRequestRoute("owner-refusal");
    return jsonResponse({ error: { code: "owner_only", message: "Add another PC to your account from this PC itself." } }, 403);
  }
  // so does this PC's own proof for its listing, which lists it again after `ovis logout` left the account
  if ((pathname === "/api/account/one-press" || pathname === "/api/account/pc-proof") && !ownWindow) {
    setRequestRoute("owner-refusal");
    return jsonResponse({ error: { code: "owner_only", message: "Add this PC to your account on this PC itself." } }, 403);
  }
  if (pathname === "/api/account/move" && (!ownWindow || funnel)) {
    setRequestRoute("owner-refusal");
    return jsonResponse({ error: { code: "owner_only", message: "Move this PC from its own window." } }, 403);
  }
  // the list of waiting pairings shows their digits, so it goes only where the approval may come from
  if (access.level === "full" && (access.via === "open" || access.via === "portal") && pathname === "/api/relay/pairings") {
    setRequestRoute("owner-refusal");
    return jsonResponse({ error: { code: "owner_only", message: "Approve pairings on this PC itself, or from a paired device." } }, 403);
  }
  if (access.level === "full" && access.via === "open" && request.method === "POST"
    && (pathname === "/api/relay/link" || pathname === "/api/relay/pairing")) {
    setRequestRoute("open-refusal");
    return jsonResponse({ error: { code: "owner_only", message: "Pair without a code from this PC itself, or from a paired device: an open LAN window is not told when a phone waits for approval." } }, 403);
  }
  // the owner's other PCs answer this PC's own Tailscale login (apps/host/services/machines/tailnet-pcs.ts): an open LAN window, a Portal
  // visitor or a device on the relay must not borrow it to pair this PC with them
  if (pathname === "/api/machines/tailnet" && access.level === "full" && (access.via === "open" || access.via === "portal" || access.via === "relay")) {
    setRequestRoute("owner-refusal");
    return jsonResponse({ error: { code: "owner_only", message: "Add PCs from your Tailscale on this PC itself, or from a device paired with it directly." } }, 403);
  }
  // Another PC of the account is paired with this PC's server by a device that drives this PC (docs/remote-pcs.md, "Through
  // the relay"): a window direct to it, or a device paired with it over the relay, which is how the hosted shell
  // and the phone reach this PC at all. Their account sign-in posts the admission that vouches for this PC, and a member
  // still picks the digits on the other PC. An open LAN window or a Portal visitor has no such sign-in and must not have
  // this PC pair itself with whatever PC they name; a watching device is refused above and in machine-api.ts (read_only).
  // The same routes of another PC asked through this one are the owner's too (machine-api.ts ACCOUNT_PC_PATH).
  if (pathname.startsWith("/api/machines/relay/account/") && access.level === "full" && (access.via === "open" || access.via === "portal")) {
    setRequestRoute("owner-refusal");
    return jsonResponse({ error: { code: "owner_only", message: ACCOUNT_PC_OWNER_ONLY } }, 403);
  }
  // so is another PC's Ovis added by its address: this PC would keep a device token that drives it
  if (pathname === "/api/machines/address" && access.level === "full" && (access.via === "open" || access.via === "portal" || access.via === "relay")) {
    setRequestRoute("owner-refusal");
    return jsonResponse({ error: { code: "owner_only", message: "Add a PC by its address on this PC itself, or from a device paired with it directly." } }, 403);
  }
  // The SSH tab's list (hosts of this PC's ssh config with their user@hostname, and its Tailscale login's PCs) goes
  // only to clients that may drive this PC with full access: this PC itself, its access token, a device paired with
  // it directly to drive, and another PC on the owner's Tailscale login. Each of those can already open a terminal
  // here and read ~/.ssh/config, so the list tells them nothing new. An open LAN window, a Portal visitor and a
  // device on the relay are refused here; a watching device is refused in machine-api.ts (read_only).
  if (pathname === "/api/machines/ssh-candidates" && access.level === "full" && (access.via === "open" || access.via === "portal" || access.via === "relay")) {
    setRequestRoute("owner-refusal");
    return jsonResponse({ error: { code: "owner_only", message: "See the PCs this PC knows on this PC itself, or from a device paired with it directly." } }, 403);
  }
  // and what it keeps open is closed after a while, so it comes through Portal's sign-in again (portal.ts recheckMs)
  const portalRecheckMs = access.level === "full" && access.via === "portal" ? options.portal?.recheckMs : undefined;
  if (access.level === "full" && access.via === "portal" && standingAccess) {
    setRequestRoute("owner-refusal");
    return jsonResponse({ error: { code: "owner_only", message: "A visitor signed in through Portal cannot pair devices, subscribe to alerts or control Portal or the relay here. Use the access token or a paired device." } }, 403);
  }

  // API reads can chain several bounded 10 s Herdr RPCs. Give the handler time to return
  // its JSON result or timeout instead of Bun closing the socket at its default 10 s idle
  // cutoff. Static files keep their default; streaming and long-operation routes override
  // this finite budget below, after access and origin checks have passed. Only a signed-in
  // request gets it: the routes open without sign-in (health, auth, pairing) keep the default,
  // so an unauthenticated client cannot hold idle sockets for a minute.
  if (pathname.startsWith("/api/") && authenticated) ctx.timeout(request, 60);

  const route: RouteRequest = {
    request, url, pathname, headers, ctx, relayPeer, windowPcAction, access, bridgeAuthorized, bridgeUpdatePath, loopback, forwarded, funnel, requestHost, client, pairedDevice, requestIngress, ownWindow, windowCredential, joinViewer, tailscaleControl, authenticated, untilRefused, profileRoster, engineRefusal, readOnly, loginOwner, vouchedPeerDevice, portalRecheckMs,
  };
  // the route groups in the order their routes are tried: the first that answers is the answer. A group whose routes
  // do not match says so at once, so the request reaches its route without waiting a turn; only a group that answers
  // or asks a handler hands back a promise
  for (const routes of ROUTE_GROUPS) {
    const asked = routes(route);
    const answer = asked instanceof Promise ? await asked : asked;
    if (answer !== NO_ROUTE) return answer;
  }

  if (route.pathname.startsWith("/api/")) {
    return jsonResponse({ error: { code: "not_found", message: `unknown endpoint ${route.pathname}` } }, 404);
  }

  // static client - public even when the API is gated, so the login UI can load
  setRequestRoute("static");
  return (options.distDir === undefined ? serveStatic : staticSite(options.distDir))(route.pathname, request.headers.get("accept-encoding"), requestOrigin(request));
  })());
  });
}

const OTHER_MACHINE_FILES = /^\/api\/(?:fs\/|pane\/(?:files|docs|image)$|workspace\/(?:diff\/|git\/|directories$|pr(?:$|\/)))/;

/** Another PC's files, this PC as another server's bridge, its PCs and their links, and the sockets: the terminal's and the agent link's. */
function pcRoutes(route: RouteRequest): RouteAnswer | Promise<RouteAnswer> {
  const { request, url, headers, ctx, windowPcAction, access, bridgeAuthorized, loopback, requestIngress, ownWindow, windowCredential, joinViewer, untilRefused, profileRoster, engineRefusal, readOnly, portalRecheckMs } = route;
  let { pathname } = route;
  const { options, token, bootId, devices, preferences, herdrSidebar, browserSnapshot, seen } = ctx.services;
  const { sidecar, clientSnapshot, machines } = ctx.services.core;
  // the panes' files are on another machine: this disk's would be shown, listed, diffed or written as theirs,
  // so what is read there is read there (herdr-core/machine-files.ts), and the rest is refused
  if (options.localFiles === false && OTHER_MACHINE_FILES.test(pathname)) return (async () => {
    setRequestRoute(pathname);
    const paneCwd = (paneId: string) => paneContext(paneId).then((context) => context.cwd, () => null);
    try {
      const served = options.machineFiles ? await handleMachineFileRequest(request, url, pathname, options.machineFiles(), paneCwd) : null;
      if (served !== null) return served;
    } catch (error) { return errorResponse(error); }
    return jsonResponse({ error: { code: "unsupported", message: "Diffs, git, edits and searches of another machine of herdr-core are not reachable from Ovis yet" } }, 501);
  })();

  if (pathname === "/api/bridge") return (async () => {
    setRequestRoute(pathname);
    const discover = url.searchParams.get("discover") === "herdr";
    // discovery is the owner's (a paired driving device, their Tailscale login, this PC) or the bridge token's, on a
    // tokenless installation too; the identity alone stays the bridge token's there
    if (discover && !bridgeAuthorized && !ownerAccess(access)) return jsonResponse({ error: { code: "forbidden", message: "Only the owner can discover this PC's sessions" } }, 403);
    if (token === "" && !bridgeAuthorized && !discover) return unauthorizedJson();
    try {
      const identity = await bridgeIdentity(sidecar);
      return jsonResponse(discover ? { ...identity, found_herdr_sessions: await discoverHerdrSessions() } : identity);
    } catch (error) { return errorResponse(error); }
  })();
  if (profileRoster || pathname === "/api/pc-links") return (async () => {
    setRequestRoute(pathname);
    if (!sameOrigin(request)) return jsonResponse({ error: { code: "invalid_origin", message: "Use PC controls from this app" } }, 403);
    if (request.method !== "GET") return badRequest("method_not_allowed", "use GET");
    const links = pathname === "/api/pc-links";
    if (links && !ownWindow && (access.level !== "full" || !access.device)) return unauthorizedJson("pairing_required");
    let roster: MachineRoster | undefined;
    if (profileRoster) {
      try {
        roster = await machineRoster(url, async () => browserSnapshot(await clientSnapshot()), { bootId, serverId: ctx.services.relay.serverId() }, options.machineEngine ?? "herdr", engineRefusal);
      } catch (error) { return machineReadError(error, options.machineEngine ?? "herdr", engineRefusal); }
      if (!links) return jsonResponse(roster, 200, { "cache-control": "no-store" });
    }
    if (devices.error !== null) return jsonResponse({ error: { code: "device_store_unavailable", message: "Device list unavailable" } }, 503);
    return jsonResponse(pcLinks(roster?.machines ?? machines?.list() ?? [], listedDevices(devices, access, () => ctx.services.relay.connections())), 200, { "cache-control": "no-store" });
  })();
  if (pathname === "/api/machines" || pathname.startsWith("/api/machines/")) {
    if (!machines) return jsonResponse({ error: { code: "bridge_only", message: "Manage PCs on the connection server" } }, 404);
    if (pathname.startsWith("/api/machines/local/")) {
      if (!sameOrigin(request) || (request.method !== "GET" && request.headers.get("x-herdr-machine") !== "1")) return jsonResponse({ error: { code: "invalid_origin", message: "Use PC controls from this app" } }, 403);
      pathname = pathname.replace("/api/machines/local/", "/api/");
      if (!/^\/api\/(session|agents|agent-catalog$|agent-catalog\/(?:install|sign-in)$|integrations|pane\/|workspace\/|worktree\/|tab\/|layout\/ratio$|agent\/(?:rename|commands)$|plugins\/actions$|plugin\/action$|sessions\/(?:history|resume)$)/.test(pathname)) return badRequest("invalid_route", "Unknown PC endpoint");
      url.pathname = pathname;
      route.pathname = pathname;
    } else return (async () => {
      // a worktree made with an agent waits on git and then agent.start, up to 150 s on the PC, and a
      // resume on agent.start and then its store check (machine-api.ts slowMachinePath)
      // a move's install there is waited for 200 s (machine-api.ts), and so is that PC's comparison with another PC of
      // the account (it holds it 180 s): this connection is held a little longer still
      const machinePathAsked = pathname.split("/").slice(4).join("/");
      ctx.timeout(request, pathname === "/api/machines/events" || windowPcAction === "signs" ? 0 : machinePathAsked === "runtime/move/install" || machinePathAsked === "machines/relay/account/pair" ? 210 : slowMachinePath(machinePathAsked) || pathname === "/api/machines/relay/account/pair" ? 180 : 80);
      const deviceId = access.level === "full" ? access.device?.id : undefined;
      // Tabs opening at once each get a cookie of their own name; a later pairing carries all of them.
      const presentedKeys = streamKeys(request);
      const issuedKey = presentedKeys.length === 0 && pathname === "/api/machines/events" ? newStreamKey() : null;
      const keys = issuedKey === null ? presentedKeys : [issuedKey];
      const openAccess = access.level === "full" && access.via === "open";
      const pairings = machinePairingEvents(ctx, access, keys, joinViewer);
      // a stream ends with what let it in: a device's revoke, the gate closing on one the open LAN let in, Portal's recheck
      const endsWith = deviceId ? (close: () => void) => devices.onRevoke(deviceId, close) : openAccess ? (close: () => void) => devices.endWithGate(close) : portalRecheckMs !== undefined ? (close: () => void) => { const timer = setTimeout(close, portalRecheckMs); return () => clearTimeout(timer); } : undefined;
      // and with a lock, when what let it in is a grant the lock refuses, or with a block of the tailnet node it came from
      const ends = untilRefused === undefined ? endsWith : (close: () => void) => { const stops = [untilRefused(close), endsWith?.(close)]; return () => { for (const stop of stops) stop?.(); }; };
      const response = await handleMachineRequest(request, machines, ends, preferences, readOnly, herdrSidebar, seen, pairings, ctx.relayBodyBudget, ownerAccess(access), devices.opensAll(), devices, ctx.port, windowCredential);
      response.headers.set("cache-control", "no-store");
      if (issuedKey !== null && response.ok) response.headers.append("set-cookie", streamCookie(issuedKey, isSecureRequest(request)));
      return response;
    })();
  }
  if (pathname === "/ws") return (async () => {
    setRequestRoute(pathname);
    if (!sameOrigin(request)) return new Response("invalid origin", { status: 403 });
    const deviceId = access.level === "full" ? access.device?.id : undefined;
    const recheck = portalRecheckMs === undefined ? {} : { recheckMs: portalRecheckMs };
    const machineId = url.searchParams.get("machine_id");
    const browser = url.searchParams.get("receipt_resume_id");
    const commandBrowser = browser && RECEIPT_RESUME_ID.test(browser) ? browser : undefined;
    if (machineId && machineId !== "local") {
      if (access.level === "none") return unauthorizedJson(access.reason);
      if (!windowCredential && machines?.ownWindowDrives(machineId)) return windowPcOnly();
      if (!machines?.endpoint(machineId)) return jsonResponse({ error: { code: "machine_offline", message: "This PC is disconnected" } }, 503);
      // whose receipts these are: the paired device, else the Portal user or Tailscale login the request proved
      const principal = deviceId !== undefined ? JSON.stringify(["device", deviceId])
        : access.portal ? JSON.stringify(["portal", access.portal.method, access.portal.user])
        : access.login !== undefined ? JSON.stringify(["tailscale", access.login.toLowerCase()]) : undefined;
      let relay: MachineRelay | undefined;
      try {
        const watch = readOnly;
        relay = new MachineRelay(machines, machineId, watch, browserSnapshot,
          (browser) => ctx.services.relayReceiptIds.scope(machineId, principal, browser), commandBrowser);
        await relay.ready;
        const upgraded = ctx.upgrade(request, { headers, data: connectionData({ relay, deviceId, readOnly: watch, ...(access.level === "full" && access.via === "open" ? { open: true } : {}), ...recheck, ...(untilRefused ? { untilLock: untilRefused } : {}) }) });
        if (upgraded) return undefined;
        relay.close();
      } catch { relay?.close(); return new Response("remote websocket unavailable", { status: 502 }); }
      return new Response("websocket upgrade required", { status: 426 });
    }
    // what the daily active message counts of this visit: the page's kind of screen and the way it came in;
    // nothing for another server's bridge, or for a surface no page names (visitSurface)
    const surface = bridgeAuthorized ? false : visitSurface(url.searchParams.get("surface"));
    const observed = surface === false ? undefined : requestIngress(false);
    const ingress: TelemetryIngress | undefined = observed === "direct" ? (loopback ? "local" : "lan") : observed;
    // Reuse the terminal socket for the same authorized event document as /api/machines/events.
    const useMachineEvents = machines && !bridgeAuthorized && process.env["OVIS_MACHINE_EVENTS_WS"] !== "0";
    const presentedKeys = streamKeys(request);
    const issuedKey = useMachineEvents && presentedKeys.length === 0 ? newStreamKey() : null;
    const keys = issuedKey === null ? presentedKeys : [issuedKey];
    if (issuedKey !== null) headers.append("set-cookie", streamCookie(issuedKey, isSecureRequest(request)));
    const openAccess = access.level === "full" && access.via === "open";
    const machineEvents = useMachineEvents ? {
      manager: machines, preferences, herdrSidebar, seen,
      ...(windowCredential ? {} : { hidden: (id: string) => machines.ownWindowDrives(id) }),
      pairings: machinePairingEvents(ctx, access, keys, joinViewer),
    } : undefined;
    const managedReceipts = options.bridgeOnly === true && ctx.peer.kind !== "relay" && bearerMatches(request, token);
    const upgraded = ctx.upgrade(request, { headers, data: connectionData({ ...(machineEvents === undefined ? {} : { machineEvents }), deviceId, ...(commandBrowser === undefined ? {} : { commandBrowser }), managedReceipts, ...(ctx.peer.kind === "relay" && ctx.peer.device.id === deviceId && ctx.peer.key ? { provedKey: ctx.peer.key } : {}), readOnly, ...(openAccess && !bridgeAuthorized ? { open: true } : {}), bridge: bridgeAuthorized, ...(surface ? { surface } : {}), ...(ingress === undefined ? {} : { ingress }), ...recheck, ...(untilRefused ? { untilLock: untilRefused } : {}) }) });
    if (upgraded) return undefined;
    return new Response("websocket upgrade required", { status: 426 });
  })();
  if (pathname === FAP_SOCKET_PATH) {
    setRequestRoute(pathname);
    const deviceId = access.level === "full" ? access.device?.id : undefined;
    return handleFapSocket(request, access, (owner) =>
      ctx.upgrade(request, { headers, data: connectionData({ relay: owner, deviceId, readOnly: false, ...(untilRefused ? { untilLock: untilRefused } : {}) }) }));
  }
  return NO_ROUTE;
}

/** Portal, the account and the relay. */
function accountRoutes(route: RouteRequest): RouteAnswer | Promise<RouteAnswer> {
  const { request, pathname, ctx, access, ownWindow } = route;
  const { options, portalGuards } = ctx.services;
  if (pathname === "/api/portal" || pathname.startsWith("/api/portal/")) {
    return handlePortalRequest(request, pathname, options.portal, { port: ctx.port ?? DEFAULT_PORT, ...portalGuards() });
  }
  if (pathname.startsWith("/api/account/")) return handleAccountRequest(request, pathname, ctx, access);
  if (pathname === "/api/relay" || pathname.startsWith("/api/relay/")) {
    // the paired device that asks, when one does: a pairing code it starts or is handed goes with it (DeviceStore.revoke)
    return handleRelayRequest(request, pathname, ctx, access.level === "full" ? access.device?.id ?? null : null, access.level === "full" && access.via === "local", ownWindow);
  }
  return NO_ROUTE;
}

/** CLIProxy, voice, and where alerts go: a webhook and push. */
function notifyRoutes(route: RouteRequest): RouteAnswer | Promise<RouteAnswer> {
  const { request, pathname, ctx, access } = route;
  const { cliProxyRoutes, voice } = ctx.services;
  const { push, alertWebhook } = ctx.services.core;
  if (pathname === "/api/cliproxy" || pathname.startsWith("/api/cliproxy/")) { ctx.timeout(request, 60); return cliProxyRoutes.handle(request); }
  // a long clip can keep a non-streaming provider silent past Bun's 10 s idle limit before the first line
  if (pathname === "/api/voice" || pathname.startsWith("/api/voice/")) { ctx.timeout(request, 180); return handleVoiceRequest(request, pathname, voice); }

  // Settings → Alerts → Also send to: one destination this PC also posts its alerts to (a watching device: none, above)
  if (pathname === "/api/alerts/webhook" || pathname === "/api/alerts/webhook/test") return (async () => {
    // its owner as a push subscription's: a paired device, null for a local/token/Tailscale sign-in, undefined for the open LAN
    const owner = access.level !== "full" ? null : access.device?.id ?? (access.via === "open" ? undefined : null);
    try { return (await handleAlertWebhookRequest(request, pathname, alertWebhook, owner))!; } catch (error) { return errorResponse(error); }
  })();
  if (pathname === "/api/push" || pathname.startsWith("/api/push/")) return (async () => {
    try {
      // a paired device owns its alerts; the open LAN (before any pairing) owns them only while
      // it stays open, like a subscription from before owners (undefined); a local/token/
      // Tailscale sign-in is the owner (null)
      const owner = access.level !== "full" ? null : access.device?.id ?? (access.via === "open" ? undefined : null);
      // the subscription remembers its browser's stream keys, so that browser's own pairing is not
      // pushed to it whoever owns the subscription; a browser without one gets one here
      const presentedKeys = streamKeys(request);
      const issuedKey = presentedKeys.length === 0 && request.method === "POST" && pathname === "/api/push/subscribe" ? newStreamKey() : null;
      const answered = await handlePushRequest(request, pathname, push, owner, issuedKey === null ? presentedKeys : [issuedKey]);
      if (answered && issuedKey !== null && answered.ok) answered.headers.append("set-cookie", streamCookie(issuedKey, isSecureRequest(request)));
      if (answered) return answered;
    } catch (error) {
      return errorResponse(error);
    }
    return NO_ROUTE;
  })();
  return NO_ROUTE;
}