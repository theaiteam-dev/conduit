#!/bin/sh
# Check `conduit backup` and the restore procedure in the engine image (issue #232):
#   - root is refused, `conduit` is not, and the live files keep their owner;
#   - the folder of a mount is refused with a path that works;
#   - a full disk and a read-only destination fail, and keep the previous backup;
#   - the session of a run_as login is copied through conduit-entry, and named as
#     left out without its capabilities;
#   - the restore script and the effects query in docs/backup.md, as they are
#     written there, bring back a volume that the listener starts on.
# Run after run-as-container-test.sh builds the image.
#
# Usage: scripts/test-container-backup.sh [image-tag]
set -eu
root=$(cd "$(dirname "$0")/.." && pwd)
image=${1:-conduit-run-as-test}
login=localhost/conduit-backup-test-$$
scratch=$(mktemp -d)
data=$(docker volume create)
vault=$(docker volume create)
container=
cleanup() {
  status=$?
  if [ -n "$container" ]; then
    if [ "$status" -ne 0 ]; then docker logs "$container" >&2 || true; fi
    docker rm -f "$container" >/dev/null || true
  fi
  docker volume rm "$data" "$vault" >/dev/null || true
  docker rmi -f "$login" >/dev/null 2>&1 || true
  rm -rf "$scratch"
}
trap cleanup EXIT
fail() { echo "FAIL: $*" >&2; exit 1; }

# The block of docs/backup.md that follows the marker $1.
block() {
  awk -v marker="<!-- $1: " '
    index($0, marker) { found = 1; next }
    found && /^ *```sh$/ { inside = 1; next }
    inside && /^ *```$/ { exit }
    inside { sub(/^   /, ""); print }' "$root/docs/backup.md"
}
block restore-script >"$scratch/restore.sh"
block effects-query >"$scratch/effects.sh"
grep -q 'before-restore' "$scratch/restore.sh" || fail 'docs/backup.md has no restore script'
grep -q 'ATTACH' "$scratch/effects.sh" || fail 'docs/backup.md has no effects query'

docker build -q -t "$login" - >/dev/null <<DOCKERFILE
FROM $image
USER root
RUN useradd --system --create-home --shell /bin/false conduit-agent && usermod -aG conduit-agent conduit \
  && mkdir /backup && chown conduit:conduit /backup
USER conduit
DOCKERFILE

docker run --rm -i -v "$data:/data" --entrypoint /bin/sh "$login" <<'SETUP'
set -eu
mkdir /data/project
cat >/data/flow.yaml <<'FLOW'
flow: probe
flow_version: 1
project_root: project
terminal_lanes: [done, scrap, hold]
stations:
  - id: publish
    next: done
    effectful: true
    worker: { kind: deterministic, role: publish, command: /bin/sh, args: ["publish.sh"] }
    wip: 1
    inputs: [input.txt]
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
echo 'echo published >>/data/ledger' >/data/project/publish.sh
SETUP

start_listener() {
  container=$(docker run -d --privileged --cgroupns=private --user root --entrypoint conduit-entry \
    -v "$data:/data" -v "$vault:/backup" --tmpfs /small:size=1200k,mode=1777 --tmpfs '/with space' -v "$vault:/readonly:ro" \
    -e CONDUIT_API_KEY=fake -e CONDUIT_BASE_URL=http://127.0.0.1:9 -e SECRET=test \
    "$login" listen --flows probe=/data/flow.yaml --port 8119 --global-alert-channel test)
  count=0
  until docker logs "$container" 2>&1 | grep -q 'serving ingress'; do
    count=$((count + 1))
    if [ "$count" -ge 150 ]; then fail 'the listener did not start'; fi
    sleep 0.2
  done
}
conduit() { docker exec --user conduit "$container" bun --no-env-file --config=/dev/null src/cli/main.ts "$@"; }
# conduit with the capabilities of the engine, as docs/backup.md says for run_as.
entry() { docker exec --user root "$container" conduit-entry "$@"; }
# expect <exit code> <text in the output> <command>...
expect() {
  want=$1 text=$2; shift 2
  got=0
  "$@" >"$scratch/out" 2>&1 || got=$?
  if [ "$got" != "$want" ] || ! grep -qF -- "$text" "$scratch/out"; then
    cat "$scratch/out" >&2
    fail "exit code $got, expected $want with '$text', for: $*"
  fi
}
# shellcheck disable=SC2016 # expanded in the container
owners() { docker exec --user root "$container" sh -c 'stat -c "%n %U:%G %a" /data/conduit.* && find /data/harness-sessions -printf "%P %u %m\n" | sort'; }

start_listener
conduit run /data/flow.yaml --input-inline data --run-id before >/dev/null 2>&1
# What a keyed session of the login looks like (docs/harness-containment.md): the engine makes the
# folders, and the login the files.
id=0f6c2d1e-1111-4222-8333-944455556666
docker exec -i --user root "$container" sh -s "$id" <<'SESSION'
set -eu
hash=$(bun -e 'console.log(new Bun.CryptoHasher("sha256").update(JSON.stringify(["probe", "wake", "[\"7\"]"])).digest("hex").slice(0, 32))')
uid=$(id -u conduit-agent)
umask 077
key=/data/harness-sessions/$hash
slug=$key/run-as/$uid/session/projects/-data
mkdir -p "$slug"
echo '{"text":"remember zebra"}' >"$slug/$1.jsonl"
echo '{}' >"$key/key.json"
echo '{}' >"$key/run-as-baseline.json"
chown -R conduit:conduit /data/harness-sessions
chown conduit:conduit-agent "$key/run-as"
chmod 710 "$key/run-as"
chown -R conduit-agent:conduit-agent "$key/run-as/$uid"
SESSION
docker exec --user conduit "$container" bun -e '
  const { Database } = require("bun:sqlite");
  new Database("/data/conduit.sqlite").query("INSERT INTO harness_sessions (flow, station, session_key, session_id) VALUES (?, ?, ?, ?)")
    .run("probe", "wake", "[\"7\"]", process.argv[1]);' "$id"
owners >"$scratch/owners"

expect 1 'run the backup as the user that runs the engine' docker exec --user root "$container" bun --no-env-file --config=/dev/null src/cli/main.ts backup /backup/conduit
expect 1 "name a folder inside it, such as '/backup/conduit'" conduit backup /backup
# The mount table writes the space as \040.
expect 1 "name a folder inside it, such as '/with space/conduit'" conduit backup '/with space'
expect 1 'EROFS' conduit backup /readonly/conduit
echo 'ok: root, a mount point and a read-only destination are refused'

expect 3 "INCOMPLETE" conduit backup /backup/conduit
grep -q 'CAP_SETUID' "$scratch/out" || { cat "$scratch/out" >&2; fail 'the session that was left out has no reason'; }
expect 3 'INCOMPLETE' conduit backup verify /backup/conduit
expect 0 'keyed sessions: 1' entry backup /backup/conduit
expect 0 'is intact' conduit backup verify /backup/conduit
test "$(docker exec --user root "$container" sh -c 'find /backup/conduit ! -user conduit | wc -l; find /backup/conduit -perm /077 | wc -l' | tr '\n' ' ')" = '0 0 ' ||
  fail 'the backup is not private to conduit'
owners >"$scratch/owners-after"
diff "$scratch/owners" "$scratch/owners-after" || fail 'the live files changed their owner or mode'
echo 'ok: a backup beside a running listener, with the session of a run_as login; the live files keep their owner'

expect 0 'backup written' entry backup /small/conduit
docker exec --user conduit "$container" sha256sum /small/conduit/manifest.json >"$scratch/small"
docker exec --user conduit "$container" bun -e '
  const { Database } = require("bun:sqlite");
  const db = new Database("/data/conduit.journal.sqlite");
  db.exec("CREATE TABLE filler (data BLOB)");
  db.query("INSERT INTO filler VALUES (randomblob(3000000))").run();'
expect 1 'error: ' entry backup /small/conduit
grep -Eqi 'full|ENOSPC|no space' "$scratch/out" || { cat "$scratch/out" >&2; fail 'the error does not name the full disk'; }
docker exec --user conduit "$container" sha256sum /small/conduit/manifest.json | diff "$scratch/small" - || fail 'the previous backup changed'
expect 0 'is intact' conduit backup verify /small/conduit
test "$(docker exec "$container" ls -A /small)" = conduit || fail 'a failed backup left files'
docker exec --user conduit "$container" bun -e '
  const { Database } = require("bun:sqlite");
  new Database("/data/conduit.journal.sqlite").exec("DROP TABLE filler");'
echo 'ok: a full disk fails, and keeps the previous backup'

# After the backup one more run has its effect. Then the restore.
conduit run /data/flow.yaml --input-inline data --run-id after >/dev/null 2>&1
docker stop -t 30 "$container" >/dev/null
docker rm "$container" >/dev/null
container=
docker run --rm -i --user root -v "$data:/data" -v "$vault:/backup:ro" --entrypoint sh "$login" <"$scratch/restore.sh"
# effects <what>: the query finds the run after the backup, and not the one before it.
effects() {
  docker run --rm -i -v "$data:/data" --entrypoint sh "$login" <"$scratch/effects.sh" >"$scratch/effects"
  grep -q ' after ' "$scratch/effects" || { cat "$scratch/effects" >&2; fail "$1: the effects query misses the run after the backup"; }
  if grep -q ' before ' "$scratch/effects"; then cat "$scratch/effects" >&2; fail "$1: the effects query lists an effect that the backup knows"; fi
}
sql() {
  docker run --rm -v "$data:/data" --entrypoint bun "$login" -e '
    const { Database } = require("bun:sqlite");
    new Database(process.argv[1]).exec(process.argv[2]);' "$1" "$2"
}
effects 'after the restore'
# Before schema 21 a station's rows were all stored under the default run (issue #9): in the
# backup alone when the engine was upgraded after it, and otherwise in both databases.
sql /data/conduit.sqlite 'UPDATE outbox SET run_id = "default"'
effects 'a backup from before schema 21'
sql /data/before-restore/conduit.sqlite 'UPDATE outbox SET run_id = "default"'
effects 'databases from before schema 21'
sql /data/conduit.sqlite 'UPDATE outbox SET run_id = "before"'

start_listener
expect 0 'run before: terminal (outcome=complete)' conduit run status --run before
expect 1 'after' conduit run status --run after
owners | grep -v -- '-wal\|-shm' >"$scratch/owners-restored"
# The restored files are private: 0600 and 0700, except run-as/, which its login's group may enter.
if grep -vE ' (600|700)$|run-as conduit 710$' "$scratch/owners-restored" >&2; then fail 'a restored file has an open mode'; fi
# The engine made its live databases 0644, so the comparison of owners leaves the modes of files out.
grep -v -- '-wal\|-shm' "$scratch/owners" | sed 's/ 644$//' >"$scratch/want"
sed 's/ 600$//; s/ 644$//' "$scratch/owners-restored" >"$scratch/got"
sed -i 's/ 600$//' "$scratch/want"
# The engine gives run-as/ its mode again before the next call of the key.
sed -i 's/run-as conduit 7.0$/run-as conduit/' "$scratch/want" "$scratch/got"
diff "$scratch/want" "$scratch/got" || fail 'the restored files have other owners'
# The login can use its folder again.
expect 0 'keyed sessions: 1' entry backup /backup/conduit
test "$(docker exec "$container" grep -c published /data/ledger)" = 2 || fail 'a restore repeated an effect'
echo 'ok: the restore script and the effects query of docs/backup.md, and the listener starts on the result'
