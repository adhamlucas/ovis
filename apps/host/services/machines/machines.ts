import { AgentNews } from "./agent-news.ts";
import { authenticatedWebSocket } from "../../platform/remote-websocket.ts";
import { randomBytes, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { basename, join } from "node:path";
import { accountAddRelay, LOCAL_MACHINE, pcServerId, WINDOW_PC_GRACE_MS, windowPcId, type AccountAddRelay, type AccountAddTarget, type HerdrIdentity, type RemoteOvis, type Machine, type SetupStepCode, type MachineEvent, type MachineSettings, type PcInstallJob, type PcInstallRequest, type PcUpdateAll, type PcUpdateOffer, type SetupAction, type SetupJob, type SetupProgress, type SetupRequest, type SshTarget } from "../../../../packages/protocol/machines.ts";
import type { ServerMessage, SessionSnapshot, HerdrPane } from "../../../../packages/protocol/protocol.ts";
import type { PushService } from "../notify/push-payload.ts";
import { alertStatus } from "../../../../packages/protocol/notify-policy.ts";
import type { BridgeDescriptor } from "./bridge.ts";
import { HerdrError, sessionSnapshot } from "../../herdr/client.ts";
import { ConnectionDiagnostics, transportFailureCode } from "../../platform/connection-diagnostics.ts";
import { FinishEpochLedger } from "../../panes/finish-epoch-ledger.ts";
import { labelOmoPanes } from "../../panes/conversation.ts";
import type { CompletionTracker } from "../../panes/completion.ts";
import { HerdrProfileState, herdrMachineId } from "./herdr-profile-state.ts";
import { type HerdrMachineProfile, sameSshSession } from "./herdr-profiles.ts";
import { validateTarget } from "../access/machine-security.ts";
import { writePrivateState } from "../../platform/private-state.ts";
import { holdsDocument, readStateDocument, setAsideDamaged } from "../../platform/state-document.ts";
import { AgentChanges } from "../../panes/agent-changes.ts";
import { type RemoteHost } from "./remote-host.ts";
import { discard, readCappedJson, REMOTE_LIMITS } from "../../platform/remote-json.ts";
import { SshConnection } from "./ssh.ts";
import { decodeOffer, SERVER_ID_PATTERN, isWssOrigin, type RelayOffer } from "../../../../packages/mux/relay-offer.ts";
import { offerFromCode, TypedCodeError } from "../../../../packages/mux/relay-code-offer.ts";
import { TailnetPcError, TailnetPcs, type TailnetPcsOptions } from "./tailnet-pcs.ts";
import { sshCandidates, type SshCandidatesOptions } from "./ssh-candidates.ts";
import { followOwnUpdate, offerFromStatus, readOwnStatus, OwnUpdateCancelled } from "./pc-update.ts";
import { appRelease, INSTALLER, PcInstaller, type InstallConnect } from "./pc-install.ts";
import { CHANGED_OFFER, MachineActionRequired, setupStepWords } from "./machine-setup.ts";
import { type PrepareManager, prepareRun } from "./prepare-run.ts";
import { type OwnUpdateManager, ownUpdateOffer, runOwnUpdate } from "./own-update.ts";
import { MachineSetups, type SetupOptions, type SetupPorts } from "./machines-setup.ts";
import { freePort, openWebForward } from "./port-forward.ts";
import { AccountPcError, accountPcOffer } from "./account-pc-offer.ts";
import { warmSshAddresses } from "./ssh-address.ts";
import { readMoveOffer } from "./remote-move.ts";

import { TargetAccountPcError, WINDOW_SIGN_MS, type RelaySocket } from "../../../../packages/mux/relay-channel.ts";
import { verifyRelayProof } from "../../relay/auth-proof.ts";
import { savedIdentityReader } from "../../relay/identity.ts";
import { keyRefused, MAX_DIRECT_CARRIERS } from "../../../../packages/mux/relay-mux.ts";
import { newRouteProbes, offerChanged, openRelayPcTunnel, RelayPcKey, RelayPcRefused, relayPcLabel, removeRelayPcKey, RouteRefusals, routeFrom, routeRefusalsOf, serverDialable, vouchedSupport, windowPcSuites, WindowRelayPcKey, type RelayPcTunnel, type VouchedSupport } from "./relay-pc.ts";
import { base64url } from "../../../../packages/mux/relay-device.ts";
import { relayClock } from "../../relay/clock.ts";
import type { HcMachine, MachineBridge } from "../../herdr-core/machine-bridge.ts";
import { AccountAddChannel } from "./account-add-channel.ts";
import { addressBootId, addressOrigin, AddressPcError, AddressPcRefused, checkAddressTarget, loadAddressPcToken, openAddressPcForward, pairAddressPc, removeAddressPcToken, saveAddressPcToken } from "./address-pc.ts";
import { ACCOUNT_ADD_OLD_OVIS, ACCOUNT_PC_CHECK_CACHE_MAX, ACCOUNT_PC_CHECK_WINDOW_MS, ACCOUNT_PC_CHECKS_PER_WINDOW, ACCOUNT_PC_MS, ACCOUNT_PC_NEGATIVE_CACHE_MS, AccountAddError, accountAddTarget, accountPcFailure, ADDRESS_PC_UPDATES, DEFAULT_SESSION_ONLY, DEFAULT_SETTINGS, DEMANDED_RETRY_INTERVAL_MS, forAlerts, HC_MACHINE_MANAGED, type HeldAccountPc, INSTALL_FROM_CARD, type JobState, MOVE_OFFER_MS, NOT_BRIDGE_APPROVED, NOT_CONNECT_APPROVED, olderOrderRead, OWN_CHECK_WAIT_MS, OWN_UPDATE_POLL_MS, OWN_UPDATE_START_MS, OWN_UPDATES_AT_ONCE, pastThisApp, PcUpdateRefused, RELAY_FOUND_MS, RELAY_PC_UPDATES, type Runtime, savedOrigin, SETUP_JOBS_AT_ONCE, snapshotAfterStatus, SOURCE_CHECK_INTERVAL_MS, type SourceCheck, type SourceProof, type StoredMachine, TERMINAL, viewOnlyFrom, waitsOnApproval, type WindowChallenge, WindowPcError, WindowSignatureTimeout, type WindowSigner } from "./machines-parts.ts";

export { ACCOUNT_PC_CHECK_WINDOW_MS, ACCOUNT_PC_CHECKS_PER_WINDOW, AccountAddError, accountAddTarget, accountPcFailure, actionStep, DEMANDED_RETRY_INTERVAL_MS, type JobState, olderOrderRead, OWN_UPDATE_START_MS, OWN_UPDATES_AT_ONCE, paneAfterStatus, PcUpdateRefused, type Runtime, SOURCE_CHECK_INTERVAL_MS, type SourceProof, WindowPcError } from "./machines-parts.ts";
export { AgentNews, bridgeAgentNews } from "./agent-news.ts";

export class MachineManager {
  private machines = new Map<string, Runtime>();
  private jobs = new Map<string, JobState>();
  private listeners = new Map<(event: MachineEvent) => void, "internal" | "roster">();
  private stopped = false;
  private readonly bridgeWork = new Map<string, Promise<void>>();
  private localBusy = false;
  private localRefreshQueued = false;
  private localRevision = 0;
  private localTimeouts = 0;
  private heardAgents = new AgentNews();
  private localTimer: ReturnType<typeof setInterval>;
  private saveTimer?: ReturnType<typeof setTimeout>;
  private profileState: HerdrProfileState;
  private readonly agentChanges: AgentChanges;
  private statePath: string;
  private written: string | undefined;
  private relayStatePath: string;
  private addressStatePath: string;
  private apartWritten: { relay?: string; address?: string } = {};
  private setAside: string[] = [];
  private sshDir: string;
  private local: Machine = { id: LOCAL_MACHINE, name: hostname(), kind: "local", enabled: true, state: "connecting", error: null, snapshot: null };
  private localFinishes = new FinishEpochLedger();
  private localDiagnostics = new ConnectionDiagnostics("machine.local");
  private remoteDiagnostics = new ConnectionDiagnostics("machine.remote");
  private discoveryTimer?: ReturnType<typeof setTimeout>;
  private discoveryStarted = false;
  private hcTimer?: ReturnType<typeof setTimeout>;
  private hcStart?: (machine: Pick<HcMachine, "id" | "name">, signal: AbortSignal) => Promise<MachineBridge>;
  /** Aborts the bridges still starting: stop() would otherwise wait for their start deadline. */
  private readonly stopping = new AbortController();
  private settingsPath: string;
  private preferences: MachineSettings = { ...DEFAULT_SETTINGS };
  private autoChain: Promise<void> = Promise.resolve();
  private autoQueued = new Set<string>();
  private emitTimer?: ReturnType<typeof setTimeout>;
  private bootId?: string;
  private localFinishEpoch?: () => string;
  private now: () => number;
  private sourceToken = 0;
  private sourceStarts = new Map<string, number>();
  private ownUpdatePollMs: number;
  private ownUpdateStartMs: number;
  private ownUpdateCheckMs: number;
  private ownOfferMs: number;
  private ownWaiting: { id: string; shown?: string; token: symbol }[] = [];
  private ownViaSetup = new Set<string>();
  private readonly installer: PcInstaller;
  private updateQueued = new Map<string, symbol>();
  /** the setup and install group (machines-setup.ts): made with the fields, so it is there before the constructor hands `this` out */
  private readonly setups = new MachineSetups({ machines: this.machines, jobs: this.jobs, updateQueued: this.updateQueued }, this.setupPorts());
  private moveOfferMs: { idle: number; active: number };
  private relaySocket?: (url: string) => RelaySocket;
  private relayDirectSocket?: (url: string) => RelaySocket;
  /**
   * PCs typed codes found (relayFoundByCode), waiting for the person to match their IDs, by a random ticket only the
   * asking window gets: each offer holds that PC's one-time code, so another client naming the PC's public ID takes none.
   */
  private foundByCode = new Map<string, { offer: RelayOffer; at: number }>();
  /**
   * Keys made for other PCs of the account (startAccountPc), one per PC by its `server_id`, held in memory until that PC
   * admits it (pairAccountPc) or ACCOUNT_PC_MS passes since it was made: a key that is not admitted is never written. An
   * Add after a cancelled or refused comparison asks with the same key, whose admission that PC may have read already.
   */
  private accountPcs = new Map<string, HeldAccountPc>();
  /** the random tickets only the asking window gets, each good for one comparison of the key it names */
  private accountPcTickets = new Map<string, HeldAccountPc>();
  /** in-flight account PC support checks, coalesced across tabs by target tuple */
  private readonly accountPcChecksInFlight = new Map<string, Promise<VouchedSupport>>();
  /** short-lived support check results shared across tabs so duplicate retries do not reopen relay sockets */
  private readonly accountPcCheckCache = new Map<string, { readonly state: VouchedSupport; readonly at: number }>();
  /** timestamps of new relay probes started inside ACCOUNT_PC_CHECK_WINDOW_MS across all clients */
  private readonly accountPcCheckStarts: number[] = [];
  private readonly openingWindowPcs = new Map<string, { readonly abort: AbortController; readonly opened: Promise<Machine> }>();
  private readonly routeRefusals = new Map<string, RouteRefusals>();
  /** each challenge with the window key it was issued for: only a signature by that key answers it */
  private readonly windowChallenges = new Map<string, { readonly challenge: WindowChallenge; readonly key: string; readonly nonce: Uint8Array; answer(signature: string): void }>();
  private windowSigner?: WindowSigner;
  /** the window's sign-in key the open window PCs were opened with: an open with another key replaces them all */
  private windowPublicKey?: string;
  private cancelWindowExpiry?: () => void;
  private serverId?: () => string | undefined;
  private readonly tailnet: TailnetPcs;
  private readonly sshCandidateOptions: SshCandidatesOptions;
  /** a preview app's server (OVIS_PREVIEW_PROFILE): it leaves every PC's own Ovis alone */
  private readonly previewProfile: boolean;

  constructor(readonly stateDir: string, private push: PushService, private completions: CompletionTracker, private readLocal: () => Promise<SessionSnapshot> = () => this.completions.readSnapshot(sessionSnapshot, labelOmoPanes),
    options: { restoreReplaced?: () => boolean; installer?: string; bootId?: string; localFinishEpoch?: () => string; now?: () => number; ownUpdate?: { pollMs?: number; startMs?: number; checkMs?: number; offerMs?: number }; moveOfferMs?: { idle: number; active: number }; previewProfile?: boolean; relaySocket?: (url: string) => RelaySocket; relayDirectSocket?: (url: string) => RelaySocket; serverId?: () => string | undefined; tailnet?: TailnetPcsOptions; sshCandidates?: SshCandidatesOptions } = {}) {
    this.bootId = options.bootId;
    this.tailnet = new TailnetPcs(options.tailnet);
    this.sshCandidateOptions = options.sshCandidates ?? (options.tailnet?.readStatus === undefined ? {} : { readStatus: options.tailnet.readStatus });
    this.serverId = options.serverId;
    this.previewProfile = options.previewProfile === true;
    this.relaySocket = options.relaySocket;
    this.relayDirectSocket = options.relayDirectSocket;
    this.localFinishEpoch = options.localFinishEpoch;
    this.ownUpdatePollMs = options.ownUpdate?.pollMs ?? OWN_UPDATE_POLL_MS;
    this.ownUpdateStartMs = options.ownUpdate?.startMs ?? OWN_UPDATE_START_MS;
    this.ownUpdateCheckMs = options.ownUpdate?.checkMs ?? OWN_CHECK_WAIT_MS;
    this.ownOfferMs = options.ownUpdate?.offerMs ?? 5 * 60_000;
    this.moveOfferMs = options.moveOfferMs ?? MOVE_OFFER_MS;
    this.now = options.now ?? (() => performance.now());
    if (this.bootId) this.local.source_boot_id = this.bootId;
    this.profileState = new HerdrProfileState(stateDir);
    this.agentChanges = new AgentChanges(stateDir);
    this.statePath = join(stateDir, "machines.json");
    this.relayStatePath = join(stateDir, "relay-pcs.json");
    this.addressStatePath = join(stateDir, "address-pcs.json");
    this.sshDir = join(stateDir, "ssh");
    this.installer = new PcInstaller({ sshDir: this.sshDir, connect: (request) => this.installConnect(request), onChange: (job) => this.showInstall(job), restore: () => options.restoreReplaced?.() === true, ...(options.installer ? { installer: options.installer } : {}) });
    this.settingsPath = join(stateDir, "machine-settings.json");
    try {
      const saved: unknown = JSON.parse(readFileSync(this.settingsPath, "utf8"));
      if (saved && typeof saved === "object" && typeof (saved as MachineSettings).auto_update_bridges === "boolean") this.preferences.auto_update_bridges = (saved as MachineSettings).auto_update_bridges;
    } catch (error) {
      const cause = error instanceof SyntaxError ? "not valid JSON"
        : error instanceof Error && "code" in error && typeof error.code === "string" ? error.code : "read failed";
      if (cause !== "ENOENT") console.error(`Cannot read ${this.settingsPath}; remote PC settings start empty`, cause);
    }
    if (this.profileState.setAside !== null) this.setAside.push(basename(this.profileState.setAside));
    // bytes that are not JSON (a crash can leave the file all NULs) are moved aside and the app starts
    // without saved PCs; JSON that is not a list of PCs still refuses to start, so nothing replaces it
    // PCs added through the relay live in a file of their own: a release from before them reads machines.json and
    // refuses one it does not know, so a rollback would not start (docs/development.md, rollback restores code)
    for (const path of [this.statePath, this.relayStatePath, this.addressStatePath]) {
      const relayPcs = path === this.relayStatePath;
      const addressPcs = path === this.addressStatePath;
      const read = readStateDocument(path);
      if (read.kind === "malformed") {
        const aside = setAsideDamaged(path);
        this.setAside.push(basename(aside));
        console.error(`${path} is not JSON; it was set aside as ${aside}, and the app starts without the PCs added here`);
      }
      if (read.kind === "json") {
        const saved = read.value;
        if (!Array.isArray(saved)) throw new Error(`Invalid ${basename(path)}; registrations were preserved`);
        for (const item of saved as StoredMachine[]) {
          if (!/^[a-f0-9-]{36}$/.test(item.id) || typeof item.name !== "string" || typeof item.enabled !== "boolean") throw new Error("Invalid machine registration");
          const common = { id: item.id, name: item.name, enabled: item.enabled, state: "disconnected" as const, snapshot: item.snapshot ?? null, error: null };
          let machine: Machine;
          if (relayPcs) {
            if (item.kind !== "relay") throw new Error("Invalid machine registration");
            if (typeof item.relay?.server_id !== "string" || !SERVER_ID_PATTERN.test(item.relay.server_id) || typeof item.relay.relay !== "string" || !isWssOrigin(item.relay.relay)) throw new Error("Invalid machine registration");
            machine = { ...common, kind: "relay", relay: { server_id: item.relay.server_id, relay: item.relay.relay } };
          } else if (addressPcs) {
            if (item.kind !== "address" || !savedOrigin(item.address)) throw new Error("Invalid machine registration");
            machine = { ...common, kind: "address", address: item.address };
          } else if (item.kind === "relay" || item.kind === "address") throw new Error("Invalid machine registration");
          else machine = { ...common, kind: "ssh", target: validateTarget(item.target), ...(typeof item.server_id === "string" && SERVER_ID_PATTERN.test(item.server_id) ? { server_id: item.server_id } : {}) };
          const runtime = this.runtime(machine);
          this.machines.set(item.id, runtime);
          if (item.enabled) queueMicrotask(() => void this.reconnect(runtime));
        }
      }
    }
    void warmSshAddresses([...this.machines.values()].flatMap((runtime) => runtime.machine.kind === "ssh" && runtime.machine.target ? [runtime.machine.target] : []));
    void this.refreshLocal();
    this.localTimer = setInterval(() => void this.refreshLocal(), 5000);
    this.localTimer.unref();
  }
  watchHerdrProfiles(read: () => Promise<HerdrMachineProfile[]>, intervalMs = 5000): void {
    if (this.discoveryStarted || this.stopped) return;
    this.discoveryStarted = true;
    let failures = 0, previousError: string | undefined, previousSyncError: string | undefined;
    const poll = async () => {
      let profiles: HerdrMachineProfile[] | undefined;
      try {
        profiles = await read();
        failures = 0; previousError = undefined;
      } catch (error) {
        const message = error instanceof Error ? error.message : "read failed";
        if (!this.stopped && previousError !== message) console.error("Saved herdr machines could not be refreshed:", message);
        previousError = message; failures++;
      }
      if (profiles && !this.stopped) {
        try { this.syncHerdrProfiles(profiles); previousSyncError = undefined; }
        catch (error) {
          const message = error instanceof Error ? error.message : "sync failed";
          if (previousSyncError !== message) console.error("Saved herdr machines could not be reconciled:", message);
          previousSyncError = message;
        }
      }
      const delay = Math.min(300_000, intervalMs * 2 ** Math.min(failures, 10));
      if (!this.stopped) { this.discoveryTimer = setTimeout(() => void poll(), delay); this.discoveryTimer.unref(); }
    };
    void poll();
  }
  syncHerdrProfiles(profiles: HerdrMachineProfile[]): void {
    if (this.stopped) return;
    const wanted = new Set<string>();
    let changed = false;
    const errors: unknown[] = [];
    for (const profile of profiles) {
      try {
        const id = herdrMachineId(profile.id);
        this.profileState.reconcile(profile.id, profile.target, () => {
          // Stop old authority before fallible cleanup; no setup or reconnect may reuse its key.
          const runtime = this.machines.get(id);
          if (runtime) {
            runtime.machine.enabled = false; this.disconnect(runtime);
            for (const [jobId, job] of this.jobs) if (job.public.machine_id === id) this.cancelJob(jobId);
            this.dropUpdate(runtime);
            this.machines.delete(id); this.agentChanges.forget(id);
            this.emit();
          }
          this.removeKey(id);
        });
        // Manual registrations keep their identity and credentials.
        if (profile.target && [...this.machines.values()].some(({ machine }) => !machine.herdr_profile_id && machine.target && sameSshSession(profile.target!, machine.target))) continue;
        wanted.add(id);
        let runtime = this.machines.get(id);
        const enabled = profile.enabled && !!profile.target;
        const reconnect = !runtime || runtime.machine.enabled !== enabled;
        if (!runtime) {
          runtime = this.runtime({ id, herdr_profile_id: profile.id, name: profile.label, kind: "ssh", target: profile.target ?? undefined, enabled, state: "disconnected", error: null, snapshot: this.profileState.snapshot(profile.id) });
          this.machines.set(id, runtime);
          changed = true;
        } else if (reconnect) {
          this.disconnect(runtime);
          for (const [jobId, job] of this.jobs) if (job.public.machine_id === id) this.cancelJob(jobId);
          this.dropUpdate(runtime);
          changed = true;
        }
        if (runtime.machine.name !== profile.label) { runtime.machine.name = profile.label; changed = true; }
        runtime.machine.enabled = enabled;
        runtime.machine.target = profile.target ? this.profileState.target(profile.id, profile.target) : undefined;
        if (!enabled) {
          runtime.machine.action_required = null;
          runtime.machine.error = profile.target ? "Disabled in herdr" : "This saved herdr machine uses an unsupported SSH address or session.";
        } else if (!this.mayConnect(runtime)) {
          if (reconnect || (!runtime.machine.action_required && runtime.machine.state !== "error")) {
            runtime.machine.action_required = "connect";
            runtime.machine.error = null;
          }
        } else if (reconnect) void this.reconnect(runtime);
      } catch (error) { errors.push(error); }
    }
    for (const [id, runtime] of this.machines) {
      if (!runtime.machine.herdr_profile_id || wanted.has(id)) continue;
      runtime.machine.enabled = false; this.disconnect(runtime);
      for (const [jobId, job] of this.jobs) if (job.public.machine_id === id) this.cancelJob(jobId);
      this.dropUpdate(runtime);
      this.machines.delete(id); this.agentChanges.forget(id);
      changed = true;
    }
    if (changed) this.emit();
    try { this.profileState.prune(new Set(profiles.map((p) => p.id)), (profileId) => this.removeKey(herdrMachineId(profileId))); }
    catch (error) { errors.push(error); }
    this.profileState.flush();
    if (errors.length) throw new AggregateError(errors, "Some saved machine keys could not be removed; cleanup will retry");
  }
  watchHcMachines(read: () => Promise<HcMachine[]>, start: (machine: Pick<HcMachine, "id" | "name">, signal: AbortSignal) => Promise<MachineBridge>, intervalMs = 5000): void {
    if (this.hcStart || this.stopped) return;
    this.hcStart = start;
    let failures = 0, previousError: string | undefined;
    const poll = async () => {
      try {
        this.syncHcMachines(await read());
        failures = 0; previousError = undefined;
      } catch (error) {
        const message = error instanceof Error ? error.message : "read failed";
        if (!this.stopped && previousError !== message) console.error("herdr-core's machines could not be read:", message);
        previousError = message; failures++;
      }
      if (!this.stopped) { this.hcTimer = setTimeout(() => void poll(), Math.min(60_000, intervalMs * 2 ** Math.min(failures, 4))); this.hcTimer.unref(); }
    };
    void poll();
  }
  syncHcMachines(list: readonly HcMachine[]): void {
    if (this.stopped) return;
    const wanted = new Set<string>();
    let changed = false;
    for (const hc of list) {
      const id = `hc-${hc.id}`;
      wanted.add(id);
      let runtime = this.machines.get(id);
      if (!runtime) {
        runtime = this.runtime({ id, name: hc.name, kind: "hc", enabled: true, state: "disconnected", error: null, snapshot: null });
        runtime.hc = { id: hc.id, name: hc.name };
        this.machines.set(id, runtime);
        changed = true;
      }
      // its terminals are known by its name (`lab/t3`): renamed, its server starts again under the new one
      if (runtime.hc!.name !== hc.name) {
        this.disconnect(runtime);
        runtime.hc = { id: hc.id, name: hc.name };
        runtime.machine.name = hc.name;
        changed = true;
      }
      if (runtime.machine.logout_warning?.linger_user !== hc.logoutWarning?.linger_user) {
        if (hc.logoutWarning) runtime.machine.logout_warning = hc.logoutWarning;
        else delete runtime.machine.logout_warning;
        changed = true;
      }
      if (!hc.connected) {
        const error = `herdr-core cannot reach this machine (${hc.why ?? "not connected"})`;
        if (runtime.machine.state !== "disconnected" || runtime.machine.error !== error) { this.disconnect(runtime); runtime.machine.error = error; changed = true; }
      } else if (runtime.machine.state === "disconnected") {
        runtime.machine.error = null;
        void this.reconnect(runtime);
      }
    }
    for (const [id, runtime] of this.machines) {
      if (runtime.machine.kind !== "hc" || wanted.has(id)) continue;
      runtime.machine.enabled = false; this.disconnect(runtime);
      this.machines.delete(id); this.agentChanges.forget(id);
      changed = true;
    }
    if (changed) this.emit();
  }
  private mayConnect(runtime: Runtime): boolean {
    const machine = runtime.machine;
    return !machine.herdr_profile_id || !!machine.target && this.profileState.connectionApproved(machine.herdr_profile_id, machine.target);
  }
  private setupOwns(runtime: Runtime): boolean {
    return [...this.jobs.values()].some((job) => job.public.machine_id === runtime.machine.id && (!TERMINAL.has(job.public.phase) || job.closing));
  }
  private mayManageBridge(runtime: Runtime): boolean {
    const machine = runtime.machine;
    return !machine.herdr_profile_id || !!machine.target && this.profileState.approved(machine.herdr_profile_id, machine.target);
  }
  private removeKey(id: string): void {
    for (const suffix of ["", ".pub"]) try { unlinkSync(join(this.sshDir, id + suffix)); } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
  private runtime(machine: Machine): Runtime { return { machine, attempts: 0, generation: 0, refreshing: false, refreshQueued: false, snapshotRevision: 0, terminals: new Set(), finishes: new FinishEpochLedger(machine.snapshot) }; }
  list(): Machine[] {
    const own = this.serverId?.();
    for (const runtime of this.machines.values()) {
      runtime.machine.runtime = runtime.machine.state === "connected" && runtime.machine.herdr ? runtime.machine.herdr.runtime ?? "herdr" : undefined;
      if (runtime.machine.kind !== "hc") runtime.machine.ovis_update = this.updateOffer(runtime);
      if (runtime.retry !== undefined && runtime.retryAt !== undefined) runtime.machine.retry_in_ms = Math.max(0, Math.round(runtime.retryAt - this.now()));
      else delete runtime.machine.retry_in_ms;
      if (runtime.machine.state === "reconnecting" && runtime.failingSince !== undefined) runtime.machine.failing_ms = Math.max(0, Math.round(this.now() - runtime.failingSince));
      else delete runtime.machine.failing_ms;
    }
    const machines = [own ? { ...this.local, server_id: own } : this.local, ...[...this.machines.values()].map((r) => r.machine)];
    // Serving a roster never observes changes: it can be a cached snapshot or a read between a
    // status frame and its counter. Only accepted live snapshots and status frames date changes.
    return machines.map((machine) => {
      if (!machine.snapshot) return machine;
      const snapshot = this.agentChanges.snapshot(machine.id, machine.snapshot, false);
      return snapshot === machine.snapshot ? machine : { ...machine, snapshot };
    });
  }
  private updateOffer(runtime: Runtime): PcUpdateOffer | null {
    const machine = runtime.machine;
    // a disabled PC is not this app's to touch: updating it would connect it again (setup enables what it connects)
    if (machine.kind === "hc" || !machine.enabled) return null;
    if (machine.state === "connected") {
      if (!runtime.ownOffer) return null;
      const offer = { ...runtime.ownOffer, revision: runtime.offerRevision ?? null };
      // an SSH PC on a release newer than this app is refused by it (a newer bridge): updating it would cut it off from here
      const past = machine.kind === "ssh" ? pastThisApp(offer) : null;
      return past ? { ...offer, updatable: false, reason: past } : offer;
    }
    const own = machine.remote_ovis;
    const fix = runtime.installFix;
    if (machine.kind === "ssh" && own && !own.updatable && fix && machine.target && sameSshSession(fix.target, machine.target)) {
      const release = appRelease();
      // it ends with this app's setup there, which needs the same approvals as an update
      // a restart then updates it to the release its own Ovis offers: never one newer than this app
      const unapproved = (machine.target.session ? DEFAULT_SESSION_ONLY : null) ?? (fix.mode === "restart" ? pastThisApp({ updatable: true, latest_version: own.latest_version }) : null) ?? (!this.mayConnect(runtime) ? NOT_CONNECT_APPROVED : !this.mayManageBridge(runtime) ? NOT_BRIDGE_APPROVED : null);
      return { how: "install", current_version: own.version, latest_version: fix.mode === "replace" ? release.slice(1) : own.latest_version, updatable: !unapproved, reason: unapproved,
        ...(fix.mode === "restart" ? { revision: runtime.remoteRevision ?? null } : {}),
        steps: fix.mode === "replace"
          ? [`Stop the Ovis server started by hand on that PC (process ${fix.pid}); its settings and data stay.`, `Install Ovis ${release} there with its official installer (install.sh at ${release}, as ${INSTALLER} gives it), as a herdr plugin that updates itself; an Ovis already installed there is started and updated instead.`, "As when it is run by hand, the installer adds what is missing for this account only (herdr, Bun 1.4 or newer, which may add itself to the shell's startup file), and serves Ovis to the tailnet when Tailscale runs there. Where herdr is not running, it starts it and has a user service start it again (ovis-herdr on Linux, only where this account's lingering is on or it can turn it on without a password; a LaunchAgent on a Mac).", "Start it and connect to it. herdr and its sessions keep running."]
          : [`Restart that PC's Ovis (process ${fix.pid}) through its own launcher (its herdr plugin or user service), so it runs the supervisor that installs updates.`, `Then have it install its update${own.latest_version ? ` v${own.latest_version}` : ""}. herdr and its sessions keep running.`] };
    }
    if (machine.kind === "ssh" && own) {
      // its own update runs through this app's setup there, which needs the same approvals as a bridge update
      const unapproved = !own.updatable ? null : pastThisApp(own) ?? (!this.mayConnect(runtime) ? NOT_CONNECT_APPROVED : !this.mayManageBridge(runtime) ? NOT_BRIDGE_APPROVED : null);
      return { how: "own", current_version: own.version, latest_version: own.latest_version, updatable: own.updatable && !unapproved, reason: unapproved ?? own.reason, revision: runtime.remoteRevision ?? null };
    }
    if (machine.kind === "ssh" && machine.action_required === "update_bridge") {
      if (!this.mayConnect(runtime)) return { how: "bridge", current_version: null, latest_version: null, updatable: false, reason: NOT_CONNECT_APPROVED };
      const approved = this.mayManageBridge(runtime);
      return { how: "bridge", current_version: null, latest_version: null, updatable: approved, reason: approved ? null : NOT_BRIDGE_APPROVED };
    }
    return null;
  }
  private watchOwnOffer(runtime: Runtime, generation: number): void {
    const target = runtime.machine.target;
    const own = runtime.machine.kind === "relay" || runtime.machine.kind === "address" || runtime.machine.kind === "ssh" && !!target && !!runtime.ownOvisAt && sameSshSession(runtime.ownOvisAt, target);
    if (!own) return;
    const read = async () => {
      const endpoint = runtime.endpoint;
      if (runtime.offerReading === generation || !endpoint || generation !== runtime.generation || this.stopped) return;
      runtime.offerReading = generation;
      let offer: PcUpdateOffer | null = null;
      let revision: string | undefined;
      // a server too old to answer the bridge token here offers nothing
      try {
        const status = await readOwnStatus(endpoint);
        offer = offerFromStatus(status);
        if (offer && typeof status?.latest_revision === "string") revision = status.latest_revision;
      } catch { }
      finally { if (runtime.offerReading === generation) runtime.offerReading = undefined; }
      if (generation !== runtime.generation || this.stopped) return;
      runtime.offerRevision = revision;
      if (JSON.stringify(offer) !== JSON.stringify(runtime.ownOffer ?? null)) { runtime.ownOffer = offer; this.emit(); }
    };
    void read();
    runtime.offerTimer = setInterval(() => void read(), this.ownOfferMs);
    runtime.offerTimer.unref();
  }
  finishEnded(pc: string, epoch: string): boolean {
    if (pc === LOCAL_MACHINE) {
      const current = this.localFinishEpoch?.() ?? this.local.snapshot?.finish_epoch;
      return current !== undefined && current !== epoch;
    }
    return this.machines.get(pc)?.finishes.ended(epoch) ?? false;
  }
  get rosterWatched(): boolean {
    for (const kind of this.listeners.values()) if (kind === "roster") return true;
    return false;
  }

  subscribe(listener: (event: MachineEvent) => void, { internal = false } = {}): () => void {
    this.listeners.set(listener, internal ? "internal" : "roster");
    listener({ type: "machines", machines: this.list() });
    return () => this.listeners.delete(listener);
  }
  private emit(event?: MachineEvent): void {
    if (this.stopped) return;
    if (event?.type === "machine-message" && event.message.type === "pane-status") {
      const changedAt = this.agentChanges.status(event.machine_id, event.message.pane_id, event.message.agent_status);
      // a remote PC's own Ovis may name a time of its clock: only this server's is told
      const { changed_at: _theirs, ...message } = event.message;
      if (changedAt !== undefined || _theirs !== undefined) event = { ...event, message: changedAt === undefined ? message : { ...message, changed_at: changedAt } };
    }
    for (const listener of this.listeners.keys()) listener(event ?? { type: "machines", machines: this.list() });
  }
  localMessage(message: ServerMessage): void {
    if (message.type === "pane-status" && this.localFinishes.stale(message.finish_epoch)) return;
    if (["pane-status", "pane-exited"].includes(message.type)) {
      this.localRevision++;
      if (this.localBusy) this.localRefreshQueued = true;
    }
    if (message.type === "pane-exited") this.heardAgents.forget(message.pane_id);
    if (message.type === "pane-status" && this.local.snapshot) {
      this.local.snapshot = snapshotAfterStatus(this.local.snapshot, message);
      this.localFinishes.hold(message.finish_epoch, this.bootId);
    }
    this.emit({ type: "machine-message", machine_id: LOCAL_MACHINE, message });
    if (message.type === "session-changed" || message.type === "pane-exited") void this.refreshLocal();
  }
  resetLocalPanes(): void {
    this.localRevision++;
    this.heardAgents = new AgentNews();
    this.localFinishes = new FinishEpochLedger();
    this.local.snapshot = null;
    this.agentChanges.forget(LOCAL_MACHINE);
  }

  /**
   * Which agent local panes run, as the status collector heard it: in an event (that pane), or
   * in the snapshot it reconciles from. The roster is read on a timer and patched by status
   * frames, which name no agent, so an agent herdr names anew would show up to 5 s late. A page
   * that opens the pane meanwhile takes it for a shell: it opens the terminal lens, and attaching
   * there fits the shared grid to that page. Read again now.
   */
  localAgents(panes: readonly Pick<HerdrPane, "pane_id" | "agent">[], refresh = true): boolean {
    const news = this.heardAgents.hear(panes);
    if (news && refresh) void this.refreshLocal();
    return news;
  }
  async refreshLocal(): Promise<void> {
    if (this.stopped) return;
    if (this.localBusy) { this.localRefreshQueued = true; return; }
    this.localBusy = true;
    try {
      do {
        this.localRefreshQueued = false;
        const revision = this.localRevision;
        const started = performance.now();
        try {
          const snapshot = await this.readLocal();
          if (this.stopped) break;
          this.localTimeouts = 0;
          if (revision !== this.localRevision) { this.localRefreshQueued = true; continue; }
          this.localDiagnostics.recovered(LOCAL_MACHINE, { operation: "snapshot", elapsed_ms: performance.now() - started });
          if (!olderOrderRead(this.local.snapshot, snapshot) && !this.localFinishes.stale(snapshot.finish_epoch)) {
            this.local.snapshot = this.agentChanges.snapshot(LOCAL_MACHINE, snapshot, true);
            this.localFinishes.settle(snapshot);
          }
          this.local.state = "connected"; this.local.error = null;
          this.heardAgents.keepOnly(snapshot.panes);
        } catch (e) {
          if (this.stopped) break;
          if (revision !== this.localRevision) { this.localRefreshQueued = true; continue; }
          const code = e instanceof HerdrError ? transportFailureCode(e.code) : null;
          this.localDiagnostics.failed(LOCAL_MACHINE, code ?? "refresh_failed", { operation: "snapshot", elapsed_ms: performance.now() - started });
          this.localTimeouts = e instanceof HerdrError && e.code === "timeout" ? this.localTimeouts + 1 : 0;
          if (this.local.state !== "connected" || this.local.snapshot === null || this.localTimeouts !== 1) {
            this.local.state = "error"; this.local.error = String(e instanceof Error ? e.message : e);
          }
        }
        this.emit();
      } while (this.localRefreshQueued && !this.stopped);
    } finally { this.localBusy = false; }
  }
  private saveSoon(): void {
    if (this.saveTimer || this.stopped) return;
    this.saveTimer = setTimeout(() => { this.saveTimer = undefined; if (!this.stopped) { try { this.persist(); } catch (e) { console.error("PC state could not be saved:", e instanceof Error ? e.message : "write failed"); } } }, 1000);
    this.saveTimer.unref();
  }
  /**
   * The registrations cannot be recomputed, so they are written durably (writePrivateState): a
   * crash after a plain rename can leave the file its old length in NULs. Every refresh of a remote
   * PC saves soon, mostly with the same snapshot, so only a document that differs from the one on
   * disk pays for the write and its fsync. `last` is for the save that adds a relay or address PC
   * (addRelay, addAddress): that kind's own file, its registration, goes last instead, so a save that
   * fails before it leaves the PC off disk, as it leaves no key or token (#2833).
   */
  private persist(last?: "relay" | "address"): void {
    for (const kind of ["relay", "address"] as const) if (kind !== last) this.persistApart(kind);
    const owned = [...this.machines.values()].filter(({ machine }) => !machine.herdr_profile_id && machine.kind !== "hc").map(({ machine }) => machine);
    const data: StoredMachine[] = owned.filter((m) => m.kind !== "relay" && m.kind !== "address").map((m) => ({ id: m.id, name: m.name, target: m.target!, ...(m.server_id ? { server_id: m.server_id } : {}), enabled: m.enabled, snapshot: m.snapshot }));
    const text = JSON.stringify(data);
    // the PCs' registrations are written last: a save that fails before them leaves them as they were on disk, so a
    // PC moved to another address (setup) is saved there only when nothing else of its save can still fail (#2075)
    for (const { machine } of this.machines.values()) if (machine.herdr_profile_id) this.profileState.saveSnapshot(machine.herdr_profile_id, machine.snapshot);
    this.profileState.flush();
    if (text !== this.written || !holdsDocument(this.statePath, text)) { writePrivateState(this.statePath, data); this.written = text; }
    if (last) this.persistApart(last);
  }
  /** relay-pcs.json and address-pcs.json: PCs a release from before them would refuse in machines.json */
  private persistApart(kind: "relay" | "address"): void {
    const path = kind === "relay" ? this.relayStatePath : this.addressStatePath;
    // a PC the own window opened lives in memory only
    const pcs: StoredMachine[] = [...this.machines.values()].filter(({ windowKey }) => windowKey === undefined).map(({ machine }) => machine).filter((m) => !m.herdr_profile_id && m.kind === kind)
      .map((m) => m.kind === "relay" ? { id: m.id, name: m.name, kind: "relay", relay: m.relay!, enabled: m.enabled, snapshot: m.snapshot }
        : { id: m.id, name: m.name, kind: "address", address: m.address!, enabled: m.enabled, snapshot: m.snapshot });
    const text = JSON.stringify(pcs);
    if (text !== this.apartWritten[kind] || !holdsDocument(path, text)) {
      if (pcs.length > 0 || this.apartWritten[kind] !== undefined || existsSync(path)) writePrivateState(path, pcs);
      this.apartWritten[kind] = text;
    }
  }
  job(id: string): SetupJob | undefined { return this.jobs.get(id)?.public; }
  settings(): MachineSettings { return { ...this.preferences, ...(this.setAside.length > 0 ? { set_aside: [...this.setAside] } : {}) }; }
  updateSettings(patch: Record<string, unknown>): MachineSettings {
    if (patch["auto_update_bridges"] !== undefined) {
      if (typeof patch["auto_update_bridges"] !== "boolean") throw new Error("auto_update_bridges must be boolean");
      this.preferences.auto_update_bridges = patch["auto_update_bridges"];
    }
    mkdirSync(this.stateDir, { recursive: true, mode: 0o700 });
    const tmp = this.settingsPath + ".tmp";
    writeFileSync(tmp, JSON.stringify(this.preferences), { mode: 0o600 });
    renameSync(tmp, this.settingsPath);
    return this.settings();
  }
  /**
   * Update a PC's bridge now, without a dialog: the tap (or the app update) is the approval,
   * and SSH uses the PC's saved key only. A PC that needs a password fails with the reason,
   * and its dialog stays the way in.
   */
  updateBridge(id: string, scheduled = false, expectedRevision?: string): SetupJob {
    const runtime = this.machines.get(id);
    if (!runtime) throw new Error("PC not found");
    if (runtime.machine.kind === "relay") throw new Error(RELAY_PC_UPDATES);
    if (runtime.machine.kind === "address") throw new Error(ADDRESS_PC_UPDATES);
    if (runtime.machine.kind === "hc") throw new Error(HC_MACHINE_MANAGED);
    // its own Ovis updating itself: a bridge update would disconnect it and take over its progress
    if (runtime.ownJob) throw new PcUpdateRefused("This PC is already updating.");
    if (!this.mayConnect(runtime)) throw new MachineActionRequired("Connect this machine first", "connect");
    // A saved herdr machine connected without bridge approval reviews the update in its dialog;
    // an unattended update would also record that approval for later automatic updates.
    if (!this.mayManageBridge(runtime)) throw new MachineActionRequired("Review the bridge update for this machine", "update_bridge");
    if (!scheduled) runtime.updateCancelled = false;
    const past = pastThisApp(runtime.machine.remote_ovis);
    if (past) throw new PcUpdateRefused(past);
    const revision = expectedRevision ?? runtime.remoteRevision;
    return this.setup({ ...runtime.machine.target!, machine_id: id, update_remote: true }, { auto: true, ...(revision ? { expectedRevision: revision } : {}) });
  }
  update(id: string, shown?: string): { job_id: string } {
    const runtime = this.machines.get(id);
    if (!runtime) throw new Error("PC not found");
    if (this.updateRunning(runtime)) throw new PcUpdateRefused("This PC is already updating.");
    const offer = this.updateOffer(runtime);
    if (!offer) throw new PcUpdateRefused(runtime.machine.state === "connected" ? "This PC's Ovis is up to date." : "This PC is not connected; its update is offered once it is.");
    if (!offer.updatable) throw new PcUpdateRefused(offer.reason ?? "This PC cannot take its update from here.");
    // the release the person saw: one the PC offers instead since is shown first, never installed unseen
    if (shown !== undefined && typeof offer.revision === "string" && shown !== offer.revision) throw new PcUpdateRefused("That PC offers another release now than the one shown. Look at it again, then update.");
    if (offer.how === "install") return { job_id: this.install({ machine_id: id }, shown ?? offer.revision ?? undefined).id };
    if (runtime.machine.state === "connected") return { job_id: this.updateOwn(runtime, shown ?? offer.revision ?? undefined) };
    return { job_id: this.updateBridge(id, false, shown ?? offer.revision ?? undefined).id };
  }
  install(request: PcInstallRequest, shown?: string): PcInstallJob { return this.setups.install(request, shown); }
  installJob(id: string): PcInstallJob | undefined { return this.installer.job(id); }
  cancelInstall(id: string): void { this.installer.cancel(id); }
  resolveFor(body: unknown): Promise<void> { return this.setups.resolveFor(body); }
  private installConnect: InstallConnect = (request) => this.setups.installConnect(request);
  private showInstall(job: PcInstallJob): void { this.setups.showInstall(job); }
  updateAll(ownWindow = false): PcUpdateAll {
    const result: PcUpdateAll = { started: [], queued: [], skipped: [] };
    for (const runtime of this.machines.values()) {
      if (!ownWindow && runtime.windowKey) continue;
      const id = runtime.machine.id;
      const offer = this.updateOffer(runtime);
      if (!offer) continue;
      if (this.updateRunning(runtime)) { result.skipped.push({ machine_id: id, reason: "This PC is already updating." }); continue; }
      if (!offer.updatable) { result.skipped.push({ machine_id: id, reason: offer.reason ?? "This PC cannot take its update from here." }); continue; }
      // an install over SSH changes more on that PC than an update (its steps say what): its card starts it, once read
      if (offer.how === "install") { result.skipped.push({ machine_id: id, reason: INSTALL_FROM_CARD }); continue; }
      const own = runtime.machine.state === "connected" || offer.how === "own";
      const shown = offer.revision ?? undefined;
      try {
        if (own && this.mayStartOwn(runtime)) { result.started.push({ machine_id: id, job_id: this.startOwn(runtime, shown) }); continue; }
        if (own) this.queueOwn(runtime, shown); else this.queueUpdate(runtime);
        result.queued.push(id);
      } catch (error) { result.skipped.push({ machine_id: id, reason: error instanceof Error ? error.message : String(error) }); }
    }
    this.emit();
    return result;
  }
  cancelUpdate(id: string): boolean {
    const runtime = this.machines.get(id);
    if (!runtime) throw new Error("PC not found");
    if (runtime.ownJob) { runtime.ownJob.asked = true; runtime.ownJob.abort.abort(); return true; }
    const install = this.installer.runningFor(id);
    if (install) { this.installer.cancel(install.id); return true; }
    if (this.updateQueued.delete(id)) { runtime.machine.updating = null; this.emit(); return true; }
    const job = [...this.jobs.values()].find((j) => j.runtime === runtime && j.update && !TERMINAL.has(j.public.phase));
    if (job) { this.cancelJob(job.public.id, false, true); return true; }
    if (this.autoQueued.has(id)) { runtime.updateCancelled = true; return true; }
    return false;
  }
  private dropUpdate(runtime: Runtime): void {
    runtime.ownJob?.abort.abort();
    const install = this.installer.runningFor(runtime.machine.id);
    if (install) this.installer.cancel(install.id);
    if (this.updateQueued.delete(runtime.machine.id)) runtime.machine.updating = null;
  }
  private updateRunning(runtime: Runtime): boolean {
    return !!runtime.ownJob || this.updateQueued.has(runtime.machine.id) || this.autoQueued.has(runtime.machine.id) || !!this.installer.runningFor(runtime.machine.id) || [...this.jobs.values()].some((j) => j.public.machine_id === runtime.machine.id && !TERMINAL.has(j.public.phase));
  }
  private mayStartOwn(runtime: Runtime): boolean {
    return this.ownRunning() < OWN_UPDATES_AT_ONCE && (runtime.machine.state === "connected" || this.ownViaSetup.size < SETUP_JOBS_AT_ONCE - 1);
  }
  private ownRunning(): number { let running = this.ownViaSetup.size; for (const runtime of this.machines.values()) if (runtime.ownJob || this.installer.runningFor(runtime.machine.id)) running++; return running; }
  private startOwn(runtime: Runtime, shown?: string): string {
    if (runtime.machine.state === "connected") return this.updateOwn(runtime, shown);
    const id = runtime.machine.id;
    this.ownViaSetup.add(id);
    const release = () => { this.ownViaSetup.delete(id); this.nextOwn(); };
    try {
      const job = this.updateBridge(id, false, shown);
      void (this.jobs.get(job.id)?.finished ?? Promise.resolve()).finally(release);
      return job.id;
    } catch (error) { release(); throw error; }
  }
  private queueOwn(runtime: Runtime, shown?: string): void {
    const token = Symbol(runtime.machine.id);
    this.updateQueued.set(runtime.machine.id, token);
    this.ownWaiting.push({ id: runtime.machine.id, shown, token });
    runtime.machine.updating = { job_id: "", step: "Waiting for the PCs before it to finish updating…", progress: null, queued: true };
  }
  private nextOwn(): void {
    for (let i = 0; !this.stopped && this.ownRunning() < OWN_UPDATES_AT_ONCE && i < this.ownWaiting.length;) {
      const { id, shown, token } = this.ownWaiting[i]!;
      const runtime = this.machines.get(id);
      if (runtime && this.updateQueued.get(id) === token && !this.mayStartOwn(runtime)) { i++; continue; }
      this.ownWaiting.splice(i, 1);
      if (this.updateQueued.get(id) !== token || !runtime) continue;
      this.updateQueued.delete(id);
      runtime.machine.updating = null;
      const offer = this.updateOffer(runtime);
      if (!offer?.updatable || this.updateRunning(runtime) || offer.how === "install" || !(runtime.machine.state === "connected" || offer.how === "own")) continue;
      // the release it was queued for: another one on offer by its turn is told, never installed unseen
      if (shown !== undefined && typeof offer.revision === "string" && offer.revision !== shown) { runtime.machine.update_error = CHANGED_OFFER; continue; }
      try { this.startOwn(runtime, shown); } catch (error) { runtime.machine.update_error = error instanceof Error ? error.message : String(error); }
    }
    this.emit();
  }
  private queueUpdate(runtime: Runtime): void {
    const id = runtime.machine.id;
    const shown = this.updateOffer(runtime)?.revision ?? undefined;
    const token = Symbol(id);
    this.updateQueued.set(id, token);
    runtime.machine.updating = { job_id: "", step: "Waiting for the PCs before it to finish updating…", progress: null, queued: true };
    this.autoChain = this.autoChain.then(async () => {
      if (this.updateQueued.get(id) !== token || this.stopped || this.machines.get(id) !== runtime) return;
      this.updateQueued.delete(id);
      runtime.machine.updating = null;
      const offer = this.updateOffer(runtime);
      if (!offer?.updatable || runtime.machine.state === "connected" || this.updateRunning(runtime)) { this.emit(); return; }
      if (shown !== undefined && typeof offer.revision === "string" && offer.revision !== shown) { runtime.machine.update_error = CHANGED_OFFER; this.emit(); return; }
      try { const job = this.updateBridge(id, false, shown); await this.jobs.get(job.id)?.finished; }
      catch (error) { runtime.machine.update_error = error instanceof Error ? error.message : String(error); this.emit(); }
    });
  }
  private updateOwn(runtime: Runtime, shown?: string): string {
    const id = randomUUID();
    const abort = new AbortController();
    runtime.ownJob = { id, abort };
    runtime.machine.update_error = null;
    // only this PC, at the address it had when asked: a PC removed, replaced or moved meanwhile is not asked
    const target = runtime.machine.target;
    const same = () => this.machines.get(runtime.machine.id) === runtime && (!target || !!runtime.machine.target && sameSshSession(target, runtime.machine.target));
    const revision = shown ?? runtime.offerRevision;
    const show = (step: string) => {
      if (runtime.ownJob?.id !== id) return;
      runtime.machine.updating = { job_id: id, step, progress: null, ovis: true };
      this.emit();
    };
    show("Asking this PC's own Ovis to update itself…");
    const finished = followOwnUpdate({
      cancelled: () => !this.stopped && runtime.ownJob?.asked === true,
      endpoint: () => same() && runtime.machine.enabled && runtime.machine.state === "connected" ? runtime.endpoint : undefined,
      revision,
      refused: () => !same() ? "This PC was removed or moved to another address, so its update is no longer followed." : runtime.machine.state === "error" ? runtime.machine.error ?? "This PC stopped reconnecting." : null,
      signal: abort.signal, onStep: show,
      pollMs: this.ownUpdatePollMs, startMs: this.ownUpdateStartMs, checkMs: this.ownUpdateCheckMs,
    }).then(() => {
      if (runtime.offerRevision === revision) { runtime.ownOffer = null; runtime.offerRevision = undefined; }
    }, (error: unknown) => {
      if (!this.stopped && (!abort.signal.aborted || (error instanceof OwnUpdateCancelled && error.there !== "none"))) runtime.machine.update_error = error instanceof Error ? error.message : String(error);
    }).finally(() => {
      if (runtime.ownJob?.id !== id) return;
      runtime.ownJob = undefined;
      runtime.machine.updating = null;
      this.emit();
      this.nextOwn();
    });
    runtime.ownJob.finished = finished;
    return id;
  }
  setup(request: SetupRequest, options: SetupOptions = {}): SetupJob { return this.setups.setup(request, options); }
  /** What the setup and install group reads and calls of this manager, each when its code reads or calls it (machines-setup.ts). */
  private setupPorts(): SetupPorts {
    return {
      stopped: () => this.stopped,
      previewProfile: () => this.previewProfile,
      sshDir: () => this.sshDir,
      stateDir: () => this.stateDir,
      now: () => this.now(),
      ownUpdateCheckMs: () => this.ownUpdateCheckMs,
      ownUpdateStartMs: () => this.ownUpdateStartMs,
      installer: () => this.installer,
      profileState: () => this.profileState,
      remoteDiagnostics: () => this.remoteDiagnostics,
      setup: (...args) => this.setup(...args),
      cancelJob: (...args) => this.cancelJob(...args),
      verify: (...args) => this.verify(...args),
      stage: (...args) => this.stage(...args),
      progress: (...args) => this.progress(...args),
      wait: (...args) => this.wait(...args),
      ownOffer: (...args) => this.ownOffer(...args),
      runOwnUpdate: (...args) => this.runOwnUpdate(...args),
      mayManageBridge: (...args) => this.mayManageBridge(...args),
      pause: (...args) => this.pause(...args),
      tunnel: (...args) => this.tunnel(...args),
      step: (...args) => this.step(...args),
      showUpdate: (...args) => this.showUpdate(...args),
      updateOffer: (...args) => this.updateOffer(...args),
      updateRunning: (...args) => this.updateRunning(...args),
      updateOwn: (...args) => this.updateOwn(...args),
      nextOwn: () => this.nextOwn(),
      emit: () => this.emit(),
      runtime: (...args) => this.runtime(...args),
      disconnect: (...args) => this.disconnect(...args),
      prepare: (...args) => this.prepare(...args),
      inspectForAccount: (...args) => this.inspectForAccount(...args),
      observe: (...args) => this.observe(...args),
      publish: (...args) => this.publish(...args),
      persist: () => this.persist(),
      watchOwnOffer: (...args) => this.watchOwnOffer(...args),
      retryLater: (...args) => this.retryLater(...args),
    };
  }
  /**
   * Reads, over this job's connection, what the PC's own Ovis says of itself for an account add (its owner's recovery
   * socket, forwarded into this connection's private folder): its public relay fields, checked here, and its account.
   */
  private async inspectForAccount(job: JobState, ssh: SshConnection, generation: number): Promise<AccountAddTarget> {
    const remote = job.accountAdd?.remoteSocket;
    if (remote === undefined) throw new MachineActionRequired(ACCOUNT_ADD_OLD_OVIS, "setup");
    const channel = job.accountAdd!.channel = await AccountAddChannel.open(ssh, remote);
    const answer = await channel.inspect() as Record<string, unknown> | null;
    if (answer !== null && typeof answer === "object" && typeof answer.error === "string") throw new MachineActionRequired(answer.error, "setup");
    const fields = accountAddTarget(answer);
    if (fields === null) throw new MachineActionRequired("That PC's Ovis answered with something this app cannot use. Update Ovis there, then try again.", "setup");
    job.accountAdd!.reached = { channel, ssh, generation, serverId: fields.server_id };
    return fields;
  }
  /**
   * The take of an account add (POST /api/account/ssh-add): tells the PC that job reached the account to join, `account`,
   * which the caller derives from this PC's own binding. Only while the job's connection stands, its PC has not
   * reconnected since, and the PC it answered for is `serverId`. The PC takes the admission on its own proof, turns its
   * relay on and answers with it (`relay`: null where its Ovis did not say).
   */
  async accountTake(jobId: string, serverId: string, account: string): Promise<{ account: string; relay: AccountAddRelay | null; unanswered?: true }> {
    const job = this.jobs.get(jobId);
    const reached = job?.accountAdd?.reached;
    if (!job || !reached || job.public.phase !== "connected") throw new AccountAddError("job_not_found", "No add over SSH of that PC is waiting here. Connect to it again.");
    if (reached.serverId !== serverId) throw new AccountAddError("identity_changed", "That PC is not the one this add reached. Connect to it again.");
    const runtime = this.machines.get(job.public.machine_id);
    if (!runtime || runtime.ssh !== reached.ssh || runtime.generation !== reached.generation || !reached.channel.open) {
      await reached.channel.close();
      throw new AccountAddError("disconnected", "The SSH connection to that PC ended. Connect to it again.");
    }
    // one take per inspect: the channel closes the forward once it answers, whatever it answers, but a `waiting`
    let answer: Record<string, unknown> | null;
    try { answer = await reached.channel.take(account, serverId) as Record<string, unknown> | null; }
    catch {
      // the take may have gone out and its answer been lost (the forward or the connection dropped while that PC waited
      // for its relay): it may be bound, so this PC asks it once more which account it is in, and never says "not added"
      // on a take that got no answer
      const seen = await this.inspectAgain(job, reached);
      if (seen === account) return { account, relay: null, unanswered: true };
      if (seen === undefined) throw new AccountAddError("take_unanswered", "It may have been added. Connect again to check.");
      throw new AccountAddError("refused", "That PC did not take the account");
    }
    if (answer !== null && typeof answer === "object" && typeof answer.error === "string") {
      throw new AccountAddError(typeof answer.code === "string" ? answer.code : "refused", answer.error);
    }
    if (answer === null || typeof answer !== "object" || answer.account !== account) throw new AccountAddError("account_mismatch", "That PC answered for another account");
    return { account, relay: accountAddRelay(answer.relay) };
  }
  /**
   * The account the PC a take got no answer from says it is in, asked once on a forward of its own over the same
   * connection: undefined when it cannot be asked or does not answer for the PC the add reached.
   */
  private async inspectAgain(job: JobState, reached: { ssh: SshConnection; serverId: string }): Promise<string | null | undefined> {
    const remote = job.accountAdd?.remoteSocket;
    if (remote === undefined || !reached.ssh.connected()) return undefined;
    let channel: AccountAddChannel | undefined;
    try {
      channel = await AccountAddChannel.open(reached.ssh, remote);
      const fields = accountAddTarget(await channel.inspect());
      return fields !== null && fields.server_id === reached.serverId ? fields.account : undefined;
    } catch { return undefined; }
    finally { await channel?.close(); }
  }
  /** a step by its code (its English beside it), or by words with no code: a PC's own notice */
  private step(job: JobState, step: SetupStepCode | string): void {
    job.public.step = typeof step === "string" ? step : setupStepWords(step);
    job.public.step_code = typeof step === "string" ? null : step;
  }
  private stage(job: JobState, phase: SetupJob["phase"], step: SetupStepCode | string): void {
    if (job.abort.signal.aborted) throw new Error("Setup cancelled");
    job.public.phase = phase; this.step(job, step); job.public.challenge = null; job.public.ssh_output = null;
    if (phase === "installing") clearTimeout(job.timer);
    job.public.progress = null;
    this.showUpdate(job);
  }
  private progress(job: JobState, stage: SetupProgress["stage"], done: number, total: number | null): void {
    const now = Date.now();
    if (job.public.progress?.stage !== stage) job.stageStartedAt = now;
    const elapsed = now - job.stageStartedAt;
    job.public.progress = { stage, done, total, rate: elapsed >= 500 && done > 0 ? Math.round(done / (elapsed / 1000)) : null, elapsed_ms: elapsed };
    this.showUpdate(job);
  }
  private showUpdate(job: JobState): void {
    if (!job.runtime) return;
    job.runtime.machine.updating = { job_id: job.public.id, step: job.public.step, progress: job.public.progress ?? null, ...(job.own ? { ovis: true } : {}) };
    if (!this.emitTimer) { this.emitTimer = setTimeout(() => { this.emitTimer = undefined; this.emit(); }, 250); this.emitTimer.unref(); }
  }
  private wait(job: JobState): Promise<string> {
    if (job.abort.signal.aborted) return Promise.reject(new Error("Setup cancelled"));
    return new Promise((resolve, reject) => { job.pending = { resolve, reject }; });
  }
  action(id: string, action: SetupAction): void { this.setups.action(id, action); }
  private cancelJob(id: string, timedOut = false, asked = false): void { this.setups.cancelJob(id, timedOut, asked); }
  private get prepareManager(): PrepareManager { return this.setups.prepareManager; }
  private prepare(runtime: Runtime, job?: JobState): Promise<void> {
    return prepareRun(this.prepareManager, runtime, job);
  }
  private async tunnel(ssh: SshConnection, descriptor: BridgeDescriptor): Promise<{ url: string; token: string }> {
    if (!Number.isInteger(descriptor.port) || descriptor.port < 1 || descriptor.port > 65535 || typeof descriptor.token !== "string" || !/^[a-f0-9]{64}$/.test(descriptor.token)) throw new Error("Invalid bridge credentials");
    const port = await freePort();
    await ssh.forward(port, descriptor.port);
    return { url: `http://127.0.0.1:${port}`, token: descriptor.token };
  }
  /** A browser's local TCP forward is separate from the bridge and belongs to this SSH connection (port-forward.ts). */
  forwardWebPort(id: string, remotePort: number, bind: string, ovisPort: number, signal: AbortSignal): Promise<number> {
    return openWebForward(this.machines.get(id), id, remotePort, bind, ovisPort, signal);
  }
  private pause(signal?: AbortSignal): Promise<void> {
    return new Promise((resolve) => {
      const done = () => { clearTimeout(timer); signal?.removeEventListener("abort", done); resolve(); };
      const timer = setTimeout(done, this.ownUpdatePollMs);
      signal?.addEventListener("abort", done, { once: true });
    });
  }
  private get ownUpdateManager(): OwnUpdateManager { return this.setups.ownUpdateManager; }
  private ownOffer(ssh: SshConnection, descriptor: BridgeDescriptor, target: SshTarget, signal?: AbortSignal): ReturnType<typeof ownUpdateOffer> {
    return ownUpdateOffer(this.ownUpdateManager, ssh, descriptor, target, signal);
  }
  private runOwnUpdate(job: JobState, ssh: SshConnection, host: RemoteHost, descriptor: BridgeDescriptor, expectedSocket: string, offer: RemoteOvis): Promise<BridgeDescriptor> {
    return runOwnUpdate(this.ownUpdateManager, job, ssh, host, descriptor, expectedSocket, offer);
  }
  private verify(ssh: SshConnection, descriptor: BridgeDescriptor, expectedSocket: string, forReplacement = false, discover = false): ReturnType<MachineSetups["verify"]> { return this.setups.verify(ssh, descriptor, expectedSocket, forReplacement, discover); }
  endpoint(id: string): { url: string; token: string } | undefined {
    const runtime = this.machines.get(id);
    return runtime?.machine.enabled && runtime.machine.state === "connected" ? runtime.endpoint : undefined;
  }
  /** a PC the own window opened (openAccountPc): only that window drives it, and only that window is shown it */
  ownWindowDrives(id: string): boolean { return this.machines.get(id)?.windowKey !== undefined; }
  trackTerminal(id: string, close: () => void): () => void {
    const runtime = this.machines.get(id);
    runtime?.terminals.add(close);
    return () => runtime?.terminals.delete(close);
  }
  private async readRelayHerdr(runtime: Runtime, endpoint: { url: string; token: string }, generation: number): Promise<void> {
    try {
      const r = await fetch(endpoint.url + "/api/health", { headers: { authorization: `Bearer ${endpoint.token}` }, signal: AbortSignal.timeout(15_000) });
      if (!r.ok) { await discard(r); return; }
      const { herdr } = await readCappedJson<{ herdr?: HerdrIdentity }>(r, REMOTE_LIMITS.health);
      if (generation !== runtime.generation || this.stopped) return;
      if (typeof herdr?.version === "string" && Number.isInteger(herdr.protocol)) runtime.machine.herdr = herdr;
    } catch { }
  }
  private scheduleRefresh(runtime: Runtime, generation: number, delayMs: number): void {
    if (generation !== runtime.generation || this.stopped || !runtime.endpoint) return;
    if (runtime.refreshTimer !== undefined) return;
    runtime.refreshTimer = setTimeout(() => {
      runtime.refreshTimer = undefined;
      if (generation !== runtime.generation || this.stopped) return;
      void this.refresh(runtime).catch((e) => this.lost(runtime, generation, e));
    }, delayMs);
    runtime.refreshTimer.unref();
  }
  private async refresh(runtime: Runtime): Promise<void> {
    if (!runtime.endpoint || this.stopped) return;
    if (runtime.refreshing) { runtime.refreshQueued = true; return; }
    if (runtime.refreshTimer !== undefined) { clearTimeout(runtime.refreshTimer); runtime.refreshTimer = undefined; }
    runtime.refreshing = true;
    const endpoint = runtime.endpoint;
    const generation = runtime.generation;
    // an hc machine's own server gives up on its core at 30 s (apps/host/herdr/client.ts): its answer, not this deadline, ends a slow read
    const timeoutMs = runtime.hc ? 45_000 : 15_000;
    const maxInlineRetries = 1;
    let inlineRetries = 0;
    try {
      if ((runtime.tunnel || runtime.forward || runtime.hc) && !runtime.machine.herdr) {
        await this.readRelayHerdr(runtime, endpoint, generation);
        if (generation !== runtime.generation || this.stopped) return;
      }
      do {
        runtime.refreshQueued = false;
        const revision = runtime.snapshotRevision;
        try {
          const r = await fetch(endpoint.url + "/api/session", { headers: { authorization: `Bearer ${endpoint.token}` }, signal: AbortSignal.timeout(timeoutMs) });
          if (!r.ok) { await discard(r); throw new Error(`Remote herdr unavailable (${r.status})`); }
          const { snapshot } = await readCappedJson<{ snapshot: SessionSnapshot }>(r, REMOTE_LIMITS.sessionSnapshot);
          if (generation !== runtime.generation || this.stopped) return;
          if (revision !== runtime.snapshotRevision) {
            runtime.refreshQueued = true;
            if (inlineRetries < maxInlineRetries) { inlineRetries++; continue; }
            break;
          }
          if (!runtime.move) runtime.machine.error = null;
          if (this.admitRemote(runtime, snapshot)) { this.publish(runtime, snapshot, true); this.emit(); }
        } catch (e) {
          if (generation !== runtime.generation || this.stopped) return;
          if (revision !== runtime.snapshotRevision) {
            runtime.refreshQueued = true;
            if (inlineRetries < maxInlineRetries) { inlineRetries++; continue; }
            break;
          }
          throw e;
        }
      } while (runtime.refreshQueued && generation === runtime.generation && !this.stopped);
    } finally {
      runtime.refreshing = false;
      if (runtime.refreshQueued && runtime.endpoint && !this.stopped) {
        runtime.refreshQueued = false;
        if (generation !== runtime.generation) {
          const nextGeneration = runtime.generation;
          void this.refresh(runtime).catch((e) => this.lost(runtime, nextGeneration, e));
        } else {
          this.scheduleRefresh(runtime, generation, runtime.hc ? 1_500 : 250);
        }
      }
    }
  }
  private async observe(runtime: Runtime): Promise<void> {
    const generation = runtime.generation;
    await this.refresh(runtime);
    if (generation !== runtime.generation || this.stopped) throw new Error("Connection cancelled");
    runtime.machine.state = "connected"; runtime.machine.action_required = null; runtime.machine.found_herdr_sessions = undefined; runtime.machine.found_ovis = undefined; runtime.machine.remote_ovis = null; runtime.remoteRevision = undefined; runtime.installFix = undefined; runtime.attempts = 0; runtime.failingSince = undefined; runtime.updateCancelled = false;
    if (runtime.tunnel) { routeFrom(runtime.machine, runtime.tunnel); viewOnlyFrom(runtime, runtime.tunnel); }
    this.openObserver(runtime, generation);
    this.watchOwnOffer(runtime, generation);
    if (runtime.ssh) runtime.ssh.onExit = () => this.lost(runtime, generation, new Error("SSH connection ended"));
    runtime.poll = setInterval(() => void this.refresh(runtime).catch((e) => this.lost(runtime, generation, e)), runtime.hc ? 30_000 : 5000);
    runtime.poll.unref();
    if (runtime.ssh || runtime.tunnel || runtime.forward) this.watchMove(runtime, generation);
    this.clearPairingRefusal(runtime);
  }
  private watchMove(runtime: Runtime, generation: number): void {
    const watch = runtime.moveWatch ??= { reading: false, again: false };
    if (watch.reading) { watch.again = true; return; }
    clearTimeout(watch.timer);
    watch.reading = true;
    void readMoveOffer(runtime.endpoint!).catch(() => undefined).then((offer) => {
      watch.reading = false;
      if (generation !== runtime.generation || this.stopped) return;
      if (offer !== undefined && JSON.stringify(offer) !== JSON.stringify(runtime.machine.runtime_move)) { runtime.machine.runtime_move = offer; this.emit(); }
      const state = runtime.machine.runtime_move?.status.state;
      const delay = watch.again ? 0 : state === "waiting" || state === "moving" ? this.moveOfferMs.active : this.moveOfferMs.idle;
      watch.again = false;
      watch.timer = setTimeout(() => this.watchMove(runtime, generation), delay);
      watch.timer.unref();
    });
  }
  moveOfferSoon(id: string): void {
    const runtime = this.machines.get(id);
    if (runtime?.moveWatch && runtime.machine.state === "connected" && !this.stopped) this.watchMove(runtime, runtime.generation);
  }
  private openObserver(runtime: Runtime, generation: number): void {
    // one status socket per PC: one left open would handle every frame twice and outlive disconnect()
    const previous = runtime.observer;
    if (previous) { previous.onclose = null; previous.onerror = null; previous.onmessage = null; previous.close(); }
    const endpoint = runtime.endpoint!;
    const ws = authenticatedWebSocket(endpoint.url.replace("http:", "ws:") + "/ws", endpoint.token);
    runtime.observer = ws;
    ws.onopen = () => {
      if (generation !== runtime.generation || this.stopped) return;
      this.remoteDiagnostics.recovered(runtime.machine.id, { operation: "bridge", machine_id: runtime.machine.id });
      ws.send(JSON.stringify({ type: "role", mode: "observe" }));
    };
    ws.onmessage = (event) => {
      if (generation !== runtime.generation || this.stopped) return;
      let message: ServerMessage;
      try { message = JSON.parse(String(event.data)); } catch { return; }
      if (message.type === "pane-status" && runtime.finishes.stale(message.finish_epoch)) return;
      if (["snapshot", "pane-status", "pane-exited"].includes(message.type)) runtime.snapshotRevision++;
      if (message.type === "snapshot") {
        const snapshot = message.snapshot;
        const admitted = this.admitRemote(runtime, snapshot);
        message = { ...message, snapshot: this.agentChanges.snapshot(runtime.machine.id, snapshot, admitted) };
        if (admitted) {
          runtime.machine.snapshot = snapshot;
          runtime.finishes.hold(snapshot.finish_epoch, snapshot.order_epoch);
          this.push.seed(forAlerts(snapshot.panes), runtime.machine.id, runtime.machine.name, pcServerId(runtime.machine), { tabs: snapshot.tabs });
          this.emit();
        }
      }
      if (message.type === "pane-status") {
        if (runtime.machine.snapshot) { runtime.machine.snapshot = snapshotAfterStatus(runtime.machine.snapshot, message); runtime.finishes.hold(message.finish_epoch, runtime.acceptedEpoch); }
        if (runtime.candidate) runtime.candidate = snapshotAfterStatus(runtime.candidate, message);
        void this.push.onStatus(message.pane_id, alertStatus(message.agent_status, message.background_wait), runtime.machine.id).catch(() => {});
      }
      if (message.type === "pane-exited") void this.push.onEnded(message.pane_id, runtime.machine.id).catch(() => {});
      if (message.type === "terminals-lost") void this.push.onTerminalsLost(runtime.machine.id).catch(() => {});
      this.emit({ type: "machine-message", machine_id: runtime.machine.id, message });
      // a status frame is shown as it comes (above): behind an hc machine's stream of them (its core may be across a
      // slow link) the snapshot is read once they settle
      if (runtime.hc && message.type === "pane-status") this.scheduleRefresh(runtime, generation, 2_000);
      else if (["pane-status", "pane-exited", "session-changed"].includes(message.type)) void this.refresh(runtime).catch((e) => this.lost(runtime, generation, e));
    };
    ws.onclose = () => this.lost(runtime, generation, new Error(runtime.tunnel ? "Relay connection to this PC was lost" : runtime.forward ? "Connection to this PC was lost" : runtime.hc ? "This machine's server connection was lost" : "SSH bridge connection interrupted"));
    ws.onerror = () => ws.close();
  }
  private tunnelOptions(runtime: Runtime, generation: number): Parameters<typeof openRelayPcTunnel>[2] {
    const windowKey = runtime.windowKey?.publicSpki;
    return {
      ...(this.relaySocket ? { socket: this.relaySocket } : {}), ...(this.relayDirectSocket ? { directSocket: this.relayDirectSocket } : {}),
      onLost: (error) => this.lost(runtime, generation, error),
      onMoved: () => this.moved(runtime, generation),
      probes: runtime.routeProbes ??= newRouteProbes(), ...(runtime.machine.relay ? { refusals: routeRefusalsOf(this.routeRefusals, runtime.machine.relay.server_id) } : {}),
      onNotice: () => { if (generation === runtime.generation && runtime.tunnel) { routeFrom(runtime.machine, runtime.tunnel); this.emit(); } },
      ...(windowKey !== undefined && runtime.abort ? { windowAuth: { signal: runtime.abort.signal,
        sign: (nonce, serverId, signal) => this.requestWindowSignature(nonce, serverId, windowKey, signal),
      } } : {}),
    };
  }
  private moved(runtime: Runtime, generation: number): void {
    if (generation !== runtime.generation || this.stopped || !runtime.tunnel || runtime.machine.state !== "connected") return;
    this.openObserver(runtime, generation);
    routeFrom(runtime.machine, runtime.tunnel);
    void this.refresh(runtime).catch((e) => this.lost(runtime, generation, e));
    this.emit();
  }
  private lost(runtime: Runtime, generation: number, error: unknown): void {
    if (generation !== runtime.generation || !runtime.machine.enabled || this.stopped) return;
    this.remoteDiagnostics.failed(runtime.machine.id, error instanceof MachineActionRequired ? "action_required" : "connection_lost", { operation: "bridge", machine_id: runtime.machine.id });
    const message = error instanceof Error ? error.message : String(error);
    // a session that was up and is lost may come back on the first try again; a try that failed has said something
    if (runtime.machine.state === "connected" || error instanceof MachineActionRequired) runtime.failingSince = undefined;
    else runtime.failingSince ??= this.now();
    this.disconnect(runtime);
    runtime.machine.error = message;
    const cause = error instanceof Error ? error.cause ?? error : error;
    if (!runtime.windowKey && runtime.machine.kind === "relay" && keyRefused(cause)) runtime.machine.pairing_refused = true;
    // the other PC turned this one away for good (revoked it, say): trying again could only fail the same way
    if (error instanceof RelayPcRefused || error instanceof AddressPcRefused) {
      // an end for another reason (a version or identity the PC cannot take) replaces an earlier refusal of its key
      if (!keyRefused(cause)) this.clearPairingRefusal(runtime);
      runtime.machine.state = "error"; runtime.machine.action_required = null;
      this.emit();
      return;
    }
    if (error instanceof MachineActionRequired && error.action !== "windows_login") {
      runtime.machine.state = "error"; runtime.machine.action_required = error.action;
      runtime.machine.found_herdr_sessions = error.foundHerdrSessions;
      runtime.machine.found_ovis = error.foundOvis;
      this.emit();
      // SSH itself just worked without a password, so the update can run unattended
      if (error.action === "update_bridge" && this.preferences.auto_update_bridges && this.mayManageBridge(runtime) && !runtime.updateCancelled) this.queueAutoUpdate(runtime.machine.id);
      return;
    }
    runtime.machine.action_required = error instanceof MachineActionRequired ? error.action : null;
    if (!(error instanceof MachineActionRequired)) waitsOnApproval(runtime, message);
    this.retryLater(runtime);
  }
  private retryLater(runtime: Runtime): void {
    runtime.machine.state = "reconnecting";
    const delay = Math.min(60_000, 1000 * 2 ** Math.min(runtime.attempts++, 6));
    runtime.retryAt = this.now() + delay;
    runtime.retry = setTimeout(() => { runtime.retry = undefined; if (!this.setupOwns(runtime)) void this.reconnect(runtime); }, delay); runtime.retry.unref();
    this.emit();
  }
  retryNow(id: string): void {
    const runtime = this.machines.get(id);
    if (!runtime || runtime.retry === undefined || this.stopped || !runtime.machine.enabled) return;
    if (runtime.triedAt !== undefined && this.now() - runtime.triedAt < DEMANDED_RETRY_INTERVAL_MS) return;
    clearTimeout(runtime.retry); runtime.retry = undefined;
    void this.reconnect(runtime);
  }
  private async reconnect(runtime: Runtime): Promise<void> {
    if (this.setupOwns(runtime)) return;
    if (!this.mayConnect(runtime)) return;
    if (this.stopped || !runtime.machine.enabled) return;
    this.disconnect(runtime);
    runtime.triedAt = this.now();
    // a PC that waits on its Tailscale approval goes on asking through the next try, which prints the new link
    runtime.machine.state = "reconnecting"; if (runtime.machine.action_required !== "tailscale_check") runtime.machine.action_required = null; this.emit();
    const generation = runtime.generation;
    if (runtime.hc) {
      const hc = runtime.hc;
      const current = () => generation === runtime.generation && !this.stopped && runtime.hc === hc;
      try {
        delete runtime.machine.herdr;
        const prior = this.bridgeWork.get(hc.id) ?? Promise.resolve();
        await this.trackBridgeWork(hc.id, prior.catch(() => undefined).then(async () => {
          if (!current()) return;
          const bridge = await this.hcStart!(hc, this.stopping.signal);
          if (!current()) { await bridge.stop(); return; }
          hc.bridge = bridge; runtime.endpoint = bridge.endpoint;
          void bridge.exited.then(() => this.lost(runtime, generation, new Error("This machine's server stopped")));
        }));
        if (!current()) return;
        await this.observe(runtime); this.emit();
      } catch (e) { this.lost(runtime, generation, e); }
      return;
    }
    if (runtime.machine.kind === "relay") {
      try {
        let key: RelayPcKey | WindowRelayPcKey;
        const wanted = () => !this.stopped && runtime.generation === generation && this.machines.get(runtime.machine.id) === runtime;
        if (runtime.windowKey) {
          key = runtime.windowKey;
          runtime.abort = new AbortController();
        } else {
          try { key = await RelayPcKey.load(this.relayKeyPath(runtime.machine.id), wanted); }
          catch (error) {
            const lostForGood = (error as NodeJS.ErrnoException).code === "ENOENT" || !("code" in (error as object));
            if (!lostForGood) throw error;
            throw new RelayPcRefused("This PC's relay key could not be read. Remove it and add it again with a new pairing link.", { cause: error });
          }
        }
        if (generation !== runtime.generation || this.stopped) return;
        delete runtime.machine.herdr;
        const tunnel = await openRelayPcTunnel(key.offer, key, this.tunnelOptions(runtime, generation));
        if (generation !== runtime.generation || this.stopped) { tunnel.close(); return; }
        runtime.tunnel = tunnel; runtime.endpoint = tunnel.endpoint;
        await this.observe(runtime); this.emit();
      } catch (e) { this.lost(runtime, generation, e); }
      return;
    }
    if (runtime.machine.kind === "address") {
      try {
        delete runtime.machine.herdr;
        await checkAddressTarget(runtime.machine.address!);
        if (generation !== runtime.generation || this.stopped) return;
        runtime.forward = openAddressPcForward(runtime.machine.address!, loadAddressPcToken(this.addressTokenPath(runtime.machine.id)), (error) => this.lost(runtime, generation, error));
        runtime.endpoint = runtime.forward.endpoint;
        await this.observe(runtime); this.emit();
      } catch (e) { this.lost(runtime, generation, e); }
      return;
    }
    runtime.ssh = new SshConnection(runtime.machine.target!, this.sshDir, join(this.sshDir, runtime.machine.id));
    // Tailscale holding this login for an approval is said while ssh still waits, with its link: a try after the approval gets in
    runtime.ssh.onOutput = (text) => {
      if (generation !== runtime.generation || this.stopped || (runtime.machine.action_required === "tailscale_check" && runtime.machine.error === text) || !waitsOnApproval(runtime, text)) return;
      runtime.machine.error = text;
      this.emit();
    };
    try {
      await runtime.ssh.start(); await this.prepare(runtime);
      if (generation !== runtime.generation || this.stopped) return;
      await this.observe(runtime); this.emit();
    } catch (e) { this.lost(runtime, generation, e); }
  }
  private queueAutoUpdate(id: string): void {
    if (this.autoQueued.has(id)) return;
    this.autoQueued.add(id);
    this.autoChain = this.autoChain.then(async () => {
      const runtime = this.machines.get(id);
      if (this.stopped || !runtime?.machine.enabled || runtime.machine.action_required !== "update_bridge" || runtime.updateCancelled || !this.mayManageBridge(runtime) || !this.preferences.auto_update_bridges) return;
      if ([...this.jobs.values()].some((j) => j.public.machine_id === id && !["connected", "failed", "cancelled"].includes(j.public.phase))) return;
      const job = this.updateBridge(id, true);
      await this.jobs.get(job.id)?.finished;
    }).catch((e) => { console.error("Automatic bridge update failed:", e instanceof Error ? e.message : String(e)); })
      .finally(() => { this.autoQueued.delete(id); });
  }
  private trackBridgeWork(id: string, work: Promise<void>): Promise<void> {
    const tracked = work.finally(() => {
      if (this.bridgeWork.get(id) === tracked) this.bridgeWork.delete(id);
    });
    this.bridgeWork.set(id, tracked);
    return tracked;
  }
  private clearPairingRefusal(runtime: Runtime): void {
    if (runtime.machine.pairing_refused) {
      delete runtime.machine.pairing_refused;
      this.closeAccountPc(runtime.machine.relay!.server_id);
    }
  }
  private disconnect(runtime: Runtime): void {
    // A retry drops the saved transport, not the window's working fallback.
    if (!runtime.machine.enabled || this.stopped) this.clearPairingRefusal(runtime);
    if (!this.stopped && runtime.observer) this.agentChanges.disconnected(runtime.machine.id);
    runtime.generation++;
    runtime.refreshQueued = false;
    clearTimeout(runtime.retry); runtime.retry = undefined; clearInterval(runtime.poll);
    clearTimeout(runtime.refreshTimer); runtime.refreshTimer = undefined;
    clearInterval(runtime.offerTimer); runtime.offerTimer = undefined; runtime.ownOffer = undefined; runtime.offerRevision = undefined;
    runtime.abort?.abort(); runtime.abort = undefined;
    runtime.observer?.close(); runtime.observer = undefined;
    for (const close of runtime.terminals) close(); runtime.terminals.clear();
    runtime.ssh?.close(); runtime.ssh = undefined; runtime.endpoint = undefined;
    const webForwards = runtime.webForwards;
    runtime.webForwards = undefined;
    if (webForwards) {
      for (const { ssh } of webForwards.open.values()) void ssh.close().catch(() => {});
      webForwards.open.clear();
    }
    runtime.tunnel?.close(); runtime.tunnel = undefined; delete runtime.machine.route; delete runtime.machine.direct_via; delete runtime.machine.security_notice; delete runtime.machine.security_carrier;
    runtime.forward?.close(); runtime.forward = undefined;
    if (runtime.hc?.bridge) {
      const drain = runtime.hc.bridge.stop().catch((error) => console.warn("Could not stop the machine bridge:", error));
      void this.trackBridgeWork(runtime.hc.id, drain);
      runtime.hc.bridge = undefined;
    }
    runtime.verification?.abort.abort(); runtime.verification = undefined;
    runtime.acceptedEpoch = undefined; runtime.candidate = undefined; runtime.candidateRun = undefined; delete runtime.machine.source_boot_id;
    runtime.move = undefined;
    clearTimeout(runtime.moveWatch?.timer); runtime.moveWatch = undefined; delete runtime.machine.runtime_move;
    runtime.machine.state = "disconnected";
  }
  private admitRemote(runtime: Runtime, snapshot: SessionSnapshot): boolean {
    if (runtime.finishes.stale(snapshot.finish_epoch)) return false;
    const epoch = snapshot.order_epoch;
    if (typeof epoch !== "string" || !Number.isSafeInteger(snapshot.read_seq)) return true;
    if (epoch === runtime.acceptedEpoch) return !olderOrderRead(runtime.machine.snapshot, snapshot);
    if (!olderOrderRead(runtime.candidate, snapshot)) { runtime.candidate = snapshot; runtime.candidateRun = snapshot.finish_epoch; }
    this.sourceCheck(runtime);
    return false;
  }
  private sourceCheck(runtime: Runtime): { call: SourceCheck; fresh: boolean } | null {
    if (runtime.verification) return { call: runtime.verification, fresh: false };
    const endpoint = runtime.endpoint;
    if (!endpoint || this.stopped) return null;
    const id = runtime.machine.id;
    const now = this.now();
    const last = this.sourceStarts.get(id);
    if (last !== undefined && now - last < SOURCE_CHECK_INTERVAL_MS) return null;
    this.sourceStarts.set(id, now);
    const token = ++this.sourceToken;
    const generation = runtime.generation;
    const abort = new AbortController();
    const current = () => !this.stopped && runtime.generation === generation && runtime.endpoint === endpoint && runtime.verification?.token === token;
    const call: SourceCheck = { token, abort, promise: Promise.resolve(null) };
    runtime.verification = call;
    call.promise = (async () => {
      try {
        const response = await fetch(`${endpoint.url}/api/health`, { headers: { authorization: `Bearer ${endpoint.token}` }, signal: AbortSignal.any([abort.signal, AbortSignal.timeout(15_000)]) });
        if (!current() || !response.ok) { await discard(response); return null; }
        const webUi = (await readCappedJson<{ web_ui?: { boot_id?: unknown; server_id?: unknown } } | null>(response, REMOTE_LIMITS.health))?.web_ui;
        const boot = webUi?.boot_id;
        if (!current() || typeof boot !== "string" || boot === "") return null;
        if (typeof webUi?.server_id === "string" && SERVER_ID_PATTERN.test(webUi.server_id) && runtime.machine.server_id !== webUi.server_id) { runtime.machine.server_id = webUi.server_id; this.saveSoon(); }
        this.proved(runtime, boot);
        return boot;
      } catch { return null; }
      finally { if (runtime.verification?.token === token) runtime.verification = undefined; }
    })();
    return { call, fresh: true };
  }
  private publish(runtime: Runtime, snapshot: SessionSnapshot, settled = false, server?: string): void {
    if (runtime.move) { runtime.move.snapshot = snapshot; runtime.move.snapshotServer = settled ? snapshot.order_epoch : server; return; }
    this.agentChanges.snapshot(runtime.machine.id, snapshot, true);
    runtime.machine.snapshot = snapshot;
    if (settled) runtime.finishes.settle(snapshot); else runtime.finishes.hold(snapshot.finish_epoch, server);
    this.saveSoon();
    // A refresh that did not race the observer can recover status changes it missed while disconnected.
    this.push.seed(forAlerts(snapshot.panes), runtime.machine.id, runtime.machine.name, pcServerId(runtime.machine), { reconcileDeferrals: settled, tabs: snapshot.tabs });
  }
  private proved(runtime: Runtime, boot: string): void {
    runtime.machine.source_boot_id = boot;
    runtime.acceptedEpoch = boot;
    const candidate = runtime.candidate;
    const run = runtime.candidateRun;
    runtime.candidate = undefined; runtime.candidateRun = undefined;
    if (candidate?.order_epoch === boot && !olderOrderRead(runtime.machine.snapshot, candidate)) this.publish(runtime, candidate, false, candidate.finish_epoch === run ? boot : undefined);
    else if (runtime.machine.snapshot?.order_epoch !== boot) {
      const generation = runtime.generation;
      void this.refresh(runtime).catch((e) => this.lost(runtime, generation, e));
    }
    this.emit();
  }
  /**
   * GET /api/machines?verify_source_boot: the boot id of the server behind a PC, proved during this
   * request. A health call that was already running when it came is waited for but proves nothing to
   * it; the caller's abort ends only its own wait.
   */
  async verifySourceBoot(id: string, signal?: AbortSignal): Promise<SourceProof> {
    if (id === LOCAL_MACHINE) return this.bootId ? { boot_id: this.bootId } : { refused: "unverified" };
    const runtime = this.machines.get(id);
    if (!runtime) return { refused: "unknown" };
    if (!runtime.endpoint) return { refused: "unverified" };
    const generation = runtime.generation;
    const check = this.sourceCheck(runtime);
    if (!check) return { refused: "interval" };
    const aborted = signal ? new Promise<null>((resolve) => {
      if (signal.aborted) resolve(null);
      signal.addEventListener("abort", () => resolve(null), { once: true });
    }) : null;
    const boot = await (aborted ? Promise.race([check.call.promise, aborted]) : check.call.promise);
    if (!check.fresh || boot === null || signal?.aborted || this.stopped || runtime.generation !== generation) return { refused: "unverified" };
    return { boot_id: boot };
  }
  refreshAfterMove(id: string): () => void {
    const runtime = this.machines.get(id);
    const generation = runtime?.generation;
    return () => {
      if (!runtime || runtime.generation !== generation || this.stopped) return;
      void this.refresh(runtime).catch((e) => this.lost(runtime, generation!, e));
    };
  }
  patch(id: string, patch: { name?: unknown; enabled?: unknown }): void {
    const runtime = this.machines.get(id);
    if (!runtime) throw new Error("PC not found");
    if (runtime.machine.herdr_profile_id) throw new Error("Rename or disable this machine in herdr");
    if (runtime.machine.kind === "hc") throw new Error(HC_MACHINE_MANAGED);
    if (patch.enabled !== undefined && typeof patch.enabled !== "boolean") throw new Error("enabled must be boolean");
    if (patch.name !== undefined) { if (typeof patch.name !== "string" || !patch.name.trim() || patch.name.length > 100) throw new Error("Enter a PC name (1–100 characters)"); runtime.machine.name = patch.name.trim(); }
    if (patch.enabled !== undefined) {
      if (typeof patch.enabled !== "boolean") throw new Error("enabled must be boolean");
      runtime.machine.enabled = patch.enabled;
      if (!patch.enabled && (runtime.machine.action_required === "windows_login" || runtime.machine.action_required === "tailscale_check")) { runtime.machine.action_required = null; runtime.machine.error = null; }
      this.disconnect(runtime);
      for (const [id, job] of this.jobs) if (job.public.machine_id === runtime.machine.id) this.cancelJob(id);
      if (!patch.enabled) this.dropUpdate(runtime);
      // turned on again by a person: what fails from here on is a new run of failures
      if (patch.enabled) { runtime.failingSince = undefined; if (runtime.machine.relay) this.routeRefusals.delete(runtime.machine.relay.server_id); void this.reconnect(runtime); }
    }
    this.persist(); this.emit();
  }
  remove(id: string): void {
    const runtime = this.machines.get(id);
    if (!runtime) throw new Error("PC not found");
    if (runtime.machine.herdr_profile_id) throw new Error("Remove this machine in herdr");
    if (runtime.machine.kind === "hc") throw new Error(HC_MACHINE_MANAGED);
    if (runtime.windowKey) {
      this.dropWindowPc(runtime); this.emit(); return;
    }
    runtime.machine.enabled = false; this.disconnect(runtime);
    for (const [jobId, job] of this.jobs) if (job.public.machine_id === id) this.cancelJob(jobId);
    this.dropUpdate(runtime);
    // the key goes first: a registration saved without the PC must not leave its credential behind
    if (runtime.machine.kind === "relay") removeRelayPcKey(this.relayKeyPath(id));
    if (runtime.machine.kind === "address") removeAddressPcToken(this.addressTokenPath(id));
    this.machines.delete(id); this.agentChanges.forget(id); this.persist();
    for (const suffix of ["", ".pub"]) try { unlinkSync(join(this.sshDir, id + suffix)); } catch {}
    this.emit();
  }
  private relayKeyPath(id: string): string { return join(this.stateDir, "relay-pcs", `${id}.json`); }
  private addressTokenPath(id: string): string { return join(this.stateDir, "address-pcs", `${id}.json`); }
  /**
   * Add a connection → Direct, an https address: pairs with that PC's own Ovis with the six-digit code it shows, as a
   * device that drives it (apps/host/services/machines/address-pc.ts), and adds it once that pairing is saved here.
   */
  async addAddress(address: unknown, code: unknown, name?: unknown): Promise<Machine> {
    if (this.stopped) throw new Error("Server stopping");
    const origin = addressOrigin(address);
    if (typeof code !== "string" || !/^\d{6}$/.test(code.trim())) throw new AddressPcError("code");
    if (name !== undefined && (typeof name !== "string" || !name.trim() || name.length > 100)) throw new Error("Enter a PC name (1–100 characters)");
    const added = (): boolean => [...this.machines.values()].some(({ machine }) => machine.address === origin);
    if (added()) throw new AddressPcError("added");
    await checkAddressTarget(origin);
    // a code this PC shows, typed with this PC's own address, would pair it with itself
    if (this.bootId && await addressBootId(origin) === this.bootId) throw new AddressPcError("self");
    const deviceToken = await pairAddressPc(origin, code.trim(), relayPcLabel());
    if (this.stopped || added()) throw new Error(this.stopped ? "Server stopping" : `That PC is already added. It now also lists ${relayPcLabel()} once more under Phone & devices: revoke that one there.`);
    const id = randomUUID();
    const tokenPath = this.addressTokenPath(id);
    const runtime = this.runtime({
      id, name: typeof name === "string" ? name.trim() : new URL(origin).hostname, kind: "address", address: origin,
      enabled: true, state: "connecting", error: null, snapshot: null,
    });
    const generation = runtime.generation;
    // the PC is added only once its registration is on disk: a save that fails leaves no PC, connection or token behind
    try {
      runtime.forward = openAddressPcForward(origin, deviceToken, (error) => this.lost(runtime, generation, error));
      runtime.endpoint = runtime.forward.endpoint;
      this.machines.set(id, runtime);
      saveAddressPcToken(tokenPath, deviceToken); this.persist("address");
    } catch (error) {
      this.machines.delete(id);
      runtime.machine.enabled = false; this.disconnect(runtime);
      removeAddressPcToken(tokenPath);
      throw new Error(`This PC could not be saved (${error instanceof Error ? error.message : String(error)}). That PC already lists it under Phone & devices as ${relayPcLabel()}: revoke it there.`, { cause: error });
    }
    this.emit();
    try { await this.observe(runtime); this.emit(); } catch (e) { this.lost(runtime, generation, e); }
    return runtime.machine;
  }
  /**
   * Settings → Remote PCs, with the code another PC shows (its Settings → Phone & devices → Show a code to type):
   * finds that PC as a phone does (packages/mux/relay-code-offer.ts) and holds its offer here, the one-time code in it
   * included, while the person compares the ID with the one that PC shows; addRelay with `found` then pairs with
   * it.
   */
  async relayFoundByCode(code: unknown, signal?: AbortSignal, relay?: string): Promise<{ ticket: string; server_id: string; name: string | null }> {
    if (this.stopped) throw new Error("Server stopping");
    if (typeof code !== "string" || code.length > 64) throw new TypedCodeError("not-a-code");
    const offer = await offerFromCode(code, { ...(this.relaySocket ? { connect: this.relaySocket } : {}), ...(signal ? { signal } : {}), ...(relay ? { relay } : {}) });
    if (this.stopped) throw new Error("Server stopping");
    const now = this.now();
    for (const [ticket, held] of this.foundByCode) if (now - held.at > RELAY_FOUND_MS) this.foundByCode.delete(ticket);
    if (this.foundByCode.size >= 8) this.foundByCode.delete(this.foundByCode.keys().next().value!);
    const ticket = randomBytes(32).toString("base64url");
    this.foundByCode.set(ticket, { offer, at: now });
    return { ticket, server_id: offer.server_id, name: offer.name ?? null };
  }

  private relayServerIds(): Set<string> {
    return new Set([...this.machines.values()].flatMap(({ machine }) => machine.relay ? [machine.relay.server_id] : []));
  }

  listSshCandidates() {
    return sshCandidates(this.sshCandidateOptions);
  }

  listTailnet() {
    return this.tailnet.list();
  }

  /**
   * Settings → Connect a device → PCs on your Tailscale → Add: asks that PC for its code over the tailnet and adds it
   * as a typed code would. The ID the relay found must be the one that PC named, which the person compares for a
   * code typed by hand. A code left unspent ends at its own expiry: cancelling it could end a newer one that PC shows.
   */
  async addTailnet(url: unknown): Promise<Machine> {
    const name = this.tailnet.foundAt(url);
    if (name === null) throw new TailnetPcError("not_found", "That PC is not among those found on Tailscale. Look again.");
    const asked = await this.tailnet.code(url as string, this.relayServerIds());
    const found = await this.relayFoundByCode(asked.code, undefined, asked.relay);
    if (found.server_id !== asked.server_id) {
      this.foundByCode.delete(found.ticket);
      throw new TailnetPcError("mismatch", "The relay found a different PC than the one asked. Nothing was added.");
    }
    return this.addRelay(undefined, name, found.ticket);
  }


  watchWindowSigns(signer: WindowSigner, publicKey: string): () => void {
    // another sign-in in the window: what the previous key opened, and its challenges, end now, whether or not the new
    // one opens anything
    if (this.windowPublicKey !== undefined && this.windowPublicKey !== publicKey) this.dropWindowPcs();
    this.windowPublicKey = publicKey;
    const previous = this.windowSigner;
    this.windowSigner = signer;
    this.cancelWindowExpiry?.();
    this.cancelWindowExpiry = undefined;
    previous?.close();
    // Only these tunnels survived for this key. A roster from before a key change or expiry is not proof of an offer.
    const retained = [...this.machines.values()].flatMap(({ machine, windowKey }) =>
      windowKey?.publicSpki === publicKey && machine.relay ? [machine.relay.server_id] : []);
    signer.send(retained.length ? { ready: true, retained } : { ready: true });
    for (const { challenge, key } of this.windowChallenges.values()) if (key === this.windowPublicKey) signer.send(challenge);
    return () => {
      if (this.windowSigner !== signer) return;
      this.windowSigner = undefined;
      this.expireWindowPcs();
    };
  }

  /** a signature by any other key than the one the challenge was issued for answers nothing, and leaves it pending */
  async answerWindowSign(id: string, signature: string): Promise<boolean> {
    const pending = this.windowChallenges.get(id);
    if (!pending) return false;
    if (!await verifyRelayProof(pending.key, { nonce: pending.nonce, signature, serverId: pending.challenge.server_id })) return false;
    if (this.windowChallenges.get(id) !== pending) return false;
    pending.answer(signature);
    return true;
  }

  private requestWindowSignature(nonce: Uint8Array, serverId: string, key: string, signal: AbortSignal): Promise<string> {
    signal.throwIfAborted();
    const id = randomUUID();
    const answer = Promise.withResolvers<string>();
    const challenge = { id, server_id: serverId, nonce: base64url(nonce) };
    const cancelTimer = relayClock.setTimeout(() => finish(() => answer.reject(new WindowSignatureTimeout())), WINDOW_SIGN_MS);
    const abort = (): void => finish(() => answer.reject(signal.reason));
    const finish = (settle: () => void): void => {
      this.windowChallenges.delete(id);
      cancelTimer();
      signal.removeEventListener("abort", abort);
      settle();
    };
    this.windowChallenges.set(id, { challenge, key, nonce, answer: (signature) => finish(() => answer.resolve(signature)) });
    signal.addEventListener("abort", abort, { once: true });
    if (key === this.windowPublicKey) this.windowSigner?.send(challenge);
    return answer.promise;
  }

  private expireWindowPcs(): void {
    if (this.stopped || this.windowSigner || this.cancelWindowExpiry) return;
    this.cancelWindowExpiry = relayClock.setTimeout(() => {
      this.cancelWindowExpiry = undefined;
      this.dropWindowPcs();
      this.windowPublicKey = undefined;
    }, WINDOW_PC_GRACE_MS);
  }

  /** closes and drops every PC the window opened, and every open still under way */
  private dropWindowPcs(): void {
    for (const { abort } of this.openingWindowPcs.values()) abort.abort();
    this.openingWindowPcs.clear();
    let changed = false;
    for (const runtime of this.machines.values()) if (runtime.windowKey) {
      this.dropWindowPc(runtime);
      changed = true;
    }
    if (changed) this.emit();
  }

  private dropWindowPc(runtime: Runtime): void {
    const id = runtime.machine.id;
    const serverId = pcServerId(runtime.machine);
    if (serverId !== undefined) {
      this.openingWindowPcs.get(serverId)?.abort.abort();
      this.openingWindowPcs.delete(serverId);
    }
    runtime.machine.enabled = false;
    this.dropUpdate(runtime);
    this.disconnect(runtime);
    this.machines.delete(id); this.agentChanges.forget(id); this.sourceStarts.delete(id);
    // its panes' alert state goes with it: a reopen (same id) starts from what that PC reports then
    this.push.gone([], new Set(), id);
  }

  /** closes one PC the window opened (or is still opening); idempotent when already gone */
  /** A device showed relay PC `id`'s downgrade notice of carrier `carrier` (Machine.security_carrier): RelayPcTunnel.noticeSeen. */
  securityNoticeSeen(id: string, carrier: string): Promise<boolean> { return this.machines.get(id)?.tunnel?.noticeSeen(carrier) ?? Promise.resolve(false); }

  closeAccountPc(serverId: string): void {
    const opening = this.openingWindowPcs.get(serverId);
    if (opening) {
      opening.abort.abort();
      this.openingWindowPcs.delete(serverId);
    }
    const runtime = this.machines.get(windowPcId(serverId));
    if (runtime?.windowKey) {
      this.dropWindowPc(runtime);
      this.emit();
    }
  }

  /** The ordinary open must not displace a saved PC. A fallback names the exact, still-refused registration. */
  private windowOpenConflict(serverId: string, refusedPairing?: string): boolean {
    const rows = [...this.machines.values()].filter(({ machine }) => pcServerId(machine) === serverId);
    return serverId === this.serverId?.() || (refusedPairing === undefined ? rows.length !== 0
      : rows.length !== 1 || rows[0]!.machine.id !== refusedPairing || rows[0]!.machine.pairing_refused !== true);
  }

  async openAccountPc(pc: unknown, publicKey: unknown, refusedPairing?: string, pressed = false): Promise<Machine> {
    if (this.stopped) throw new WindowPcError("machine_unavailable", "Server stopping");
    const { offer, name } = accountPcOffer(pc);
    const serverId = offer.server_id; if (pressed) this.routeRefusals.delete(serverId);
    if (typeof publicKey !== "string" || !/^[A-Za-z0-9_-]{122}$/.test(publicKey)) throw new WindowPcError("invalid_body", "Expected the window's public sign-in key.");
    // another sign-in in the window: what the previous one opened, and its challenges, end before anything opens for this one
    if (this.windowPublicKey !== undefined && this.windowPublicKey !== publicKey) this.dropWindowPcs();
    this.windowPublicKey = publicKey;
    const opening = this.openingWindowPcs.get(serverId);
    if (opening) return opening.opened;
    const existingRuntime = this.machines.get(windowPcId(serverId));
    if (existingRuntime?.windowKey) return existingRuntime.machine;
    if (this.windowOpenConflict(serverId, refusedPairing)) throw new WindowPcError("already_listed", "That PC is already listed.");
    const hints = pc && typeof pc === "object" && "direct" in pc && Array.isArray(pc.direct) ? pc.direct : [];
    const direct = hints.slice(0, MAX_DIRECT_CARRIERS).filter((route): route is string => typeof route === "string" && serverDialable(route));
    const abort = new AbortController();
    const opened = (async () => {
      let key: WindowRelayPcKey;
      try { key = await WindowRelayPcKey.open(offer, publicKey, direct); key.suites = windowPcSuites(this.stateDir); }
      catch { throw new WindowPcError("invalid_body", "Expected the window's public sign-in key."); }
      if (abort.signal.aborted) throw new WindowPcError("machine_unavailable", "The desktop window disconnected.");
      // by that PC's verified id: a reopen after the window was away keeps its fold state and links
      const runtime = this.runtime({
        id: windowPcId(serverId), name, kind: "relay", relay: { server_id: serverId, relay: offer.relay },
        enabled: true, state: "connecting", error: null, snapshot: null, view_only: true, own_window_drives: true,
      });
      runtime.windowKey = key;
      runtime.abort = abort;
      let tunnel: RelayPcTunnel;
      try { tunnel = await openRelayPcTunnel(offer, key, this.tunnelOptions(runtime, runtime.generation)); }
      catch (error) {
        if (refusedPairing === undefined && error instanceof WindowSignatureTimeout && !abort.signal.aborted) {
          const machine = await this.adoptRelayPc(runtime, undefined);
          this.lost(runtime, runtime.generation, error);
          return machine;
        }
        throw offerChanged(error) ? new WindowPcError("offer_changed", error.message) : new WindowPcError("machine_unavailable", error instanceof Error ? error.message : "That PC could not be reached.");
      }
      if (abort.signal.aborted) {
        tunnel.close();
        throw new WindowPcError("machine_unavailable", "The desktop window disconnected.");
      }
      const machine = await this.adoptRelayPc(runtime, tunnel, undefined, refusedPairing);
      if (refusedPairing !== undefined && machine.state !== "connected" && this.machines.get(machine.id) === runtime) this.closeAccountPc(serverId);
      if (this.machines.get(machine.id) !== runtime) throw new WindowPcError("machine_unavailable", "The desktop window disconnected.");
      return machine;
    })().finally(() => {
      if (this.openingWindowPcs.get(serverId)?.abort === abort) this.openingWindowPcs.delete(serverId);
    });
    this.openingWindowPcs.set(serverId, { abort, opened });
    this.expireWindowPcs();
    return opened;
  }

  private rememberAccountPcCheck(key: string, state: VouchedSupport): void {
    if (this.stopped) return;
    this.accountPcCheckCache.delete(key);
    this.accountPcCheckCache.set(key, { state, at: this.now() });
    while (this.accountPcCheckCache.size > ACCOUNT_PC_CHECK_CACHE_MAX) {
      const oldest = this.accountPcCheckCache.keys().next().value;
      if (oldest === undefined) break;
      this.accountPcCheckCache.delete(oldest);
    }
  }

  private checkAccountPc(offer: RelayOffer, mode: "status" | "add" = "status"): Promise<{ readonly state: VouchedSupport; readonly retry_after_ms?: number }> {
    const key = `${offer.server_id}\n${offer.server_public_key}\n${offer.relay}`;
    const running = this.accountPcChecksInFlight.get(key);
    if (running !== undefined) return running.then((state) => ({ state }));
    const now = this.now();
    const cached = this.accountPcCheckCache.get(key);
    if (cached !== undefined) {
      const negative = cached.state === "offline" || cached.state === "unreachable";
      const maxAge = negative ? ACCOUNT_PC_NEGATIVE_CACHE_MS : ACCOUNT_PC_CHECK_WINDOW_MS;
      if (now - cached.at >= maxAge) this.accountPcCheckCache.delete(key);
      // An explicit Add checks again after a failed probe, but still shares the in-flight check and rate limit.
      else if (!negative || mode === "status") return Promise.resolve({ state: cached.state });
    }
    while (this.accountPcCheckStarts.length > 0 && now - this.accountPcCheckStarts[0]! >= ACCOUNT_PC_CHECK_WINDOW_MS) {
      this.accountPcCheckStarts.shift();
    }
    if (this.accountPcCheckStarts.length >= ACCOUNT_PC_CHECKS_PER_WINDOW) {
      const oldest = this.accountPcCheckStarts[0]!;
      const retry_after_ms = Math.max(1, ACCOUNT_PC_CHECK_WINDOW_MS - (now - oldest));
      return Promise.resolve({ state: "unreachable", retry_after_ms });
    }
    this.accountPcCheckStarts.push(now);
    const pending = vouchedSupport(offer, this.relaySocket ? { socket: this.relaySocket } : {}).then((state) => {
      this.rememberAccountPcCheck(key, state);
      return state;
    }).finally(() => {
      if (this.accountPcChecksInFlight.get(key) === pending) this.accountPcChecksInFlight.delete(key);
    });
    this.accountPcChecksInFlight.set(key, pending);
    return pending.then((state) => ({ state }));
  }

  async checkAccountPcs(pcs: unknown): Promise<{ server_id: string; state: VouchedSupport; retry_after_ms?: number }[]> {
    if (this.stopped) throw new Error("Server stopping");
    if (!Array.isArray(pcs) || pcs.length > 32) throw new AccountPcError("invalid", "Expected the account's PCs");
    const offers = pcs.map((pc) => accountPcOffer(pc).offer);
    // as long as a device waits for a PC (PC_ANSWER_MS): a busy PC answers late, and a PC that does not answer is not known to be off
    return Promise.all(offers.map(async (offer) => {
      const result = await this.checkAccountPc(offer);
      return { server_id: offer.server_id, state: result.state, ...(result.retry_after_ms === undefined ? {} : { retry_after_ms: result.retry_after_ms }) };
    }));
  }

  /**
   * Add a connection → Ovis relay → Add, first step: makes the key this PC would hold for that PC, in memory only, once
   * that PC said it takes such a pairing, and answers its public half for the page to name in its account admission.
   * An older PC is refused here, before anything is posted or sent to pair.
   */
  async startAccountPc(pc: unknown): Promise<{ ticket: string; key: string; label: string }> {
    if (this.stopped) throw new Error("Server stopping");
    const { offer, name } = accountPcOffer(pc);
    if (offer.server_id === this.serverId?.()) throw new AccountPcError("self", "That is this PC.");
    if (this.relayServerIds().has(offer.server_id)) throw new AccountPcError("added", "That PC is already added.");
    const { state: support, retry_after_ms: retryAfterMs } = await this.checkAccountPc(offer, "add");
    if (retryAfterMs !== undefined) throw new AccountPcError("throttled", "Too many checks right now. Try again shortly.", { retryAfterMs });
    if (support === "outdated") throw new AccountPcError("outdated", "Update Ovis on that PC first.");
    if (support === "offline") throw new AccountPcError("offline", "That PC is not on the relay now.");
    if (support === "unreachable") throw new AccountPcError("offline", "That PC could not be reached just now. Try again.");
    if (this.stopped) throw new Error("Server stopping");
    const now = this.now();
    for (const [serverId, held] of this.accountPcs) if (now - held.at > ACCOUNT_PC_MS && !held.running) this.accountPcs.delete(serverId);
    for (const [ticket, held] of this.accountPcTickets) if (this.accountPcs.get(held.offer.server_id) !== held) this.accountPcTickets.delete(ticket);
    let held = this.accountPcs.get(offer.server_id);
    if (held === undefined) {
      if (this.accountPcs.size >= 8) this.accountPcs.delete(this.accountPcs.keys().next().value!);
      const id = randomUUID();
      // written only once that PC admits it (RelayPcKey), and only while its comparison runs or the PC it added is this
      // PC's (a later sign-in on a better route writes it again)
      const key = await RelayPcKey.create(this.relayKeyPath(id), offer, () => !this.stopped && (this.pairing.has(id) || this.machines.has(id)));
      if (this.stopped) throw new Error("Server stopping");
      held = this.accountPcs.get(offer.server_id) ?? { offer, key, id, name, at: now };
      this.accountPcs.set(offer.server_id, held);
    }
    const ticket = randomBytes(32).toString("base64url");
    if (this.accountPcTickets.size >= 32) this.accountPcTickets.delete(this.accountPcTickets.keys().next().value!);
    this.accountPcTickets.set(ticket, held);
    const [device] = await held.key.list();
    return { ticket, key: device!.public_spki, label: device!.label };
  }
  /** the held keys (by id) whose comparison runs now (pairAccountPc): only those may be written */
  private readonly pairing = new Set<string>();

  /**
   * After the page posts its admission, prove this server’s identity over the pinned relay channel.
   * Tell the page when a member can allow this join; add the PC only after the member allows it. `signal` ends the comparison,
   * and nothing is written: no key, no PC (the key stays in memory for the next Add of that PC).
   */
  async pairAccountPc(ticket: unknown, onWaiting: () => void, signal: AbortSignal): Promise<Machine> {
    if (this.stopped) throw new Error("Server stopping");
    const held = typeof ticket === "string" ? this.accountPcTickets.get(ticket) : undefined;
    if (held !== undefined) this.accountPcTickets.delete(ticket as string);
    if (held === undefined || this.accountPcs.get(held.offer.server_id) !== held || this.now() - held.at > ACCOUNT_PC_MS) throw new AccountPcError("gone", "That request ran out. Press Add again.");
    const { offer, key, id, name } = held;
    const serverId = offer.server_id;
    if (held.running !== undefined) {
      if (!held.running.comparison.signal.aborted) throw new AccountPcError("busy", "That PC is being added in another window.");
      await held.running.done;
      if (held.running !== undefined) throw new AccountPcError("busy", "That PC is being added in another window.");
    }
    if (this.stopped) throw new Error("Server stopping");
    if (this.relayServerIds().has(serverId)) throw new AccountPcError("added", "That PC is already added.");
    const keyPath = this.relayKeyPath(id);
    const runtime = this.runtime({
      id, name, kind: "relay", relay: { server_id: serverId, relay: offer.relay },
      enabled: true, state: "connecting", error: null, snapshot: null,
    });
    const comparison = new AbortController();
    const cancel = (): void => comparison.abort();
    signal.addEventListener("abort", cancel, { once: true });
    if (signal.aborted) cancel();
    let shown = false;
    let tunnel: RelayPcTunnel;
    let ended = (): void => {};
    held.running = { comparison, done: new Promise<void>((resolve) => { ended = resolve; }) };
    this.pairing.add(id);
    try {
      const identity = savedIdentityReader(this.stateDir)();
      if (!identity) throw new RelayPcRefused("This PC has no server identity");
      tunnel = await openRelayPcTunnel(offer, key, { ...this.tunnelOptions(runtime, runtime.generation), pairing: {
        identity, waiting: () => { shown = true; onWaiting(); }, signal: comparison.signal,
      } });
    } catch (error) {
      removeRelayPcKey(keyPath);
      if (key.paired && this.accountPcs.get(serverId) === held) this.accountPcs.delete(serverId);
      throw accountPcFailure(error, { shown, aborted: comparison.signal.aborted });
    } finally {
      this.pairing.delete(id);
      signal.removeEventListener("abort", cancel);
      held.running = undefined;
      ended();
    }
    if (this.accountPcs.get(serverId) === held) this.accountPcs.delete(serverId);
    return this.adoptRelayPc(runtime, tunnel, keyPath);
  }

  /**
   * Settings → Remote PCs → Add a PC through the relay: pairs with the PC whose pairing link (its Settings → Phone &
   * devices → Copy link) this is, as a phone would, and adds it once that PC admitted this one. The link's code is
   * spent here; later connections sign in with the key this pairing made.
   */
  async addRelay(link: unknown, name?: unknown, found?: unknown): Promise<Machine> {
    if (this.stopped) throw new Error("Server stopping");
    let offer: RelayOffer | null = null;
    if (found !== undefined) {
      const held = typeof found === "string" ? this.foundByCode.get(found) : undefined;
      if (held === undefined || this.now() - held.at > RELAY_FOUND_MS) throw new Error("That PC is no longer waiting. Show a new code on it and type that.");
      this.foundByCode.delete(found as string);
      offer = held.offer;
    } else if (typeof link === "string" && link.length <= 4096) try { offer = decodeOffer(link.trim()); } catch { offer = null; }
    if (!offer?.code) throw new Error("That is not a pairing link. On the other PC, turn the relay on in Settings → Phone & devices and copy its link.");
    if (name !== undefined && (typeof name !== "string" || !name.trim() || name.length > 100)) throw new Error("Enter a PC name (1–100 characters)");
    const serverId = offer.server_id;
    if ([...this.machines.values()].some(({ machine }) => machine.relay?.server_id === serverId)) throw new Error("That PC is already added.");
    const id = randomUUID();
    const keyPath = this.relayKeyPath(id);
    const key = await RelayPcKey.create(keyPath, offer, () => !this.stopped);
    const runtime = this.runtime({
      id, name: (typeof name === "string" ? name.trim() : offer.name?.trim()) || "PC", kind: "relay", relay: { server_id: serverId, relay: offer.relay },
      enabled: true, state: "connecting", error: null, snapshot: null,
    });
    const generation = runtime.generation;
    let tunnel: RelayPcTunnel;
    try { tunnel = await openRelayPcTunnel(offer, key, this.tunnelOptions(runtime, generation)); }
    catch (error) {
      removeRelayPcKey(keyPath);
      if (error instanceof TargetAccountPcError) throw error;
      throw new Error(error instanceof RelayPcRefused ? error.message : `That PC could not be reached through the relay: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
    }
    return this.adoptRelayPc(runtime, tunnel, keyPath);
  }

  private async adoptRelayPc(runtime: Runtime, tunnel: RelayPcTunnel | undefined, keyPath?: string, refusedPairing?: string): Promise<Machine> {
    const { id, relay } = runtime.machine;
    const serverId = relay!.server_id;
    const generation = runtime.generation;
    const listed = keyPath === undefined ? this.windowOpenConflict(serverId, refusedPairing)
      : [...this.machines.values()].some(({ machine }) => machine.relay?.server_id === serverId);
    if (this.stopped || listed) {
      tunnel?.close();
      if (keyPath !== undefined) removeRelayPcKey(keyPath);
      else throw new WindowPcError(listed ? "already_listed" : "machine_unavailable", listed ? "That PC is already listed." : "Server stopping");
      throw new Error(this.stopped ? "Server stopping" : "That PC is already added.");
    }
    runtime.tunnel = tunnel; runtime.endpoint = tunnel?.endpoint;
    this.machines.set(id, runtime);
    // the PC is added only once its registration is on disk: a save that fails leaves no PC, connection or key behind
    if (keyPath !== undefined) try { this.persist("relay"); } catch (error) {
      this.machines.delete(id);
      runtime.machine.enabled = false; this.disconnect(runtime);
      removeRelayPcKey(keyPath);
      throw new Error(`This PC could not be saved (${error instanceof Error ? error.message : String(error)}). That PC already lists it under Phone & devices as ${relayPcLabel()}: revoke it there.`, { cause: error });
    }
    this.emit();
    if (tunnel) try { await this.observe(runtime); this.emit(); } catch (e) { this.lost(runtime, generation, e); }
    return runtime.machine;
  }
  async stop(): Promise<void> {
    this.stopped = true; this.agentChanges.flush(); clearTimeout(this.discoveryTimer); clearTimeout(this.hcTimer); clearInterval(this.localTimer); clearTimeout(this.saveTimer);
    this.windowSigner?.close();
    this.cancelWindowExpiry?.();
    for (const { abort } of this.openingWindowPcs.values()) abort.abort();
    this.openingWindowPcs.clear();
    this.accountPcChecksInFlight.clear();
    this.accountPcCheckCache.clear();
    this.accountPcCheckStarts.length = 0;
    for (const id of this.jobs.keys()) this.cancelJob(id);
    this.installer.stop();
    for (const runtime of this.machines.values()) { runtime.ownJob?.abort.abort(); this.disconnect(runtime); }
    this.listeners.clear();
    this.stopping.abort();
    await Promise.allSettled(this.bridgeWork.values());
  }
}
