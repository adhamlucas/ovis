import { afterEach, expect, it } from "bun:test";
import { join } from "node:path";
import { memoryDeviceStore, pingOverWs, relayCarrier, relayPc, runCleanups } from "../../../packages/mux/relay-carrier.test-helpers.ts";
import type { RelayChannel, RelayChannelOptions } from "../../../packages/mux/relay-channel.ts";
import { exportPublicKey, generateKeyPair, openDaemonSecureChannel } from "../../../packages/mux/relay-e2ee.ts";
import { decodeFrame, FrameType } from "../../../packages/mux/relay-mux.ts";
import type { RelayOffer } from "../../../packages/mux/relay-offer.ts";
import { RELAY_COMPAT_TAGS, tagTree } from "../../../scripts/tag-tree.ts";
import { RelaySession } from "./session.ts";
import { bounded, relayFixture } from "./test-helpers.ts";

/** What these tests use of a tag's shared/relay-channel.ts: its client, as an app of that release opens a PC. */
interface TagClient {
  openRelayChannel(offer: RelayOffer, options: Pick<RelayChannelOptions, "store" | "socket">): Promise<Pick<RelayChannel, "mux" | "close">>;
}

const cleanups: (() => void | Promise<void>)[] = [];
afterEach(() => runCleanups(cleanups));

/** The payload keys of a WELCOME this PC sent, to see that an old app is sent none of the newer ones. */
function welcomeKeys(data: string | ArrayBuffer): string[][] {
  if (typeof data === "string") return [];
  const frame = decodeFrame(new Uint8Array(data));
  return frame.type === FrameType.WELCOME ? [Object.keys(frame.payload)] : [];
}

function features(data: string | ArrayBuffer, type: typeof FrameType.HELLO | typeof FrameType.WELCOME): string[][] {
  if (typeof data === "string") return [];
  const frame = decodeFrame(new Uint8Array(data));
  return (frame.type === FrameType.HELLO || frame.type === FrameType.WELCOME) && frame.type === type ? [[...frame.payload.features]] : [];
}

for (const [tag, commit] of RELAY_COMPAT_TAGS) {
  it(`an app from ${tag} pairs, signs in and echoes on a WS stream through this PC, on the classical protected handshake`, async () => {
    const tree = await tagTree(tag, commit, ["shared/relay-channel.ts"]);
    cleanups.push(() => tree.remove());
    const client: TagClient = await import(join(tree.root, "shared/relay-channel.ts"));
    const fixture = relayFixture();
    cleanups.push(() => fixture.close());
    const services = fixture.app.context.services;
    const keys = generateKeyPair();
    const offer: RelayOffer = { v: 1, server_id: "cd".repeat(16), server_public_key: exportPublicKey(keys.publicKey), relay: "wss://relay.example" };
    const store = memoryDeviceStore();

    const connect = async (through: RelayOffer) => {
      const carrier = relayCarrier();
      cleanups.push(() => carrier.close());
      const offered: string[][] = [];
      const selected: string[][] = [];
      const sentKeys: string[][] = [];
      // this PC with everything on, suite 2 among it: an app that never offered suite 2 is never answered with it,
      // and a provider this PC has, as every relay link does: asked only for a device that offered the strip check
      let recordsAsked = 0;
      const pc = relayPc((deliver) => openDaemonSecureChannel(carrier.pc, {
        daemonKeyPair: keys, suites: () => [2, 1],
        events: { onmessage: (data) => { offered.push(...features(data, FrameType.HELLO)); deliver(data); } },
      }), (channel) => {
        const send = channel.send.bind(channel);
        channel.send = (data) => { selected.push(...features(data, FrameType.WELCOME)); sentKeys.push(...welcomeKeys(data)); return send(data); };
        return new RelaySession({
          channel, services, port: fixture.app.port, serverId: through.server_id, serverVersion: "0.5.17", minSupportedClient: "0.4.20",
          routingOverhead: 0, maxWireMessageBytes: 64 * 1024, websocket: services.core.socketHandlers,
          suiteRecord: () => { recordsAsked += 1; return undefined; },
        });
      });
      // both ends at once, so a PC that fails is seen while the app still waits for admission
      const [channel, { channel: secure }] = await bounded(Promise.all([client.openRelayChannel(through, { store, socket: () => carrier.socket }), pc]),
        10_000, `${tag}'s admission and the PC's channel`);
      cleanups.push(() => channel.close());
      expect(offered).toHaveLength(1);
      // this PC selected nothing the old app did not offer, in any WELCOME it sent
      expect(selected.length).toBeGreaterThan(0);
      expect(selected.flat().filter((name) => !offered[0]!.includes(name))).toEqual([]);
      // nor any WELCOME key that only a feature it did not offer brings: no rekey interval, no strip check, no record
      expect(sentKeys.flat().filter((key) => ["rekey_every", "hello_sha256", "suite_record"].includes(key))).toEqual([]);
      expect(recordsAsked).toBe(0);
      // the classical hello and ready; protected mode, with no legacy box (Q6)
      expect(carrier.hello).toMatchObject({ type: "e2ee_hello", protected: { v: 1 } });
      expect(carrier.hello).not.toHaveProperty("ovis");
      expect(carrier.ready).toMatchObject({ type: "e2ee_ready", protected: { v: 1 } });
      expect(carrier.ready).not.toHaveProperty("ovis");
      expect(secure.securityMode()).toBe("protected");
      return channel;
    };

    const paired = await connect({ ...offer, code: services.devices.startPairing().code });
    paired.close();
    const signedIn = await connect(offer);
    expect(await pingOverWs(signedIn.mux, (promise, what) => bounded(promise, 10_000, what))).toEqual({ type: "pong", id: 7 });
  }, 30_000);
}
