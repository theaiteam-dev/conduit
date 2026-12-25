#!/bin/sh
# Run after run-as-container-test.sh builds the image. Use Docker's default
# PID namespace and read-only cgroup mount. Only the state volume survives.
set -eu
image=${1:-conduit-run-as-test}
volume=$(docker volume create)
container=
cleanup() {
  if [ -n "$container" ]; then
    docker logs "$container" >&2
    docker rm -f "$container" >/dev/null
  fi
  docker volume rm "$volume" >/dev/null
}
trap cleanup EXIT

docker run --rm -i -v "$volume:/data" --entrypoint /bin/sh "$image" <<'SETUP'
set -eu
cd /data
cat >flow.yaml <<'FLOW'
flow: probe
flow_version: 1
project_root: .
terminal_lanes: [done, scrap, hold]
stations:
  - id: first
    next: wait
    worker: { kind: deterministic, role: first, command: /bin/sh, args: ["first.sh"] }
    wip: 1
    inputs: []
    outputs: []
  - id: wait
    next: done
    worker: { kind: deterministic, role: wait, command: /bin/sh, args: ["station.sh"] }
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
echo 'printf x >>first' >first.sh
cat >station.sh <<'STATION'
printf x >>calls
if [ ! -e started ]; then
  echo "$PPID" >started
  sleep 120
fi
STATION
SETUP

wait_for() {
  count=0
  until "$@"; do
    count=$((count + 1))
    if [ "$count" -ge 100 ]; then echo "Timed out waiting for $*" >&2; exit 1; fi
    sleep 0.2
  done
}
serving() { docker logs "$container" 2>&1 | grep -q 'serving ingress'; }
start_listener() {
  container=$(docker run -d -v "$volume:/data" -e CONDUIT_PROJECT_ROOT=/data \
    -e CONDUIT_API_KEY=fake -e CONDUIT_BASE_URL=http://127.0.0.1:9 -e SECRET=test \
    -e CONDUIT_REDRIVE_INTERVAL_MS=200 "$image" listen --flows probe=/data/flow.yaml \
    --port 8119 --global-alert-channel test)
  wait_for serving
}
launch() {
  docker exec "$container" bun -e '
    import { createHmac } from "node:crypto";
    const body = "{}";
    const response = await fetch("http://127.0.0.1:8119/example", {
      method: "POST", body, headers: {
        "content-type": "application/json", "x-delivery": process.argv[1],
        "X-Hub-Signature-256": "sha256=" + createHmac("sha256", "test").update(body).digest("hex"),
      },
    });
    const result = await response.json();
    if (!response.ok || !result.run_id) throw Error(JSON.stringify(result));
    console.log(result.run_id);
  ' "$1"
}
status_contains() {
  docker exec "$container" bun src/cli/main.ts run status --run "$run" 2>&1 | grep -q "$1"
}

start_listener
run=$(launch restart)
wait_for docker exec "$container" test -s /data/started
docker kill "$container" >/dev/null
docker rm "$container" >/dev/null
start_listener
# No new delivery. Only the interrupted station should run again.
wait_for status_contains outcome=complete
test "$(docker exec "$container" cat /data/first)" = x
test "$(docker exec "$container" cat /data/calls)" = xx

# Leave PID 1 and the sleeping station alive. Repeated sweeps must refuse
# recovery and alert once, even though the driver itself is dead.
docker exec "$container" rm /data/started
run=$(launch driver)
wait_for docker exec "$container" test -s /data/started
docker exec "$container" sh -c 'kill -9 "$(cat /data/started)"'
wait_for status_contains 'stopped trying'
sleep 1
alerts=$(docker logs "$container" 2>&1 | grep '\[ingress alert\]')
test "$(printf '%s\n' "$alerts" | wc -l)" -eq 1
printf '%s\n' "$alerts" | grep -q 'Process groups cannot confirm station cleanup'
test "$(docker exec "$container" cat /data/calls)" = xxx
