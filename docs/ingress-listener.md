# Ingress Listener

The ingress listener is a long-lived process that accepts external events (webhook POST requests, Slack messages), runs flows on a [schedule](#scheduled-flows-type-schedule), and spawns deterministic conduit runs. It is separate from the per-run kernel—no model calls, no tick loop, just reception and forwarding.

## Overview

### What it solves

Conduit flows run in response to external triggers (a GitHub webhook, a Slack message, a set time). The listener:

1. **Receives events** from multiple sources (webhook, Slack, its own schedules)
2. **Authenticates them** (signature verification, shared secret)
3. **Deduplicates them** exactly-once—a retry of the same event never spawns two runs
4. **Recovers from crashes** before launch and resumes interrupted runs after launch
5. **Bounds recovery** by attempt cap—no unbounded retry loops
6. **Reports invalid flows at boot** and either stops or quarantines them
   according to the [allowlist mode](#flow-allowlist)

### Key guarantees

- **Deterministic dedup**: The same event_id always produces the same run (or none if duplicate)
- **Bounded recovery**: Launch retries and interrupted resumes have separate limits
- **Fail-closed auth**: Invalid signature/secret rejected before any database write
- **No model calls at rest**: Zero cost while idle
- **One spawned run per distinct event**: No accidental double-billing

## Architecture

```
External Event (webhook/Slack)
    ↓
[Adapter: verify auth, resolve route]
    ↓
[Core accept-spawn path]
  - Atomic: acceptIngressEvent (spawn_state='accepted')
  - Derive: event_id (per binding rules)
  - Build: substrate envelope (deterministic, secret-filtered)
  - Launch: conduit run via Bun.spawn
  - Mark: spawn_state='spawned' (launched) or 'failed'
  - Log: outcome to ingress_log
  - Ack: respond to the caller HERE — the run is still executing
    ↓
Conduit run launched OR logged as rejected/duplicate
    ↓
[Child exit, asynchronously]
  - Interrupted with unfinished work → stays 'spawned' for automatic resume
  - Other non-zero: spawn_state='failed' + alert + 'spawn_failed' log entry — unless
    the run PARKED behind a provider rate limit (`runs.outcome='parked'`, exit
    code 1): then the row stays `'spawned'`, a `'parked'` log entry is written,
    and the listener resumes the run once its gate passes (see Re-drive logic)
  - Clean: nothing further; the row stays 'spawned'
  - Either way: release the run slot
```

### Ack on accept

The webhook response is produced as soon as the event is accepted and its
`conduit run` child is **launched** — not when the run finishes. A response is:

| Outcome | Status | Body |
| --- | --- | --- |
| `accepted` — a run is now executing | `202` | `{"outcome":"accepted","run_id":"…"}` |
| `queued` — accepted, waiting on a free run slot | `202` | `{"outcome":"queued","run_id":"…"}` |
| `duplicate` — already handled | `200` | `{"outcome":"duplicate","run_id":"…"}`, or `{"outcome":"duplicate"}` (see below) |
| `spawn_failed` — the launch failed; the sweep owns the retry | `200` | `{"outcome":"spawn_failed"}` |

A `duplicate` carries the `run_id` of the run the original delivery started or
joined, so a caller whose first `202` was lost in transit can still find the
run. The id is read from the event's stored row, never derived from the
redelivery's body, and describes the event when the duplicate arrives:

- Unkeyed binding: always present. The run id is written with the accept,
  before the launch, so a redelivery that arrives while the first delivery is
  still launching gets it too. The run may not appear in `conduit run status`
  until that launch completes.
- Keyed binding (`run_key`): present once the event was launched as a pass,
  folded into the run's pending pass (`coalesced`), or consumed by a pass.
  Absent while the first delivery is still being routed or is queued behind
  busy run slots, since the keyed run may yet refuse it, and absent for an
  event the run refused (`pass_limit`, `run_not_appendable`), which never
  joined it. When the run refuses a pending pass (`max_passes` reached, or the
  run cannot take it), every event folded into that pass is refused with it, so
  a later duplicate of any of them names no run.
- An event accepted before ingress attribution existed has no stored run id,
  so its duplicate carries none.

Before this, the response waited on the child's **exit**, so a multi-hour render
held the HTTP socket open for hours: every real client timed out and marked
accepted work as failed. Generic providers (GitHub, Stripe) time out after
~10–30s, so they would re-deliver or mark the delivery failed as well.

### The listener process

```
[Boot]
  1. Load flow allowlist (explicit, not auto-discovery)
  2. Read channels.ingress from each flow
  3. Validate all bindings (malformed?, route collision?)
  4. Resolve alert channels per flow (channels.egress or listener-global)
  5. Re-drive recoverable events (bounded by cap)
  6. Start HTTP server (webhook and Slack Events API adapters), only when a
     served binding needs one; 127.0.0.1 unless --bind names another address
  7. Open Socket Mode connections for socket-transport Slack bindings
  8. Start the schedules: run a missed set time, and poll once per poll flow
    ↓
[Idle]
  - Accept events
  - Authenticate
  - Spawn runs
  - Log outcomes
    ↓
[SIGTERM or SIGINT]
  - Exit at once, or with shutdown_grace_seconds: start nothing new, keep
    accepting events, wait for live runs, then exit 0
    ↓
[Crash → Restart]
  - Re-drive unspawned events (bounded)
  - Resume from last clean state
```

## Configuration

### Flow allowlist

The listener serves only the flows you name. For strict startup, pass
comma-separated `name=path` entries. If any flow fails validation, the
listener stops.

```bash
conduit listen --flows webhook=webhook.yaml,slack=slack.yaml \
  --global-alert-channel '#conduit-alerts'
```

To serve valid flows while quarantining invalid ones, save the same
allowlist in `engine.yaml` and run `conduit listen --manifest engine.yaml`.
Paths resolve relative to the manifest. Startup fails if no flow survives.

```yaml
flows:
  webhook: ./webhook.yaml
  slack: ./slack.yaml
global_alert_channel: "#conduit-alerts"
```

Run `conduit listen --manifest engine.yaml --validate` to check every flow
strictly and exit without serving.

### Run settings per flow (`settings`)

The manifest can give a flow's [run settings](../SPEC.md#run-settings-settings)
values, by the flow's name under `flows`:

```yaml
flows:
  review: ./review.yaml
settings:
  review: { depth: deep, review_seconds: 1200 }
```

A value must have the type the flow declares. The environment variable named by a
setting's `env` wins over the manifest, and the manifest wins over the flow's
default. Settings are saved with the run and printed, so **do not put a secret
here**.

- A flow whose settings do not resolve, for example because a required one has no
  value or the manifest names one the flow does not declare, is quarantined with
  the reason, like any flow that fails to load. `--validate` reports the same and
  exits 1. Settings for a flow that is not under `flows` are a manifest error
  (`MANIFEST_INVALID_SETTINGS`).
- A manifest change applies after a listener restart, to new runs. A run that has
  started keeps its values: a re-drive, a human reply, a rate-limit resume and an
  interrupted-run resume all use the saved ones.
- The next pass of a [keyed run](#one-run-per-subject-run_key) takes the values of
  the manifest and environment the listener runs with at that time.

### Run backpressure (`max_concurrent_runs`)

By default the listener spawns a `conduit run` for every accepted event immediately — N
simultaneous events means N concurrent runs. Against a serial model endpoint that is a
thundering herd: every transform queues behind every other, hits its station timeout, and
the burst grinds into redrive-cap exhaustion.

`max_concurrent_runs` caps how many spawned runs are in flight at once, listener-wide
(across all hosted flows — the model box is the shared bottleneck):

```bash
conduit listen --manifest engine.yaml --max-concurrent-runs 1
```

or in the engine manifest:

```yaml
flows:
  pic-edit: ./flows/pic-edit/flow.yaml
max_concurrent_runs: 1
```

Precedence: `--max-concurrent-runs` flag > manifest `max_concurrent_runs` >
`CONDUIT_MAX_CONCURRENT_RUNS` env. Omitted → unlimited (the original behavior).

Events beyond the cap are still accepted and recorded (`ingress_events` row in
`'accepted'`, ingress_log outcome `'queued'`) — nothing is dropped, and the provider gets
its ack. Queued events launch **in arrival order** as slots free: a completed run kicks
the re-drive sweep immediately, so a `max_concurrent_runs: 1` burst of 8 photos processes
serially back-to-back with no interval wait. Because queued rows are ordinary `'accepted'`
rows, a listener crash loses nothing — boot re-drive picks the queue back up.

Queueing is not a spawn attempt: a queued event's `spawn_attempts` is untouched until it
actually launches, so the redrive cap still bounds real launches only.

**HITL resumes participate opportunistically — and deliberately bypass the cap under
saturation.** A reply-triggered `conduit resume` claims a run slot when one is
free, so accounting stays honest in the common case. When every slot is busy it proceeds
anyway: a pick resumes work that was already admitted once, arrives at human latency, and
a human's selection queueing behind a photo backlog would read as a broken reply loop. So
under saturation the true process count can exceed `max_concurrent_runs` by the number of
in-flight resumes. A second concurrent resume for the *same* run is suppressed (logged
`'duplicate'`) — the double-driver guard; the run lease remains the backstop for resumes
that bypassed the gate. While the listener is
[shutting down](#stopping-the-listener-shutdown_grace_seconds) no resume starts, and the
next start launches it.

### Stopping the listener (`shutdown_grace_seconds`)

By default a SIGTERM or SIGINT stops the listener at once. In a container or a systemd
unit that also ends the runs it started. The next start
[resumes them](#crash-recovery), but the station that was running starts again from the
beginning.

`shutdown_grace_seconds` in the engine manifest makes the listener wait for its runs
instead:

```yaml
flows:
  pic-edit: ./flows/pic-edit/flow.yaml
shutdown_grace_seconds: 3600   # default 0: exit at once
```

After the first SIGTERM or SIGINT the listener:

1. **Starts nothing new**: no launch, re-drive, resume, keyed pass, scheduled run or
   poll, including from a sweep that was already running. A running poll script is killed.
2. **Keeps accepting events.** An event is saved as `accepted` and answered `queued`, as
   when every run slot is busy. A Slack reply to a question is saved too. The next start
   launches the events and resumes the answered runs.
3. **Waits for its live runs**, up to the limit. At the start and once a minute it logs
   each run's id, flow and running stations.
4. **Does not wait for a run that only waits on a rate limit or a host lock.** When every
   unfinished card is behind a provider's limit, waits for a
   [host lock](./single-host-concurrency.md#one-heavy-command-at-a-time-on-a-host), or
   depends on a card that does, the run has no work to lose. The listener ends it, and the
   next start resumes it. The wait for a host lock, and its `wait_seconds`, start again, with what is
   left of the run's [wall clock](#the-budget-of-an-automatic-resume). Each
   such restart counts as an interrupted resume, and three without progress stop the
   automatic recovery, as in [Crash recovery](#crash-recovery). When the wait ends in the
   moment before the listener ends the run, the work that just started is interrupted, like
   that of any run ended here.
5. **Exits 0** when there is nothing left to wait for. When time runs out it lists the
   runs still going, ends them and exits 0. It gives them and their subflow children up
   to 5 seconds to stop their commands, and logs what has not exited by then. The next start resumes them, subject to the checks in
   [Crash recovery](#crash-recovery). A run on a host without cgroup containment needs a
   container or host restart, or a manual resume.

A second SIGTERM or SIGINT ends the runs and exits at once.

The listener waits only for runs it started. It does not wait for a run started from the
command line, or for one that a previous listener left behind.

**The platform's own limit must be longer.** Docker, Podman, systemd and Kubernetes all
kill the process some time after the first signal, by default after 10 to 90 seconds.
Set their limit at least 30 seconds above `shutdown_grace_seconds`. For a grace of 3600:

| Platform | Setting |
|---|---|
| Docker | `docker run --stop-timeout 3630`, or `docker stop -t 3630` |
| Docker Compose | `stop_grace_period: 3630s` |
| Podman | `podman run --stop-timeout 3630`, or `podman stop -t 3630` |
| systemd | `TimeoutStopSec=3630` and `KillMode=mixed` |
| Kubernetes | `terminationGracePeriodSeconds: 3630` |

If the platform kills the listener first, the runs are interrupted and the next start
resumes them, as without the setting.

- **systemd needs `KillMode=mixed`.** The default, `control-group`, sends SIGTERM to every
  process in the unit, station commands included, so the runs stop at once and there is
  nothing to wait for. The next start resumes them. `mixed` sends SIGTERM to the listener
  alone and kills what is left when the listener has exited. When systemd runs Podman, set
  Podman's stop timeout as well: `podman stop` is what the unit waits for.
- **In a container the listener must get the signal.** The engine image's `tini` passes it
  to it. End your own entrypoint script with `exec`, or the shell gets the signal and the
  listener does not.
- **In a terminal**, Ctrl-C starts the wait and a second Ctrl-C ends it. With the setting
  above 0 each run has its own session, so Ctrl-C does not reach it. Closing the terminal
  ends the listener and its runs. If the listener is killed with SIGKILL outside a
  container or unit, its runs keep going, as they do without the setting.
- **Kubernetes** stops routing Service traffic to a pod that is terminating, so webhooks
  sent during the wait usually do not reach the listener and the sender must retry. Use
  the `Recreate` strategy, because [one state database takes one
  listener](./single-host-concurrency.md#explicit-non-goals).

### HTTP server: when it starts and where it binds (`--port`, `--bind`)

The listener starts an HTTP server only when a served flow has a binding that
receives events over inbound HTTP: a `webhook` binding, or a `slack` binding on
the Events API transport (`transport: events`, the default). When every served
binding is Slack Socket Mode (`transport: socket`) or a schedule, it opens no port
at all: Socket Mode is outbound-only, and a schedule receives nothing. A flow quarantined at boot does not count.

When the server starts, it binds `127.0.0.1` on port 3000 by default. Change
the port with `--port <n>` and the address with `--bind <addr>`:

```bash
# Loopback only (the default): reachable from this host, for example by a
# reverse proxy on the same machine.
conduit listen --manifest engine.yaml --port 8080

# Every IPv4 interface: needed when another host, or a published Docker port,
# must reach the listener directly.
conduit listen --manifest engine.yaml --port 8080 --bind 0.0.0.0
```

The startup log line states which case applied:

```
conduit listen: no HTTP listener (no served flow receives events over HTTP)
conduit listen: serving ingress on http://127.0.0.1:8080 (loopback only by default; pass --bind 0.0.0.0 to accept connections from other hosts)
conduit listen: serving ingress on http://0.0.0.0:8080 (--bind 0.0.0.0)
```

When no binding needs HTTP, an explicit `--port` or `--bind` is reported on
stderr as ignored, in one line naming the flags that were passed. The default
port never triggers it:

```
conduit listen: --bind 0.0.0.0 ignored: no served binding needs an inbound HTTP port
conduit listen: --port 8080 ignored: no served binding needs an inbound HTTP port
conduit listen: --port 8080 and --bind 0.0.0.0 ignored: no served binding needs an inbound HTTP port
```

**In a container, the default is not reachable from outside.** On Docker's
default bridge network, a published port is forwarded to the container's network
interface, not to its loopback, so a
listener bound to `127.0.0.1` inside the container cannot be reached through
`-p 8080:8080` or a compose `ports:` entry. A containerised listener that
receives webhooks or Slack Events API requests must pass `--bind 0.0.0.0`, and
the host side of the port mapping then decides who can reach it: publish it on
the host's loopback (`-p 127.0.0.1:8080:8080`) when a reverse proxy on the same
host terminates TLS. `docker-compose.operator.yml` passes `--bind 0.0.0.0` for
this reason. A container with only Socket Mode and schedule bindings needs neither `--bind` nor a published
port.

Before #44 the server always started and always bound `0.0.0.0`. See the
CHANGELOG upgrade note.

### Per-flow binding declaration

Declare one `channels.ingress` mapping per flow. The listener rejects a
list at boot with `UNKNOWN_INGRESS_TYPE`, even if the file passes
`conduit explain`. To serve both examples below, put each binding in its
own flow file and list both flows in the [allowlist](#flow-allowlist).

In `webhook.yaml`, the webhook reads a delivery ID from a request header.

```yaml
channels:
  ingress:
    type: webhook
    route: /webhook/github
    auth: { type: hmac, secret_env: GITHUB_WEBHOOK_SECRET }
    event_id: { from: header, name: X-GitHub-Delivery }
```

In `slack.yaml`, use this block for Slack Socket Mode. The app token
authenticates the outbound connection.

```yaml
channels:
  ingress:
    type: slack
    transport: socket
    channel: C-STUDIO
    app_token_env: SLACK_APP_TOKEN
    event_id: { from: json_path, path: $.event_id }
```

### Event ID derivation

How does the listener derive a stable `event_id` (used for dedup)?

| Source | Mode | Example |
|--------|------|---------|
| **header** | Named HTTP header | `X-Idempotency-Key: abc123` → event_id = `abc123` |
| **json_path** | Path in JSON body | body `{"event_id": "evt_789"}` → event_id = `evt_789` |
| **content_hash** | SHA256 of body | deterministic hash of request body |
| **require** | Strict mode | Event rejected if ID cannot be derived |

### Smart defaults

- **Slack**: Defaults to `body.event_id` (Slack's native event ID)
- **Webhook** (no explicit source): Probes well-known headers in order:
  1. `X-Conduit-Delivery-Id`
  2. `Idempotency-Key`
  3. `X-GitHub-Delivery`
  4. `X-Shopify-Webhook-Id`
  5. `X-Request-Id`
  6. `body.id` (Stripe-style)
  7. **Fallback**: Content-hash with one-time degraded-dedup warning

### Auth

#### Webhook (mandatory shared secret)

```yaml
auth:
  type: hmac
  secret_env: WEBHOOK_SECRET
```

Verification: HMAC request body signature (algorithm depends on provider; webhook.ts verifies the request matches expected signature).

#### Slack Events API (request signing)

Set `CONDUIT_SLACK_SIGNING_SECRET` in the environment of `conduit listen`
before starting it. The listener reads this app-wide signing secret at
startup and warns if it is missing. Slack signing uses no per-flow
`secret_env`. Socket Mode uses an app token instead.

```yaml
auth:
  type: signing
```

The listener reads `X-Slack-Request-Timestamp` and rejects requests more than
five minutes from its clock. It checks `X-Slack-Signature` against the Slack
v0 signature computed over `v0:<timestamp>:<raw_body>` with HMAC-SHA256.

#### Authentication failures

For a missing or invalid signature, the listener returns 401 and logs
`rejected_auth`. It does not accept the event or start a run.

#### Slack Socket Mode (`transport: socket`)

No per-request verification exists on this transport — the outbound wss
connection itself is the auth, established by `apps.connections.open` with the
app-level token named in `app_token_env`. Guard that token accordingly.

Boot is fail-loud, not fail-closed-at-runtime (a socket client has no request
to reject — an unset token would just retry-loop `invalid_auth` forever):

- `MISSING_APP_TOKEN` — the binding declares `transport: socket` without `app_token_env` (validation)
- `MISSING_APP_TOKEN_SECRET` — `app_token_env` names an env var that is not set (listener boot)
- `SOCKET_SEAM_UNAVAILABLE` — a socket flow is configured in an environment with no Socket Mode I/O

Everything after delivery is shared with the webhook transport: the same
channel→flow routing, event-id derivation, dedup ledger, and accept/spawn path.
Envelopes are acked (`envelope_id` echoed) *before* processing — the Socket
Mode equivalent of the fast HTTP 2xx; unacked envelopes are redelivered by
Slack and absorbed by dedup. Connection lifecycle: Slack recycles connections
(~hourly, `disconnect: refresh_requested`) — the replacement is opened before
the old socket closes; unexpected drops reconnect with 1s-doubling backoff
(30s cap); `disconnect: link_disabled` (app disabled) is terminal and logged,
never retried. Flows sharing one app token share one connection.

### Substrate mapping (optional)

Optional JSON-path projection—transform the event into a custom substrate shape:

```yaml
event_id:
  from: header
  name: X-Delivery-Id
substrate:
  message: $.text
  user_id: $.user.id
  timestamp: $.ts
```

Result: The spawned run's substrate carries only the fields named in the mapping (extracted via JSON path from the event).

Numeric path segments index into arrays, which is how array-shaped webhook
payloads (Slack `files[]`, GitHub `commits[]`, Stripe `lines.data[]`) are
projected:

```yaml
substrate:
  file_url: $.body.event.files.0.url_private_download
  thread_ts: $.body.event.ts
```

Indices must be canonical non-negative integers (`0`, `1`, `12` — no leading
zeros). An out-of-range index, like any other unresolvable path, yields the
field present with value `null`. The same dialect applies to
`event_id: { from: json_path }` paths — but note those resolve against the
request **body** directly, not the envelope, so drop the `$.body` prefix
(`$.event.files.0.id`, not `$.body.event.files.0.id`).

### Event filter (`when`)

A webhook binding may declare `when`: a list of conditions, all of which an
event must meet to be accepted. Each condition names one subject, a `header`
(matched case-insensitively) or a `json_path` into the request body, and one
test:

```yaml
when:
  - { header: X-GitHub-Event, in: [pull_request_review, issue_comment] }
  - { json_path: $.action, not_in: [deleted] }
  - { json_path: $.pull_request.number, present: true }
```

- `in` / `not_in` compare the resolved value as a string against a non-empty
  list (numbers and booleans in the list are written as their string form).
- `present: true|false` asks whether the subject exists and is not null,
  whatever its type. An object counts: GitHub marks an `issue_comment` on a
  pull request with an object at `$.issue.pull_request`, so
  `{ json_path: $.issue.pull_request, present: true }` keeps PR comments and
  drops comments on plain issues.
- For `in` and `not_in`, only a string, number, or boolean counts as
  resolved. An object, array, null, or missing value is in no list: `in`
  fails, `not_in` holds.
- Values are compared as strings. A resolved `42` or `"42"` matches both
  `in: [42]` and `in: ["42"]`, and `true` or `"true"` matches both
  `in: [true]` and `in: ["true"]`. Headers are always strings, so a typed
  comparison could not apply to every subject. `when` filters a delivery
  that has already passed auth; it is not access control.

A non-matching event is answered `200 {"outcome":"filtered"}` so the provider
does not retry it, logged `filtered`, and never written to `ingress_events`.
`when` works with or without `run_key`. Boot rejects a malformed condition
(`INVALID_WHEN`) and `when` on a slack or cli binding (`WHEN_UNSUPPORTED_TYPE`).

### One run per subject (`run_key`)

By default every delivery starts its own run (the run id is derived from the
event id). A webhook binding may instead declare `run_key`: the ordered parts
that identify the external subject an event is about. Every event with the
same key belongs to ONE run, and each event after the first becomes the next
**pass** of that run.

```yaml
channels:
  ingress:
    type: webhook
    route: /hooks/pr-review
    auth: { type: hmac, secret_env: GITHUB_WEBHOOK_SECRET }
    event_id: { from: header, name: x-github-delivery }   # delivery dedup, unchanged
    when:
      - { header: X-GitHub-Event, in: [pull_request_review, issue_comment] }
    run_key:
      - { json_path: "$.repository.id" }
      - { json_path: ["$.pull_request.number", "$.issue.number"] }
    max_passes: 10          # optional; absent = unlimited
```

- Each part is `{ json_path: <path> }`, `{ json_path: [<path>, ...] }`
  (alternatives: the first that resolves to a non-empty scalar within the
  512-character limit wins; an alternative over that limit is skipped like an
  unresolved one, so a later, shorter alternative can still resolve the part),
  or `{ header: <name> }`. Paths use the same `$.` dialect as `substrate`,
  rooted at the request body.
- Only non-empty scalar values count. If any part does not resolve, the event
  is refused: `400`, logged `rejected_run_key`, never accepted. There is no
  content-hash fallback, since a fallback key would quietly give the event a
  run of its own. A part is refused the same way when every alternative is
  either unresolved or over 512 characters.
- The run id is `igk-<flow>-<hash>`, where the hash covers the flow id and the
  ordered parts, so two flows keyed on the same subject never share a run.
  Leave out anything that changes as the flow works (a head SHA, for a flow
  that pushes).
- `when` is webhook-only. `run_key` and `max_passes` also work on a
  [poll](#poll-for-work-with-a-script). On a slack or cli binding all three
  fail boot (`RUN_KEY_UNSUPPORTED_TYPE`, `WHEN_UNSUPPORTED_TYPE`,
  `INVALID_MAX_PASSES`). `max_passes` also requires `run_key`.
- A keyed binding's `substrate` may not name `run_key`, `pass`, `events` or
  `events_truncated` (`RESERVED_SUBSTRATE_FIELD`): the listener stamps all
  four onto every keyed pass's substrate (see below). Unkeyed substrates are
  unchanged.

Delivery dedup is unchanged: a retried delivery is still a `duplicate`. What
an accepted keyed event does depends on its run:

| Run state | What happens | Logged |
|-----------|--------------|--------|
| No run yet | Launch pass 1 (`conduit run --run-id <keyed id>`) | `accepted` |
| A pass is in flight (launching, running, resuming, queued behind busy slots) or the run is parked or awaiting automatic recovery | The event is folded into the run's **pending** pass | `coalesced` |
| Automatic recovery stopped | Refuse new events and keep any pending pass until manual recovery | `run_not_appendable` |
| Holding a card for a human (HITL pick, integrity hard-pause) | The event becomes the pending pass; the channel is told once that events are waiting | `coalesced` |
| Previous pass concluded: every card in `done` or `scrap`, none held | Launch the next pass (`conduit run --append-pass`) | `accepted` |
| Concluded, `max_passes` reached | Nothing launched | `pass_limit` |
| Stopped with unfinished cards (the andon halted it mid-pass) | Nothing launched | `run_not_appendable` |
| A pass already consumed this event (a re-drive of a launch whose exit was lost) | Nothing launched; the event is marked `spawned` | `already_applied` |

A pass that scrapped has concluded, so the subject keeps taking passes: an
unattended loop treats a scrapped pass as a bad outcome, not a stuck run. When
a pass exits non-zero after concluding that way, its event stays `spawned` (it
is not re-driven as a fresh pass), the log records `pass_failed` with the
reason, the channel is alerted, and the pending event launches as usual. Only
a non-zero exit that leaves the run unable to take a pass marks the event
`failed` for the re-drive sweep.

When a pass's child exits, the pending event (if any) launches as exactly one
more pass: six review comments posted during one pass produce one trailing
pass. That pass covers all six. Its substrate's top-level fields are the
latest event's, and four more fields describe the pass:

| Field | Value |
|-------|-------|
| `run_key` | The resolved key parts |
| `pass` | The pass number |
| `events` | Every event the pass covers, oldest first, the latest last. Each entry is `{ event_id, received_at, substrate }` |
| `events_truncated` | `true` when the list was cut. It holds at most 50 events and 64 KiB, and the whole stamped substrate, including the latest event's own fields, is kept under 100 KiB, so a large substrate leaves less room for `events`. The oldest are dropped first |

A flow reads `events` to act on each change. It needs to fetch the subject's
state from its source only when `events_truncated` is true.

The kernel records which events each pass consumed. The listener passes the
covered event ids to `conduit run` as `--pass-event`, and the kernel writes
them to `run_pass_events` in the same transaction that seeds the pass's entry
card. Before launching an event, the listener checks that table. If the
listener lost a pass's exit (the child's handle was lost, or the listener
restarted) and the sweep picks the event up again, the event is marked
`spawned` and logged `already_applied` instead of running a second time.

The periodic sweep also drains pending passes, which is how a pending
pass survives a listener restart and follows a park, interruption or HITL reply. A
pass that loses the run lease to another driver (exit 75) becomes pending
rather than failed.

A `pass_limit` or `run_not_appendable` refusal, and events waiting on a held
run, alert the channel **once per run**, not once per event; every event is
still logged. The flag clears when a pass launches, so a run that is repaired
and blocks again is reported again. The listener resumes an interrupted pass before
draining the pending pass. A manual resume is needed if recovery stops. For a normal
human selection, the reply resumes the run and its pending pass follows.

Passes take a run slot like any launch and never bypass `max_concurrent_runs`.
Their slot is registered per run, so two launches for one run never overlap.
The run's token budget (`budgets.run.max_tokens`) is a ceiling over all its
passes: each pass may spend only what earlier passes left (cache reads and
writes weighted per adapter, as the run budget counts them), and a run with none
left refuses the next pass. `conduit resume` of a run that has taken more than
one pass applies the same ceiling, and refuses the resume when nothing is left.
`budgets.run.max_cost_usd` is shared by the passes in the same way. The wall-clock budget applies to each pass on its
own. Card, checkpoint, and journal state are per card, so a pass never replays
an earlier pass's work; a fan-out in a later pass must propose child ids the
run has not used (a reused id holds the parent with `child_id_collision`).
Per-run keyed state (key, `max_passes`, pending event, alert flag) is kept in
the `ingress_keyed_runs` table, and which pass consumed each event in
`run_pass_events`.

### Scheduled flows (`type: schedule`)

A flow with a `schedule` binding is started by the listener itself. It either
runs at set times, or polls: at set times the listener runs a script, and
starts one run for each new item the script prints. The listener must be
running for either to happen, and `conduit run <flow>` still runs the flow by
hand.

`cron` has five fields (minute, hour, day of month, month, day of week) or is one
of `@hourly`, `@daily`, `@midnight`, `@weekly`, `@monthly`, `@yearly` and
`@annually`. When a pattern limits both the day of month and the day of week, a
day that matches either one counts, as in other cron programs. `timezone` is
required and is an IANA name such as `America/New_York`.

`conduit listen --validate` prints the next three times of each scheduled flow in
its own timezone, and the listener prints the next one when it starts. It opens
no HTTP port for these flows.

#### Run at a set time

```yaml
channels:
  ingress:
    type: schedule
    cron: "30 7 * * *"
    timezone: America/New_York
```

The run's input is an event like any other, with the body
`{ "scheduled_for": "2026-01-15T12:30:00Z" }`, in UTC. Use that time, not the
clock, to decide which day a report covers, because a run can start late. A
[`substrate`](#substrate-mapping-optional) mapping can read it as
`$.body.scheduled_for`.

- **The first start runs nothing.** The listener notes the time it first sees the
  flow and runs only later times. A changed `cron` or `timezone` counts as a
  first start.
- **Times missed while the listener was down run once**, for the latest missed
  time.
- **When every run slot is busy** the run waits as `accepted`, like a webhook
  event.
- **When the flow's previous scheduled run has not ended**, the new one is skipped
  and logged as `skipped_overlap`:

| Previous scheduled run | New run |
|---|---|
| Queued, running, or parked behind a rate limit | Skipped |
| Interrupted, and the listener will resume it | Skipped |
| Its launch failed, and the listener will launch it again | Skipped |
| Holding a card for a person, and its driver has exited | Starts |
| Halted, for example on its budget, or its automatic recovery stopped | Starts |
| Finished | Starts |

A run whose driver is still working counts as running, also when one of its cards
already waits for a person.

Whether an interrupted run still blocks depends on the listener's
[automatic recovery](#crash-recovery). A resume gets only what is left of the
run's [budget](#the-budget-of-an-automatic-resume). Once the budget is spent, or
three resumes made no progress, recovery stops and the next scheduled time runs.
A run started by hand does not block a scheduled one.

#### Poll for work with a script

```yaml
max_concurrent_runs: 1          # in the engine manifest
```

```yaml
security:
  bash: { allow: [bun] }        # must include the poll command
channels:
  ingress:
    type: schedule
    cron: "*/15 * * * *"
    timezone: America/New_York
    poll: { command: bun, args: [sweep.ts], timeout_seconds: 60 }
    event_id: { from: json_path, path: $.id }
    # optional
    run_key: [{ json_path: $.repo }, { json_path: $.number }]
    max_passes: 10
    substrate: { repo: $.body.repo, number: $.body.number }
```

The script prints a JSON array of objects to stdout, the most important item
first, and its logs to stderr. An empty array means there is no work.

```json
[{ "id": "acme/site#12@3f2c", "repo": "acme/site", "number": 12 }]
```

- **Each new item starts one run**, in the order printed, while run slots are
  free. The item is the event body. Items that find no free slot are not saved.
  When a slot frees, the script runs again and decides afresh what comes first.
  With one slot, a poll that prints A, B and C starts A. If the script prints D,
  B and C when A has ended, D is next.
- **An item's id is remembered for good**, also across restarts. An item with a
  known id is left alone, whatever happened to its run. Put what makes the work
  new into the id, such as a commit or a date. **An id that changes on every
  poll starts new runs without end**, because a poll follows each run that frees
  a slot. `event_id: { from: content_hash }` uses the whole item, so an item
  with a changing field, such as the current time, is new every time.
- **Without a run limit the flow does not load** (`POLL_NEEDS_RUN_LIMIT`). Set
  `max_concurrent_runs`, `--max-concurrent-runs` or `CONDUIT_MAX_CONCURRENT_RUNS`.
- **When the script runs.** At each `cron` time, once when the listener starts,
  and when a slot frees after an earlier poll left items behind **because no slot
  was free**. An item left because its `run_key` run is busy starts no extra poll.
  The script does not start while every slot is busy, and one flow never runs two
  polls at once: a `cron` time that comes while the script is running is dropped. Saved work, such as a queued
  webhook, takes a free slot before a poll does. When several flows wait, the
  one that has waited longest polls first. A webhook can take the last slot
  while a script runs. The items are then left for the next poll.
- **How the script runs.** In the flow's project root, also when the flow uses
  `workspace: per_run`, with the same rules as a deterministic station: the
  command must be in `security.bash.allow`, no shell syntax, and its processes
  are killed at the timeout (default 60 seconds). It gets the flow's
  [settings](#run-settings-per-flow-settings) as `CONDUIT_SETTING_<NAME>`, with
  the values a run started by the listener gets. What it writes to stderr is
  shown only when it fails.
- **`run_key` and `max_passes`** work as for a [webhook](#one-run-per-subject-run_key),
  with one difference: while the item's run is in flight, parked or waiting for a
  person, the item is left unsaved instead of joining a pending pass. The next
  poll after that run ends, at the latest at the next `cron` time, finds the item
  again and starts the next pass. An item that the run refuses, for example at
  `max_passes`, is saved as refused and not tried again.
- **An item without a usable id** (a non-empty string or a number, at most 512
  characters) is skipped and logged as `rejected_malformed`. One without a run
  key is logged as `rejected_run_key`. The other items still start.

**When a poll fails.** A non-zero exit, a timeout, more than 1 MiB on stdout or
anything other than an array of objects is a failed poll, and so is a script that
could not start. It starts no runs, is logged as `poll_failed`, and runs again at
its next time. The flow's channel gets one alert at the first failure and one when
the poll works again, also when the listener restarts in between. A successful poll
that starts nothing is not logged. The `ingress_schedules` table in the state
database shows when each poll last ran, its result and the number of items.

#### When the clocks change

| Hour field | Example | Clocks go forward | Clocks go back |
|---|---|---|---|
| Names hours | `30 2 * * *` | A time that does not exist runs at the first minute after the gap, once | A time that happens twice runs the first time only |
| Starts with `*` | `*/15 * * * *` | Runs at every matching minute that exists | Runs in both of the repeated hours |

#### Stopping the listener

On SIGTERM or SIGINT the listener starts no scheduled run and no poll, and kills
a poll script that is running, with or without
[`shutdown_grace_seconds`](#stopping-the-listener-shutdown_grace_seconds). The
script must therefore be safe to stop at any point. The next start polls again and
catches up on a missed set time.

#### Load errors

`conduit explain`, `conduit run` and `conduit listen` all report these, except
`POLL_NEEDS_RUN_LIMIT`, which only the listener can check. With a manifest, only
the flow at fault is quarantined.

| Code | Cause |
|---|---|
| `INVALID_CRON` | `cron` is missing, does not parse, or never matches a date |
| `INVALID_TIMEZONE` | `timezone` is missing or not an IANA name |
| `INVALID_POLL` | `poll` has a bad field, a `timeout_seconds` that is not a positive whole number, shell syntax, or a command outside `security.bash.allow` |
| `MISSING_EVENT_ID_SOURCE`, `INVALID_EVENT_ID_SOURCE` | A poll without `event_id`, or one that is not `json_path` or `content_hash` |
| `INVALID_RUN_KEY`, `INVALID_MAX_PASSES`, `RESERVED_SUBSTRATE_FIELD` | As for a webhook |
| `SCHEDULE_FIELD_WITHOUT_POLL` | `event_id`, `run_key` or `max_passes` without `poll` |
| `SCHEDULE_UNSUPPORTED_FIELD` | `route`, `auth`, `when`, `channel`, `transport`, `app_token_env`, or an id or key read from a header |
| `SCHEDULE_FIELD_UNSUPPORTED_TYPE` | `cron`, `timezone` or `poll` on another binding type |
| `POLL_NEEDS_RUN_LIMIT` | A poll and no limit on concurrent runs |

A flow has one ingress and one `cron`. For a flow that also needs a webhook or a
second schedule, list two flow files.

### Cleaning up run folders (`retention`)

Once a day the listener removes old run folders of each served flow that has a
[`retention`](../SPEC.md#removing-old-run-folders-retention) block. A flow without the block
loses nothing. The first pass runs when the listener starts, unless one ran in the last 24
hours. Each pass is a child process, `conduit runs prune <flow.yaml>`, so a large folder
does not delay an event. It takes no run slot. Its report goes to the listener's stderr,
one line per run. When the listener stops, the pass stops too: the folder being removed is
finished if there is time, and the next start runs the pass again. When another process
is already pruning the flow, the next sweep tries again.

The flow's [alert channel](#alerts) gets at most one alert per daily cleanup, when any of
these is true:

- It removed nothing, and more than ten runs that are past their limit had to be kept.
- The folders still use more than `max_size_gb` afterwards.
- The flow sets `max_size_gb`, and a directory in a run folder could not be read, so its
  size is not known.
- It failed.

Run `conduit runs prune <flow.yaml> --dry-run` to see why
each run is kept.

A keyed run whose files were removed still takes its next event as a new pass, with only
the files that match `keep`. A flow that keeps a checkout between passes must be able to
create it again.

## The durability ledger

### ingress_events table

Records every event ever seen. Columns:

- `event_id` (TEXT, PRIMARY KEY): Stable event identifier
- `received_at` (INTEGER): Timestamp of arrival
- `spawn_state` (TEXT): One of `accepted | spawned | failed`
- `spawn_attempts` (INTEGER): Number of spawn attempts (bounded by cap)

`spawned` means **launched**, not "ran to a clean exit." A run that
loses its driver after seeding stays `spawned` for automatic resume. A
launch failure moves the event to `failed` for bounded re-drive. A run that **parks** behind a provider rate
limit (its own row says `status='halted', outcome='parked'`) also exits
non-zero but is not a failure: it stays `spawned` and is **resumed**, never
re-driven — a park is a run-level fact on the `runs` row, not a launch state.

### State machine transitions

```
         Initial receive
              ↓
      acceptIngressEvent
              ↓
       spawn_state='accepted'
         spawn_attempts=0
              ↓
    [Spawn attempt] (incrementSpawnAttempts → 1)
        /        \
   Launched    Launch failed
      ↓            ↓
   'spawned'     'failed'
      ↓            ↓
 [child exits] (try again, bounded)
   /      \
 code 0   code≠0 → 'failed' (+ alert, bounded re-drive)
   ↓          ↳ interrupted with work left → stays 'spawned' for resume
   ↓          ↳ run parked (runs.outcome='parked') → stays 'spawned'
 (done)         (+ 'parked' log entry, one informational alert,
                 `conduit resume` from the sweep once the gate passes)
```

### Re-drive logic

At startup and on each sweep, `redriveOnBoot` first checks for a dead
driver that never seeded a card. It puts that event back in `failed` and
keeps its launch count. A failed event with unfinished work and a recorded dead
driver goes to the resume step below, even at the launch cap. Repeating
`conduit run --run-id` for an existing run can print its state and exit
zero without doing any work.

For launches, the listener follows these steps.

1. List all rows where `spawn_state IN ('accepted', 'failed')` AND `spawn_attempts < CAP`
2. For each row:
   - Increment `spawn_attempts` (before the spawn)
   - Re-invoke the core spawn path
   - Mark `'spawned'` on success, or `'failed'` on failure
   - On failure, fire the alert seam — same payload and channel resolution as
     the hot path (the flow's first egress target, else the listener-global
     channel); a pre-v9 row with no flow attribution alerts on the global
     channel as `flow=unknown`
   - Log outcome as `'redriven'` to ingress_log

   Unless it parked or was interrupted, a re-driven child that exits non-zero gets the same treatment from its
   exit watcher: `'failed'` + alert (`re-driven run exited with code N`) +
   a `'spawn_failed'` log entry. Alerting is best effort and fire-and-forget —
   the alert is started but never awaited, so neither a throwing alert seam nor
   one whose promise never settles blocks the mark, the log entry, or the
   run-slot release.

3. Rows at-cap or with permanent failures are **not** re-driven. A permanent
   failure is the loudest case: the row is excluded from every future sweep, so
   its alert is the only thing that will surface the event again.

**Interrupted runs.** After launch retries and due parks, the listener
starts `conduit resume <flow> --run <id>` for interrupted runs, oldest
event first. Before starting a replacement driver, it checks that the
recorded flow name and path match a binding that passed validation.
Removed, changed or quarantined bindings stop recovery and trigger one
alert. It then drains pending keyed passes. Each resume takes one
run slot until the child exits. A full pool defers the rest. A launch or
resume already in flight for this event or run also defers recovery,
including a human reply that bypassed a full pool. The listener starts
serving without waiting for the children to finish. `listen --validate`
skips all these steps.

Every resume the listener starts shares the run's budget, as
[The budget of an automatic resume](#the-budget-of-an-automatic-resume)
describes. The three-attempt limit counts consecutive interruptions without
progress, and the budget ends a run that makes progress between them.

**A sweep error does not stop the listener.** The periodic sweep and the sweep
a freed run slot kicks run detached from any request, so each has an error
boundary. A row that throws (for example `incrementSpawnAttempts` failing with
`database or disk is full`) is logged `'sweep_error'` with its event id, and
the sweep goes on to the next row; a snapshot that cannot be read is logged
`'sweep_error'` with no event id. Both log writes are best effort. The first
failed sweep of a run of failures fires one alert on the listener-global
channel (`flow=unknown event=redrive-sweep`); later failures do not alert again
until a sweep succeeds. After a failed sweep that made no progress (its
snapshot could not be read, or every row it reached threw), slot-release kicks
are ignored until the next interval tick, which sweeps again, so a full disk is
retried once per interval rather than on every child exit. A sweep that
launched or recorded some row despite an errored row does not back off. The boot re-drive has the
per-row boundary too, but a snapshot that cannot be read at boot still fails
the boot. A `'sweep_error'` reason, in the log and in the alert, is cut to 500
characters. Every launch path (the hot path, the sweep and a keyed pass) hands
a launched child to its exit watcher before it writes `spawned` and the log
row, so a storage error in those writes leaves the run slot held until the
child exits, and the watcher still records a non-zero exit.

**Parked runs are resumed, not re-driven.** A run that halted behind a provider
rate limit exits 1, but its `runs` row reads `status='halted', outcome='parked'`
and its cards are `ready` behind a future `release_at`. Both exit watchers
check that (the runs row, confirmed against the cards) before marking failed:
a parked run keeps its row `spawned`, writes a `'parked'` log entry naming the
run id and the gate (ISO-8601 UTC), and fires one informational alert per
event (the first park only — a long reset is chunked into several park cycles
and the channel should not hear each one; a cap that never clears ends loudly
instead, see below). It is never re-driven — `conduit run --run-id <existing>` only prints
the run's state — so `spawn_attempts` is untouched.

After the boot re-drive, and again after every periodic sweep (the same
schedule and the same slot-release kick — no second timer), the listener
resumes every parked ingress run whose gate has passed with
`conduit resume <flow.yaml> --run <runId>`, soonest gate first. Resumes draw
from the run-slot pool **without** the HITL bypass: a rate limit is exactly
the wrong moment to let N parked runs stampede a saturated model box, so the
first run to find no free slot ends the sweep and the rest wait for the kick.
A resume already in flight for the same run is suppressed (`'duplicate'`).
A completed resume logs `accepted`. Another park records its new gate
without a second alert. If the resume is refused, the listener records
the failure and sends one alert with the manual command. Each parked
resume provisionally reserves an attempt. Taking the lease returns it.
Three deaths before lease acquisition stop the loop, even across restarts.
A crash after acquisition leaves a dead lease for interrupted recovery.

A resume is also skipped for any event whose launch is already in flight in
this process: the boot re-drive resolves on **launch** and marks the row
`spawned` before the parked sweep runs, so a row it just re-drove is otherwise
immediately a resume candidate and the two drivers race for the run lease.
The re-drive sweep guards the same way, but registers its slot under the event
id while a resume registers under `parked-resume:<runId>`, so the parked sweep
checks `inFlight(eventId)` itself.

**The park loop terminates.** A park spends no execution attempt, so none of
the four rework guards bounds it, and this sweep would otherwise resume a
permanently-capped run forever on one alert. The kernel bounds it instead: a
card that parks `MAX_CONSECUTIVE_RATE_LIMIT_PARKS` times in a row without
making progress hard-pauses to `hold`. A held card is not parked, so the run
drops off this sweep and its next exit takes the ordinary failure path —
`'failed'` + alert + `'spawn_failed'`.

### Attempt cap semantics

Default cap: 3 attempts (configurable).

- Attempt 1: Initial spawn (WI-406)
- Attempt 2–3: Re-drives on restart (WI-407)
- Attempt 4+: At-cap, not re-driven (surfaced as alert)

A row at `spawn_attempts=2` is re-drivable once; after re-drive it becomes `spawn_attempts=3` and is no longer re-drivable.

## Observability

### ingress_log table

Append-only journal of all event outcomes. Columns:

- `id` (INTEGER, PRIMARY KEY AUTOINCREMENT)
- `source` (TEXT): `'webhook' | 'slack' | ...`, or the flow's name for a scheduled flow
- `event_id` (TEXT, nullable)
- `outcome` (TEXT): One of:
  - `'accepted'` — Event accepted, spawned run
  - `'duplicate'` — Same event_id already processed
  - `'rejected_auth'` — Auth failed
  - `'rejected_unknown_flow'` — Route does not match any flow
  - `'rejected_malformed'` — Body unparseable
  - `'spawn_failed'` — Spawn succeeded, conduit run had an error
  - `'redriven'` — Re-drive attempt on restart
  - `'parked'` — The launched run halted parked behind a provider rate limit (`runs.outcome='parked'`); the row stays `spawned` and the sweep resumes it once its gate passes. Written on every park; the reason names the run id and the gate as ISO-8601 UTC
  - `'queued'`: accepted, but not launched yet. Either all run slots are busy (`max_concurrent_runs`) and the re-drive sweep launches it as slots free, or the listener is [shutting down](#stopping-the-listener-shutdown_grace_seconds) and its next start launches it
  - `'filtered'`: The binding's `when` conditions did not match; acked, never accepted
  - `'rejected_run_key'`: The binding declares `run_key` and a part did not resolve; refused with 400
  - `'coalesced'`: A keyed event folded into its run's pending pass
  - `'pass_limit'`: A keyed run already had `max_passes` passes
  - `'run_not_appendable'`: A keyed run stopped with unfinished cards outside automatic recovery
  - `'pass_failed'`: A keyed pass ran and concluded unsuccessfully (its cards are in `done` or `scrap`); the event stays `spawned` and the run takes its next pass
  - `'already_applied'`: A re-drive found that a pass already consumed the event (`run_pass_events`); the event is marked `spawned` and not launched again
  - `'skipped_overlap'`: A set time passed while the flow's previous scheduled run had not ended; the reason names that run
  - `'poll_failed'`: A poll script failed and started nothing; the reason says how
  - `'sweep_error'`: A re-drive sweep hit an error, usually a storage error such as `SQLITE_FULL`. With an event id, that row threw and the sweep went on to the next row; with a null event id, the sweep could not read its snapshot. Written only when the journal still accepts the write
- `reason` (TEXT, nullable): Human-readable reason
- `attributes_json` (TEXT, nullable): Event attributes (secret-filtered)

Secret filtering: Keys like `authorization`, `*_token` are dropped before storage.

### Alerts

When an event cannot be spawned, an alert is sent:

```
Flow: order-processing
Event ID: evt_abc123
Outcome: spawn_failed
Reason: Conduit run exited with non-zero status
```

Alert destination: Per-flow `channels.egress[0].target` (if declared), else listener-global fallback channel.

A **parked** run sends one informational alert per park sequence — the reason
starts with `parked` and names the run id and the gate time — so the channel
learns the run is waiting and will resume on its own. It is keyed on the
event's existing `'parked'` log entries, so a run that re-parks across several
resume/park cycles does not repeat it, and it never marks the event failed. A
resume that ends with the run neither complete nor parked alerts as a failure.

## Examples

### GitHub webhook → conduit run

1. GitHub sends POST to `/webhook/github` with X-GitHub-Delivery header
2. Listener verifies HMAC signature
3. Event ID derived from X-GitHub-Delivery
4. Substrate: GitHub event JSON (secret-filtered)
5. Conduit run spawned with substrate as input
6. Run processes the GitHub event deterministically

### Slack message → conduit run

1. Slack sends POST event to listener
2. Listener verifies HMAC-SHA256 signature
3. Event ID derived from event_id field
4. Substrate: Message text + attachments (secret-filtered)
5. Listener acks Slack within 3s
6. Conduit run spawned asynchronously
7. Slack retries (same event_id) are deduped (logged, not spawned)

### The budget of an automatic resume

A run gets one allowance of `budgets.run.max_tokens`, `budgets.run.max_cost_usd`
and `budgets.run.wall_clock_minutes` when it is launched. A resume the listener
starts gets only what is left of it, whether it follows a crash, a listener
shutdown, a rate-limit park or a Slack reply. If nothing is left, the resume is
refused, the listener stops recovery and one alert names the budget that was
spent.

| | Counted | Not counted |
|---|---|---|
| Tokens | Everything in the run's journal since the allowance began, with [cache weights](../adr/0014-cache-weighted-token-budgets.md). | A harness call that was killed. It leaves no journal row ([#201](https://github.com/theaiteam-dev/conduit/issues/201)), so the total is a lower bound. |
| Cost | The dollars the run's calls reported since the allowance began. | A call that reported no cost, and a harness call that was killed. |
| Wall clock | The time a driver ran the engine, including time it waited for a rate limit or a host lock. | Time with no driver: after a crash, while the run is parked, and while a card waits for a person after the driver has exited. |

**What a killed driver can lose.** The driver saves its time every 5 seconds,
when it exits, and on SIGTERM. A SIGKILL or a power loss therefore loses at most
about 6 seconds, one of them from rounding. It can lose more only if the driver
could not save on time, for example while the state database was locked.

**A manual resume starts a new allowance.** `conduit resume` gives a run with
one pass its full token, cost and wall-clock budgets, and later automatic resumes
deduct from that new allowance. A run with several passes gets a new wall-clock
allowance only, because its passes share one token budget and one cost cap. The alert and
`conduit run status` say which applies.

**Passes.** The wall clock is per pass, so an automatic resume deducts only the
time of the current pass. Tokens and cost are shared by all passes.

**Rate limits.** When everything left in a run waits on a provider and the
soonest reset comes at or after the run's wall-clock deadline, the run parks at
once.
It does not wait for the deadline, so the resume after the reset still has the
rest of the wall clock. A reset before the deadline is waited out by the driver,
and that time counts. A run that also has a card waiting for a
[host lock](./single-host-concurrency.md#one-heavy-command-at-a-time-on-a-host)
does not park, because the lock can free at any time. It keeps trying until the
wall clock ends.

**Older runs.** State databases from before schema version 16 did not save the
time a run was driven. It counts as zero, so an unfinished run starts with its
full wall clock after the upgrade. Tokens come from the journal, so what such a
run spent before the upgrade is deducted. That includes spend from before a
manual resume, if the resume was made before the upgrade, because older versions
did not record it. A manual resume after the upgrade starts a new allowance as
described above.

### Crash recovery

If the listener dies before launching an accepted event, the next
listener retries the launch under the usual cap. After launch it checks
the run lease at startup and on every sweep. A driver can outlive the
listener. The listener compares both PID and process start time where
available, so it can distinguish a surviving driver from a reused PID.
Older leases can lack a start time. A live PID protects such a lease
unless the boot IDs prove a reboot. A wall clock adjustment can make the lease look older than the
current boot, so its timestamp alone cannot establish a crash.

A `spawned` event needs a flow path, a dead recorded holder and unfinished
cards. The stored run status can still be `running` or `halted`. Older
listeners may have marked the event `failed` when only the driver died.
Those runs need the same evidence of a dead holder. A clean budget halt
records its verdict and releases its lease in one write. If the release
fails, the driver tries to record a stop for manual review. A held card waits
for a person. A recorded park follows the parked sweep. If the driver died
during a rate limit wait, recovery waits until the first `release_at`
when all remaining work depends on a gate. CLI runs and subflow children
have no ingress event. The resumed parent drives its child. If the
child needs review or its resume is refused, the parent also goes on hold.
A fresh child could repeat an effect. A parent waits for a surviving
child only within its remaining time budget. If every child card reached
done before the crash, the parent uses that result. A parked child keeps
its own gate. Check any held child, finish it, then resume the parent by
hand. Only completion of that exact child releases the dependency.
The parent checks the child fingerprint before accepting its result.
The parent reserves a separate resume for the child. The child checks
containment even when you resumed the parent by hand. During child
recovery each flow keeps its own token weights and ceiling. A new
subflow started by the resumed child also respects any limits the child
inherited during recovery. For example, if an ancestor counts a cache read
as one token, that read still costs one token against the ancestor's limit
even when the new subflow counts it as 0.1. A parent counts a child's
cumulative spend once, including any new spend during manual repair.

The listener reserves each attempt in the state DB before spawning.
The child verifies that reservation when it takes the run lease. This
also applies to parks and human replies. A queued reply or park reserves
an attempt during startup. Taking the lease returns that attempt. Three
deaths before lease acquisition stop retries and trigger one alert.
A Slack reply still records the selection if recovery has stopped or reached
its limit. It leaves the run for manual review. Check the `slack-hitl-reply`
log for the manual command or a notice that a driver is already active.
If the reply arrives during a run or another resume, the listener keeps
the request in the state database. After the driver exits, a sweep resumes
the run only if that card still waits at the same station and attempt.
The flow name and path must still match the allowlist. A listener restart
preserves the request even if it happens after reservation and before
the child takes the lease. Taking the lease consumes the request.
An obsolete selection is discarded. A refusal stops recovery.
A reply can resume a run waiting for a selection even after the driver
and its supervisor have exited. The request must match the held card's
station and attempt. An escalation or budget halt still requires manual
review.
A resume can outlive its listener and then halt on its budget. The next
listener records the stop and sends the alert.
The final attempt remains pending while the reservation is live. The
`interrupted-resume` log names the run and attempt. A successful resume
adds an `interrupted-resume-complete` entry for the same event.
A committed station
or a manual resume resets the count. After three interrupted resumes
without progress, or on a refusal, the listener stops and sends one alert
with the manual command. Restarting the listener preserves that decision.
`conduit run status --run <id>` shows whether the listener will resume
or has stopped trying. A successful recovery sends no failure alert.
A stop and its pending alert are committed together. A restarted listener
can dispatch the notice if the previous listener died before logging it.
The transport remains best effort. A crash during the send can leave
delivery uncertain.

Review the run before resuming by hand. A pending effectful outbox intent
puts the card on hold for inspection. If `flow_version` changed during
a pass, resuming it requires an explicit decision to rebind. The listener
never passes `--rebind`. Unfinished work without its own flow version
needs a manual resume because another flow could have written the shared pin.

Once a pass concludes, the next event with the same `run_key` can start a
pass under the current flow version. The listener can do this after an
upgrade even if the run has only a shared pin. The new pass records its
version with its entry card and clears the previous resume reservation.
A late exit from the earlier pass cannot stop recovery of the new one.
A refused or duplicate event leaves the pin and reservation unchanged.

Keep each state database on [one host with one active PID namespace](./single-host-concurrency.md#explicit-non-goals).
Stop the old container before attaching its volume to a replacement.
With delegated cgroup v2, a replacement in the same parent sweeps stale
station cgroups before dispatch. A pooled worker can survive the driver.
The replacement checks the recorded worker PIDs and process start times.
A surviving worker, a populated station cgroup or an unreadable cleanup
result stops recovery and triggers one alert. Check the worker and its
commands before resuming manually.

A service restart can remove the old
parent and create another at the same path. Linux permits removal only
after the entire subtree is empty. The listener can resume if that path
is gone or has a new inode. If the old directory still exists and the
driver moved elsewhere, its `cgroup.events` must report `populated 0`.

The driver checks the recorded path in the same cgroup and mount
namespaces with the same cgroup v2 mount. A missing mount, an overlaid
path or a failed read cannot establish cleanup. Gaining cgroup access
cannot clean up a command started with process groups.

When cgroup cleanup cannot be confirmed, the driver checks for a
restart. Two valid, different Linux boot IDs prove the host
rebooted. All earlier processes are gone, even if their PIDs were reused.
On the same boot, PID 1 must have started strictly after the dead driver.
Linux kills the remaining processes when the old PID namespace loses PID 1.
Restarting just the listener leaves PID 1 in place, so a station could
still be running.

The driver refuses this restart check if either boot ID is missing or
invalid. On the same boot it compares Linux start ticks only if the time
namespace and boot epoch (`btime`) match. A clock step that changes the
epoch, missing evidence or equal ticks prevent takeover. Wall time alone
cannot authorize a resume. On refusal the listener alerts once. Stop
any surviving commands and check their effects before a manual resume.
Run `conduit doctor` to see which containment mode is active.

## Testing

The ingress listener is tested at three levels:

1. **Unit tests** (per module):
   - `binding.test.ts`: Route collision, malformed bindings
   - `event-id.test.ts`: Header/json_path/content_hash derivation
   - `envelope.test.ts`: Deterministic envelope building, secret filtering
   - `spawn.test.ts`: Accept-dedup-spawn orchestration
   - `schedule.test.ts`: Cron times, both clock changes, timezones
   - `scheduler.test.ts`: Missed times, overlap, polls, alerts, with a fake clock
   - `recovery.test.ts`: Bounded re-drive, attempt caps
   - `webhook.test.ts`: Signature verification, fail-closed auth
   - `slack-events.test.ts`: Request signing, 3s ack window

2. **Integration tests** (adapters + listener):
   - Boot validation (route collisions, missing flows)
   - Full webhook→spawn path
   - Full Slack→spawn path
   - Concurrent dedup (multiple identical events)

3. **Crash-recovery tests** (crash oracle):
   - Crash mid-accept (before spawn): event recovered on restart
   - Crash mid-spawn: attempt counting correct
   - Crash mid-re-drive: bounded by cap
   - `fault-interrupted-resume.test.ts` kills real drivers and listeners and checks recovery, limits and cleanup
   - `fault-resume-budget.test.ts` kills them and checks the total tokens and driven time across resumes

## Migration notes

### From manual CLI to ingress listener

To start a run manually, supply an input file.

```bash
conduit run flow.yaml --input event.json
```

To start runs from external events, configure an ingress binding and serve
the flow under a name.

```bash
conduit listen --flows intake=flow.yaml --global-alert-channel '#alerts'
```

The listener is **optional**—CLI seeding still works. A flow can be triggered either way.

### From a systemd timer or cron job

1. Add the `schedule` binding. A script that looked for work and called
   `conduit run` per item becomes the poll script: print the items instead of
   starting the runs. If it keeps its own list of finished items, leave that in
   place for now (step 5).
2. Copy the timezone. A systemd timer and a cron job use the host's timezone
   unless told otherwise, and Conduit always needs one named. `OnCalendar=*-*-* 07:30`
   is `cron: "30 7 * * *"`.
3. Check the times with `conduit listen --validate`, and add the flow to the
   listener's allowlist.
4. Disable the timer (`systemctl disable --now <name>.timer`) **before** you
   restart the listener. A run started by the timer has another run id, so with
   both active the work is done twice.
5. The first poll takes every item the script prints as new, also those the old
   job already handled, so the script must leave those out. From then on the
   listener remembers what it started. Remove the script's list only when it can
   no longer print an item from before the move.

A set time behaves like a timer with `Persistent=true`: after downtime it runs
once. It does not run at the first start.

### Database migrations

The ingress listener adds:

- `ingress_events` table (new columns: `spawn_state`, `spawn_attempts`)
- `ingress_log` table (new, journal connection)
- `ingress_keyed_runs` table (schema v11): per-run state for `run_key` bindings.
  Keyed events also use two further `spawn_state` values, `coalesced` and
  `refused`, neither of which is re-driven
- `run_pass_events` table (schema v11): which pass of a run consumed each
  ingress event, written by the kernel with the pass's entry card
- Schema v14 adds per-run flow versions and recovery state, `resume_notices`
  for pending alerts and `subflow_holds` for parent recovery.
- Schema v16 adds `runs.driven_seconds` and `runs.tokens_before_allowance`, which
  hold what a run's [current allowance](#the-budget-of-an-automatic-resume) has used.
- Schema v17 adds `run_settings`, the [setting values](#run-settings-per-flow-settings)
  each pass started with. A run from before it gets its values on its next resume.
- Schema v18 adds `runs.cost_before_allowance`, the dollars reported before the run's current
  allowance began.
- Schema v19 adds `ingress_schedules`: per scheduled flow, the last set time that was
  handled, the last poll and its result, and whether the poll is failing.
- Schema v20 adds `run_cleanups` and `retention_passes` for
  [`retention`](#cleaning-up-run-folders-retention), and `runs.last_active_at`, from which a
  run's age counts. A run from before it counts from its last lease, event or journal row.
- Schema v21 gives each outbox record the id of its run and adds `outbox_unresolved`. Read
  [the upgrade notes](./installation.md#upgrading-to-schema-version-21) first.

Migrations are idempotent and additive:

- Shipped v3 databases are migrated v3→v4 on first open
- Fresh databases (v0) create both tables at init
- Existing databases retain all prior state (no destructive ALTER)

## Performance

- **Boot time**: O(flows * bindings) — validation + re-drive snapshot
- **Per-event**: O(1) atomic accept, O(log n) dedup lookup, ~10ms spawn invocation
- **Memory**: Minimal — no cached flow state, single DB connection
- **Disk I/O**: Write-ahead logging (WAL mode) for atomic accept + spawn_state transitions

## Limitations and future work

- **No async retry queue**: Permanent failures surface as alerts but don't auto-retry indefinitely (design: bounded cap prevents runaway)
- **No flow hot-reload**: Listener must restart to pick up flow changes (design: explicit allowlist prevents surprise triggering)
- **No rate limiting**: Event arrival rate is unbounded (future: add per-flow or per-route rate limits). Run *concurrency* is bounded via `max_concurrent_runs`; per-endpoint model-call queueing across runs and richer burst UX ("N queued, #k processing") remain future work
- **No event transformation**: Substrate is raw event + optional JSON-path projection (future: add full transformation stations if needed)

## See also

- **WI-401**: Ingress event durability and spawn state machine
- **WI-402**: Ingress binding schema and boot validation
- **WI-403**: Deterministic substrate envelope
- **WI-404**: Append-only ingress_log observability
- **WI-405**: Stable event_id derivation
- **WI-406**: Core accept-dedup-spawn path
- **WI-407**: Bounded boot re-drive and escalation
- **WI-408**: Webhook adapter with signature auth
- **WI-409**: Slack-events adapter with request signing
- **WI-410**: Listener process assembly and validation
- **WI-411**: Secret-filter export for ingress
- **WI-412**: 'conduit listen' CLI command
