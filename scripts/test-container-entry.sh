#!/bin/sh
# Check `conduit-entry`, the image's start script for run_as (issue #233):
#   - as root: no root process remains, the engine holds CAP_SETUID and
#     CAP_SETGID and nothing else, it has its own cgroup, and run_as passes doctor;
#   - as root without a writable cgroup: it says so, and the engine starts;
#   - as root without the power to switch users: the engine does not start;
#   - as any other user: it only starts the engine;
#   - as PID 1 it starts the engine under tini, otherwise directly;
#   - signals and exit codes pass through;
#   - a hostile environment or argument runs nothing as root.
# Run after run-as-container-test.sh builds the image. With `podman` as the
# second argument the same checks run under rootless Podman, on a copy of the
# image moved from Docker.
#
# Usage: scripts/test-container-entry.sh [image-tag] [docker|podman]
set -eu
image=${1:-conduit-run-as-test}
runtime=${2:-docker}
suffix=entry-test-$$
login=localhost/conduit-$suffix:login
probe=localhost/conduit-$suffix:probe
case $runtime in
  docker) writable='--privileged --cgroupns=private' ;;
  # --systemd=always makes `podman stop` send SIGRTMIN+3, which ends the engine at once.
  podman) writable='--systemd=always --stop-signal=SIGTERM' ;;
  *) echo "unknown runtime: $runtime" >&2; exit 2 ;;
esac
container=
volume=
scratch=$(mktemp -d)
cleanup() {
  status=$?
  if [ -n "$container" ]; then
    if [ "$status" -ne 0 ]; then "$runtime" logs "$container" >&2 || true; fi
    "$runtime" rm -f "$container" >/dev/null || true
  fi
  if [ -n "$volume" ]; then "$runtime" volume rm "$volume" >/dev/null || true; fi
  docker rmi -f "$login" "$probe" >/dev/null 2>&1 || true
  if [ "$runtime" = podman ]; then podman rmi -f "$login" "$probe" >/dev/null 2>&1 || true; fi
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

# The image an operator would build for run_as: the engine plus one login.
docker build -q -t "$login" - >/dev/null <<DOCKERFILE
FROM $image
USER root
RUN useradd --system --create-home --shell /bin/false conduit-agent && usermod -aG conduit-agent conduit
USER conduit
DOCKERFILE

# The same script with an engine that reports what it was started with, and a
# directory of programs that record who ran them.
cat >"$scratch/main.ts" <<'MAIN'
import { readFileSync } from "node:fs";
const status = (pid: string) => Object.fromEntries(
  readFileSync(`/proc/${pid}/status`, "utf8").split("\n").map((line) => line.split(/:\s+/)));
const { Uid, Gid, CapInh, CapPrm, CapEff, CapBnd, CapAmb, NoNewPrivs } = status("self");
console.log(JSON.stringify({
  args: process.argv.slice(2), home: process.env.HOME, path: process.env.PATH,
  Uid, Gid, CapInh, CapPrm, CapEff, CapBnd, CapAmb, NoNewPrivs,
  parent: process.ppid === 0 ? null : status(String(process.ppid)).Name,
  cgroup: readFileSync("/proc/self/cgroup", "utf8").trim(),
}));
MAIN
cat >"$scratch/become-root.ts" <<'MAIN'
import { dlopen, FFIType } from "bun:ffi";
import { readFileSync } from "node:fs";
const libc = dlopen("libc.so.6", { setresuid: { args: [FFIType.u32, FFIType.u32, FFIType.u32], returns: FFIType.i32 } });
if (libc.symbols.setresuid(0, 0, 0) !== 0 || process.getuid?.() !== 0) throw Error("did not become uid 0");
const caps = (status: string) => ["CapPrm", "CapEff", "CapBnd"].map((name) => new RegExp(`${name}:\\s+(\\S+)`).exec(status)![1]).join(" ");
console.log("uid 0 before exec:", caps(readFileSync("/proc/thread-self/status", "utf8")));
console.log("uid 0 after exec:", caps(Bun.spawnSync(["/bin/cat", "/proc/self/status"]).stdout.toString()));
MAIN
chmod 755 "$scratch"; chmod 644 "$scratch/become-root.ts"
cat >"$scratch/trap" <<'TRAP'
#!/bin/sh
echo "TRAP $0 as $(/usr/bin/id -u)" >&2
TRAP
cat >"$scratch/Dockerfile" <<DOCKERFILE
FROM $image
USER root
COPY main.ts /app/src/cli/main.ts
COPY trap /evil/trap
RUN chmod 755 /evil/trap && for name in sh id mkdir chown rmdir setpriv tini bun env cat echo read test conduit; do ln -s trap /evil/\$name; done
USER conduit
DOCKERFILE
docker build -q -t "$probe" "$scratch" >/dev/null

if [ "$runtime" = podman ]; then
  docker save -o "$scratch/images.tar" "$login" "$probe"
  podman load -q -i "$scratch/images.tar" >/dev/null
  rm "$scratch/images.tar"
fi
volume=$("$runtime" volume create)

"$runtime" run --rm -i -v "$volume:/data" --entrypoint /bin/sh "$login" <<'SETUP'
set -eu
cd /data
for name in pass fail slow; do
  cat >"$name.yaml" <<FLOW
flow: $name
flow_version: 1
project_root: .
terminal_lanes: [done, scrap, hold]
stations:
  - id: work
    next: done
    worker: { kind: deterministic, role: work, command: /bin/sh, args: ["$name.sh"] }
    wip: 1
    inputs: [$name.txt]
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
done
echo 'exit 0' >pass.sh
echo 'exit 7' >fail.sh
echo 'touch slow-started; sleep 120' >slow.sh
SETUP

engine_env='-e CONDUIT_PROJECT_ROOT=/data -e CONDUIT_API_KEY=fake -e CONDUIT_BASE_URL=http://127.0.0.1:9 -e SECRET=test'

# start <runtime options> -- <conduit arguments>
start() {
  options=
  while [ "$1" != -- ]; do options="$options $1"; shift; done
  shift
  # shellcheck disable=SC2086 # options are single words.
  container=$("$runtime" run -d $options -v "$volume:/data" $engine_env --entrypoint conduit-entry "$login" "$@")
}
drop() { "$runtime" rm -f "$container" >/dev/null; container=; }
logs() { "$runtime" logs "$container" 2>&1; }
logged() { logs | grep -q -- "$1"; }
exit_code() { "$runtime" inspect --format '{{.State.ExitCode}}' "$container"; }
as_conduit() { "$runtime" exec --user conduit "$container" "$@"; }
expect_exit() {
  want=$1; shift
  start "$@"
  got=$("$runtime" wait "$container")
  test "$got" = "$want" || fail "exit code $got, expected $want, for: $*"
}

# report <runtime options> -- <arguments>: what the engine was started with.
# The exit code is the container's. stderr goes to $scratch/err.
report() {
  options=
  while [ "$1" != -- ]; do options="$options $1"; shift; done
  shift
  # shellcheck disable=SC2086 # options are single words.
  "$runtime" run --rm $options --entrypoint /usr/local/bin/conduit-entry "$probe" "$@" 2>"$scratch/err" >"$scratch/out"
}
has() { grep -qF -- "$1" "$scratch/out" || { cat "$scratch/out" "$scratch/err" >&2; fail "expected $1"; }; }
quiet() { if [ -s "$scratch/err" ]; then cat "$scratch/err" >&2; fail "unexpected output"; fi; }
zero=0000000000000000
two=00000000000000c0
conduit_ids=$("$runtime" run --rm --entrypoint /usr/bin/id "$probe" -u)
all_uids="$conduit_ids\\t$conduit_ids\\t$conduit_ids\\t$conduit_ids"

echo "== $runtime: started as root, with a writable cgroup"
report $writable --user root -- doctor
quiet
has "\"Uid\":\"$all_uids\""
for set in CapInh CapPrm CapEff CapBnd CapAmb; do has "\"$set\":\"$two\""; done
has '"NoNewPrivs":"1"'
has '"home":"/home/conduit"'
has '"parent":"tini"'
has '"cgroup":"0::/conduit-entry-1"'
# CAP_SETUID lets the engine become uid 0. That must not bring other capabilities back.
"$runtime" run --rm $writable --user root --entrypoint /usr/local/bin/conduit-entry \
  -v "$scratch/become-root.ts:/app/src/cli/main.ts:ro" "$probe" >"$scratch/out"
has "uid 0 before exec: $two $two $two"
has "uid 0 after exec: $two"
echo "ok: conduit, two capabilities in every set, no_new_privs, its own cgroup, under tini"

start $writable --user root --read-only --tmpfs=/tmp -- listen --flows pass=/data/pass.yaml --port 8119 --global-alert-channel test
wait_for logged 'serving ingress'
# Read as conduit, so the reader is not itself a root process.
as_conduit sh -c 'for s in /proc/[0-9]*/status; do
  { read -r _ name; while read -r key value _; do [ "$key" = Uid: ] && echo "$name $value"; done; } <"$s" 2>/dev/null
done' >"$scratch/processes" || true
grep -q '^tini ' "$scratch/processes" || fail 'tini is not running'
grep -q '^bun ' "$scratch/processes" || fail 'the engine is not running'
if grep ' 0$' "$scratch/processes"; then fail 'a root process remains'; fi
as_conduit grep -q '^tini$' /proc/1/comm || fail 'PID 1 is not tini'
test "$(as_conduit sh -c '(echo $$ >/sys/fs/cgroup/cgroup.procs) 2>/dev/null && echo moved || echo refused')" = refused ||
  fail 'conduit can leave its cgroup'
"$runtime" stop -t 30 "$container" >/dev/null
test "$(exit_code)" = 0 || fail "stop: listener exit code $(exit_code), expected 0"
drop
echo "ok: no root process, with a read-only root filesystem; stop ends a listener with exit code 0"

expect_exit 0 $writable --user root -e CONDUIT_HARNESS_USER=conduit-agent -- doctor
logged 'process-containment: ok .*cgroup v2, one cgroup per invocation' || fail 'no cgroup containment'
logged 'run-as: ok' || fail 'run_as is not available'
drop
expect_exit 0 $writable --user root -- run /data/pass.yaml --input-inline data --run-id pass
drop
expect_exit 1 $writable --user root -- run /data/fail.yaml --input-inline data --run-id fail
drop
start $writable --user root -- run /data/slow.yaml --input-inline data --run-id slow
wait_for as_conduit test -e /data/slow-started
"$runtime" stop -t 30 "$container" >/dev/null
test "$(exit_code)" = 143 || fail "stop: run exit code $(exit_code), expected 143 (SIGTERM)"
drop
echo "ok: doctor passes run-as; exit codes of run; stop ends a run with exit code 143"

echo "== $runtime: started as root, no writable cgroup"
report --user root -- doctor
grep -q 'could not create a cgroup for the engine; starting without one' "$scratch/err" || fail 'no message'
has "\"Uid\":\"$all_uids\""
for set in CapInh CapPrm CapEff CapBnd CapAmb; do has "\"$set\":\"$two\""; done
expect_exit 0 --user root -- run /data/pass.yaml --input-inline data --run-id no-cgroup
drop
expect_exit 1 --user root -e CONDUIT_HARNESS_USER=conduit-agent -- doctor
logged 'run-as: FAIL' || fail 'doctor does not report run_as'
drop
echo "ok: says so, runs as conduit, doctor reports run-as"

echo "== $runtime: started as root, without the power to switch users"
if report --user root --cap-drop=ALL -- doctor; then fail 'the engine started'; fi
if [ -s "$scratch/out" ]; then fail 'the engine ran'; fi
grep -q '^setpriv: ' "$scratch/err" || { cat "$scratch/err" >&2; fail 'setpriv did not refuse'; }
echo "ok: the engine does not start"

echo "== $runtime: started as another user"
for user in conduit 4242:4242; do
  report $writable --user "$user" -- doctor
  quiet
  has '"parent":"tini"'
  has "\"CapPrm\":\"$zero\""
  has "\"CapAmb\":\"$zero\""
  has '"cgroup":"0::/"'
done
has '"Uid":"4242\t4242\t4242\t4242"'
echo "ok: the engine alone, under tini"

echo "== $runtime: not PID 1"
report --init --user conduit -- doctor
quiet
if grep -q '"parent":"tini"' "$scratch/out"; then fail 'a second init was started'; fi
report --init --user root -- doctor
if grep -q '"parent":"tini"' "$scratch/out"; then fail 'a second init was started'; fi
has "\"Uid\":\"$all_uids\""
# Podman refuses --init with --systemd=always.
if [ "$runtime" = docker ]; then
  report --init $writable --user root -- doctor
  quiet
  has "\"Uid\":\"$all_uids\""
  has '"cgroup":"0::/conduit-entry-'
fi
echo "ok: the engine is started directly"

if [ "$runtime" = docker ]; then
  echo "== docker: the host's cgroup namespace"
  report --privileged --cgroupns=host --memory=512m --user root -- doctor
  quiet
  grep -Eq '"cgroup":"0::/.*[0-9a-f]{64}.*/conduit-entry-1"' "$scratch/out" || { cat "$scratch/out"; fail "the engine left the container's cgroup"; }
  echo "ok: the engine stays inside the container's cgroup"
fi

echo "== $runtime: hostile environment and arguments"
report $writable --user root -e PATH=/evil -e HOME=/root -e ENV=/evil/trap -e BASH_ENV=/evil/trap -e IFS=/ \
  -e CDPATH=/evil -e PS4=/evil/trap -e uid=0 -e gid=0 -e home=/evil -e own=/../../evil -e cgroup=/evil -e parent=/evil -e name=root \
  -- --reuid=0 -- 'two words' '$(/evil/trap)' '`/evil/trap`' '*' '; /evil/trap' ''
quiet
has '"args":["--reuid=0","--","two words","$(/evil/trap)","`/evil/trap`","*","; /evil/trap",""]'
has "\"Uid\":\"$all_uids\""
has "\"CapBnd\":\"$two\""
has '"home":"/home/conduit"'
has '"path":"/evil"'
has '"cgroup":"0::/conduit-entry-1"'
report --user root -e HOME=/data/home -- doctor
has '"home":"/data/home"'
echo "ok: no other program ran, and the arguments reach the engine unchanged"
