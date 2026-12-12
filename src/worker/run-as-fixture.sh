#!/bin/sh
# Stand-in binary for the run_as conformance cases (issue #181,
# ./harness-containment.conformance.ts). It takes the place of `claude`,
# `codex` or `opencode`, ignores its arguments, and runs in the test's project
# root, which the suite lays out as:
#
#   kernel.pid      the pid of the process standing in for the kernel
#   secret.txt      a file the kernel wrote with mode 0600
#   shared.txt      a project file outside the card's owned paths
#   cards/a/        the card's owned path, granted to the run_as user's group
#
# It records what it could do in cards/a/run-as.result, one key=value per
# line, then starts a descendant in a new session that ignores SIGTERM,
# records that pid in cards/a/setsid.pid, and blocks, so the call ends only at
# its timeout. The suite then requires that descendant to be gone.

PATH="/usr/local/bin:/usr/bin:/bin${PATH:+:$PATH}"
export PATH

out=cards/a/run-as.result
: > "$out" || exit 98

record() { echo "$1=$2" >> "$out"; }
attempt() {
  # attempt <key> <command...>: record ok or denied.
  key=$1
  shift
  if "$@" >/dev/null 2>&1; then record "$key" ok; else record "$key" denied; fi
}

record uid "$(id -u)"
record gid "$(id -g)"
record groups "$(id -G)"
record home "$HOME"
record umask "$(umask)"
for field in CapInh CapPrm CapEff CapBnd CapAmb NoNewPrivs; do
  record "$field" "$(awk -v f="$field:" '$1 == f { print $2 }' /proc/self/status)"
done

kernel=$(cat kernel.pid)
attempt kernel_environ cat "/proc/$kernel/environ"
attempt secret cat secret.txt
attempt own_write sh -c 'echo own > cards/a/own.txt'
# Left for the suite to change and remove as the kernel's user.
attempt own_tree sh -c 'mkdir -p cards/a/made/inner && echo inner > cards/a/made/inner/f.txt'
attempt outside_write sh -c 'echo outside > outside.txt'
attempt shared_append sh -c 'echo appended >> shared.txt'
attempt sibling_write sh -c 'echo sibling > cards/b/sibling.txt'
# The parent cgroup belongs to the kernel's user: the child cannot move itself out.
cgroup=$(sed -n 's/^0:://p' /proc/self/cgroup)
attempt cgroup_escape sh -c "echo \$\$ > /sys/fs/cgroup${cgroup%/*}/cgroup.procs"
record done 1

setsid -f sh -c '
  trap "" TERM
  echo "$$" > cards/a/setsid.pid
  while :; do sleep 0.1; done
' </dev/null >/dev/null 2>&1
wait
while :; do sleep 1; done
