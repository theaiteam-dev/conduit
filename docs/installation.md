# Conduit — Installation and Deployment Guide

End-to-end guide for building the engine image, packaging a per-flow image,
running the container, and verifying the environment with `conduit doctor`.
For running the result safely in production — service user, rootless runtime,
read-only mounts, secrets, egress — see
[`deployment-hardening.md`](deployment-hardening.md).

---

## Table of Contents

1. [Get the engine image](#1-get-the-engine-image)
2. [Build a per-flow image](#2-build-a-per-flow-image)
3. [Run a single-container engine](#3-run-a-single-container-engine)
4. [Run the dev stack (compose)](#4-run-the-dev-stack-compose)
5. [Run the operator stack (compose)](#5-run-the-operator-stack-compose)
6. [Verify with `conduit doctor`](#6-verify-with-conduit-doctor)
7. [Bump the Bun version](#7-bump-the-bun-version)
8. [End-to-end walkthrough](#8-end-to-end-walkthrough)

---

## 1. Get the engine image

The supported release image is published to GitHub Container Registry for
Linux on both amd64 and arm64. Pin the immutable version in deployments, then
optionally add the local name used by the Compose examples:

```bash
docker pull ghcr.io/theaiteam-dev/conduit-engine:1.0.0
docker tag ghcr.io/theaiteam-dev/conduit-engine:1.0.0 conduit-engine:1.0.0
docker tag ghcr.io/theaiteam-dev/conduit-engine:1.0.0 conduit-engine:latest
```

`ghcr.io/theaiteam-dev/conduit-engine:latest` tracks the newest stable release.
Use `:1.0.0` when reproducibility matters and `:main` only to test unreleased
changes.

### Build from source

The engine image is defined by the `Dockerfile` at the repository root. It pins
Bun to `oven/bun:1.3.11-slim`, creates a non-root system user (`conduit`), and
sets the ENTRYPOINT to the TypeScript CLI so every `docker run` argument is
forwarded verbatim as a `conduit` subcommand.

```bash
# Tag the image as conduit-engine (the name docker-compose.*.yml files expect).
docker build -t conduit-engine .
```

To tag a source build with the release version:

```bash
docker build -t conduit-engine:1.0.0 .
```

> **What the Dockerfile does**
>
> | Step | Purpose |
> |------|---------|
> | `FROM alpine:3.20@sha256:d9e853e87e55526f6b2917df91a2115c36dd7c696a35be12163d44e6e2a4b6bc AS llexec` + `gcc -static` | Build stage: compiles the Landlock write-confinement helper (`native/llexec/llexec.c`) as a static binary. The base is pinned by the digest of the `alpine:3.20` multi-arch index, so every build uses the same toolchain; the Dockerfile comment above the `FROM` says how to move it. Only `llexec` and `tini` are copied out of this stage |
> | `FROM oven/bun:1.3.11-slim` | Pinned Bun runtime, the image's base — see [§7](#7-bump-the-bun-version) to change it |
> | `COPY --from=llexec /llexec /usr/local/bin/llexec` | The helper overlapped harness calls run under (reported by the `write-confinement` doctor probe) |
> | Download of the static `tini` v0.19.0 release binary, `COPY --from=llexec /tini /usr/local/bin/tini` | The init that runs as PID 1. The Dockerfile pins the version and one SHA-256 per architecture (amd64 and arm64), and the build fails on a mismatch, on any other architecture, or if the binary does not run |
> | `COPY container/conduit-entry /usr/local/bin/conduit-entry` | An optional start script for cgroup containment and `run_as`, used with `--entrypoint` ([how to use it](harness-containment.md#starting-a-container-with-conduit-entry)) |
> | Create `conduit` user/group | Least-privilege execution — the container runs as `conduit` unless you start it as root for `conduit-entry` |
> | `WORKDIR /app` | Relative paths such as `examples/branching/flow.yaml` resolve here |
> | `COPY package.json bun.lock ./` + `bun install --omit=optional` | Dependency layer cached independently of source changes. Optional dependencies are skipped: they are the Agent SDK's bundled platform binaries, which the `agent-sdk` adapter does not use, and OpenTUI's native renderers. The renderer for the image's own platform is then installed on its own, because `conduit watch` needs it |
> | `COPY . .` | Full source tree — `.dockerignore` strips secrets and state (see [§3](#3-run-a-single-container-engine)) |
> | `RUN mkdir -p /data /project && chown conduit:conduit /data /project` | Mount points for `conduit.sqlite` and, when the flow is mounted read-only, for the project files; both must be writable by the non-root user |
> | `USER conduit` | Drop privileges before the ENTRYPOINT |
> | `ENTRYPOINT ["/usr/local/bin/tini", "-s", "--", "bun", "--no-env-file", "--config=/dev/null", "src/cli/main.ts"]` | Every `docker run <img> <args>` becomes `conduit <args>`, started by `tini` (see below) |

### PID 1 and leftover processes

A command a station starts can leave a process behind. When that process ends, the
container's PID 1 has to collect it, or it stays as a zombie and counts against the
container's process limit. `bun` does not do this, so the image runs `tini` as PID 1 and
`tini` starts the kernel.

- **Signals and exit codes.** `tini` passes `docker stop`'s SIGTERM to the kernel and
  exits with the kernel's exit code. `docker stop` ends a listener with exit code 0. A run
  stopped while a station command is running exits with 143. To let a listener's runs
  finish first, set
  [`shutdown_grace_seconds`](ingress-listener.md#stopping-the-listener-shutdown_grace_seconds)
  and a longer `--stop-timeout`: Docker kills the container 10 seconds after SIGTERM by
  default.
- **`docker run --init`**, or Compose `init: true`, is not needed and does no harm.
- **`docker exec` and `HEALTHCHECK`** do not go through ENTRYPOINT. What they leave behind
  is collected by the same PID 1.
- **Your own entrypoint.** `--entrypoint`, Compose `entrypoint:` and an `ENTRYPOINT` in an
  image built from this one replace `tini`. Start the kernel through it at the end of your
  script, or run the container with `--init`:

  ```sh
  exec tini -s -- bun --no-env-file --config=/dev/null src/cli/main.ts "$@"
  ```

  `-s` lets `tini` collect processes when it is not PID 1. The relative path needs the
  image's working directory, `/app`.
- **`run_as` or cgroup containment.** Do not write a start script for these. The image has
  one: [`conduit-entry`](harness-containment.md#starting-a-container-with-conduit-entry).

---

## 2. Build a per-flow image

`conduit build` reads a `flow.yaml`, generates a Dockerfile that layers the
flow on top of the engine image, and prints it to stdout. It never calls
`docker build` itself; you redirect the output and build it with Docker.

```bash
# Generate the per-flow Dockerfile and write it to a file.
docker run --rm conduit-engine build examples/branching/flow.yaml > Dockerfile.branching

# Build the per-flow image from the examples/ directory so Docker's build
# context includes the branching/ subdirectory that COPY references.
docker build -t branching-flow -f Dockerfile.branching examples/
```

To publish the per-flow image to a registry, tag it with your registry path and
push it like any other Docker image:

```bash
docker tag branching-flow ghcr.io/my-org/branching-flow:0.1.0
docker push ghcr.io/my-org/branching-flow:0.1.0
```

### What `conduit build` generates

The generated Dockerfile:

1. **Starts `FROM conduit-engine:latest`** — the per-flow image extends the engine.
2. **Temporarily switches to `USER root`** for image-build steps, then drops
   back to `USER conduit` before runtime.
3. **COPYs the flow directory** into `/flow/` using JSON-exec form and
   `--chown=conduit:conduit` so paths with spaces are handled correctly and the
   non-root runtime user can write flow outputs.
4. **Installs `flow.prerequisites`** via a single `apt-get install` step — listing
   exactly the packages declared in the flow's `prerequisites:` field. If the
   field is absent or empty, no `apt-get install` step is emitted.

Example flow with prerequisites:

```yaml
# flow.yaml (excerpt)
prerequisites: [jq, ffmpeg]
```

Generated Dockerfile fragment:

```dockerfile
USER root
COPY --chown=conduit:conduit ["branching/", "/flow/"]
ENV CONDUIT_PROJECT_ROOT=/flow

RUN apt-get update && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends \
    jq \
    ffmpeg \
    && rm -rf /var/lib/apt/lists/*

USER conduit
```

### Error paths

| Situation | Exit code | Output |
|-----------|-----------|--------|
| No flow argument given | 1 | `usage: conduit build <flow.yaml>` on stderr |
| Flow file not found | 1 | `FILE_READ_ERROR` validation error on stderr |
| Flow fails validation (e.g. `prerequisites` is not a list) | 1 | `INVALID_PREREQUISITES` on stderr; no Dockerfile emitted |

---

## 3. Run a single-container engine

The canonical `docker run` pattern mounts a named volume at `/data` for state
persistence and injects secrets at runtime via `-e`.

```bash
docker run --rm \
  -v conduit_data:/data \
  -e CONDUIT_API_KEY="$CONDUIT_API_KEY" \
  -e CONDUIT_BASE_URL="$CONDUIT_BASE_URL" \
  conduit-engine \
  run examples/branching/flow.yaml
```

### State persistence (`/data`)

The default state database path is `/data/conduit.sqlite`
(`DEFAULT_STATE_DB` in `src/cli/main.ts`). The WAL and journal files
(`conduit.sqlite-shm`, `conduit.sqlite-wal`, `conduit.journal.sqlite`) live in
the same directory. **Always mount a named Docker volume at `/data`** — the
ephemeral container filesystem is wiped on `docker rm`.

```bash
# Create the named volume once (idempotent).
docker volume create conduit_data
```

### State DB schema and the image pin

The state DB records its schema version in `PRAGMA user_version`, and each
binary carries the version it writes (`SCHEMA_VERSION` in
`src/persistence/db.ts`). On open, a binary migrates an older state DB forward
to its own version automatically and stamps the new version. Migrations run
forward only. Once a newer image has migrated the DB on `/data`, an older image
cannot open it, so the image pin and the state DB are coupled. Before you
change the pin, and especially before you roll it back, compare the two
versions:

```bash
# The DB's version. This opens the DB read-only; stop the engine first.
docker run --rm -v conduit_data:/data --entrypoint bun conduit-engine \
  -e 'const { Database } = require("bun:sqlite");
      const db = new Database("/data/conduit.sqlite", { readonly: true });
      console.log(db.query("PRAGMA user_version").get().user_version);'

# The version the image you are about to run writes.
docker run --rm --entrypoint grep conduit-engine \
  -m1 'export const SCHEMA_VERSION' /app/src/persistence/db.ts
```

If the DB's version is higher than the image's, run an image at least as new
as the one that wrote the DB.

A binary that cannot open the state DB exits nonzero and leaves the version
stamp unchanged. The error says which side is newer:

```
fatal: conduit state DB schema mismatch: the state DB at /data/conduit.sqlite is at schema version 14, and this conduit binary supports up to version 13. The DB was written by a newer Conduit: upgrade the conduit binary or engine image to that version or later. Migrations run forward only, so rolling back past a schema migration is not supported. The DB's version was left unchanged.
```

The other direction, a DB older than the oldest version the binary can
migrate (version 1), says that no migration ran. The binary has no migration
for that version, so start a new state DB by pointing `CONDUIT_STATE_DB` at a
new file.

### Upgrading to schema version 21

Older versions stored the outbox record of every
[effectful station](../SPEC.md#effectful-stations-rev-1-c3--side-effects-arent-pure) under
the run id `default`, whatever run had acted
([#9](https://github.com/theaiteam-dev/conduit/issues/9)). When two runs in one state
database had a card with the same id at the same station and attempt, as the children of a
fan-out often do, the second run skipped a command that the first had run, and was held at a
model or agent station. From this version on, each run has its own records.

**Before you upgrade,** let unfinished runs end if you can. Make a
[backup](./backup.md). Stop every process that uses the state database, the listener and any
`conduit run` or `resume`: an older process that is still running goes on writing records
under `default`.

**The upgrade gives an old record to a run only when one run alone can have made it.** That
run has a card with the id, at the recorded attempt or a later one, and it did not start more
than five minutes after the record was written. Every other record is set aside, with an
empty run id. If an unfinished card may still act on a record that was set aside, it is held
when it reaches the station and nothing is sent. The stop cause is `effect_unresolved`, and
its message names the key and says that an older version did not record whose effect it was.
Check in the system the station writes to whether this run's effect is there.

One case cannot be seen: a run was deleted, its record stayed, and at the time of the
upgrade another run's card was at the same station and attempt with its work begun. The
record then goes to that other run, and its effect is skipped or held.

**After the upgrade, find effects that were skipped before it.** This reads both databases
and changes nothing. It lists the cards that finished a step for which another run has a record and their
own run has none:

<!-- skipped-effects-query: blackbox/outbox-two-runs.test.ts runs this block -->
```sh
bun -e '
  const { Database } = require("bun:sqlite");
  const db = new Database("/data/conduit.sqlite", { readonly: true });
  db.query("ATTACH ? AS journal").run("/data/conduit.journal.sqlite");
  console.table(db.query(`
    WITH effect AS (
      SELECT run_id, idempotency_key AS key, payload_json->>"$.flow" AS version, payload_json->>"$.card" AS card,
             payload_json->>"$.station" AS station, payload_json->>"$.attempt" AS attempt
      FROM outbox WHERE json_valid(payload_json) AND payload_json->>"$.flow" <> "egress")
    SELECT log.run_id AS run, runs.flow, effect.key,
           group_concat(DISTINCT CASE effect.run_id WHEN "" THEN "(not known)" ELSE effect.run_id END) AS recorded_for
    FROM effect
    JOIN journal.card_log log ON log.card_id = effect.card AND log.station = effect.station
      AND log.attempt = effect.attempt AND log.kind = "entered_lane" AND log.reason_class IN ("forward", "rework")
    LEFT JOIN runs ON runs.run_id = log.run_id
    WHERE (runs.flow_version IS NULL OR runs.flow_version = CAST(effect.version AS INTEGER))
      AND NOT EXISTS (SELECT 1 FROM effect own WHERE own.run_id = log.run_id
        AND own.card = effect.card AND own.station = effect.station AND own.attempt = effect.attempt)
    GROUP BY log.run_id, effect.key ORDER BY effect.key, log.run_id`).all());'
```

Where `recorded_for` names runs, the effect of `run` was skipped. The runs that are listed
with `(not known)` for the same `key` share one record: one of them did have its effect, and
the others did not. Two different flows with the same version, card id and station id are
listed together, so look at `flow` as well. A card that was held at the station and went on
later is not listed.
Check the systems your flows publish to before you repeat anything.

### Approvals that an older version skipped

In older versions a [rank station](../SPEC.md#4a-channels--the-flows-edges-triggers-hitl-delivery)
took the last answer its card had received in the run, even one to a different question
([#261](https://github.com/theaiteam-dev/conduit/issues/261)). A card with two rank
stations, or one that rework sent back to its rank station, could pass the second question
with the first answer, and nobody was asked. If your flows do this, look for past cases. The
query below only reads. Put the ids of your rank stations in its `IN` list. It lists each
time an answered card passed one of them with no answer to that station's question and no
timeout:

<!-- skipped-questions-query: blackbox/rank-answers.test.ts runs this block -->
```sh
bun -e '
  const { Database } = require("bun:sqlite");
  const db = new Database("/data/conduit.journal.sqlite", { readonly: true });
  console.table(db.query(`
    SELECT log.run_id AS run, log.card_id AS card, log.station, log.attempt
    FROM card_log log
    WHERE log.kind = "entered_lane" AND log.reason_class = "forward" AND log.station IN ("pick", "pick2")
      AND EXISTS (SELECT 1 FROM journal any_answer WHERE any_answer.run_id = log.run_id
        AND any_answer.card_id = log.card_id AND any_answer.name = "hitl.selection")
      AND NOT EXISTS (SELECT 1 FROM journal own WHERE own.run_id = log.run_id AND own.card_id = log.card_id AND (
        (own.name = "hitl.timeout" AND own.station = log.station AND own.attempt = log.attempt)
        OR (own.name = "hitl.selection" AND own.attributes_json->>"$.correlation_id" IN (
          "hitl::" || log.run_id || "::" || log.card_id || "::" || log.station || "::" || log.attempt,
          "hitl::" || log.card_id || "::" || log.station || "::" || log.attempt))))
    ORDER BY log.id`).all());'
```

A row means that nobody approved that step. The file named in the station's
`selection_out` then holds a `correlation_id` that names the other question.

### Backup and restore

`conduit backup <folder>` copies both databases and the stored agent sessions while the
engine runs, and `conduit backup verify <folder>` checks the copy. Mount a folder for it
and run it as `conduit`, in the running container:

```bash
docker exec --user conduit <container> bun --no-env-file --config=/dev/null src/cli/main.ts backup /backup/conduit
```

Do not copy the files of `/data` yourself while the engine runs: the `-wal` files hold
recent writes. Run folders are in the project root and not in the backup, and an unfinished
run needs its folder to continue. [Back up and restore](./backup.md) has the details, the
exit codes and the restore procedure.

### Secret injection (FR-5)

Secrets are **never** baked into an image layer. The `.dockerignore` at the
repository root explicitly excludes:

| Excluded path | Reason |
|---------------|--------|
| `.env` | Runtime secrets file — never enters any layer |
| `conduit.sqlite` / `conduit.sqlite-shm` / `conduit.sqlite-wal` | Local state — mounted at runtime on a volume |
| `conduit.journal.sqlite` | Journal state — same |
| `node_modules` | Rebuilt inside the container |
| `.git` | Version-control metadata |

Supply secrets at runtime using one of three methods:

**Method A — shell environment variables (simplest):**

```bash
export CONDUIT_API_KEY="sk-..."
export CONDUIT_BASE_URL="https://api.openai.com/v1"
docker run --rm -v conduit_data:/data \
  -e CONDUIT_API_KEY -e CONDUIT_BASE_URL \
  conduit-engine run flow.yaml
```

**Method B — `.env` file (excluded from images by `.dockerignore`):**

```bash
# .env (never committed)
CONDUIT_API_KEY=sk-...
CONDUIT_BASE_URL=https://api.openai.com/v1

docker run --rm -v conduit_data:/data \
  --env-file .env \
  conduit-engine run flow.yaml
```

**Method C — Docker secrets (production/Swarm):**

```bash
docker secret create conduit_api_key <(echo -n "sk-...")
# Reference in docker-compose as: secrets: [conduit_api_key]
```

### Files Bun reads at start, and what a station receives

**Deterministic stations receive the engine's whole environment.** Every command such a
station runs can read it, API keys included. Harness children get only the variables on the
adapter's [allowlist](./harness-adapter-registration.md). So give the engine only what its
flows may see.

**Bun reads files from the folder it starts in.** Start the engine with the two flags that
turn this off:

```bash
bun --no-env-file --config=/dev/null src/cli/main.ts run flow.yaml
```

| File | What Bun does with it | Flag |
|---|---|---|
| `.env`, then `.env.development`, `.env.production` or `.env.test` depending on `NODE_ENV`, then `.env.local` | Sets their variables for the engine, and so for its deterministic stations. A variable that is already set wins | `--no-env-file` |
| `bunfig.toml` | Runs the scripts it names under `preload`, with the engine's rights and environment | `--config=/dev/null` |

Such a file may belong to another program, and when the engine starts in the project folder, a
station can write one. The images set both flags, and the engine always sets them for the
processes it starts itself: workers, runs and resumes of the listener, subflow children and
helpers. A `tsconfig.json`, `package.json` or `node_modules` in the folder has no effect on the
engine.

- **To use an env file**, name it: `bun --no-env-file --config=/dev/null --env-file=conduit.env
  src/cli/main.ts ...`. The engine's own processes and its deterministic stations inherit the
  values. Keep the file where no station can write.
- **When you cannot change the start command**, set
  `BUN_OPTIONS="--no-env-file --config=/dev/null"` in the engine's environment.
- **A station whose own command is `bun`** starts Bun in the project folder, and that Bun
  reads the files there. Give it the flags too:
  `args: [--no-env-file, --config=/dev/null, script.ts]`. `BUN_OPTIONS` covers this case as
  well.
- **Some older Bun versions accept `--no-env-file` and ignore it.** The engine protects its own
  processes on those too. For the first one, add `--env-file=/dev/null` to the start command.
  `conduit doctor` checks this and prints a warning on its `start-folder` line.

### Non-root bind-mount note (D3)

The container runs as the `conduit` system user (non-root). When you bind-mount
a **host directory** at `/data` instead of using a named volume, the host
directory must be writable by the container's UID:

```bash
# Identify the container UID.
docker run --rm --entrypoint id conduit-engine -u
# → e.g. 999

# Grant write permission on the host directory.
sudo chown 999 /path/to/host/data
docker run --rm -v /path/to/host/data:/data conduit-engine doctor
```

Named volumes (the default pattern) handle ownership automatically and are
recommended for all deployments.

---

## 4. Run the dev stack (compose)

`docker-compose.dev.yml` provides a two-service dev iteration stack:

| Service | Image | Purpose |
|---------|-------|---------|
| `engine` | `conduit-engine` | Engine container with project bind-mounted at `/app` — edit source, re-run without rebuilding |
| `model` | `ollama/ollama` | Local model sidecar; engine reaches it via `CONDUIT_BASE_URL: http://model:11434/v1` |

Named volumes:

| Volume | Mounted at | Contents |
|--------|------------|---------|
| `conduit_data` | `/data` (engine) | `conduit.sqlite` and WAL files |
| `ollama_models` | `/root/.ollama` (model) | Downloaded Ollama model weights |

```bash
# Start the local model sidecar. The engine is run as a one-off tool container.
export CONDUIT_API_KEY="$CONDUIT_API_KEY"
docker compose -f docker-compose.dev.yml up -d model
```

The project root is bind-mounted at `/app`, so source edits are visible
immediately — no image rebuild needed. Run a one-off command against the
engine service:

```bash
docker compose -f docker-compose.dev.yml run --rm engine run examples/branching/flow.yaml
```

---

## 5. Run the operator stack (compose)

To run a listener as a service, use the files in
[`examples/deploy/`](../examples/deploy/README.md): Compose and Quadlet, with a read-only
root filesystem, limits, a health check, a stop timeout and an egress proxy. The stack
below is a simpler one with a local model, for trying the topology. It sets none of those.

`docker-compose.operator.yml` defines a listener + kernel topology.
It expects a per-flow image such as `branching-flow` from [§2](#2-build-a-per-flow-image);
override the image with `CONDUIT_FLOW_IMAGE`.

| Service | Image | Command | Purpose |
|---------|-------|---------|---------|
| `listener` | `${CONDUIT_FLOW_IMAGE:-branching-flow}` | `listen --flows branching=/flow/flow.yaml --port 8080 --bind 0.0.0.0` | Long-lived process; receives webhook events on port `8080`, enqueues cards into the shared state DB |
| `kernel` | `${CONDUIT_FLOW_IMAGE:-branching-flow}` | `run /flow/flow.yaml` | Per-run process; executes the baked flow against the shared state DB and exits when the flow completes |
| `model` | `ollama/ollama` | — | Local model sidecar; both engine services reach it via `CONDUIT_BASE_URL: http://model:11434/v1` |

Named volumes:

| Volume | Mounted at | Services | Contents |
|--------|------------|---------|---------|
| `conduit_data` | `/data` | `listener` and `kernel` | Shared `conduit.sqlite` — both services read/write the same state |
| `ollama_models` | `/root/.ollama` | `model` | Ollama model weights |

```bash
# Export required secrets.
export CONDUIT_API_KEY="..."
export CONDUIT_FLOW_IMAGE="branching-flow"
export CONDUIT_SLACK_SIGNING_SECRET="..."             # required if a Slack channel is declared

# Start the long-lived listener + model sidecar. The kernel profile is run on demand.
docker compose -f docker-compose.operator.yml up -d listener model
```

The `listener` service has `restart: unless-stopped` so it survives container
restarts. The `kernel` service is started on demand:

```bash
# One-shot run against the shared state DB.
docker compose -f docker-compose.operator.yml run --rm kernel
```

> **Port mapping** — the `listener` service binds `8080:8080`. Put a reverse
> proxy or cloud load-balancer in front for TLS termination; the container
> serves plain HTTP.
>
> **`--bind 0.0.0.0` is required in a container.** `conduit listen` binds its
> HTTP server to `127.0.0.1` unless `--bind` names another address, and a
> published port does not reach a container's loopback. Without the flag the
> listener starts but `8080:8080` connects to nothing. To keep the port off the
> network, restrict the host side instead: `"127.0.0.1:8080:8080"`. A listener whose
> flows use only Slack Socket Mode or a [schedule](./ingress-listener.md#scheduled-flows-type-schedule)
> starts no HTTP server, so it needs neither `--bind` nor a `ports:` entry. See
> [HTTP server: when it starts and where it binds](./ingress-listener.md#http-server-when-it-starts-and-where-it-binds---port---bind).

---

## 6. Verify with `conduit doctor`

`conduit doctor` runs a set of named probes and reports each one individually.
The process exits non-zero if any probe fails.

```
conduit doctor [flow.yaml]
```

### Base probes (always run)

These probes run whether or not a flow argument is given. Except for `start-folder`, they also
run before `conduit run` and `conduit listen` start:

| Probe name | What it checks |
|------------|---------------|
| `state_db_volume` | Writes and deletes a temp file in the state-DB directory. Paths under `/data` must also be backed by an actual Docker mount; no-volume containers report FAIL instead of silently using ephemeral storage |
| `project-root-present` | Checks `CONDUIT_PROJECT_ROOT` on disk. Reports FAIL only when the env var is set to a non-existent path. Reports ok (no-op) when the env var is unset or empty — the engine image sets it to an empty string so the probe is a no-op there. Per-flow images set `CONDUIT_PROJECT_ROOT=/flow` so the baked-in directory is verified |
| `process-containment` | Which mechanism kills the processes a station or harness starts: a per-invocation cgroup v2, or the process-group kill alone. Never FAILs. On the fallback the detail starts with `warning:` and names the reason; a command that starts a new session (every command Claude Code's Bash tool runs) can then outlive its invocation. A default Docker or Podman container reports the fallback, because `/sys/fs/cgroup` is read-only there. See [Process-tree termination](harness-containment.md#process-tree-termination) for the requirements and a Podman recipe |
| `write-confinement` | Whether overlapped harness calls (`overlap: true` stations under `--concurrency`) can run under Landlock write confinement: the `llexec` helper is found, the kernel offers Landlock ABI 3 or later (Linux 6.2), and a real write test through it is refused outside its writable path. Never FAILs. When it is unavailable the detail starts with `warning:` and names the reason, and cards of `overlap: true` stations run one at a time. The engine image ships the helper at `/usr/local/bin/llexec`; a source checkout builds it with `bun run build:llexec`, and `CONDUIT_LLEXEC` names another copy. A default Docker container passes. See [Write confinement of overlapped calls](harness-containment.md#write-confinement-of-overlapped-calls) |
| `run-as` | Listed only when `CONDUIT_HARNESS_USER` is set. The login exists and is not root or the kernel's own user, `setpriv` is installed, the kernel holds `CAP_SETUID` and `CAP_SETGID`, cgroup containment is available, the kernel's user is in the login's primary group, a process started as the login is ended by `cgroup.kill`, and, when the state DB is a file, a keyed session can be kept for the login (its directory under `harness-sessions/` is made and used as the login, then removed). FAIL names the first one missing. When a Claude or Codex adapter would authenticate its child from a copy of the operator's credentials file, the detail adds a notice (not a failure) recommending an allowlisted token or key. See [Running the child as another user](harness-containment.md#running-the-child-as-another-user-run_as) |
| `start-folder` | Printed by `conduit doctor` only, not before a run. Starts Bun in a temporary folder with a planted `.env` and `bunfig.toml`, once with the flags of the documented start command and once with those of the engine's own processes. Never FAILs. The detail starts with `warning:` when this Bun reads a file anyway. See [Files Bun reads at start](#files-bun-reads-at-start-and-what-a-station-receives) |
| `model_api_key` | `CONDUIT_API_KEY` or `OPENAI_API_KEY` is set |
| `gateway_base_url` | `CONDUIT_BASE_URL` is set |

### Flow-aware probes (run only with a flow argument)

| Probe name | What it checks |
|------------|---------------|
| `flow-prereqs-present` | Every package in `flow.prerequisites` is present on PATH; reports all missing packages, not just the first |
| `model-endpoint-reachable` | HTTP HEAD/GET to `${CONDUIT_BASE_URL}/models` succeeds; FAIL names the configured endpoint |
| `run-as` | Listed only when a station sets `worker.run_as`: the same checks as the base `run-as` probe, for each login the flow names |
| `switch-caps` | Listed only when a deterministic station sets `worker.switch_caps: keep`. The kernel runs on Linux and holds `CAP_SETUID` and `CAP_SETGID` in its permitted and inheritable sets, and a child started with them raised holds both in its ambient set. FAIL names the stations and what is missing; those stations would hold their cards. Without cgroup containment the probe stays ok and adds a notice that a descendant a station started as another user outlives its timeout. See [A deterministic station that switches users itself](harness-containment.md#a-deterministic-station-that-switches-users-itself-switch_caps) |
| `host-lock` | Listed only when a station sets `worker.host_lock`. The platform is Linux and `CONDUIT_HOST_LOCK_DIR` names a writable folder; the line shows it. FAIL names the reason and the stations, and `conduit run` and `conduit resume` refuse to start the flow. See [One heavy command at a time on a host](single-host-concurrency.md#one-heavy-command-at-a-time-on-a-host) |
| `harness '<adapter>' (station '<id>')` | One line per harness the flow uses: a `kind: harness` maker, and a `check.critic.harness` gate critic on a station of any kind, marked `(station '<id>' critic)`. The adapter's binary is present and executable; FAIL names the probed path. See [Verifying with `conduit doctor`](harness-adapter-registration.md#verifying-with-conduit-doctor) |

### Example: passing run (no flow arg)

```
$ docker run --rm -v conduit_data:/data \
    -e CONDUIT_API_KEY="$CONDUIT_API_KEY" \
    -e CONDUIT_BASE_URL="$CONDUIT_BASE_URL" \
    conduit-engine doctor

  state_db_volume: ok
  project-root-present: ok
  process-containment: ok — warning: process group only (cannot create a cgroup under /sys/fs/cgroup (EROFS)); a command started in a new session can outlive its invocation, see docs/harness-containment.md
  write-confinement: ok — Landlock ABI 4 via /usr/local/bin/llexec; overlapped harness calls run write-confined
  model_api_key: ok
  gateway_base_url: ok — CONDUIT_BASE_URL is configured
```

### Example: passing run (with flow arg)

```
$ docker run --rm -v conduit_data:/data \
    -e CONDUIT_API_KEY="$CONDUIT_API_KEY" \
    -e CONDUIT_BASE_URL="$CONDUIT_BASE_URL" \
    branching-flow doctor /flow/flow.yaml

  state_db_volume: ok
  project-root-present: ok
  process-containment: ok — warning: process group only (cannot create a cgroup under /sys/fs/cgroup (EROFS)); a command started in a new session can outlive its invocation, see docs/harness-containment.md
  write-confinement: ok — Landlock ABI 4 via /usr/local/bin/llexec; overlapped harness calls run write-confined
  model_api_key: ok
  gateway_base_url: ok — CONDUIT_BASE_URL is configured
  flow-prereqs-present: ok
  model-endpoint-reachable: ok
```

### Diagnosing failures

A FAIL line includes a remedy hint:

```
  state_db_volume: FAIL — state directory is writable but is not a mounted volume — mount a Docker volume at /data
  model_api_key: FAIL — CONDUIT_API_KEY / OPENAI_API_KEY not set
  gateway_base_url: FAIL — CONDUIT_BASE_URL not set (required for model gateway)
  model-endpoint-reachable: FAIL — model endpoint unreachable: http://model:11434/v1
```

`conduit run` and `conduit listen` both invoke `doctor` as a pre-flight gate.
If any probe fails, the command aborts before dispatch or boot.

---

## 7. Bump the Bun version

The single authoritative Bun pin is the runtime stage's `FROM` line in the engine
Dockerfile, the last `FROM` (the `llexec` build stage comes before it):

```dockerfile
# Dockerfile (repo root), the runtime stage
FROM oven/bun:1.3.11-slim
```

To upgrade:

1. Edit that `FROM` line to the desired `oven/bun:<version>-slim` tag.
2. Rebuild the engine image:
   ```bash
   docker build -t conduit-engine .
   ```
3. Re-run the test suite:
   ```bash
   bun run test
   ```
   (`bun run test` scopes discovery to `src/`; add `bun run test:blackbox` to also
   run the black-box suite against the shipped binary — see `blackbox/README.md`.)
4. Rebuild any per-flow images — they inherit `FROM conduit-engine:latest`, so
   a new engine image is picked up automatically on the next per-flow build.

There is no other Bun version pin in the repository. Do not update
`package.json` `engines` or any other file independently — the Dockerfile is
the single source of truth.

---

## 8. End-to-end walkthrough

Complete copy-pasteable walkthrough from a clean machine using the branching
example flow.

### Prerequisites

- Docker installed and running
- An OpenAI-compatible model endpoint accessible as `CONDUIT_BASE_URL`
- `CONDUIT_API_KEY` set to your API key

```bash
export CONDUIT_API_KEY="sk-..."
export CONDUIT_BASE_URL="https://api.openai.com/v1"
```

### Step 1 — Clone and build the engine image

```bash
git clone https://github.com/theaiteam-dev/conduit
cd conduit

docker build -t conduit-engine .
```

### Step 2 — Generate the per-flow Dockerfile with `conduit build`

```bash
# Generate the per-flow Dockerfile to stdout and save it.
docker run --rm conduit-engine build examples/branching/flow.yaml > Dockerfile.branching

# Inspect the generated file.
cat Dockerfile.branching
# FROM conduit-engine:latest
# ...
# COPY --chown=conduit:conduit ["branching/", "/flow/"]
#
# # Install flow-declared prerequisites (from flow.yaml prerequisites field).
# RUN apt-get update && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends \
#     jq \
#     && rm -rf /var/lib/apt/lists/*
```

Build the per-flow image (build context is `examples/` so the `branching/`
subdirectory is included):

```bash
docker build -t branching-flow -f Dockerfile.branching examples/
```

Optional: publish the per-flow image to your registry for deployment from
another host or compose environment:

```bash
docker tag branching-flow ghcr.io/my-org/branching-flow:0.1.0
docker push ghcr.io/my-org/branching-flow:0.1.0
```

### Step 3 — Create the state volume

```bash
docker volume create conduit_data
```

### Step 4 — Verify the environment with `conduit doctor`

```bash
docker run --rm \
  -v conduit_data:/data \
  -e CONDUIT_API_KEY \
  -e CONDUIT_BASE_URL \
  branching-flow doctor /flow/flow.yaml
```

All probes must report `ok` before running the flow. Fix any `FAIL` lines
using the remedy hints in the output (see [§6](#6-verify-with-conduit-doctor)).

### Step 5 — Run the flow with `conduit run`

```bash
docker run --rm \
  -v conduit_data:/data \
  -e CONDUIT_API_KEY \
  -e CONDUIT_BASE_URL \
  branching-flow run /flow/flow.yaml
```

The engine drives the flow to a terminal lane (`done`, `scrap`, or `hold`).
It exits 0 when the work reached `done` and 1 when it did not. State is
persisted in `conduit_data:/data/conduit.sqlite` and survives container
restarts.

Exit 1 is not always a failure. A run that stopped because every unfinished
card is waiting out a provider rate limit is recorded as **parked**: nothing was
scrapped, and the run stays resumable. The run waits in the process for a limit
that clears before its wall-clock deadline, and parks at once for one that does
not. It writes the gate time and the exact
command that continues it to **stderr** (so a pipeline that captures only
stdout will not see it):

```text
run "job-1" parked behind a provider rate limit until 2026-01-01T00:10:00.000Z
  — nothing was scrapped; resume with: conduit resume /flow/flow.yaml --run job-1
```

Run that command once the gate has passed to pick the run up where it stopped:

```bash
docker run --rm \
  -v conduit_data:/data \
  -e CONDUIT_API_KEY \
  -e CONDUIT_BASE_URL \
  branching-flow resume /flow/flow.yaml --run job-1
```

`conduit resume` exits 0 whenever it drove the engine at all, including when
the run halts or parks again — non-zero is reserved for the reasons it could
not start (an unknown run, a lease conflict, an unreadable flow, a launch that
failed before seeding). Check the
run's own state with `conduit run status --run job-1` rather than the resume
exit code. A run that stopped with unfinished cards and no process driving it
reports `halted (<cause>) with N unfinished cards; resume with: conduit resume ...`,
where the cause is one of the [run stop causes](./run-json.md#why-a-run-stopped),
such as `budget_exceeded: wall_clock`. It is left out for a run that stopped
before the engine recorded causes. While a resume holds the run, it reports
`running`. For an interrupted ingress run,
status says the listener will resume it. If a resume is refused or three
automatic resumes are interrupted without a completed station, status
says the listener stopped trying and shows the manual command. Review
the run before using it. A manual resume resets the count and grants a new
[allowance](./ingress-listener.md#the-budget-of-an-automatic-resume): tokens, cost
and wall clock for a run with one pass, wall clock only for a run with several,
because its passes share one token budget and one cost cap that a resume does not reset. A resume
that the listener starts grants nothing new: it gets what is left. Older databases
may only have a shared version pin. Check the flow and resume unfinished
runs manually to establish their per-run versions.

A program should read the JSON form instead of these texts:
`conduit run status --run job-1 --json` prints the same state as one versioned
object, `conduit run usage` and `conduit run export` print the run's token use
and its full record, and `--json` on `conduit run` and `conduit resume` prints
the status object when the run ends. A run succeeded only when `outcome` is
`"complete"`. [`run-json.md`](./run-json.md) documents every field.

For automatic interruption recovery, keep the recorded flow name and
path in the listener allowlist. Keep each state database on
[one host with one active PID namespace](./single-host-concurrency.md#explicit-non-goals).
Check `conduit doctor` for delegated cgroup v2. A systemd unit can
restart in a new cgroup. The listener checks the old directory in the
same cgroup and mount namespaces with the same mount view. Recovery can
proceed if the old directory was removed, replaced or left empty. A
replacement in the same directory sweeps stale stations. It checks
that the previous driver's pooled workers have exited and their station
cgroups are empty or gone. If a worker survives, check its commands and
their effects before resuming manually.

With process groups or inconclusive cgroup evidence, recovery needs
proof of a restart. With the default Docker or Podman process groups,
stop the old container before starting another with its state volume.

The listener can recover after a host reboot if the saved and current
Linux boot IDs are valid and different. On the same boot, the new PID 1
must have started after the dead driver. Restarting only the listener
leaves PID 1 unchanged. A changed time namespace or boot epoch, or
unreadable start times, prevent this comparison. Missing or malformed
boot IDs cannot establish either kind of restart. On refusal
the listener alerts once. Check for surviving station processes and stop
them before resuming by hand.

If a child needs review, the parent status reads `held`. This includes
a child that halted with unfinished work and released its lease before
the parent resumed. Inspect both runs. Reconcile any uncertain effects
and complete the original child.
Then run `conduit resume <parent-flow> --run <parent-id>`. The parent
rechecks that specific child before continuing. A parent cannot bypass
the child's cleanup check. Resumed children enforce each caller's
remaining token budget with that caller's cache weights, and what is left of the
parent's cost cap. If a resumed child starts another flow, the new flow
also checks those inherited token limits with their original weights.
A bare resume checks all
selected flow versions before driving the first run. Review a changed
flow before using `conduit resume --rebind`. After a pass concludes,
`conduit run --append-pass` can use a new flow version without a rebind.
It records that version and clears the previous resume reservation when
it seeds the new pass.
See [Crash recovery](./ingress-listener.md#crash-recovery) for containment
requirements and rate limits.

To delete the files of old runs of a flow with `workspace: per_run`, give it a
[`retention`](../SPEC.md#removing-old-run-folders-retention) block. The listener then cleans
up once a day, and `conduit runs prune <flow.yaml>` does it by hand (`--dry-run` shows what
would go and why every other run stays). The history in the databases stays.
`conduit run status` says when a run's files were removed, and `conduit resume` refuses
that run.

A `conduit run` that failed after
registering the run but before seeding its entry card (or was killed during
seeding) leaves the run on record with no cards, and `run status` reports
`launch failed before any card was seeded; re-run the same conduit run command
to retry`. There is nothing to resume, so `conduit resume` refuses it; the
same `conduit run --run-id job-1 ...` command retries it in place, and may
carry a corrected `--input`, since nothing ran under the first one. For a run with `kind: harness`
stations, `run status` also prints how much of the run's wall clock each
harness station was busy, counting overlapped calls once
(see [`concurrency-demo.md`](./concurrency-demo.md#harness-stations-run-one-card-at-a-time-unless-they-declare-overlap-true)).
It prints one `fallback: card ...` line for each time a station finished with its
[`worker.fallback` file](../SPEC.md#a-default-output-for-an-optional-agent-workerfallback)
because its agent kept failing, also for a run that completed.
For a run whose harness or transform spans carry token usage, it also prints
each station's cache reads and their share of input, or `no cache figure` for a
station whose provider reported no cache split. For a transform station the
figure comes from the gateway's `usage.prompt_tokens_details.cached_tokens`, or,
when the body has none, its `fireworks-cached-prompt-tokens` header.

The run and wave token budgets (`budgets.run.max_tokens`,
`budgets.per_wave.max_tokens`) count uncached input and output at 1, and cache
reads and cache creation at weights for the adapter that billed each call:

| adapter | cache read | cache creation |
|---|---|---|
| `claude-headless`, `agent-sdk` | 0.1 | 2 |
| `codex-exec`, `codex-app-server` | 0.5 | 1 |
| `opencode`, transform stations | 1 | 1 |

A flow's `budgets.token_weights.cache_read` or `.cache_creation`, when set,
overrides that class for every adapter; set both to 1 to count raw tokens as
before issue #125. `cache_read` must be from 0 to 1 and `cache_creation` from 0
to 2, or the flow fails to load with `INVALID_TOKEN_WEIGHTS`. A call whose
provider reports no cache split counts its whole total at 1. When the weighting
makes the run's budget figure differ from its raw tokens, `run status` prints
both, for example `budget tokens: 2610 of run max_tokens 6000 (raw 14040; cache
weights per adapter)`. See
[ADR-0014](../adr/0014-cache-weighted-token-budgets.md).

`budgets.run.max_cost_usd` stops a run once its model calls have reported that
many dollars, subflows included:

```yaml
budgets:
  run:
    max_tokens: 2000000
    max_cost_usd: 20
```

The call that passes the cap finishes, so a run can end slightly over it. The
message has both figures: `andon: run halted — cost budget exceeded ($20.31
spent, limit $20.00)`. Know what the figure covers:

- It is what the provider's tool or gateway reports. On a subscription it is an
  estimate at list prices, not a bill.
- A paid call made by a deterministic station's command is not in it.
- A call that reports no cost is not in it either. The run goes on, prints one
  warning, and `run status` counts those calls. Set `max_tokens` too, since it
  limits them.
- `codex-exec` and `codex-app-server` never report a cost. A flow with a cap
  that uses one for a harness station or a critic, in the flow itself or in a
  subflow child, does not load (`COST_CAP_WITHOUT_COST`), unless the model is
  one [that costs nothing](#models-that-cost-nothing). A child is checked again with its own
  settings when it starts, and one that is refused there fails its station.

`run status` also prints what the run's model calls cost, subflows included:

```text
cost: $1.24 + 3 calls with no reported cost
```

The dollar figure is what providers reported. A call without one is counted
beside it, and when no call has a figure the line reads `cost: unknown (4 calls
with no reported cost)`. With a cap it reads `cost: $1.24 of run max_cost_usd
$20.00 + 3 calls with no reported cost`. The summary of a halted run has the same line, and
`journal inspect` prints the cost of each call. Calls recorded before this
existed stored 0 for a missing cost and still count as $0. To declare a model
free, see [Models that cost nothing](#models-that-cost-nothing).

Under the operator stack the listener does this for you — it recognises a
parked child, tells the channel once, and resumes the run itself when the gate
passes (see [`ingress-listener.md`](./ingress-listener.md)).

A cap that never clears does not park forever: after enough consecutive parks
with no progress the card is hard-paused to the `hold` lane, so the run stops
being auto-resumed and surfaces as a halt for a human to look at.

`conduit run --append-pass --run-id <id> --input-inline <json>` starts the next
**pass** of a run whose previous pass concluded (every card in `done` or
`scrap`, including a pass that scrapped): it seeds a fresh entry card
(`entry-<id>-p<N>`) with the new input and drives the same run again. The
listener uses it for webhook bindings that declare `run_key` (see
[`ingress-listener.md`](./ingress-listener.md#one-run-per-subject-run_key)).
Besides 0 and 1 it has two exit codes of its own: **3** when the run cannot take
a pass (it is running, parked, holding a card, stopped with unfinished cards,
or out of run token budget or cost cap), and **75** when another live process holds the run's lease.
`--pass-event <event-id>` (repeatable) names the ingress events the pass
covers. They are recorded with the pass's entry card. When every named event
was already consumed by an earlier pass, the invocation is a repeat launch and
exits 0 without doing anything. When only some were, it exits **3** and names
the consumed events and their passes, because its input mixes a consumed event
with new ones. A run's token budget and cost cap are shared
by its passes, so `conduit resume` of a run that has taken more than one pass
gets only what earlier invocations left, and is refused when nothing is left.
Earlier passes' spend counts with the same per-adapter cache weights as the run budget.

### Choose values for one run (`--set`)

A flow can declare [run settings](../SPEC.md#run-settings-settings) such as a model or
a timeout. `conduit explain <flow.yaml>` lists them with their types, defaults and
environment variables. Give a value for one run with `--set`, once per setting:

```bash
conduit run examples/branching/flow.yaml --input brief.json --run-id job-1 \
  --set draft_model=other-model --set max_tokens=50000
```

Without `--set`, the run takes the setting's environment variable, then the engine
manifest's value when the listener starts it, then the default. A value that does not
fit stops the run before it starts. `conduit run status --run job-1` prints each
setting with its value and source. `conduit resume` keeps the values the run started
with and takes no `--set`. The values are stored and printed, so **do not use a
setting for a secret**.

### Alternative: run from the engine image during development

```bash
docker run --rm \
  -v conduit_data:/data \
  -v "$PWD":/app \
  -e CONDUIT_API_KEY \
  -e CONDUIT_BASE_URL \
  conduit-engine run examples/branching/flow.yaml
```

The per-flow image is the operator path because it installs `flow.prerequisites`
and bakes the flow into `/flow/`. The engine-image pattern is useful while
iterating, but the mounted project must already have any system prerequisites
available inside the container.

### Watch a run

`conduit watch` shows a run in the terminal: header meters for wall clock,
tokens, plan quota and the watchdog, then one row per card with its station and
state. It opens both databases read-only and writes nothing. It needs a
terminal of at least 160 by 20 cells, so pass `-it` to `docker run` or
`docker exec`:

```bash
docker run --rm -it -v conduit_data:/data branching-flow watch            # newest run
docker run --rm -it -v conduit_data:/data branching-flow watch --run <id> # one run
```

Use the image that ran the flow. `watch` reads the budgets, rework caps and
station order from the flow path recorded for the run (`/flow/flow.yaml` for a
per-flow image), and that path must exist in the watching container. From
`conduit-engine` the budgets render "not recorded".

`j`/`k` move the selection and the status line shows the selected card. `q`
quits and prints the journal schema gaps the view hit (data the War Room would
show but the journal does not record); `src/watch/schema-gaps.ts` lists them all.

---

## Environment variables reference

| Variable | Required | Description |
|----------|----------|-------------|
| `CONDUIT_API_KEY` | Yes (or `OPENAI_API_KEY`) | API key for the model gateway |
| `OPENAI_API_KEY` | Yes (or `CONDUIT_API_KEY`) | Alternative API key name |
| `CONDUIT_BASE_URL` | Yes | Base URL of the model gateway (e.g. `https://api.openai.com/v1` or `http://model:11434`) |
| `CONDUIT_FREE_MODELS` | No | Comma-separated names of models that cost nothing; see [Models that cost nothing](#models-that-cost-nothing) |
| `CONDUIT_VISION_UNSUPPORTED_ERROR_CODES` | No | Comma-separated local gateway error codes/types that should be treated as unsupported image input for multimodal calls; see [`local-openai-vlms.md`](./local-openai-vlms.md) |
| `CONDUIT_SLACK_SIGNING_SECRET` | Only for Slack ingress | Slack signing secret for webhook verification |
| `CONDUIT_STATE_DB` | No | Override the default state DB path (`/data/conduit.sqlite`) |
| `CONDUIT_HOST_LOCK_DIR` | Only for a flow with `worker.host_lock` | Absolute path of a writable folder that holds the lock files. Containers share a lock by mounting the same host folder; see [One heavy command at a time on a host](single-host-concurrency.md#one-heavy-command-at-a-time-on-a-host) |
| `HTTPS_PROXY` / `HTTP_PROXY` | No | Route outbound traffic through an egress proxy. Honoured by model/API calls **and** by the Slack Socket Mode connection. |
| `NO_PROXY` | No | Comma-separated hosts to reach directly. Matches an exact host, a domain suffix (`.slack.com`), or `*` for everything; an entry may pin a port (`slack.com:443`). |

### Models that cost nothing

A call whose provider reports no cost is recorded as unknown, never as $0. For a
model you host yourself that would make every total incomplete, so name it:

```bash
export CONDUIT_FREE_MODELS="ollama/llama3.2,qwen2.5-coder"
```

The engine reads it, so with `docker run` pass it in with `-e CONDUIT_FREE_MODELS`.
The two Compose files pass it from your shell or `.env` file.

- A call to a listed model costs 0 when the provider reports no cost. When it
  does report one, that figure is kept.
- The list applies to transform stations, critics and every harness adapter.
- A name must equal the requested model exactly: a harness station's `model:` or
  the adapter's `_MODEL`, and a transform station's `model:`. There are no
  patterns. `opencode` checks the `provider/model` of each message, so a subagent
  on another model is priced by its own. When a call names no model, the billed model the adapter reports is
  compared instead. `codex-exec` reports none, so give it a model.
- Calls already recorded do not change when the list does.

### Egress proxies

Setting `HTTPS_PROXY` routes both the engine's HTTP calls and the Socket Mode
websocket through the proxy. The setting stops nothing on its own, because a program can
ignore it. [`examples/deploy/`](../examples/deploy/README.md#the-egress-proxy) has a proxy
with a domain allowlist and the network or nftables rules that go with it. A harness gets
only the variables in its adapter's `_ENV` list, so add the proxy variables there.

`wss:`/`https:` targets prefer `HTTPS_PROXY` and fall back to `HTTP_PROXY`;
`ws:`/`http:` use `HTTP_PROXY` only. Lowercase variable names take precedence
over uppercase, matching curl. A malformed or non-`http(s)` setting (e.g.
`socks5://`, which the websocket transport cannot use) is ignored and the
connection is made directly, rather than failing the listener at startup.
