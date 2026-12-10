#!/usr/bin/env bash
# vm-runner.sh setup | register <name> <labels> | supervise | ensure | stop   (on a cloud VM, as a user with passwordless sudo)
#   setup      docker.io, dockerd (no systemd: started here), image herdr-ci-runner:local built from public main's
#              scripts/self-hosted-runner (the same Dockerfile, pins and job-started.sh guard as this PC's runners)
#   register   reads a registration token on stdin (never in argv or env), runs config.sh once in a throwaway container
#              and keeps the runner's credential files in the root-owned docker volume ovis-vm-cred (mode 700, uid 1001)
#   supervise  forever: one fresh container per job (run.sh --once with the credential copied in), alone on its own
#              docker network, tmpfs /w and /tmp, all 4 CPUs, the per-host check caps of a 4-vCPU machine
#   ensure     starts the supervisor in the background unless it runs (these VMs have no systemd: the maintainer PC
#              calls it every few minutes, README "Cloud VM runners")
#   stop       stops the supervisor and the running job container
# Sharing the VM with `dori heavy` (ovis-remote-run, one run at a time under the flock ~/ovis-remote/locks/slot.1): no
# runner is offered while that run holds the slot, and while a job runs ~/.ovis-ci/busy exists, which the heavy pool
# reads as "busy" (its probe fails and its run waits), so a job and a heavy run do not share the 4 vCPUs.
set -euo pipefail
IMAGE=herdr-ci-runner:local VOL=ovis-vm-cred NET=bridge LOG=$HOME/.ovis-ci/runner.log
BUSY=$HOME/.ovis-ci/busy HEAVY_SLOT=$HOME/ovis-remote/locks/slot.1
# held by the supervisor for its whole life: one supervisor per VM, and how `ensure` knows one runs
SUPERVISOR_LOCK=$HOME/.ovis-ci/supervise.lock
mkdir -p "$HOME/.ovis-ci"
# these runners cannot read the merge queue (no token): their merge queue jobs rely on pr-merge refusing a fork's pull
# request (job-started.sh, ovis-sh/ovis#5998)
# (written only when it says something else, and whole: a job reads it once, at its start)
[ "$(cat "$HOME/.ovis-ci/merge-queue-guard" 2>/dev/null)" = pr-merge ] \
  || { printf 'pr-merge\n' > "$HOME/.ovis-ci/merge-queue-guard.new" && mv -f "$HOME/.ovis-ci/merge-queue-guard.new" "$HOME/.ovis-ci/merge-queue-guard"; }
# A CI-only VM (~/ovis-remote/ci-only: no `dori heavy` run comes here) gives ci.yml's Hook kill tests job a Docker API of
# its own: hook-docker-proxy.ts, run by root, passes only the hook test's build and container (no network, no
# capability, two binds in HOOK_DIR) and answers every other call 403, so the job never reaches the daemon itself.
# HOOK_DIR is root's; its src and out are the job user's, emptied before every job and mounted at the same path, which
# is what the binds the proxy allows name.
CI_ONLY=$HOME/ovis-remote/ci-only HOOK_DIR=/var/lib/ovis-hookjob HOOK_SOCKET_DIR=/run/ovis-hook-docker HOOK_PROXY=/opt/ovis-hook-proxy/hook-docker-proxy.ts
HOOK_IMAGE=ovis-hook-test:vm HOOK_IMG=/var/lib/ovis-hookjob.img HOOK_SIZE=4G HOOK_INODES=400000
# the proxy's process, by the pid it wrote when it started: running while that pid runs the proxy
hook_proxy_pid() {
  local pid; pid=$(sudo -n cat "$HOOK_SOCKET_DIR/proxy.pid" 2>/dev/null) || return 1
  [[ $pid =~ ^[0-9]+$ ]] && sudo -n tr '\0' ' ' <"/proc/$pid/cmdline" 2>/dev/null | grep -q "^/opt/ovis-hook-proxy/bun $HOOK_PROXY " && echo "$pid"
}
# after a job: its proxy (by pid, waited for), its hook container (by its fixed name) and its filesystem go; fails, and
# then no job is taken, while any of them is still there
hook_down() {
  local pid; pid=$(hook_proxy_pid || true)
  if [ -n "$pid" ]; then
    sudo -n kill "$pid"
    for _ in $(seq 50); do sudo -n test -e "/proc/$pid" || break; sleep 0.1; done
    sudo -n test -e "/proc/$pid" && { sudo -n kill -9 "$pid"; sleep 0.5; }
    # the process this proxy was, by its pid: gone, or no job is taken
    ! sudo -n test -e "/proc/$pid" || return 1
  fi
  sudo -n docker rm -f ovis-hook-kill-tests >/dev/null 2>&1
  # gone by the daemon's own answer: a list it gave without error, with no such container in it
  local left; left=$(sudo -n docker ps -aq --filter 'name=^/ovis-hook-kill-tests$') || return 1
  [ -z "$left" ] || return 1
  if mountpoint -q "$HOOK_DIR"; then sudo -n umount "$HOOK_DIR" || return 1; fi
  sudo -n rm -rf "$HOOK_DIR" "$HOOK_SOCKET_DIR" "$HOOK_IMG"
  [ ! -e "$HOOK_DIR" ] && [ ! -e "$HOOK_IMG" ]
}
# before a job: a filesystem of its own (HOOK_SIZE, HOOK_INODES: what the job's checkout and the container's output
# may take of the VM's disk) with an empty src and out the job user owns, and a proxy of its own
hook_up() {
  local image; image=$(sudo -n docker image inspect -f '{{.Id}}' "$HOOK_IMAGE" 2>/dev/null) || return 1
  hook_down || return 1
  sudo -n fallocate -l "$HOOK_SIZE" "$HOOK_IMG" && sudo -n mkfs.ext4 -q -F -N "$HOOK_INODES" -m 0 "$HOOK_IMG" >/dev/null \
    && sudo -n mkdir -m 0755 "$HOOK_DIR" "$HOOK_SOCKET_DIR" && sudo -n mount -o loop,nosuid,nodev,noexec "$HOOK_IMG" "$HOOK_DIR" \
    && sudo -n chmod 0755 "$HOOK_DIR" && sudo -n rm -rf "$HOOK_DIR/lost+found" \
    && sudo -n mkdir -m 0755 "$HOOK_DIR/src" "$HOOK_DIR/out" && sudo -n chown 1001:1001 "$HOOK_DIR/src" "$HOOK_DIR/out" || return 1
  # one job's log (it stops at 1000 lines: hook-docker-proxy.ts)
  (sudo -n setsid sh -c 'echo $$ > "$0/proxy.pid"; exec /opt/ovis-hook-proxy/bun "$1" --listen "$0/docker.sock" --upstream /var/run/docker.sock --hook-dir "$2" --image "$3"' \
    "$HOOK_SOCKET_DIR" "$HOOK_PROXY" "$HOOK_DIR" "$image" </dev/null >"$HOME/.ovis-ci/hook-proxy.log" 2>&1 9>&- &)
  for _ in $(seq 50); do [ -S "$HOOK_SOCKET_DIR/docker.sock" ] && break; sleep 0.2; done
  [ -S "$HOOK_SOCKET_DIR/docker.sock" ] && hook_proxy_pid >/dev/null && sudo -n chmod 0666 "$HOOK_SOCKET_DIR/docker.sock"
}
dockerd_up() {
  sudo -n docker info >/dev/null 2>&1 && return 0
  (sudo -n nohup dockerd >/tmp/dockerd.log 2>&1 &)
  for _ in $(seq 60); do sudo -n docker info >/dev/null 2>&1 && return 0; sleep 1; done
  echo "dockerd did not start" >&2; return 1
}
# A job container reaches the internet and nothing of this VM: not the VM's own ports (the vendor's unauthenticated Docker
# API on 2375, sshd, the agent's services, the mesh host), not private ranges or cloud metadata; only DNS to the
# resolver docker gives it. (A user-defined docker network gets no internet in these VMs; the default bridge does.)
firewall() {
  ipt() { sudo -n iptables "$@"; }
  ipt -C INPUT -i docker0 -j DROP 2>/dev/null || ipt -I INPUT -i docker0 -j DROP || return 1
  for d in 169.254.0.0/16 10.0.0.0/8 172.16.0.0/12 192.168.0.0/16 100.64.0.0/10; do
    ipt -C DOCKER-USER -i docker0 -d "$d" -j DROP 2>/dev/null || ipt -I DOCKER-USER -i docker0 -d "$d" -j DROP || return 1
  done
  # an any-address port 53 rule from an earlier version of this script goes
  for pr in udp tcp; do
    while ipt -C DOCKER-USER -i docker0 -p "$pr" --dport 53 -j ACCEPT 2>/dev/null; do ipt -D DOCKER-USER -i docker0 -p "$pr" --dport 53 -j ACCEPT || return 1; done
  done
  # DNS to the resolvers a job container is actually given (read from one), IPv4 ones, port 53 only, above the drops
  local servers
  servers=$(sudo -n docker run --rm --network "$NET" --entrypoint awk "$IMAGE" '/^nameserver/ {print $2}' /etc/resolv.conf | grep -E '^[0-9]+(\.[0-9]+){3}$') || return 1
  [ -n "$servers" ] || return 1
  for ns in $servers; do
    for pr in udp tcp; do
      ipt -C DOCKER-USER -i docker0 -d "$ns" -p "$pr" --dport 53 -j ACCEPT 2>/dev/null || ipt -I DOCKER-USER -i docker0 -d "$ns" -p "$pr" --dport 53 -j ACCEPT || return 1
    done
  done
}
case "${1:?setup|register|supervise|stop}" in
  setup)
    command -v docker >/dev/null || sudo -n env DEBIAN_FRONTEND=noninteractive apt-get install -y -qq docker.io >/dev/null
    dockerd_up
    src=$(mktemp -d); git clone -q --depth 1 https://github.com/ovis-sh/ovis.git "$src"
    t=$SECONDS; sudo -n docker build -q -t "$IMAGE" "$src/scripts/self-hosted-runner" >/dev/null
    echo "image built in $((SECONDS - t)) s from main $(git -C "$src" rev-parse --short HEAD)"
    # the hook test's Docker API (CI-only VMs only start it): the hook test's image, built here from main's Dockerfile
    # (a job builds nothing), and root's copies of the proxy and of the bun that image pins, which jobs cannot change
    if [ -f "$CI_ONLY" ]; then
      sudo -n docker build -q -t "$HOOK_IMAGE" -f "$src/scripts/self-hosted-runner/hook-test.Dockerfile" "$src/scripts/self-hosted-runner" >/dev/null \
        && sudo -n mkdir -p /opt/ovis-hook-proxy \
        && sudo -n install -m 0644 -o 0 -g 0 "$src/scripts/self-hosted-runner/hook-docker-proxy.ts" "$HOOK_PROXY" \
        && sudo -n docker run --rm --network none --user 0:0 -v /opt/ovis-hook-proxy:/out --entrypoint sh "$HOOK_IMAGE" \
          -c 'install -m 0755 -o 0 -g 0 "$(command -v bun)" /out/bun' \
        || { echo "the hook test's proxy or image could not be installed" >&2; rm -rf "$src"; exit 1; }
    fi
    rm -rf "$src"
    firewall
    sudo -n docker volume create "$VOL" >/dev/null
    sudo -n docker run --rm --network none --user 0:0 -v "$VOL:/cred" --entrypoint sh "$IMAGE" -c 'chown 1001:1001 /cred && chmod 700 /cred' ;;
  register)
    name=${2:?name} labels=${3:?labels}; dockerd_up
    # the token is the first line of stdin; it reaches config.sh and nothing else
    sudo -n docker run --rm -i --network "$NET" -v "$VOL:/cred" -e NAME="$name" -e LABELS="$labels" --entrypoint bash "$IMAGE" -c '
      IFS= read -r T; ./config.sh --unattended --disableupdate --url https://github.com/ovis-sh/ovis --token "$T" \
        --name "$NAME" --labels "$LABELS" --work /w --replace >/tmp/config.log 2>&1 || { tail -3 /tmp/config.log; exit 1; }
      unset T; cp .runner .credentials .credentials_rsaparams /cred/ && chmod 600 /cred/.runner /cred/.credentials /cred/.credentials_rsaparams && echo "registered $NAME ($LABELS)"' ;;
  supervise)
    # a job container that ends non-zero (a failed or cancelled job) must not end the loop: no set -e from here on
    set +e
    exec 9>"$SUPERVISOR_LOCK"
    flock -n 9 || { echo "a supervisor already runs"; exit 0; }
    dockerd_up
    echo "$$" > "$HOME/.ovis-ci/runner.pid"
    # a job container a killed supervisor left keeps its busy mark until it ends
    sudo -n docker wait ovis-vm-job >/dev/null 2>&1
    rm -f "$BUSY"
    while :; do
      dockerd_up || { sleep 30; continue; }
      # never a job without the firewall
      firewall || { echo "$(date -u +%FT%TZ) firewall could not be applied; no job taken" >> "$LOG"; sleep 30; continue; }
      # a heavy run holds the VM: offer no runner until it ends
      if [ -e "$HEAVY_SLOT" ] && ! flock -n "$HEAVY_SLOT" true; then sleep 15; continue; fi
      hook=()
      if [ -f "$CI_ONLY" ]; then
        # a CI-only VM takes a job only with the hook test's proxy and directory ready for it
        hook_up || { echo "$(date -u +%FT%TZ) the hook test's proxy could not start; no job taken" >> "$LOG"; hook_down; sleep 30; continue; }
        hook=(-v "$HOOK_DIR:$HOOK_DIR" -v "$HOOK_SOCKET_DIR:$HOOK_SOCKET_DIR:ro" -v /usr/bin/docker:/usr/local/bin/docker:ro
          -e "HOOK_DOCKER_HOST=unix://$HOOK_SOCKET_DIR/docker.sock" -e "HOOK_JOB_DIR=$HOOK_DIR" -e "HOOK_IMAGE=$HOOK_IMAGE")
      fi
      sudo -n docker wait ovis-vm-job >/dev/null 2>&1
      started=$SECONDS
      out=$HOME/.ovis-ci/job.out
      # emptied here, not by the job's redirection: the busy check below must never read the last job's output
      : > "$out"
      echo "$(date -u +%FT%TZ) job container start" >> "$LOG"
      sudo -n docker run --rm --name ovis-vm-job --network "$NET" --cpuset-cpus "0-$(( $(nproc) - 1 ))" --shm-size 2g \
        --pids-limit 8192 --ulimit core=0 --security-opt no-new-privileges --cap-drop ALL \
        --tmpfs /w:rw,exec,nosuid,size=4g,uid=1001,gid=1001,mode=0755 --tmpfs /tmp:rw,exec,nosuid,size=4g,mode=1777 \
        -e CHECK_HOST_MAX_RUNS=2 -e CHECK_HOST_TEST_SHARDS=3 -e CHECK_HOST_BROWSER_WORKERS=3 -e CHECK_HOST_UNIT_WORKERS=4 \
        -v "$HOME/.ovis-ci/merge-queue-guard:/etc/ovis-runner/merge-queue-guard:ro" \
        -v "$VOL:/cred:ro" "${hook[@]}" --entrypoint bash "$IMAGE" \
        -c 'cp /cred/.runner /cred/.credentials /cred/.credentials_rsaparams . && exec ./run.sh --once </dev/null' > "$out" 2>&1 9>&- &
      job=$!
      # the runner prints this line when GitHub hands it a job; from then until the container ends the VM is busy
      while kill -0 "$job" 2>/dev/null; do
        [ -e "$BUSY" ] || ! grep -qs 'Running job:' "$out" || touch "$BUSY"
        sleep 2
      done
      wait "$job"; rc=$?
      if [ -f "$CI_ONLY" ] && ! hook_down; then echo "$(date -u +%FT%TZ) the hook test's last job could not be cleaned up; no job taken until it is" >> "$LOG"; fi
      rm -f "$BUSY"
      cat "$out" >> "$LOG"
      echo "$(date -u +%FT%TZ) job container exit $rc" >> "$LOG"
      # run.sh exits 0 even when its listener gives up, so the output decides: a short run that took no job, or
      # whose listener ended on an error (a removed registration, a session conflict), waits longer each time
      if (( SECONDS - started < 30 )) && { (( rc != 0 )) || ! grep -q 'Running job:' "$out" \
           || grep -qE 'terminated error|Session Conflict|unknown error code' "$out"; }; then wait_s=$(( ${wait_s:-3} * 2 > 300 ? 300 : ${wait_s:-3} * 2 )); else wait_s=3; fi
      sleep "$wait_s"
    done ;;
  ensure)
    if ! flock -n "$SUPERVISOR_LOCK" true; then echo running; exit 0; fi
    (setsid nohup "$(readlink -f "$0")" supervise </dev/null >>"$HOME/.ovis-ci/supervise.log" 2>&1 &)
    echo started ;;
  stop)
    [ -f "$HOME/.ovis-ci/runner.pid" ] && kill "$(cat "$HOME/.ovis-ci/runner.pid")" 2>/dev/null || true
    sudo -n docker rm -f ovis-vm-job >/dev/null 2>&1 || true; rm -f "$HOME/.ovis-ci/runner.pid" "$BUSY"
    hook_down
    echo stopped ;;
esac
