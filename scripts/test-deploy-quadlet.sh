#!/bin/sh
# Check the Quadlet files in examples/deploy/quadlet (issue #233):
#   - Podman's generator accepts every file, and systemd accepts the units it makes;
#   - the listener unit does not start with the webhook secret missing or empty;
#   - the `podman run` commands in the units work: both containers become healthy,
#     one signed webhook starts a run that finishes, a refused domain is refused by
#     the proxy, and the stop command waits for a live run;
#   - with the conduit-entry lines uncommented, the listener has cgroup containment.
# The commands run under rootless Podman, with this test's image, paths, container
# names and webhook port. No unit is installed or started. Port 3128 must be free.
# Run after run-as-container-test.sh builds the image.
#
# Usage: scripts/test-deploy-quadlet.sh [image-tag]
# QUADLET names another generator to test than the installed one.
set -eu
root=$(cd "$(dirname "$0")/.." && pwd)
image=${1:-conduit-run-as-test}
name=conduit-quadlet-test-$$
example=$root/examples/deploy
scratch=$(mktemp -d)
cleanup() {
  status=$?
  if [ "$status" -ne 0 ] && [ -s "$scratch/health" ]; then echo "last health check: $(cat "$scratch/health")" >&2; fi
  for container in "$name-listener" "$name-proxy"; do
    if [ "$status" -ne 0 ]; then podman logs "$container" >&2 || true; fi
    podman rm -f -t 1 "$container" >/dev/null 2>&1 || true
  done
  podman volume rm "$name-state" "$name-project" >/dev/null 2>&1 || true
  podman rmi "localhost/$name:engine" "localhost/$name:proxy" >/dev/null 2>&1 || true
  docker rmi "localhost/$name:engine" >/dev/null 2>&1 || true
  rm -rf "$scratch"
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

quadlet=${QUADLET:-}
for path in /usr/libexec/podman/quadlet /usr/lib/podman/quadlet; do
  if [ -z "$quadlet" ] && [ -x "$path" ]; then quadlet=$path; fi
done
test -n "$quadlet" || fail "Podman's quadlet generator is not installed"

echo "== the generator ($(podman --version))"
generate() { # generate <source directory> <output directory>
  mkdir -p "$2"
  # It reports a key it does not know on stderr and may still exit 0.
  QUADLET_UNIT_DIRS="$1" "$quadlet" -user -no-kmsg-log "$2" 2>"$scratch/log" || fail "$1: $(cat "$scratch/log")"
  if grep -v 'Loading source unit file' "$scratch/log"; then fail "$1: see above"; fi
}
units=$scratch/units
generate "$example/quadlet/conduit" "$units"
generate "$example/quadlet/conduit-proxy" "$units"
for unit in conduit-listener conduit-state-volume conduit-project-volume conduit-proxy; do
  test -f "$units/$unit.service" || fail "no $unit.service was generated"
done
systemd-analyze --user verify "$units"/*.service 2>"$scratch/log" || fail "$(cat "$scratch/log")"
echo 'ok: every file is accepted, and so is every unit'

# command <unit> <key> <program>: the unit's one command for that key and program.
# These commands use no systemd syntax that sh reads differently, except that
# newer versions of Podman write a space inside quotes as \x20.
command() {
  sed -n "s|^$2=\($3 .*\)|\1|p" "$units/$1.service" | sed 's/\\x20/ /g' >"$scratch/command"
  test "$(wc -l <"$scratch/command")" -eq 1 || fail "expected one $2=$3 in $1: $(cat "$scratch/command")"
  cat "$scratch/command"
}

echo '== the secret'
command conduit-listener ExecStartPre /usr/bin/grep | sed "s|/etc/conduit/listener.env|$scratch/env|" >"$scratch/check.sh"
starts() { sh "$scratch/check.sh"; }
: >"$scratch/env"
if starts; then fail 'it starts without the secret'; fi
grep -v '^CONDUIT_IMAGE=' "$example/.env.example" >"$scratch/env"
if starts; then fail 'it starts with an empty secret'; fi
sed -i 's/^EXAMPLE_WEBHOOK_SECRET=$/&test-secret/; s/^CONDUIT_API_KEY=$/&test-key/' "$scratch/env"
starts || fail 'it does not start with the secret set'
echo 'ok: the unit needs the secret'

echo '== the containers'
# The example flow, plus one whose run lasts until the test ends it.
cp -r "$example/flow" "$scratch/flow"
sed -e 's/^flow: example/flow: slow/' -e 's|/flows/record.sh|/flows/slow.sh|' -e 's|route: /example|route: /slow|' \
  "$example/flow/flow.yaml" >"$scratch/flow/slow.yaml"
echo 'touch /project/started; while ! [ -e /project/release ]; do sleep 0.1; done; cp event.json received.json' >"$scratch/flow/slow.sh"
sed -i 's|^  example: ./flow.yaml|&\n  slow: ./slow.yaml|' "$scratch/flow/engine.yaml"
chmod -R a+rX "$scratch"

docker tag "$image" "localhost/$name:engine"
docker save "localhost/$name:engine" | podman load -q >/dev/null
podman build -q -t "localhost/$name:proxy" "$example/proxy" >/dev/null 2>"$scratch/log" || fail "$(cat "$scratch/log")"
# Podman versions differ in writing `--option=value` or `--option value`.
run_unit() { # run_unit <unit>: its ExecStart, changed as the header says
  command "$1" ExecStart /usr/bin/podman | sed \
    -e "s|--name[= ]conduit-|--name=$name-|" -e 's| --cidfile[= ][^ ]*||' -e 's| --cgroups[= ]split||' \
    -e "s|registry.example.com/conduit-listener@sha256:0*|localhost/$name:engine|" \
    -e "s|localhost/conduit-proxy:1|localhost/$name:proxy|" \
    -e "s|conduit-state:|$name-state:|" -e "s|conduit-project:|$name-project:|" \
    -e "s|/srv/conduit/flow:|$scratch/flow:|" -e "s|/etc/conduit/listener.env|$scratch/env|" \
    -e 's|127.0.0.1:8080:8080|127.0.0.1::8080|' >"$scratch/run.sh"
  grep -q -- "--name=$name-" "$scratch/run.sh" || fail "the container was not renamed: $(cat "$scratch/run.sh")"
  if grep -q '[%`$]\|\\x' "$scratch/run.sh"; then fail "sh cannot run this: $(cat "$scratch/run.sh")"; fi
  sh -e "$scratch/run.sh" >/dev/null
}
run_unit conduit-proxy
run_unit conduit-listener
healthy() { podman healthcheck run "$1" >"$scratch/health" 2>&1; }
wait_for healthy "$name-proxy"
wait_for healthy "$name-listener"
webhook=$(podman port "$name-listener" 8080)
case $webhook in 127.0.0.1:*) ;; *) fail "the webhook port is published on $webhook" ;; esac
in_listener() { podman exec "$name-listener" "$@"; }
deliver() { # deliver <route>
  signature=$(printf '{}' | openssl dgst -sha256 -hmac test-secret | sed 's/.*= *//')
  test "$(curl -sS -o /dev/null -w '%{http_code}' -H 'content-type: application/json' -H "x-delivery: $1" \
    -H "X-Hub-Signature-256: sha256=$signature" --data-binary '{}' "http://$webhook/$1")" = 202 ||
    fail "the event for /$1 was not accepted"
}
deliver example
wait_for in_listener sh -c 'test -s /project/.conduit/runs/*/received.json'
echo 'ok: both containers are healthy and the event ran'
got=$(in_listener bun -e 'console.log((await fetch("https://other.example.com/")).status)')
test "$got" = 403 || fail "a domain that is not allowed was answered $got"
refusal_logged() { podman logs "$name-proxy" 2>&1 | grep -q 'TCP_DENIED/403 .* CONNECT other.example.com:443'; }
wait_for refusal_logged
echo 'ok: the listener uses the proxy, which refuses another domain'

deliver slow
wait_for in_listener test -e /project/started
command conduit-listener ExecStop /usr/bin/podman |
  sed -e "s|--cidfile[= ][^ ]*|$name-listener|" -e "s| conduit-listener\$| $name-listener|" >"$scratch/stop.sh"
sh "$scratch/stop.sh" >/dev/null 2>&1 &
stopping=$!
# Longer than Podman's default stop timeout of 10 seconds. A container that is
# stopping takes no `podman exec`, so another one releases the run.
sleep 12
podman container exists "$name-listener" || fail 'the stop command ended the listener during a run'
in_project() { podman run --rm -v "$name-project:/project" --entrypoint sh "localhost/$name:engine" -c "$1"; }
in_project 'touch /project/release'
wait "$stopping"
in_project 'test "$(ls /project/.conduit/runs/*/received.json | wc -l)" -eq 2' || fail 'the live run did not finish'
echo 'ok: the stop command waits for a live run'

echo '== with conduit-entry'
cp -r "$example/quadlet/conduit" "$scratch/entry"
sed -i 's/^#\([A-Z][A-Za-z]*=\)/\1/' "$scratch/entry/conduit-listener.container"
units=$scratch/entry-units
generate "$scratch/entry" "$units"
run_unit conduit-listener
wait_for healthy "$name-listener"
podman logs "$name-listener" 2>&1 | grep -q 'process-containment: ok — cgroup v2, one cgroup per invocation' ||
  fail 'no cgroup containment'
echo 'ok: healthy, with cgroup containment'
