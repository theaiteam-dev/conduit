#!/bin/sh
# Run the run_as tests (issue #181) in the engine image, as the recommended
# deployment would run the kernel: started as root, a second login created,
# a cgroup subtree delegated to `conduit`, then `setpriv` to `conduit` with
# CAP_SETUID and CAP_SETGID as its only capabilities (permitted, inheritable,
# ambient and bounding), and `conduit` a member of the second login's group.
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
# --init puts an init process at PID 1 so orphaned test descendants are
# reaped, as on a host. --entrypoint replaces the image's own init (tini), so
# without --init bun is PID 1 and the containment suite's reap checks see
# zombies.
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
docker run --rm --init --privileged --cgroupns=private --user root --entrypoint /bin/sh \
  -e CONDUIT_RUN_AS_TEST_USER=conduit-agent \
  -e CONDUIT_RUN_AS_OTHER_USER=conduit-other \
  -e CONDUIT_REQUIRE_RUN_AS=1 \
  -e CONDUIT_REQUIRE_CGROUP_CONTAINMENT=1 \
  "$image" -c '
    set -eu
    useradd --system --create-home --shell /bin/false conduit-agent
    useradd --system --create-home --shell /bin/false conduit-other
    usermod -aG conduit-agent,conduit-other conduit
    mkdir -p /sys/fs/cgroup/conduit
    chown -R conduit:conduit /sys/fs/cgroup/conduit
    echo $$ > /sys/fs/cgroup/conduit/cgroup.procs
    # bun writes its transpiler cache under HOME; conduit has none in the image.
    mkdir -p /tmp/conduit-home && chown conduit:conduit /tmp/conduit-home
    exec setpriv --reuid=conduit --regid=conduit --init-groups \
      --inh-caps=-all,+setuid,+setgid --ambient-caps=-all,+setuid,+setgid \
      --bounding-set=-all,+setuid,+setgid \
      env HOME=/tmp/conduit-home bun scripts/test-parallel.ts "$@"
  ' sh $tests
