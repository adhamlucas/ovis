/**
 * The desktop app's own hc session, and the one rule about it every part of Ovis follows. At each launch the app
 * records the session it starts its core on in `<userData>/hc-session` (APP_SESSION unless HC_SESSION names another,
 * as staging's `ost` does; apps/desktop/src/children.ts coreSession). A core on that recorded session is the app's,
 * unless it is `default`: the shared session is never the app's to stop. Where hc puts a session's socket is
 * core-socket.ts sessionSocket. The uninstallers, which cannot import this, read the file and work out the socket the
 * same way (app-session.test.ts holds them to it).
 */
import { readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { plainSession } from "./core-socket.ts";

/** the session the app starts its core on when HC_SESSION names none */
export const APP_SESSION = "ovis";
/** the file in the app's data folder (`<userData>`) that names the session the app last started its core on */
export const APP_SESSION_FILE = "hc-session";

/** Records `session` as the app's in `file` (written whole, then renamed into place); a name hc would not take records none. */
export function writeAppSession(file: string, session: string): void {
  const name = plainSession(session);
  if (name === null) {
    rmSync(file, { force: true });
    return;
  }
  writeFileSync(`${file}.tmp`, `${name}\n`);
  renameSync(`${file}.tmp`, file);
}

/** The session `file` records: its text less trailing newlines, when that is a name hc takes; null otherwise, or when it is not a regular file. */
export function readAppSession(file: string): string | null {
  try {
    if (!statSync(file).isFile()) return null;
    return plainSession(readFileSync(file, "utf8").replace(/\n+$/, ""));
  } catch {
    return null;
  }
}

/** whether a core on hc session `session` is the app's, given the session it recorded (`readAppSession`) */
export const appOwnsSession = (session: string, recorded: string | null): boolean =>
  recorded !== null && plainSession(recorded) !== null && recorded !== "default" && session === recorded;
