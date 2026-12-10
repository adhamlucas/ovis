/**
 * What a PC's setup tells the person and asks of them, shared by the setup in machines.ts and the PC's own update
 * (own-update.ts): the action a setup stops for, a step's words, and the few answers and limits both use.
 */
import type { BridgeDescriptor } from "./bridge.ts";
import { REMOTE_BUNDLE_VERSION, type FoundHerdrSession, type FoundOvis, type MachineAction, type SetupErrorCode, type SetupStepCode } from "../../../../packages/protocol/machines.ts";

/** an update asked for one release while the PC offers another by now: nothing of it is installed */
export const CHANGED_OFFER = "That PC offers another release now than the one shown. Look at it again, then update.";

/** A setup step's English, from its code: what SetupJob.step says for logs and older apps */
export function setupStepWords(step: SetupStepCode): string {
  const to = (target: string | null) => target ? ` to v${target}` : "";
  switch (step.code) {
    case "connecting": return "Connecting with SSH keys and ssh-agent…";
    case "fingerprint": return "Verify the server fingerprint";
    case "authentication": return "SSH authentication required";
    case "checking": return "Checking the remote environment…";
    case "review": return "Review the changes on this PC";
    case "installing": return "Installing on this PC…";
    case "install_bundle": return `Installing verified ${step.platform} bundle…`;
    case "install_herdr": return "Installing herdr with its own installer…";
    case "register_key": return "Registering the app SSH key…";
    case "restart_bridge": return "Restarting the verified remote bridge…";
    case "start_bridge": return "Starting the remote bridge…";
    case "own_update_ask": return `Asking this PC's own Ovis to update itself${to(step.target)}…`;
    case "own_update_running": return `This PC's own Ovis is updating itself${to(step.target)}: ${OWN_UPDATE_STEPS[step.stage] ?? step.stage}…`;
    case "own_update_connect": return "Connecting to this PC's updated Ovis…";
    case "headless": return "Starting without Windows sign-in…";
    case "connected": return "Connected";
    case "failed": return "Connection failed";
    case "timed_out": return "Connection timed out";
    case "cancelled": return "Cancelled";
  }
}

export const BRIDGE_ANSWER_MS = 15_000;

/**
 * What the person adding the PC is told when the request through the standing tunnel to its bridge
 * fails (#1960): ssh resets the connection when nothing listens on the PC's 127.0.0.1 at that port,
 * as with an Ovis older than this fix that runs with HOST set to another address.
 */
export function bridgeUnreachable(descriptor: BridgeDescriptor, error: unknown): string {
  const at = `127.0.0.1:${descriptor.port}`;
  if (descriptor.managed_remote) return `The bridge on this PC does not answer at ${at} through SSH. Reconnect after checking the remote bridge.`;
  if ((error as Error | null)?.name === "TimeoutError") return `This PC's Ovis did not answer at ${at} through SSH within ${BRIDGE_ANSWER_MS / 1000} seconds. Reconnect after checking that it runs.`;
  return `This PC's Ovis does not answer at ${at} through SSH. If it runs with HOST set to another address, update it or set HOST=127.0.0.1 there, restart it, then add the PC again.`;
}

/** A bundle newer than this app's: never this app's to replace, whichever app started it. */
export function newerBundle(version: unknown): boolean {
  return typeof version === "string" && /^\d+$/.test(version) && Number(version) > Number(REMOTE_BUNDLE_VERSION);
}

export const OWN_UPDATE_STEPS: Record<string, string> = { download: "downloading", dependencies: "installing dependencies", typecheck: "type-checking", build: "building", restart: "restarting" };

export const OWN_CHECK_RUNNING = "That PC's Ovis is still checking for updates; this PC tries again shortly.";

export class MachineActionRequired extends Error {
  constructor(message: string, readonly action: MachineAction, readonly newerServer = false, readonly foundHerdrSessions?: FoundHerdrSession[], readonly foundOvis?: FoundOvis[], readonly code?: SetupErrorCode) { super(message); }
}

export const newerBridge = (version: string): string => `This PC uses a newer bridge (v${version}); this app requires v${REMOTE_BUNDLE_VERSION}. Update this app, then reconnect. The remote bridge was left running.`;

/**
 * An independently managed web server (Ovis run on that PC, not a bridge this app started) is never
 * this app's to update. Whichever side is behind is the one to update: that server through its own
 * Settings, or this app when that server is the newer one.
 */
export const independentBridge = (version: string): string => newerBundle(version)
  ? `This socket uses an independently managed web server of a newer version (v${version}); this app requires v${REMOTE_BUNDLE_VERSION}. Update this app in Settings → Updates, then reconnect; that server was left running.`
  : "This socket uses an independently managed web server. Update it through its own Settings, then reconnect; it was left running.";

export const OWN_OVIS_AWAY = "This PC's own Ovis is not running; this PC tries again until it is back. If it stays away, start it on that PC.";

/** a choice offered for a live Ovis of this account's that cannot answer right now: nothing is started in its place */
export const OWN_OVIS_UNANSWERED = "Ovis on this PC is running but not answering right now. Try it again in a moment, or start a new herdr here.";

/**
 * The Ovis chosen for this PC is gone (no registration, or its process not running). A reconnect waits for it as for an
 * own Ovis that is away (#2047): after a reboot SSH answers before that Ovis has started. A setup in its dialog asks.
 */
export const OWN_OVIS_GONE = "Start Ovis on that PC, or start a new herdr here";
