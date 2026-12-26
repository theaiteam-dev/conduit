# Single-Host Concurrency

What's safe, what's prevented, and what you (the integrator dispatching `conduit run`/`resume`
processes) still own — so you don't have to reverse-engineer it from the schema or the claim
code. This is about **multiple OS processes** sharing one `conduit.sqlite`; it is unrelated to
`--concurrency K`, which governs in-process worker parallelism *within* a single run (see
[installation.md](./installation.md)).

## What's safe today

**N concurrent `conduit run` / `conduit resume` processes against one shared state DB, each
with a distinct `--run-id`.** This is the schema-v6+ multi-run model (run namespacing): every
per-run table is partitioned by `run_id`, so two runs don't see each other's cards, journal
entries, or HITL state.

Two things make concurrent writers safe at the SQLite layer:

- **WAL mode + the atomic claim.** Every dispatch decision (`slot_occupied`, card status, WIP
  cap) is evaluated and committed inside a single `BEGIN IMMEDIATE` transaction. Two processes
  racing to claim the same card can't both win — one's transaction serializes behind the
  other's, and it re-reads a `claimed` card and moves on.
- **Bounded `SQLITE_BUSY` retry.** On top of the existing `PRAGMA busy_timeout=5000`, claim
  writes are wrapped in a bounded retry (~5 attempts, exponential backoff with jitter from
  ~50ms up to a 1s cap). Sustained write contention from other runs' processes now waits it
  out instead of surfacing a raw `SQLITE_BUSY` failure.

In short: distinct run ids on a shared DB is a supported deployment shape, not something you
need to serialize yourself.

## What's prevented

**Two processes driving the *same* run id.** This is not a supported shape — a run's cards,
lease renewals, and journal writes assume a single driving process — so it's now guarded by a
per-run advisory lease:

- The first `conduit run`/`resume` for a given run id acquires the lease (`holder_pid`,
  `lease_acquired_at` and `holder_start_time` on the `runs` table). `conduit run` takes it in
  the same insert that registers the run, so a launch killed before its engine starts still
  leaves a holder behind, and `conduit run status` reports that run as halted. A launch that
  fails after registering records the run halted and releases the lease; the row is kept, not
  deleted. When it failed (or was killed) before seeding its entry card, the run has no cards,
  `conduit run status` reports the launch as failed, and running the same `conduit run
  --run-id` command again retries it in place, in one transaction that refuses the retry as a
  lease conflict while another live process holds the lease.
- A second process invoked against the **same run id** fails fast — exit code 1, with a clear
  message naming the run id and the holding pid — instead of racing the first process or
  silently corrupting shared run state. This holds when the two launches start at the same
  moment, as duplicate webhook deliveries can: registration reads and inserts the run row in
  one transaction, so exactly one launch creates the row and takes the lease, and the other
  reads that row. If the first launch has already finished by then, the second reports the
  run's state and exits 0.
- A dead holder's lease can be reclaimed. The Linux boot ID identifies
  leases from a previous boot even when a new process has the same PID
  and start ticks. On the same boot the process start time distinguishes
  the holder from a different process using its PID.

The lease check reads PID liveness and `/proc/<pid>/stat` on the same host
as the holder. If it cannot prove a reboot and either start time is missing,
a live PID protects the lease. This includes leases recorded before schema v12.

## One heavy command at a time on a host

Two flows that each use most of the machine, such as two video renders, should not run their
heavy commands together, even when they have different state DBs or run in different
containers. Give both stations a host lock with the same name:

```yaml
  - id: render
    worker:
      kind: deterministic
      command: bun
      args: [run, render.ts]
      timeout_seconds: 3600
      host_lock: { name: heavy-render, wait_seconds: 14400 }
```

Set `CONDUIT_HOST_LOCK_DIR` to a folder that every engine on the host can write to. The lock is
`<folder>/heavy-render.lock`. Containers share it by mounting the same host folder:

```bash
# Owned by the user the engine runs as in the image.
sudo install -d -o "$(docker run --rm --entrypoint id conduit-engine -u)" /srv/conduit-locks

docker run -v /srv/conduit-locks:/locks -e CONDUIT_HOST_LOCK_DIR=/locks ... conduit-engine run /flow/a.yaml ...
docker run -v /srv/conduit-locks:/locks -e CONDUIT_HOST_LOCK_DIR=/locks ... conduit-engine run /flow/b.yaml ...
```

Do not use a world-writable folder with the sticky bit, such as `/tmp`. There Linux
(`fs.protected_regular`) can refuse to open a file that another user created when the open may also
create it, which is how `/usr/bin/flock` opens the lock file. Engines that run as different users
need a folder they can all write to, for example through a shared group. The lock file itself only
has to be readable.

Any user who can open the lock file can hold it for as long as they like, which is also what lets
`flock` take part. On a host with users you do not trust, close the folder to
them: `install -d -m 0750 -o <user> ...` when every engine runs as one user, or
`install -d -m 0770 -g <group> ...` with a group that only the engines' users are in.

The folder must be a real mount of a local host folder. A folder inside each container's own
filesystem is a different folder in each, and then nothing is shared.

What to expect:

- **A waiting card costs nothing.** It stays `ready`, uses no worker slot and spends no attempt,
  and the run's other cards continue. `timeout_seconds` covers the command only. The wait counts
  toward the run's `wall_clock_minutes`, so set that above the longest wait plus the work.
  Resumes the listener starts [share that time](./ingress-listener.md#the-budget-of-an-automatic-resume).
- **A run with a waiting card does not park.** When its other cards wait for a provider's rate
  limit, the engine keeps trying for the lock until the wall clock ends, and then the run stops
  with `budget_exceeded`. Set `wait_seconds` if a person should hear about a long wait earlier.
- **`wait_seconds` limits the wait.** When it runs out the card is held with the cause
  [`host_lock_timeout`](./run-json.md#why-a-card-stopped). Without it the card waits as long as
  the run may. A resumed run starts the wait again.
- **`conduit run status` shows who waits**, and for which lock. The `<station>.host-lock` span in
  the journal records how long the wait was.
- **The lock lasts as long as the command**, also when the engine is killed. The command holds the
  open lock file on descriptor 3. A background process the command leaves behind keeps it too.
  With [cgroup containment](./harness-containment.md) the engine ends those processes with the
  command.
- **`flock` works with it.** To keep a cron job or a manual command out of the way, wrap it:
  `flock /srv/conduit-locks/heavy-render.lock ./backup.sh`.
- **Never delete the lock file.** A program that opened the old file and one that creates a new
  one would each hold a lock of their own.

There is no order among waiters: each engine tries about once a second and the first to find the
lock free takes it. It needs Linux. `conduit run` and `conduit resume` refuse to start a flow with
a host lock when the folder is unset, missing or not writable, and `conduit doctor <flow.yaml>`
reports it. The rules are in [SPEC §4](../SPEC.md).

## What you still own

Conduit doesn't queue or bound run dispatch for you. As the integrator:

- **Process fan-out and bounding.** If you're dispatching runs from a webhook, queue consumer,
  or scheduler, you decide how many `conduit run` processes exist at once and how they're
  throttled. Conduit does not impose a ceiling.
- **Backpressure.** If your trigger volume exceeds what your host can drive, that's a dispatch
  decision on your side (queue depth, rate limiting), not something the kernel arbitrates.
- **Distinct entry-input paths per concurrently-seeded run.** Don't point two concurrently
  running, distinctly-`run-id`'d runs at the *same* `project_root` if you're re-seeding the
  entry station's input with different content for each — seeding is fail-closed (see the
  pre-public changelog's entry-seeding note: a pre-staged entry artifact that already exists with different
  content refuses the run rather than silently overwriting it). Use a per-run project root
  (`--project-root`) whenever concurrent runs seed distinct content.

## Explicit non-goals

- **Multi-host.** SQLite's single-writer model and the pid-liveness reclaim are both
  single-host mechanisms. There is no distributed claim, no network-aware lease, no support
  for `conduit.sqlite` on a network filesystem shared across hosts. An always-on, multi-host,
  multi-flow service (`conduitd`) is a deferred future-watch item — see SPEC §10A and SPEC §17
  F1 / build-order F1.
- **Containers with separate PID namespaces sharing one volume-mounted DB.**
  Lease checks see only local PIDs. An unrelated process can make a dead
  driver look alive and block recovery. A live driver in another namespace
  can also look dead. A second driver could then take its lease and repeat
  work while the first is still running. Use one active PID namespace per
  state database. To replace a container, stop it and its processes before
  starting the next container with that volume.

## Under contention

What actually happens when two processes hit the DB at once:

1. Each write attempt gets SQLite's own `busy_timeout` window (5s) to acquire its lock.
2. If that's exceeded, the bounded retry kicks in: a handful of attempts with exponential
   backoff and jitter (~50ms → 1s cap).
3. If contention persists past the retry budget, the process surfaces a loud, specific error
   naming the contention — never a silent hang, and never partial/corrupted state. WAL +
   the atomic claim mean a transaction either commits whole or doesn't commit at all.

## See also

- [installation.md](./installation.md) — `--concurrency K` (in-process worker pool), Docker
  volume mounts for `conduit.sqlite`.
- [ingress-listener.md](./ingress-listener.md) — the listener spawns one `conduit run` per
  distinct event; each spawned run gets its own run id.
- [Pre-public changelog](./history/pre-public-changelog.md) — the historical
  entries for fail-closed entry-input seeding, the run lock, and busy-retry work.
