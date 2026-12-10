/**
 * What proves a bridge registered on a PC over SSH is the one it claims to be (MachineManager.prepare): its registry
 * file and process are the SSH account's own, and a chosen Ovis's core socket is confined to that account.
 */
import { createHash } from "node:crypto";
import { posix } from "node:path";
import { isCoreAdapterSocket } from "../../herdr-core/pipe.ts";
import { shellQuote } from "../access/machine-security.ts";
import type { BridgeDescriptor } from "./bridge.ts";
import { registeredIn } from "./pc-install.ts";
import type { SshConnection } from "./ssh.ts";

/**
 * The registry file and live process must belong to the SSH uid, not merely be readable by it. The process is the one
 * registered by its recorded birth, or (an older registration, none recorded) by having started before its file was
 * written; the authenticated request through the tunnel (verify) proves the rest. The token is never in a command
 * here: another account on that PC can read a process's arguments.
 */
export async function ownedRegistration(ssh: SshConnection, descriptor: BridgeDescriptor): Promise<boolean> {
  if (!Number.isSafeInteger(descriptor.pid) || descriptor.pid <= 0 || typeof descriptor.socket_path !== "string" || !descriptor.socket_path.startsWith("/") || descriptor.socket_path.length > 4096
    || !Number.isInteger(descriptor.port) || descriptor.port < 1 || descriptor.port > 65535 || typeof descriptor.token !== "string" || !/^[a-f0-9]{64}$/.test(descriptor.token)) return false;
  const name = createHash("sha256").update(descriptor.socket_path).digest("hex") + ".json";
  const text = await ssh.run(`f="$HOME/.config/herdr-web-ui/bridges/${name}"; uid=$(id -u); test ! -L "$f" && test -f "$f" && test "$(stat -c %u "$f" 2>/dev/null || stat -f %u "$f")" = "$uid" && test "$(ps -o uid= -p ${descriptor.pid} | tr -d ' ')" = "$uid" && kill -0 ${descriptor.pid} 2>/dev/null && ${registeredIn(descriptor.pid, descriptor.birth)} && head -c 16384 "$f" || true`);
  try {
    const current: unknown = JSON.parse(text);
    return !!current && typeof current === "object" && "pid" in current && current.pid === descriptor.pid && "token" in current && current.token === descriptor.token
      && "socket_path" in current && current.socket_path === descriptor.socket_path && "port" in current && current.port === descriptor.port && "managed_remote" in current && current.managed_remote === false;
  } catch { return false; }
}

/**
 * Whether a chosen Ovis's herdr-core adapter socket is the SSH account's own, read on that PC: `herdr-core.sock`
 * (apps/host/herdr-core/pipe.ts adapterAddress) in a folder of the SSH uid's that no other account may enter (startRuntime
 * makes it 0700) and that no link leads to, the socket itself a socket of that uid's and no link; and the very socket the
 * server reported (bridge.ts socket_id, its device and inode).
 * That folder sits under a root of the account's (its home, or /run/user/<uid>: an XDG_RUNTIME_DIR anywhere else is no
 * root), and every folder from it up to `/`, those roots included, is the account's or root's and writable by no one
 * else (a sticky shared folder such as /tmp included), as sshd's StrictModes asks: no other account can rename or swap
 * any of them for a folder holding another socket between this check and the server's use of that path.
 */
export async function coreSocketConfined(ssh: SshConnection, socket: string, socketId: string): Promise<boolean> {
  if (!socket.startsWith("/") || socket.length > 4096 || /[\0\r\n]/.test(socket) || posix.normalize(socket) !== socket || !isCoreAdapterSocket(socket)) return false;
  const found = await ssh.run([
    `s=${shellQuote(socket)}; d=${shellQuote(posix.dirname(socket))}; uid=$(id -u)`,
    `owner() { stat -c %u "$1" 2>/dev/null || stat -f %u "$1"; }`,
    `mode() { stat -c %a "$1" 2>/dev/null || stat -f %Lp "$1"; }`,
    `confined() {`,
    `  test ! -L "$d" && test -d "$d" && test "$(cd -P "$d" 2>/dev/null && pwd -P)" = "$d" || return 1`,
    `  test "$(owner "$d")" = "$uid" && m=$(mode "$d") && test $((0$m & 077)) -eq 0 || return 1`,
    `  root=`,
    `  for r in "$HOME" "/run/user/$uid"; do`,
    `    test -n "$r" && test -d "$r" || continue`,
    `    p=$(cd -P "$r" 2>/dev/null && pwd -P) || continue`,
    `    case "$d" in "$p"/*) root=$p; break ;; esac`,
    `  done`,
    `  test -n "$root" && test "$root" != / || return 1`,
    `  a=$d`,
    `  while :; do`,
    `    o=$(owner "$a") && m=$(mode "$a") || return 1`,
    `    { test "$o" = "$uid" || test "$o" = 0; } && test $((0$m & 022)) -eq 0 || return 1`,
    `    test "$a" = / && return 0`,
    `    a=\${a%/*}`,
    `    test -n "$a" || a=/`,
    `  done`,
    `}`,
    `confined && test ! -L "$s" && test -S "$s" && test "$(owner "$s")" = "$uid" && { stat -c %d:%i "$s" 2>/dev/null || stat -f %d:%i "$s"; } || true`,
  ].join("\n"));
  return /^\d+:\d+$/.test(found.trim()) && found.trim() === socketId;
}
