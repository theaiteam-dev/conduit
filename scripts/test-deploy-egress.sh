#!/bin/sh
# Check examples/deploy/nftables/conduit-egress.nft with the example proxy (issue #233):
#   - the listener's user reaches the allowed domain through the proxy and no other;
#   - a program of that user that ignores the proxy setting reaches nothing else;
#   - the proxy's user reaches only port 443 and name servers, on public addresses;
#   - the proxy refuses an allowed domain that leads to a private address;
#   - the listener unit's check fails without the rules and passes with them;
#   - other users, and answers to incoming webhooks, are unaffected;
#   - the file does not load while the two users do not exist.
# The rules are loaded in a container's network namespace, which has no network but
# loopback. The addresses and domains exist only there: this host's rules are not
# touched and no live site is needed. The host's kernel must have nftables.
# Run after run-as-container-test.sh builds the image.
#
# Usage: scripts/test-deploy-egress.sh [image-tag]
set -eu
root=$(cd "$(dirname "$0")/.." && pwd)
image=${1:-conduit-run-as-test}
name=conduit-egress-test-$$
example=$root/examples/deploy
scratch=$(mktemp -d)
cleanup() {
  status=$?
  if [ "$status" -ne 0 ]; then docker logs "$name-proxy" >&2 || true; fi
  docker rm -f "$name" "$name-proxy" "$name-servers" "$name-webhooks" >/dev/null 2>&1 || true
  docker rmi "$name:nft" "$name:proxy" >/dev/null 2>&1 || true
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

docker build -q -t "$name:proxy" "$example/proxy" >/dev/null
docker build -q -t "$name:nft" - >/dev/null <<DOCKERFILE
FROM $name:proxy
USER root
RUN apk add --no-cache nftables
DOCKERFILE
listener_uid=$(docker run --rm --entrypoint id "$image" -u)
proxy_uid=$(docker run --rm --entrypoint id "$name:proxy" -u)

# 203.0.113.0/24 is reserved for documentation, so the rules see it as public.
docker run -d --init --name "$name" --network none --cap-add NET_ADMIN \
  --add-host api.example.com:203.0.113.10 --add-host other.example.com:203.0.113.20 \
  -v "$example/nftables:/rules:ro" --entrypoint sh "$name:nft" -c '
    for address in 203.0.113.10 203.0.113.20 10.99.0.1; do ip addr add "$address/32" dev lo; done
    exec sleep 3600
  ' >/dev/null
load() { docker exec "$name" nft -f /rules/conduit-egress.nft; }
if load 2>"$scratch/error"; then fail 'the rules loaded without the users'; fi
grep -q conduit-svc "$scratch/error" || fail "unexpected error: $(cat "$scratch/error")"
echo 'ok: the rules do not load while the users do not exist'
docker exec "$name" sh -c "
  echo 'conduit-svc:x:$listener_uid:$listener_uid::/:/bin/false' >>/etc/passwd
  echo 'conduit-proxy:x:$proxy_uid:$proxy_uid::/:/bin/false' >>/etc/passwd"

openssl req -x509 -newkey rsa:2048 -nodes -days 2 -subj /CN=conduit-egress-test \
  -addext 'subjectAltName=DNS:api.example.com,DNS:other.example.com' \
  -keyout "$scratch/key.pem" -out "$scratch/cert.pem" 2>/dev/null
chmod 755 "$scratch"; chmod 644 "$scratch/key.pem"
# HTTPS on 443, and listeners on the ports the rules treat differently.
docker run -d --name "$name-servers" --network "container:$name" --user root \
  -v "$scratch:/tls:ro" --entrypoint bun "$image" -e '
    Bun.serve({ port: 443, fetch: () => new Response("origin"),
      tls: { key: Bun.file("/tls/key.pem"), cert: Bun.file("/tls/cert.pem") } });
    for (const port of [53, 80, 5432]) Bun.listen({ hostname: "0.0.0.0", port, socket: { data() {} } });
  ' >/dev/null
docker run -d --name "$name-webhooks" --network "container:$name" --entrypoint bun "$image" -e '
    Bun.serve({ port: 8080, fetch: () => new Response("webhook") });
  ' >/dev/null
docker run -d --name "$name-proxy" --network "container:$name" --read-only --cap-drop ALL \
  "$name:proxy" >/dev/null

as() { # as <uid> tcp <address> <port>, or as <uid> url <url>
  uid=$1; shift
  timeout 30 docker run --rm --network "container:$name" --user "$uid" \
    -e HTTPS_PROXY=http://127.0.0.1:3128 --entrypoint bun "$image" -e '
      const [kind, target, port, ca] = process.argv.slice(1);
      try {
        if (kind === "tcp") {
          await Bun.connect({ hostname: target, port: Number(port), socket: { data() {} } });
          console.log("connected");
        } else {
          const r = await fetch(target, { tls: { ca }, signal: AbortSignal.timeout(10_000) });
          console.log(r.status, r.ok ? await r.text() : "");
        }
      } catch (error) { console.log("failed", error.code ?? error.name); }
      process.exit(0);
    ' "$1" "$2" "${3:-}" "$(cat "$scratch/cert.pem")"
}
check() { # check <pattern> <what> <as arguments...>
  pattern=$1 what=$2; shift 2
  got=$(as "$@")
  # shellcheck disable=SC2254 # a pattern
  case $got in $pattern) echo "ok: $what: $got" ;; *) fail "$what: got '$got', expected '$pattern'" ;; esac
}
listening() {
  docker exec "$name" sh -c 'for port in 443 53 80 5432 8080 3128; do nc -z -w 1 127.0.0.1 $port || exit 1; done'
}
wait_for listening

# The unit's command: a line of its own between single quotes, with nothing for systemd to expand.
rules_check=$(sed -n "s|^ExecStartPre=/usr/bin/bash -c '\(.*\)'\$|\1|p" "$example/quadlet/conduit/conduit-listener.container")
test -n "$rules_check" || fail 'the listener unit has no check for the rules'
rules_loaded() {
  docker run --rm --network "container:$name" --user "$listener_uid" --entrypoint /usr/bin/bash "$image" -c "$rules_check"
}

echo '== without the rules'
if rules_loaded; then fail 'the unit would start without the rules'; fi
echo 'ok: the unit does not start without the rules'
check connected 'the listener user ignores the proxy' "$listener_uid" tcp 203.0.113.20 443
check connected 'the listener user connects to a service on this host' "$listener_uid" tcp 127.0.0.1 5432
check connected 'the proxy user connects to a private address' "$proxy_uid" tcp 10.99.0.1 443

echo '== with the rules'
load
load # a second load replaces the first
rules_loaded || fail 'the unit does not start with the rules'
echo 'ok: the unit starts with the rules'
check '200 origin' 'the allowed domain, through the proxy' "$listener_uid" url https://api.example.com/
check '403*' 'the other domain, through the proxy' "$listener_uid" url https://other.example.com/
check 'failed*' 'the allowed domain, ignoring the proxy' "$listener_uid" tcp api.example.com 443
check 'failed*' 'the other domain, ignoring the proxy' "$listener_uid" tcp other.example.com 443
check 'failed*' 'a name server, directly' "$listener_uid" tcp 203.0.113.20 53
check 'failed*' 'a service on this host' "$listener_uid" tcp 127.0.0.1 5432
check 'failed*' 'an id in the listener user range, ignoring the proxy' 100999 tcp 203.0.113.20 443
check connected 'the proxy user, port 443' "$proxy_uid" tcp 203.0.113.20 443
check connected 'the proxy user, a name server' "$proxy_uid" tcp 10.99.0.1 53
check 'failed*' 'the proxy user, another port' "$proxy_uid" tcp 203.0.113.20 80
check 'failed*' 'the proxy user, a private address' "$proxy_uid" tcp 10.99.0.1 443
check connected 'another user' 4000 tcp 203.0.113.20 80
check '200 webhook' 'a webhook to the listener user' 4000 url http://127.0.0.1:8080/

# The containers share the hosts file, which the proxy reads when it starts.
docker exec "$name" sh -c 'sed "s/^203.0.113.10/10.99.0.1/" /etc/hosts >/tmp/hosts && cat /tmp/hosts >/etc/hosts'
docker restart "$name-proxy" >/dev/null
wait_for listening
check '403*' 'an allowed domain with a private address' "$listener_uid" url https://api.example.com/
