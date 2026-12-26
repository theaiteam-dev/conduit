#!/bin/sh
# Run the run_as tests (issue #181) in the engine image, as the recommended
# deployment would run the kernel: started as root, a second login created,
# `conduit` a member of its group, then the image's own `conduit-entry` (issue
# #233), which delegates a cgroup to `conduit` and becomes `conduit` with
# CAP_SETUID and CAP_SETGID as its only capabilities.
#
# conduit-entry starts nothing but the engine's src/cli/main.ts. The tests need
# the real one, so they run from a copy of /app, and the file in /app is
# replaced, in this container only, by one that starts them.
#
# The same grant lets a deterministic station keep the capabilities with
# worker.switch_caps: keep (issue #191); its container test also starts the
# real CLI with and without them.
#
# A second login, conduit-other, is the login a keyed session's station is
# switched to mid-test and the third user that must not read the first
# login's session (issue #182); `conduit` is in its group too.
#
# The tests run with CONDUIT_REQUIRE_RUN_AS=1 and
# CONDUIT_REQUIRE_CGROUP_CONTAINMENT=1, so a missing prerequisite fails them
# rather than skipping them.
#
# --privileged is only how this test gets a writable cgroup v2 mount under
# Docker (which mounts /sys/fs/cgroup read-only otherwise); the processes
# under test hold only the two capabilities above. A deployment gets the same
# writable cgroup from rootless Podman with --systemd=always
# (docs/harness-containment.md).
#
# conduit-entry is PID 1 here, so it starts the tests under tini, which reaps
# orphaned test descendants. The containment suite's reap checks rely on that.
#
# Usage: scripts/run-as-container-test.sh [image-tag]
set -eu
root=$(cd "$(dirname "$0")/.." && pwd)
image=${1:-conduit-run-as-test}

docker build -t "$image" "$root"

# The adapters' test files register the run_as conformance case (one per
# adapter); run-as.container.test.ts holds the rest.
tests='src/worker/run-as.container.test.ts
src/controller/executor-harness-run-as.container.test.ts
src/controller/executor-harness-session-run-as.container.test.ts
src/controller/executor-deterministic-switch-caps.container.test.ts
src/worker/run-as-session-helper.test.ts
src/worker/harness-session-store.test.ts
src/worker/harness-adapter-agent-sdk-session-run-as.test.ts
src/worker/harness-adapter-claude.test.ts
src/worker/harness-adapter-codex.test.ts
src/worker/harness-adapter-agent-sdk.test.ts
src/worker/harness-adapter-codex-app-server.test.ts
src/worker/harness-adapter-opencode.test.ts'

# shellcheck disable=SC2086 # $tests is a whitespace-separated list of paths without spaces.
docker run --rm --privileged --cgroupns=private --user root --entrypoint /bin/sh \
  -e CONDUIT_RUN_AS_TEST_USER=conduit-agent \
  -e CONDUIT_RUN_AS_OTHER_USER=conduit-other \
  -e CONDUIT_REQUIRE_RUN_AS=1 \
  -e CONDUIT_REQUIRE_CGROUP_CONTAINMENT=1 \
  -e HOME=/tmp/conduit-home \
  "$image" -c '
    set -eu
    useradd --system --create-home --shell /bin/false conduit-agent
    useradd --system --create-home --shell /bin/false conduit-other
    usermod -aG conduit-agent,conduit-other conduit
    # bun writes its transpiler cache under HOME; conduit has none in the image.
    mkdir -p /tmp/conduit-home && chown conduit:conduit /tmp/conduit-home
    mkdir /tests
    for entry in /app/* /app/.[!.]*; do
      [ "$entry" = /app/node_modules ] || cp -a "$entry" /tests/
    done
    ln -s /app/node_modules /tests/node_modules
    # Removing run folders must not enter a mount (issue #222), and only root can make one.
    (cd /tests && HOME=/root CONDUIT_REQUIRE_MOUNT=1 bun test src/run/run-folder.test.ts -t mount)
    cat >/app/src/cli/main.ts <<"MAIN"
const tests = Bun.spawn([process.execPath, "scripts/test-parallel.ts", ...process.argv.slice(2)], {
  cwd: "/tests", stdio: ["inherit", "inherit", "inherit"],
});
process.exit(await tests.exited);
MAIN
    exec conduit-entry "$@"
  ' sh $tests
