/**
 * The Noise suites this PC accepts and the `seq` of the record that lists them: `stateDir/relay/suites.json`, as
 * `{ v: 1, seq, suites }`, written through the same private-state helper as the identity. A reset of the identity deletes
 * the file (service.ts resetIdentity). Unlike `identity.json`, a file that cannot be read or written never stops the
 * relay: the digest of the hello always goes, and the record too whenever a valid `seq` can be issued.
 *
 * `seq` never goes below the highest one this process issued, and a file found below it, or found broken, is said loudly
 * on this PC. What the file alone cannot show is a valid older copy put back while the PC was off: a seq issued before
 * then can come again. Clients only log such a record (nextSuiteRecord `lower_seq`); nothing decides on it.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { signSuiteRecord } from "../../../packages/crypto/suite-record.ts";
import type { SuiteRecord } from "../../../packages/crypto/suite-record.ts";
import { importSecretKey } from "../../../packages/mux/relay-e2ee.ts";
import { writePrivateState } from "../platform/private-state.ts";
import type { RelayIdentity } from "./identity.ts";

/** Every suite this PC accepts, strongest first: NK (1). */
export const PC_SUITES: readonly number[] = [1];

export const suitesPath = (stateDir: string): string => join(stateDir, "relay", "suites.json");

/** The highest seq issued for each file in this process: the floor a file put back or broken meanwhile cannot lower. */
const issued = new Map<string, number>();

/** The identity the file's seqs belonged to is gone (service.ts resetIdentity): the next one starts again from the clock. */
export function forgetIssuedSeq(stateDir: string): void {
  issued.delete(suitesPath(stateDir));
}

type Stored = { readonly state: "missing" } | { readonly state: "broken"; readonly why: string }
  | { readonly state: "valid"; readonly seq: number; readonly suites: readonly number[] };

function storedSuites(path: string): Stored {
  let text: string;
  try { text = readFileSync(path, "utf8"); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { state: "missing" };
    return { state: "broken", why: error instanceof Error ? error.message : String(error) };
  }
  try {
    const value: unknown = JSON.parse(text);
    if (typeof value !== "object" || value === null || Array.isArray(value)) return { state: "broken", why: "not an object" };
    const { v, seq, suites } = value as Record<string, unknown>;
    if (v !== 1 || !Number.isSafeInteger(seq) || (seq as number) < 1 || !Array.isArray(suites) || !suites.every((suite) => Number.isSafeInteger(suite))) {
      return { state: "broken", why: "not a v1 suites file" };
    }
    return { state: "valid", seq: seq as number, suites: suites as number[] };
  } catch { return { state: "broken", why: "not JSON" }; }
}

/**
 * The `seq` for a record of `suites` at `now` (ms), or undefined when no valid one is left (past 2^53-1). The stored one
 * when the stored set is the same and nothing went back; otherwise the highest of `now`, one more than the stored seq
 * and one more than the highest issued here, written back.
 */
export function suitesSeq(stateDir: string, suites: readonly number[], now: number): number | undefined {
  const path = suitesPath(stateDir);
  const stored = storedSuites(path);
  const floor = issued.get(path);
  if (stored.state === "broken") {
    console.error(`[relay] ${path} could not be read (${stored.why}): the suite record's seq starts again from the clock, and may be lower than one this PC already signed`);
  }
  const back = stored.state === "valid" && floor !== undefined && stored.seq < floor;
  if (back) console.error(`[relay] ${path} went back from seq ${floor} to ${stored.seq}: the suite record's seq goes on past ${floor}`);
  if (stored.state === "valid" && !back && stored.suites.join(",") === suites.join(",")) {
    issued.set(path, stored.seq);
    return stored.seq;
  }
  const seq = Math.max(now, stored.state === "valid" ? stored.seq + 1 : 0, floor === undefined ? 0 : floor + 1);
  if (!Number.isSafeInteger(seq)) {
    console.error(`[relay] the suite record's seq in ${path} cannot go past ${seq - 1}: this PC sends the digest of the hello without a record`);
    return undefined;
  }
  issued.set(path, seq);
  try {
    if (!writePrivateState(path, { v: 1, seq, suites }).directorySynced && process.platform !== "win32") {
      console.warn(`[relay] ${path} was saved, but its folder was not flushed: after a power loss the PC may sign an older seq again`);
    }
  } catch (error) { console.warn(`[relay] the suite record's seq was not saved: ${error instanceof Error ? error.message : String(error)}`); }
  return seq;
}

/** This PC's suite record, signed for one connection whose HELLO offered the strip check; undefined when no seq is left. */
export function signedSuiteRecord(stateDir: string, identity: RelayIdentity, now: () => number = Date.now): SuiteRecord | undefined {
  const seq = suitesSeq(stateDir, PC_SUITES, now());
  if (seq === undefined) return undefined;
  const secret = importSecretKey(identity.secret_key);
  try { return signSuiteRecord(secret, identity.server_id, PC_SUITES, seq); }
  finally { secret.fill(0); }
}
