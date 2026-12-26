# Issue #122: the Landlock write-confinement helper (native/llexec/llexec.c),
# built statically against musl so the binary runs in the Debian-based runtime
# image below without any library from this stage. Pinned by the digest of
# the multi-arch index (issue #132) so every build compiles llexec with the
# same toolchain. To move it, read the new index digest with
# `docker buildx imagetools inspect alpine:<tag>` and update this line and
# the matching row in docs/installation.md §1.
FROM alpine:3.20@sha256:d9e853e87e55526f6b2917df91a2115c36dd7c696a35be12163d44e6e2a4b6bc AS llexec
RUN apk add --no-cache gcc musl-dev
COPY native/llexec/llexec.c /src/llexec.c
RUN gcc -static -O2 -Wall -Wextra -Werror -o /llexec /src/llexec.c

# Issue #233: the init that runs as PID 1. This is the static binary from the
# upstream tini release, checked against the SHA-256 below, which is the one
# published beside the release file. The build fails on an architecture with no
# checksum here, on a mismatch, and on a binary that does not run. To move it,
# change the version and both checksums, and the matching row in
# docs/installation.md §1.
RUN set -eu; \
    case "$(uname -m)" in \
      x86_64) arch=amd64 sum=c5b0666b4cb676901f90dfcb37106783c5fe2077b04590973b885950611b30ee ;; \
      aarch64) arch=arm64 sum=eae1d3aa50c48fb23b8cbdf4e369d0910dfc538566bfd09df89a774aa84a48b9 ;; \
      *) echo "no pinned tini binary for $(uname -m)" >&2; exit 1 ;; \
    esac; \
    wget -q -O /tini "https://github.com/krallin/tini/releases/download/v0.19.0/tini-static-$arch"; \
    echo "$sum  /tini" | sha256sum -c -; \
    chmod 0755 /tini; \
    /tini --version

FROM oven/bun:1.3.11-slim

# The helper the executor runs each overlapped harness call under (ADR-0013).
# On PATH, where src/worker/landlock-confinement.ts looks for it.
COPY --from=llexec /llexec /usr/local/bin/llexec

# The init in ENTRYPOINT below (issue #233).
COPY --from=llexec /tini /usr/local/bin/tini

# The opt-in start script for run_as and cgroup containment (issue #233). Not
# the default entrypoint: an operator selects it with --entrypoint and starts
# the container as root.
COPY --chmod=0755 container/conduit-entry /usr/local/bin/conduit-entry

# Create a non-root system group and user for least-privilege execution.
# All container processes run as `conduit` — never as root.
RUN groupadd --system conduit && \
    useradd --system --gid conduit --no-create-home --shell /bin/false conduit

# Application working directory (repo root inside the container).
# Relative paths like `examples/branching/flow.yaml` resolve from here.
WORKDIR /app

# Install runtime dependencies before copying source — this layer is cached
# as long as package.json and bun.lock are unchanged, giving faster rebuilds.
COPY package.json bun.lock ./
# --omit=optional skips the Agent SDK's bundled platform binaries (about 460 MB). The
# agent-sdk adapter runs the `claude` on PATH, not the bundled one.
# It also skips @opentui/core's native renderer, which `conduit watch` needs. That
# one package is installed for this image's platform in a scratch directory and
# copied in, because installing it in /app re-resolves the whole tree and brings
# the skipped packages back. Its version must match the @opentui/core pin in
# package.json (a packaging test checks this). The scratch install sits outside the
# frozen-lockfile check, so the integrity bun records for the package is compared with
# the one in /app/bun.lock, and the build fails on a mismatch or an empty value.
RUN bun install --frozen-lockfile --production --omit=optional && \
    pkg="@opentui/core-linux-$(uname -m | sed -e s/x86_64/x64/ -e s/aarch64/arm64/)" && \
    mkdir /tmp/opentui && cd /tmp/opentui && \
    bun add "${pkg}@0.5.12" && \
    want="$(grep -F "\"${pkg}\": [" /app/bun.lock | grep -o 'sha512-[A-Za-z0-9+/=]*' | head -n 1)" && \
    got="$(grep -F "\"${pkg}\": [" bun.lock | grep -o 'sha512-[A-Za-z0-9+/=]*' | head -n 1)" && \
    test -n "$want" && test -n "$got" && test "$want" = "$got" && \
    cp -r "node_modules/${pkg}" /app/node_modules/@opentui/ && \
    cd /app && rm -rf /tmp/opentui

# Copy the source tree. .dockerignore excludes .env, .git, node_modules, and
# local sqlite state files so no secret or local state enters any image layer.
COPY . .

# Create the /data mount point for conduit.sqlite (DEFAULT_STATE_DB in main.ts)
# and grant write access to the non-root user so the state-db probe and
# database-open succeed when a volume is mounted at runtime.
# /project is the same for a flow that is mounted read-only and writes to a volume
# (examples/deploy): Docker gives a new volume the ownership of this directory.
RUN mkdir -p /data /project && chown conduit:conduit /data /project

# Set CONDUIT_PROJECT_ROOT to an empty string so the project-root-present probe
# treats the engine image as a no-op (no flow baked in). Per-flow images override
# this with ENV CONDUIT_PROJECT_ROOT=/flow once the flow directory is COPYed in.
ENV CONDUIT_PROJECT_ROOT=

# Drop privileges — the application requires no root capabilities at runtime.
USER conduit

# Execute the TypeScript entry via Bun directly — no ahead-of-time build step.
# Arguments are forwarded verbatim: `docker run <img> doctor` == `conduit doctor`.
#
# tini is PID 1 because bun does not reap orphaned processes: each one a station
# or a HEALTHCHECK left behind stayed as a zombie until the container ended. It
# forwards signals to the kernel and exits with the kernel's exit code. `-s`
# makes it reap orphans, and print no warning, when it is not PID 1, as under
# `docker run --init`.
ENTRYPOINT ["/usr/local/bin/tini", "-s", "--", "bun", "--no-env-file", "--config=/dev/null", "src/cli/main.ts"]
