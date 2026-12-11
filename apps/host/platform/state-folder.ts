import { accessSync, chmodSync, closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync } from "node:fs";
import { join } from "node:path";
import { holdFolderForLife, holdForLife, OwnerGuardBusy, OwnerGuardUnavailable } from "./owner-guard.ts";

/** on Windows, the file whose lock says which server serves herdr-core from a state folder */
const STATE_OWNER = "herdr-core.own";

/** A directory of its own at `dir`: not a link, a Windows junction, or anything else that is no directory. */
export function realStateDirectory(dir: string): boolean {
  return lstatSync(dir, { throwIfNoEntry: false })?.isDirectory() === true;
}

/** The state folder is not this server's to use: nothing may be written there. */
export class StateFolderRefusal extends Error {
  constructor(message: string) {
    super(message);
    this.name = "StateFolderRefusal";
  }
}

/**
 * Refuses a `.` or `..` segment in `path`, the value of `setting`, rather than resolve it (as releaseIn in
 * update-state.ts refuses one): on POSIX a lookup follows a link before the `..` after it, where a `join` drops both
 * first, so the lease and the files written would be in two folders, and a trailing `/.` names the folder a link points
 * to. A symlinked ancestor without one stays allowed.
 */
export function refuseDotSegments(path: string, setting: string, platform: NodeJS.Platform = process.platform): void {
  if (platform === "win32" || !path.split("/").some((segment) => segment === "." || segment === "..")) return;
  throw new StateFolderRefusal(`${setting} ${path} has a "." or ".." in it, which names one folder to a lock and another to the files written there: set it without them`);
}

/**
 * With no OVIS_STATE_DIR, XDG_CONFIG_HOME names the state folder: its dot segments are refused (refuseDotSegments)
 * before defaultStateDir's join drops them. An XDG_CONFIG_HOME an OVIS_STATE_DIR leaves unused is not looked at.
 */
export function refuseStateSettings(env: Readonly<Record<string, string | undefined>>, platform: NodeJS.Platform = process.platform): void {
  if (!env["OVIS_STATE_DIR"]) refuseDotSegments(env["XDG_CONFIG_HOME"] ?? "", "XDG_CONFIG_HOME", platform);
}

/**
 * The state folder's entry as every check and writer names it, its dot segments refused (refuseDotSegments). On POSIX a
 * trailing slash makes a path to a link name the folder it points to, so it is checked, held and written as written
 * without one. Nothing else of the spelling is changed.
 */
export function stateFolderEntry(given: string, platform: NodeJS.Platform = process.platform): string {
  refuseDotSegments(given, "the state directory", platform);
  return platform === "win32" ? given : given.replace(/\/+$/, "") || (given === "" ? "" : "/");
}

/**
 * A real directory (createServer's check: a link, a Windows junction, or anything else that is no directory of its own
 * is refused) that this account owns. Windows has no owner uid to check: the folder is in the user's own profile.
 */
export function refuseStateFolderEntry(stateDir: string, platform: NodeJS.Platform = process.platform): void {
  const entry = lstatSync(stateDir, { throwIfNoEntry: false });
  if (entry?.isSymbolicLink()) throw new StateFolderRefusal(`the state directory is a link: ${stateDir}. Set OVIS_STATE_DIR to a real folder of your own instead`);
  if (entry === undefined || !realStateDirectory(stateDir)) throw new StateFolderRefusal(`Not a real state directory: ${stateDir}. Set OVIS_STATE_DIR to a real folder of your own instead`);
  if (platform !== "win32" && entry.uid !== process.geteuid?.()) throw new StateFolderRefusal(`the state directory is not owned by this user: ${stateDir}. Run Ovis as the account that owns it, or set OVIS_STATE_DIR to a folder of your own`);
}

const busy = (held: string, error: unknown): unknown =>
  error instanceof OwnerGuardBusy ? new StateFolderRefusal(`Another Ovis owns this state directory: ${held} is held. Quit that Ovis first, or give this one its own OVIS_STATE_DIR`) : error;

/**
 * The lock one server serving herdr-core from a state folder holds for its life: a kernel lock (owner-guard.ts), which a
 * killed holder lets go of, and which another spelling of the folder reaches as the same one: on the folder itself on
 * POSIX, so a start that is refused afterwards leaves nothing in it, and on a file in it on Windows (LockFileEx), where
 * a folder cannot be locked.
 */
export function holdStateFolder(stateDir: string, platform: NodeJS.Platform = process.platform): () => void {
  const held = platform === "win32" ? join(stateDir, STATE_OWNER) : stateDir;
  try { return platform === "win32" ? holdForLife(held, "exclusive") : holdFolderForLife(stateDir); }
  catch (error) { throw busy(held, error); }
}

/**
 * What every server checks of its state folder, named by stateFolderEntry, before its first write there (telemetry.json
 * first of all), whichever runtime it serves: the folder, made only when there is none, is a real directory of this
 * account's. On POSIX the server then holds a shared lease on it for its life, so herdr-core's hold and any other
 * server's lease keep each other out for as long as either runs, whichever started first, while servers serving herdr
 * share it. A server serving herdr-core already holds the folder (startRuntime): `heldHere` takes no second hold. On
 * Windows no lease is taken, as there a shared hold would be exclusive. Returns the lease's release.
 */
export function claimStateFolder(stateDir: string, { heldHere }: { heldHere: boolean }, platform: NodeJS.Platform = process.platform): () => void {
  if (lstatSync(stateDir, { throwIfNoEntry: false }) === undefined) mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  refuseStateFolderEntry(stateDir, platform);
  if (heldHere || platform === "win32") return () => {};
  try { return holdFolderForLife(stateDir, "shared"); }
  catch (error) { throw busy(stateDir, error); }
}

/**
 * What a process that starts a server checks of the app state folder before its first write there (the launch plan the
 * Rust launcher runs, the TypeScript supervisor), on `given` as defaultStateDir names it, before anything resolves it:
 * the settings and the spelling serve() refuses (refuseStateSettings, stateFolderEntry), then the server's own check
 * (claimStateFolder) with its lease let go of at once. A parent holds no lease for its life, as the server it starts may
 * hold the folder for herdr-core. A folder of this account's it may not read cannot be opened to try the lease: it is
 * made the owner's alone first, as the server's start makes it (startRuntime), and tried again. A lease it still cannot
 * try is no lease found: nothing is written. Returns why the folder cannot be used, said as the server says it, or null.
 */
export function stateFolderRefusal(given: string, env: Readonly<Record<string, string | undefined>>, platform: NodeJS.Platform = process.platform): string | null {
  try {
    refuseStateSettings(env, platform);
    const stateDir = stateFolderEntry(given, platform);
    try { claimStateFolder(stateDir, { heldHere: false }, platform)(); }
    catch (error) {
      // claimStateFolder checked the folder is this account's own before it tried the lease
      if (!(error instanceof OwnerGuardUnavailable) || platform === "win32" || readable(stateDir) || !repairOwnMode(stateDir, platform)) throw error;
      claimStateFolder(stateDir, { heldHere: false }, platform)();
    }
  } catch (error) {
    if (error instanceof StateFolderRefusal) return `Ovis cannot start: ${error.message}.`;
    if (error instanceof OwnerGuardUnavailable) return `Ovis cannot start: whether another Ovis holds the state directory could not be checked (${error.message}). Check that the folder is yours and readable, or set OVIS_STATE_DIR to a folder of your own.`;
    throw error;
  }
  return null;
}

const readable = (dir: string): boolean => {
  try { accessSync(dir, constants.R_OK); return true; } catch { return false; }
};

/** Linux's O_PATH: a handle that names a file or folder without opening it for reading */
const O_PATH = 0o10000000;

/**
 * Makes the folder at `stateDir` its owner's alone (0700) on that folder itself, never on anything put in its place
 * after it was checked: on Linux through a handle that names the folder without reading it (O_PATH, never following a
 * link), checked to be a folder of this account's, and changed by its /proc entry. Elsewhere (macOS has no such handle
 * on a folder it may not read), or when it cannot, nothing is changed and the start is refused. Returns whether it was.
 */
function repairOwnMode(stateDir: string, platform: NodeJS.Platform): boolean {
  if (platform !== "linux") return false;
  let fd: number;
  try { fd = openSync(stateDir, O_PATH | constants.O_DIRECTORY | constants.O_NOFOLLOW); } catch { return false; }
  try {
    const seen = fstatSync(fd);
    if (!seen.isDirectory() || seen.uid !== process.geteuid?.()) return false;
    chmodSync(`/proc/self/fd/${fd}`, 0o700);
    return true;
  } catch { return false; }
  finally { closeSync(fd); }
}
