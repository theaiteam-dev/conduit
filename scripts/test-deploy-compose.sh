#!/bin/sh
# Start examples/deploy/compose.yaml as its README says (issue #233), and check that:
#   - it refuses to start while .env.example is not filled in;
#   - both services become healthy, with nothing writable but the volumes and /tmp;
#   - one signed webhook starts a run that finishes, and an unsigned one does not;
#   - the listener reaches the allowed domain through the proxy and no other, and
#     a program that ignores the proxy setting reaches neither;
#   - the webhook port is not a way through the proxy;
#   - `docker compose stop` ends the listener cleanly;
#   - with compose.conduit-entry.yaml it has cgroup containment and no root process.
# The domains are served by a container here, so no live site is needed.
# Run after run-as-container-test.sh builds the image.
#
# Usage: scripts/test-deploy-compose.sh [image-tag]
set -eu
root=$(cd "$(dirname "$0")/.." && pwd)
image=${1:-conduit-run-as-test}
project=conduit-deploy-test-$$
origin=$project-origin
example=$root/examples/deploy
scratch=$(mktemp -d)
# A shell variable would win over the file under test.
unset CONDUIT_IMAGE EXAMPLE_WEBHOOK_SECRET CONDUIT_API_KEY CONDUIT_BASE_URL WEBHOOK_PORT
overlay=
# The proxy refuses private addresses, so the test's domains need others:
# 203.0.113.0/24 is reserved for documentation.
cat >"$scratch/network.yaml" <<'NETWORK'
networks:
  outside:
    ipam: { config: [{ subnet: 203.0.113.0/24 }] }
NETWORK
compose() {
  docker compose -p "$project" --env-file "$scratch/env" -f "$example/compose.yaml" -f "$scratch/network.yaml" ${overlay:+-f "$overlay"} "$@"
}
cleanup() {
  status=$?
  if [ "$status" -ne 0 ]; then compose logs >&2 || true; fi
  docker rm -f "$origin" >/dev/null 2>&1 || true
  compose down -v --rmi local >/dev/null 2>&1 || true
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

echo '== an example that is not filled in'
sed -e "s|^CONDUIT_IMAGE=\$|&$image|" -e 's/^EXAMPLE_WEBHOOK_SECRET=$/&test-secret/' \
  -e 's/^CONDUIT_API_KEY=$/&test-key/' "$example/.env.example" >"$scratch/filled"
for key in CONDUIT_IMAGE EXAMPLE_WEBHOOK_SECRET CONDUIT_API_KEY; do
  grep -q "^$key=\$" "$example/.env.example" || fail "$key is not empty in .env.example"
  sed "s|^$key=.*|$key=|" "$scratch/filled" >"$scratch/env"
  if compose config >/dev/null 2>"$scratch/error"; then fail "it accepted an empty $key"; fi
  grep -q "$key" "$scratch/error" || fail "the error does not name $key: $(cat "$scratch/error")"
done
cp "$scratch/filled" "$scratch/env"
# Any free port, so that the test does not need 8080.
echo WEBHOOK_PORT=0 >>"$scratch/env"
echo 'ok: each empty value is refused by name'

deliver() { # deliver <event> <secret>: print the status and the answer
  body="{\"id\":\"$1\"}"
  signature=$(printf %s "$body" | openssl dgst -sha256 -hmac "$2" | sed 's/.*= *//')
  curl -sS -w '\n%{http_code}\n' -H 'content-type: application/json' -H "x-delivery: $1" \
    -H "X-Hub-Signature-256: sha256=$signature" --data-binary "$body" "http://$webhook/example"
}
complete() { # complete <run id>
  compose exec -T -u conduit listener bun --no-env-file --config=/dev/null src/cli/main.ts run status --run "$1" --json |
    grep -q '"outcome":"complete"'
}
event_finishes() { # event_finishes <event>
  answer=$(deliver "$1" test-secret)
  run=$(printf %s "$answer" | sed -n 's/.*"run_id":"\([^"]*\)".*/\1/p')
  case $answer in *202) ;; *) fail "the signed event was answered: $answer" ;; esac
  test -n "$run" || fail "no run id in: $answer"
  wait_for complete "$run"
  compose exec -T listener cat "/project/.conduit/runs/$run/received.json" | grep -qF "\"id\":\"$1\"" ||
    fail 'the run did not keep the event'
}
start() {
  compose up -d --build --wait --wait-timeout 120
  webhook=$(compose port proxy 8080)
  case $webhook in 127.0.0.1:*) ;; *) fail "the webhook port is published on $webhook" ;; esac
}

echo '== start, and run one signed event'
start
event_finishes first
case $(deliver second wrong-secret) in *401) ;; *) fail 'a wrong signature was not refused' ;; esac
for path in /app/x /flows/x /x; do
  if compose exec -T listener sh -c ": >$path" 2>/dev/null; then fail "$path is writable"; fi
done
echo 'ok: healthy, read-only, and the event ran to the end'

echo '== egress'
openssl req -x509 -newkey rsa:2048 -nodes -days 2 -subj /CN=conduit-deploy-test \
  -addext 'subjectAltName=DNS:api.example.com,DNS:other.example.com' \
  -keyout "$scratch/key.pem" -out "$scratch/cert.pem" 2>/dev/null
chmod 755 "$scratch"; chmod 644 "$scratch/key.pem"
docker run -d --name "$origin" --network "${project}_outside" \
  --network-alias api.example.com --network-alias other.example.com \
  -v "$scratch:/tls:ro" --user root --entrypoint bun "$image" -e '
    Bun.serve({ port: 443, fetch: () => new Response("origin"),
      tls: { key: Bun.file("/tls/key.pem"), cert: Bun.file("/tls/cert.pem") } });
  ' >/dev/null
address=$(docker inspect -f '{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}' "$origin")
reach() { # reach <in container command...> -- : see the two callers
  "$@" bun -e '
    const [kind, target, ca] = process.argv.slice(1);
    try {
      if (kind === "tcp") {
        await Bun.connect({ hostname: target, port: 443, socket: { data() {} } });
        console.log("connected");
      } else {
        const r = await fetch(`https://${target}/`, { tls: { ca }, signal: AbortSignal.timeout(10_000) });
        console.log(r.status, r.ok ? await r.text() : "");
      }
    } catch (error) { console.log("failed", error.code ?? error.name); }
    process.exit(0);
  ' "$kind" "$target" "$(cat "$scratch/cert.pem")"
}
from_listener() { kind=$1 target=$2 reach timeout 20 docker exec "$(compose ps -q listener)"; }
from_outside() { kind=$1 target=$2 reach timeout 20 docker run --rm --network "${project}_outside" --entrypoint '' "$image"; }
expect() { # expect <what> <pattern> <got>
  # shellcheck disable=SC2254 # $2 is a pattern
  case $3 in $2) echo "ok: $1: $3" ;; *) fail "$1: got '$3', expected '$2'" ;; esac
}
served() { test "$(from_outside https other.example.com)" = '200 origin'; }
wait_for served
expect 'control: the other domain, from a container with a route' '200 origin' "$(from_outside https other.example.com)"
expect 'control: its address, from a container with a route' connected "$(from_outside tcp "$address")"
expect 'the allowed domain, through the proxy' '200 origin' "$(from_listener https api.example.com)"
expect 'the other domain, through the proxy' '403*' "$(from_listener https other.example.com)"
expect 'the address, ignoring the proxy' 'failed*' "$(from_listener tcp "$address")"
expect 'the allowed domain, ignoring the proxy' 'failed*' "$(from_listener tcp api.example.com)"
refusal_logged() { compose logs proxy | grep -q 'TCP_DENIED/403 .* CONNECT other.example.com:443'; }
wait_for refusal_logged
# The listener answers 404 to every GET. The origin would answer 200.
expect 'a request for another host on the webhook port' 404 \
  "$(curl -sS -o /dev/null -w '%{http_code}' -x "http://$webhook" http://api.example.com:443/)"
expect 'a tunnel through the webhook port' 000 \
  "$(curl -sSk -o /dev/null -w '%{http_code}' -x "http://$webhook" https://api.example.com/ 2>/dev/null || true)"

echo '== stop'
listener=$(compose ps -q listener)
compose stop >/dev/null 2>&1
expect 'the listener exit code' 0 "$(docker inspect -f '{{.State.ExitCode}}' "$listener")"

echo '== with conduit-entry'
overlay=$example/compose.conduit-entry.yaml
start
event_finishes third
compose logs listener | grep -q 'process-containment: ok — cgroup v2, one cgroup per invocation' ||
  fail 'no cgroup containment'
# A health check may be starting: it is root until its setpriv has run.
processes=$(docker top "$(compose ps -q listener)" -eo pid,uid,args | sed 1d)
if printf '%s\n' "$processes" | grep -v setpriv | awk '$2 == 0 { found = 1 } END { exit !found }'; then
  fail "a root process is left: $processes"
fi
echo 'ok: cgroup containment, no root process, and the event ran to the end'
