#!/bin/sh
# Check the init in the engine image (issue #233), with and without
# `docker run --init`:
#   - orphans left by stations and by `docker exec` (as a HEALTHCHECK runs) are reaped;
#   - `docker stop` ends a listener with exit code 0, and ends a run;
#   - `conduit run` and `conduit doctor` return the kernel's exit code, and the
#     init prints nothing of its own.
# Run after run-as-container-test.sh builds the image. Uses Docker's default
# PID namespace and read-only cgroup mount.
#
# Usage: scripts/test-container-init.sh [image-tag]
set -eu
image=${1:-conduit-run-as-test}
volume=$(docker volume create)
container=
cleanup() {
  status=$?
  if [ -n "$container" ]; then
    if [ "$status" -ne 0 ]; then docker logs "$container" >&2 || true; fi
    docker rm -f "$container" >/dev/null || true
  fi
  docker volume rm "$volume" >/dev/null || true
}
trap cleanup EXIT

fail() { echo "FAIL: $*" >&2; exit 1; }
wait_for() {
  count=0
  until "$@"; do
    count=$((count + 1))
    if [ "$count" -ge 100 ]; then fail "timed out waiting for $*"; fi
    sleep 0.2
  done
}

docker run --rm -i -v "$volume:/data" --entrypoint /bin/sh "$image" <<'SETUP'
set -eu
cd /data
# flow_file <name> <inputs>
flow_file() {
  cat >"$1.yaml" <<FLOW
flow: $1
flow_version: 1
project_root: .
terminal_lanes: [done, scrap, hold]
stations:
  - id: work
    next: done
    worker: { kind: deterministic, role: work, command: /bin/sh, args: ["$1.sh"] }
    wip: 1
    inputs: [$2]
    outputs: []
channels:
  ingress:
    type: webhook
    route: /example
    auth: { type: hmac, secret_env: SECRET }
    event_id: { from: header, name: x-delivery }
security:
  bash: { allow: [/bin/sh], deny_shell_metachars: true }
  network_egress: deny
FLOW
}
flow_file orphan ''
flow_file pass pass.txt
flow_file fail fail.txt
flow_file slow slow.txt
# setsid takes the child out of the station's process group, so it outlives the
# station where cgroup containment is unavailable, as it is here.
cat >orphan.sh <<'STATION'
# Wait for this station's own child to be in its session before exiting, or the
# kill of the process group takes it too.
export started="orphan-started.$$"
rm -f "$started"
setsid sh -c 'echo $$ >>orphans; touch "$started"; exec sleep 1' >/dev/null 2>&1 </dev/null &
while ! [ -e "$started" ]; do sleep 0.05; done
STATION
echo 'exit 0' >pass.sh
echo 'exit 7' >fail.sh
echo 'touch slow-started; sleep 120' >slow.sh
SETUP

in_container() { docker exec "$container" "$@"; }
zombies() { in_container sh -c 'grep -l "^State:.Z" /proc/[0-9]*/status 2>/dev/null | wc -l'; }
no_zombies() { test "$(zombies)" -eq 0; }
has_zombie() { test "$(zombies)" -gt 0; }
serving() { docker logs "$container" 2>&1 | grep -q 'serving ingress'; }
orphan_count() { test "$(in_container sh -c 'cat /data/orphans 2>/dev/null | wc -l')" -eq "$1"; }
orphans_exited() {
  in_container sh -c 'for pid in $(cat /data/orphans); do
    if [ -r /proc/$pid/status ] && ! grep -q "^State:.Z" /proc/$pid/status; then exit 1; fi
  done'
}
exit_code() { docker inspect --format '{{.State.ExitCode}}' "$container"; }
drop() { docker rm -f "$container" >/dev/null; container=; }

# start <docker options> -- <conduit arguments>
start() {
  options=
  while [ "$1" != -- ]; do options="$options $1"; shift; done
  shift
  # shellcheck disable=SC2086 # options are single words.
  container=$(docker run -d $options -v "$volume:/data" -e CONDUIT_PROJECT_ROOT=/data \
    -e CONDUIT_API_KEY=fake -e CONDUIT_BASE_URL=http://127.0.0.1:9 -e SECRET=test "$image" "$@")
}
# tini starts each of its messages with `[<level> tini (<pid>)]`.
expect_exit() {
  want=$1; shift
  start "$@"
  got=$(docker wait "$container")
  test "$got" = "$want" || fail "exit code $got, expected $want, for: $*"
  if docker logs "$container" 2>&1 | grep -F 'tini ('; then fail "the init printed a message for: $*"; fi
  drop
}

deliver() {
  in_container bun -e '
    import { createHmac } from "node:crypto";
    const body = "{}";
    const response = await fetch("http://127.0.0.1:8119/example", {
      method: "POST", body, headers: {
        "content-type": "application/json", "x-delivery": process.argv[1],
        "X-Hub-Signature-256": "sha256=" + createHmac("sha256", "test").update(body).digest("hex"),
      },
    });
    if (!response.ok) throw Error(await response.text());
  ' "$1"
}

check() { # check <label> [docker option]
  label=$1; shift
  echo "== $label"

  start "$@" -- listen --flows orphan=/data/orphan.yaml --port 8119 --global-alert-channel test
  wait_for serving

  # The counter must be able to see a zombie: `exec` leaves the finished child
  # with a parent that never waits for it.
  docker exec -d "$container" sh -c 'sleep 0 & exec sleep 5'
  wait_for has_zombie
  wait_for no_zombies

  in_container rm -f /data/orphans
  for n in 1 2 3 4 5; do deliver "$label-$n"; done
  wait_for orphan_count 5
  for n in 1 2 3 4 5; do
    in_container sh -c 'setsid sh -c "echo \$\$ >>/data/orphans; exec sleep 1" >/dev/null 2>&1 </dev/null &'
  done
  wait_for orphan_count 10
  wait_for orphans_exited
  wait_for no_zombies
  echo "ok: 10 orphans exited, no zombies"

  # A listener that ignored the signal would be killed after 30 s, exit code 137.
  docker stop -t 30 "$container" >/dev/null
  test "$(exit_code)" = 0 || fail "docker stop: listener exit code $(exit_code), expected 0"
  if docker logs "$container" 2>&1 | grep -F 'tini ('; then fail "the init printed a message"; fi
  drop
  echo "ok: docker stop ends the listener with exit code 0"

  expect_exit 0 "$@" -- run /data/pass.yaml --input-inline data --run-id "$label-pass"
  expect_exit 1 "$@" -- run /data/fail.yaml --input-inline data --run-id "$label-fail"
  expect_exit 0 "$@" -- doctor
  expect_exit 1 "$@" -- no-such-command
  echo "ok: exit codes of run, doctor and an unknown command"

  docker run --rm -v "$volume:/data" --entrypoint rm "$image" -f /data/slow-started
  start "$@" -- run /data/slow.yaml --input-inline data --run-id "$label-slow"
  wait_for in_container test -e /data/slow-started
  docker stop -t 30 "$container" >/dev/null
  test "$(exit_code)" = 143 || fail "docker stop: run exit code $(exit_code), expected 143 (SIGTERM)"
  drop
  echo "ok: docker stop ends a run with exit code 143"
}

check plain
check init --init
