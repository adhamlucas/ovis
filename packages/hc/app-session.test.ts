import { afterEach, describe, expect, it } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { APP_SESSION, APP_SESSION_FILE, appOwnsSession, readAppSession, writeAppSession } from "./app-session.ts";
import { sessionSocket } from "./core-socket.ts";

const DESKTOP = join(import.meta.dir, "..", "..", "apps", "desktop");
const SCRIPT = join(DESKTOP, "linux", "before-remove.sh");
const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "ovis-app-session-"));
  dirs.push(dir);
  return dir;
}

/** texts an hc-session file may hold, and the session each names (null: none) */
const FILES: [string, string | null][] = [
  ["ovis\n", "ovis"], ["ost", "ost"], ["default\n", "default"], ["ovis\n\n", "ovis"], ["", null], ["  ovis", null], ["ov is", null],
  ["ov\nis", null], ["ov\0is", null], ["ovis\0", null], ["..", null], [".", null], ["a".repeat(64), "a".repeat(64)], ["a".repeat(65), null], ["ovis/x", null],
];

describe("the app's own hc session", () => {
  it("is the one the app last started its core on, as it recorded, and never the shared default one", () => {
    expect({
      file: APP_SESSION_FILE,
      chosen: APP_SESSION,
      owns: [["ovis", "ovis"], ["ost", "ost"], ["ovis", "ost"], ["default", "default"], ["ovis", null], ["", ""]].map(([session, recorded]) => appOwnsSession(session!, recorded ?? null)),
    }).toEqual({ file: "hc-session", chosen: "ovis", owns: [true, true, false, false, false, false] });
  });

  it("is read back from what the app wrote, and a name hc would not take is recorded as none", () => {
    const dir = tempDir();
    const file = join(dir, APP_SESSION_FILE);
    writeAppSession(file, "ost");
    const written = readAppSession(file);
    writeAppSession(file, "../elsewhere");
    expect({ written, text: existsSync(file), after: readAppSession(file) }).toEqual({ written: "ost", text: false, after: null });
  });

  it.each(FILES)("reads the session in an hc-session file holding %p as %p", (text, session) => {
    const file = join(tempDir(), APP_SESSION_FILE);
    writeFileSync(file, text);
    expect(readAppSession(file)).toBe(session);
  });

  it("reads no session from a file that is not there or not a regular file", () => {
    const dir = tempDir();
    mkdirSync(join(dir, "folder"));
    expect([readAppSession(join(dir, "missing")), readAppSession(join(dir, "folder"))]).toEqual([null, null]);
  });
});

describe("the uninstallers, which cannot import this, read the session and work out its socket the same way", () => {
  /** one of before-remove.sh's own functions, run with `args` in `env` */
  function shell(name: string, args: string[], env: Record<string, string>): string {
    const run = Bun.spawnSync(["bash", "-c", `eval "$(sed -n '/^${name}() {$/,/^}$/p' "$0")"; ${name} "$@"`, SCRIPT, ...args], { env: { PATH: "/usr/bin:/bin", ...env } });
    expect(run.exitCode).toBe(0);
    return run.stdout.toString().replace(/\n$/, "");
  }

  it.skipIf(process.platform !== "linux")("before-remove.sh's app_session reads every hc-session file as readAppSession does", () => {
    const dir = tempDir();
    const read = FILES.map(([text], at) => {
      const file = join(dir, `s${at}`);
      writeFileSync(file, text);
      return { shell: shell("app_session", [file], {}) || null, ts: readAppSession(file) };
    });
    expect(read.map((pair) => pair.shell)).toEqual(read.map((pair) => pair.ts));
  });

  it.skipIf(process.platform !== "linux")("before-remove.sh's session_socket works out a session's socket as sessionSocket does, trailing slashes included", () => {
    const home = tempDir();
    const envs: Record<string, string>[] = [
      { HOME: home, XDG_RUNTIME_DIR: join(home, "run") },
      { HOME: home, XDG_RUNTIME_DIR: `${join(home, "run")}/` },
      { HOME: home, XDG_RUNTIME_DIR: `${join(home, "run")}//` },
      { HOME: home },
      { HOME: home, XDG_STATE_HOME: `${join(home, "state")}/` },
    ];
    const pairs = ["ovis", "ost"].flatMap((session) => envs.map((env) => ({ shell: shell("session_socket", [session], env), ts: sessionSocket(session, { env, home }) })));
    expect(pairs.map((pair) => pair.shell)).toEqual(pairs.map((pair) => pair.ts));
  });

  it("before-remove.sh hands hc the session it read, never one of its own", () => {
    const commands = readFileSync(SCRIPT, "utf8").split("\n").filter((line) => !/^\s*#/.test(line)).join("\n");
    expect([...commands.matchAll(/HC_SESSION=(\S+)/g)].map((match) => match[1])).toEqual(['"$session"']);
  });

  it("stop-ovis-core.ps1 takes a session name and names its pipe as sessionSocket does", () => {
    const ps1 = readFileSync(join(DESKTOP, "windows", "stop-ovis-core.ps1"), "utf8");
    const name = /\$session -cnotmatch '([^']+)'/.exec(ps1)?.[1];
    const pipe = /^\s*\$pipe = "(.*)\$\(\$env:USERNAME -replace '([^']+)', ''\)-\$session(\.sock)"$/m.exec(ps1);
    const render = (user: string, session: string) => (pipe ? `${pipe[1]}${user.replace(new RegExp(pipe[2]!, "g"), "")}-${session}${pipe[3]}` : null);
    const cases = [["Jane.Doe-2", "ovis"], ["admin", "ost"], ["user name", "ovis"]] as const;
    const sessions = FILES.map(([text]) => text.replace(/\n+$/, ""));
    expect({
      names: name === undefined ? null : sessions.map((session) => new RegExp(name).test(session) && session !== "." && session !== ".."),
      pipes: cases.map(([user, session]) => render(user, session)),
      handed: [...ps1.matchAll(/\$env:HC_SESSION = (\S+)/g)].map((match) => match[1]),
    }).toEqual({
      names: FILES.map(([text]) => readAppSessionText(text) !== null),
      pipes: cases.map(([user, session]) => sessionSocket(session, { env: { USERNAME: user }, platform: "win32" })),
      handed: ["$session"],
    });
  });
});

/** what readAppSession makes of a file holding `text` */
function readAppSessionText(text: string): string | null {
  const file = join(tempDir(), "probe");
  writeFileSync(file, text);
  return readAppSession(file);
}

it.skipIf(process.platform === "win32")("sessionSocket on Linux puts a session's socket under the runtime folder, else beside its state, whatever HC_SOCKET names", () => {
  const home = tempDir();
  const env = { HOME: home, HC_SOCKET: join(home, "inherited.sock"), HC_SESSION: "work" };
  expect([
    sessionSocket("ovis", { env: { ...env, XDG_RUNTIME_DIR: "/run/user/1000" }, home, platform: "linux" }),
    sessionSocket("ost", { env, home, platform: "linux", userRuntimeDir: null }),
    sessionSocket("ovis", { env, home, platform: "linux", userRuntimeDir: "/run/user/1000" }),
    sessionSocket("ovis", { env: { ...env, USERNAME: "Jane.Doe-2" }, home, platform: "win32" }),
  ]).toEqual([
    "/run/user/1000/herdr-core/ovis.sock",
    join(home, ".local", "state", "herdr-core", "ost", "ost.sock"),
    "/run/user/1000/herdr-core/ovis.sock",
    "\\\\.\\pipe\\herdr-core-JaneDoe2-ovis.sock",
  ]);
});
