#!/bin/sh
# Check shutdown_grace_seconds (issue #223) in the engine image, where `tini` is
# PID 1 and passes a signal to the listener only:
#   - `docker stop` lets a live run finish, and the listener exits 0;
#   - an event accepted during the wait starts in the next container;
#   - when the grace ends first, the run is listed, and the next container resumes it;
#   - a second signal ends the container at once.
# Run after run-as-container-test.sh builds the image. Only the state volume
# survives between containers.
#
# Usage: scripts/test-container-shutdown.sh [image-tag]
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
    if [ "$count" -ge 150 ]; then fail "timed out waiting for $*"; fi
    sleep 0.2
  done
}

docker run --rm -i -v "$volume:/data" --entrypoint /bin/sh "$image" <<'SETUP'
set -eu
cd /data
cat >flow.yaml <<'FLOW'
flow: probe
flow_version: 1
project_root: .
terminal_lanes: [done, scrap, hold]
stations:
  - id: work
    next: done
    worker: { kind: deterministic, role: work, command: /bin/sh, args: ["work.sh"] }
    wip: 1
    inputs: []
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
echo 'echo x >>started; while ! [ -e release ]; do sleep 0.1; done; echo x >>finished' >work.sh
for grace in 2 60; do
  printf 'flows: { probe: ./flow.yaml }\nglobal_alert_channel: test\nshutdown_grace_seconds: %s\n' "$grace" >"engine-$grace.yaml"
done
SETUP

in_data() { docker run --rm -v "$volume:/data" -w /data --entrypoint /bin/sh "$image" -c "$1"; }
in_container() { docker exec -w /data "$container" "$@"; }
logged() { docker logs "$container" 2>&1 | grep -qF "$1"; }
count_is() { test "$(in_container sh -c "cat $1 2>/dev/null | wc -l")" -eq "$2"; }
start() { # start <grace>
  container=$(docker run -d -v "$volume:/data" -e CONDUIT_PROJECT_ROOT=/data \
    -e CONDUIT_API_KEY=fake -e CONDUIT_BASE_URL=http://127.0.0.1:9 -e SECRET=test \
    -e CONDUIT_REDRIVE_INTERVAL_MS=200 "$image" listen --manifest "/data/engine-$1.yaml" --port 8119)
  wait_for logged 'serving ingress'
}
deliver() { # deliver <event> <expected outcome>
  in_container bun -e '
    import { createHmac } from "node:crypto";
    const [event, expected] = process.argv.slice(1);
    const response = await fetch("http://127.0.0.1:8119/example", {
      method: "POST", body: "{}", headers: {
        "content-type": "application/json", "x-delivery": event,
        "X-Hub-Signature-256": "sha256=" + createHmac("sha256", "test").update("{}").digest("hex"),
      },
    });
    const { outcome } = await response.json();
    if (response.status !== 202 || outcome !== expected) throw Error(`${response.status} ${outcome}`);
  ' "$1" "$2"
}
# stopped <expected exit code>: the container has exited by itself; remove it.
stopped() {
  got=$(docker wait "$container")
  test "$got" = "$1" || fail "exit code $got, expected $1"
  docker rm "$container" >/dev/null
  container=
}

echo '== the run finishes'
start 60
deliver first accepted
wait_for count_is started 1
docker stop -t 90 "$container" >/dev/null &
stop=$!
wait_for logged 'waiting up to'
deliver second queued
in_container touch release
wait "$stop"
stopped 0
test "$(in_data 'cat started finished | wc -l')" -eq 2 || fail 'the first run did not run exactly once'
start 60
wait_for count_is finished 2
echo 'ok: docker stop waits, and the event accepted meanwhile runs in the next container'
docker stop -t 90 "$container" >/dev/null
stopped 0

echo '== the grace ends first'
in_data 'rm release started finished'
start 2
deliver third accepted
wait_for count_is started 1
docker stop -t 90 "$container" >/dev/null
logged 'shutdown_grace_seconds (2) is over' || fail 'the run was not listed'
stopped 0
in_data 'touch release'
start 60
wait_for count_is finished 1
count_is started 2 || fail 'the run was not resumed once'
echo 'ok: the next container resumes the run'

echo '== a second signal'
in_container rm release started
deliver fourth accepted
wait_for count_is started 1
docker kill --signal TERM "$container" >/dev/null
wait_for logged 'waiting up to'
from=$(date +%s)
docker kill --signal TERM "$container" >/dev/null
stopped 0
# Well under the grace of 60 s, with room for a slow CI host.
test $(($(date +%s) - from)) -le 20 || fail 'the second signal did not end the container at once'
echo 'ok: a second signal ends the container at once'
