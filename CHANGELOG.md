# Changelog

All notable public changes to Conduit will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/), and this
project follows [Semantic Versioning](https://semver.org/).

Development notes from before the fresh public repository are preserved in the
[pre-public changelog](./docs/history/pre-public-changelog.md). They are
historical context, not public releases or public repository history.

## [Unreleased]

### Fixed

- Fresh subflows started by a resumed child now honor inherited token limits
  with each ancestor's cache weights. Different weights could let a subflow
  start an extra call or stop it too early.

## [3.0.0] - 2026-12-26

### Breaking

- **Before upgrading**, run `conduit explain <flow.yaml>` with the new binary
  for each flow. Unknown keys and incomplete checks now fail at load
  ([#218](https://github.com/theaiteam-dev/conduit/issues/218)).
  - Correct an unknown `output_schema` type, such as `strng` or `integer`
    (`INVALID_OUTPUT_SCHEMA`, #228). Before, the flow loaded, and the station
    failed when an answer had the field.
  - Correct misspellings, move maker timeouts to `worker.timeout_seconds`
    and expand YAML merge keys (`<<`) explicitly. Each `image_inputs` entry
    now accepts only `path`. Remove extra fields such as `detail`.
  - Remove unused keys copied from older examples, including station-level
    `materialize` and `adapter`, and top-level `output` with `tag_assets`.
    Use a gate before expensive work and format exports in the assembly worker.
  - Omit empty `check:` blocks. A gate needs a critic and `on_reject`, a rank
    check needs one source, and every critic needs `prompt_file`. Use mappings
    for `worker.params` and `check.critic.params`. Only model gate critics
    accept `params` and `timeout_ms`. Only harness gate critics accept
    `timeout_seconds`. Remove both timeout keys from rank critics.
  - Use positive finite budget limits and YAML booleans for `effectful` and
    `defaults.enforce_owned_paths`. Only `findings_hash` is supported for
    `progress_signal`, and `deny_shell_metachars` must be true if set.
    `network_egress: deny` warns that denial is still unenforced (#173).
- A flow with an unsafe argument now fails at load. Before, the run stopped
  when the station started, after every station before it had run
  ([#229](https://github.com/theaiteam-dev/conduit/issues/229)).
  - A deterministic station's `command` and `args` may contain only letters,
    digits and `_ . / : = @ , + -`. `UNSAFE_COMMAND_ARG` names the station, the
    argument and the characters for every bad entry. The check at the spawn
    remains, and its message now names them too.
  - `args` must be a list of strings. Put numbers, booleans and nulls in
    quotes: `args: ["--threads", "5"]`. These flows ran before, with the value
    YAML parsed (`1.50` became `1.5`). They now fail with `INVALID_COMMAND_ARG`.

### Deprecated

- A list or `null` in an `output_schema` field declared `type: object`
  ([#228](https://github.com/theaiteam-dev/conduit/issues/228)). Transform and
  harness stations still accept it, and the engine now prints a warning that
  names the station and the field. The next major version will refuse it, and the
  station will fail. Change each field that the warning names:

  ```yaml
  # before
  - { name: children, type: object, required: true }
  # after
  - { name: children, type: array, items: object, required: true }
  ```

  `items` is optional. Older versions refuse `type: array`, so change a flow
  after the upgrade.

### Security

- The engine no longer lets Bun load `.env` files by itself. Bun reads `.env`,
  `.env.local` and similar files from the folder it starts in, and deterministic
  stations receive the engine's environment, so values from a file that belongs
  to another program could reach the commands of a flow.
- The engine no longer lets Bun load a `bunfig.toml` from the folder it starts
  in. Such a file can make Bun run code, and a station may be able to write
  there. `conduit watch` no longer takes settings from a `tsconfig.json` there
  either.

  The images now start the engine with `bun --no-env-file --config=/dev/null`,
  and the engine starts all its own processes that way: workers, runs and
  resumes of the listener, subflow children and helpers.

  What to do:
  - If you start the engine with your own command, script or service file, add
    `--no-env-file --config=/dev/null` before `src/cli/main.ts`, or set
    `BUN_OPTIONS="--no-env-file --config=/dev/null"` in its environment.
  - If you relied on a `.env` file being found, name it: `--env-file=<file>`. This
    includes a file mounted at `/app/.env` in a container; use `docker run
    --env-file` there.
  - Run `conduit doctor`. Its new `start-folder` line warns when your Bun version
    accepts a flag but ignores it.

  See [Files Bun reads at start, and what a station
  receives](./docs/installation.md#files-bun-reads-at-start-and-what-a-station-receives).

### Added

- Retention for run folders ([#222](https://github.com/theaiteam-dev/conduit/issues/222)):
  a flow with `defaults.workspace: per_run` can set a `retention` block, and
  `conduit listen` then removes the files of old runs once a day, by age
  (`completed_days`, `failed_days`) and total size (`max_size_gb`). `keep`
  patterns name files that stay, and a `confirm` command can refuse each run.
  Runs that are live, held, parked, queued or waiting to be resumed are always
  kept, and so is the database history. A later change in a run's folder counts
  as activity. `conduit runs prune <flow.yaml>` does the same by hand, with
  `--dry-run` and `--json`. Without the block nothing is deleted. The state database moves to schema version 20.
- `conduit run status --json` has `files_removal_started_at` and `files_removed_at`.
- `conduit resume` refuses a run whose recorded project root does not exist, instead
  of failing its stations one by one.
- `conduit backup <folder>` and `conduit backup verify <folder>`
  ([#232](https://github.com/theaiteam-dev/conduit/issues/232)) copy the state
  database, the journal and the keyed agent sessions while the engine runs, and
  check the copy. A new backup replaces the previous one only when it is
  finished and checked. A session that is in use or cannot be read is named, and
  the command exits 3. Run folders are not included. The restore procedure is in
  [Back up and restore](./docs/backup.md). No schema change.
- Deployment examples in [`examples/deploy/`](./examples/deploy/README.md)
  ([#233](https://github.com/theaiteam-dev/conduit/issues/233)): a listener as a
  Compose file and as Quadlet units, with a read-only root filesystem, limits, a
  health check and a stop timeout; an egress proxy with a domain allowlist, with
  nftables rules by user id for programs that ignore it; and a Dockerfile that
  adds a pinned Claude Code CLI to the engine image. No published image contains
  the CLI. The engine image has a new directory `/project`, owned by `conduit`,
  so that a volume mounted there is writable under Docker.
- `worker.fallback` on a harness station
  ([#234](https://github.com/theaiteam-dev/conduit/issues/234)): `{ file,
  after_attempts }` names a JSON file that becomes the station's output once
  that many attempts at one visit have crashed, timed out or given no valid
  output, so an optional agent no longer scraps the card. Rate limits still
  wait, a spent budget still stops the run, and a write outside the owned paths,
  a tool gate hold or a station that cannot start as configured is never
  covered. `conduit run status` lists each use, and its JSON object has
  `fallbacks`. Some harness failures now have a more exact `adapter_code`: a CLI
  that could not be started is `harness-launch-failed` and one that ended
  without a usable result is `harness-bad-result`. See [SPEC
  §4](./SPEC.md#a-default-output-for-an-optional-agent-workerfallback).
- Scheduled ingress ([#219](https://github.com/theaiteam-dev/conduit/issues/219)):
  a flow with `channels.ingress.type: schedule` is started by `conduit listen`
  at set times (`cron` and `timezone`). With `poll:` the listener runs a script
  at those times and starts one run for each new item it prints, in the
  script's order and only while run slots are free. Times missed while the
  listener was down run once, and a set time is skipped while the flow's
  previous scheduled run is queued, running or parked, or while the listener
  will still launch or resume it. A failing poll alerts once, and once
  when it works again. `conduit listen --validate` prints the next three times.
  A listener that serves only schedules opens no HTTP port. New
  `ingress_log` outcomes: `skipped_overlap` and `poll_failed`. The state
  database moves to schema version 19. See [Scheduled
  flows](./docs/ingress-listener.md#scheduled-flows-type-schedule).
- `budgets.run.max_cost_usd`
  ([#236](https://github.com/theaiteam-dev/conduit/issues/236)): a run halts
  once its model calls have reported that many dollars, critics, billed failures
  and subflow children included. Passes and automatic resumes share the cap as
  they share `max_tokens`. The stop cause is `budget_exceeded` with `budget:
  "cost"`, `conduit run status` prints the spend against the cap, and `conduit
  run usage --json` has `budget.max_cost_usd`. The figure is what the provider
  reports, so set `max_tokens` as well. A flow with a cap refuses a Codex
  station unless its model is in `CONDUIT_FREE_MODELS`. The state database moves
  to schema version 18. See [SPEC §8](./SPEC.md#two-distinct-andons).
- Run settings ([#220](https://github.com/theaiteam-dev/conduit/issues/220)): a
  flow declares typed values under `settings:` and uses them as
  `${settings.name}` for models, timeouts, model parameters, rework caps and
  budgets. A run takes each value from `conduit run --set name=value`, the
  setting's environment variable, the engine manifest's `settings:` or the
  default, in that order, and a value that does not fit stops it before it
  starts. The values are saved with the run, so a resume keeps them. They reach
  deterministic commands as `CONDUIT_SETTING_<NAME>`, `skip_when` as
  `source: setting`, and `conduit run status` (`settings` in the JSON). They
  are stored and printed, so they are not for secrets. The state database moves
  to schema version 17. See [SPEC §4](./SPEC.md#run-settings-settings).
- `worker.host_lock` on a deterministic station
  ([#230](https://github.com/theaiteam-dev/conduit/issues/230)): a named lock
  that one command on the host holds at a time, across flows, state databases
  and containers, and together with `/usr/bin/flock`. A waiting card uses no
  worker slot, no attempt and none of its command's timeout. `wait_seconds`
  limits the wait and then holds the card with the new cause
  `host_lock_timeout`. `conduit run status` lists the waiting cards
  (`host_lock_waits` in the JSON). The flow needs `CONDUIT_HOST_LOCK_DIR` and
  refuses to start without it. See [One heavy command at a time on a
  host](./docs/single-host-concurrency.md#one-heavy-command-at-a-time-on-a-host).
- `shutdown_grace_seconds` in the engine manifest
  ([#223](https://github.com/theaiteam-dev/conduit/issues/223)): on SIGTERM or
  SIGINT, `conduit listen` starts nothing new, keeps accepting events for the
  next start, and waits up to this long for its live runs before it exits 0. A
  second signal exits at once. The default, 0, exits at once as before. The
  container's or service's own stop timeout must be longer, and systemd needs
  `KillMode=mixed`. See [Stopping the
  listener](./docs/ingress-listener.md#stopping-the-listener-shutdown_grace_seconds).
- Versioned JSON for programs that read a run
  ([#216](https://github.com/theaiteam-dev/conduit/issues/216)): `conduit run
  status --json`, `conduit run usage [--json]`, `conduit run export`, and
  `--json` on `conduit run` and `conduit resume`. stdout holds one object, and
  errors are objects with a `code`. The read commands open the databases
  read-only and accept `--flow <flow id> --run-key <part>` in place of `--run`.
  [`docs/run-json.md`](./docs/run-json.md) documents every field and the
  versioning rule.
- Runs and cards record why they stopped as a typed cause
  ([#217](https://github.com/theaiteam-dev/conduit/issues/217),
  [#208](https://github.com/theaiteam-dev/conduit/issues/208)): a `code`, a
  `detail` and a `message`. `run status --json` has `cause` on the run and on
  each stopped card, `run export` has it on `card_log` rows and on the spans of
  retried attempts, and the text form of `run status` names it for a halted run.
  A deterministic command killed for its timeout now differs from one that
  exited 137 by itself. [`docs/run-json.md`](./docs/run-json.md#stop-causes)
  lists every code. The state database moves to schema version 15, so an older
  binary refuses it. Stops from before the upgrade have no
  recorded cause.
- `output_schema` can describe lists: `type: array` with `items`, `min_items`,
  `max_items`, `unique` and `item_min_length`. String fields accept
  `min_length`. Transform stations, harness stations and `StructuredOutput` on
  `agent-sdk` use one validator, and the SDK is given the matching JSON Schema
  ([#228](https://github.com/theaiteam-dev/conduit/issues/228)).
- A transform station's `model-incompatible` scrap reason now names the field
  and the rule that failed, when the answer could be parsed:
  `model-incompatible: Field "names" has 2 items, needs at least 3` (#228).
- Model gate critics accept `check.critic.params` and an optional per-attempt
  `check.critic.timeout_ms` ([#170](https://github.com/theaiteam-dev/conduit/issues/170)).
- `conduit-entry` in the engine image, a start script for `run_as` and cgroup
  containment ([#233](https://github.com/theaiteam-dev/conduit/issues/233)).
  Start the container as root with `--entrypoint conduit-entry`: it creates a
  cgroup for the engine, becomes `conduit` with only the two capabilities
  `run_as` needs, and leaves no root process behind. The default entrypoint is
  unchanged. See
  [Starting a container with `conduit-entry`](./docs/harness-containment.md#starting-a-container-with-conduit-entry).

### Changed

- The state database moves to schema version 21, and the upgrade changes old
  outbox records. Stop every process that uses the database first, and read the
  [upgrade notes](./docs/installation.md#upgrading-to-schema-version-21): an
  unfinished run can be held for a person where the old record does not say
  whose effect it was, and a query lists the effects that were skipped.
- `conduit run delete` refuses a run that a live process holds, with exit code 75
  ([#222](https://github.com/theaiteam-dev/conduit/issues/222)).
- A model call with no reported cost is now recorded as unknown, not as $0
  ([#235](https://github.com/theaiteam-dev/conduit/issues/235)). Before, every
  Codex call and every transform call without a cost header stored 0, so totals
  looked complete when they were not.
  - `conduit run status`, the summary of a halted run and `journal inspect` now
    print the cost and what it leaves out, for example `cost: $1.24 + 3 calls
    with no reported cost`, or `cost: unknown (...)` when no call has a figure.
    Calls in subflows count at any depth.
  - In `run usage --json`, `cost_usd` is still a number or null and
    `calls_without_cost` still counts the calls it leaves out. A 0 is new there:
    it means the provider reported 0 or the model is declared free. Read
    `calls_without_cost` before treating a total as complete.
  - `CONDUIT_FREE_MODELS` lists models that cost nothing, by exact name. See
    [Models that cost nothing](./docs/installation.md#models-that-cost-nothing).
  - A `claude-headless` or `agent-sdk` result with token usage and no usable
    cost no longer fails the call.
  - Calls recorded before the upgrade keep their 0. A missing cost and a real 0
    cannot be told apart in them, so they count as $0.
- Every resume `conduit listen` starts gets only what is left of the run's token
  and wall-clock budgets
  ([#226](https://github.com/theaiteam-dev/conduit/issues/226)). Before, each
  automatic resume of a run with one pass started with both budgets in full, so
  a run that finished a station between crashes had no upper limit. When nothing
  is left, the listener stops and alerts once. Time with no driver is not
  counted. The wall clock is per pass, and tokens are shared by all passes. A
  manual `conduit resume` still grants a new allowance, and the alert and
  `conduit run status` now say so. The state database moves to schema version
  16. Time driven before the upgrade counts as zero. See
  [the budget of an automatic resume](./docs/ingress-listener.md#the-budget-of-an-automatic-resume).
- A run that only waits on a provider's rate limit now parks at once when the
  limit clears after the run's wall-clock deadline (#226). Before, it waited in
  the process until the deadline and then parked.
- A resume that halts on its budget after its listener has died is now reported
  by the next listener (#226).
- A listener that ends its runs when `shutdown_grace_seconds` is over now also
  waits, within the same 5 seconds, for their subflow children to exit (#226).
- Values of credential environment variables are replaced with `[REDACTED]` in
  stop causes, in the reasons of stopped cards and in the harness error messages
  that the state and journal databases keep (#217).
- `conduit resume` of a run whose engine throws now records the run as halted.
  Before, a run whose last driver had been killed kept reading `running` (#217).
- The engine image runs `tini` as PID 1, which starts the kernel
  ([#233](https://github.com/theaiteam-dev/conduit/issues/233)). Before, `bun`
  was PID 1 and did not collect processes that stations or health checks left
  behind, so they stayed as zombies until the container could start no more.
  Arguments, exit codes and `docker run --init` work as before, and images
  built by `conduit build` inherit it once they are rebuilt. A container that
  sets its own entrypoint does not get the init. End its script with
  `exec tini -s -- bun --no-env-file --config=/dev/null src/cli/main.ts "$@"`.
- An `output_schema` field declared `type: number` refuses a number that is too
  large to represent, such as `1e999`. Before, the station accepted it and a
  transform wrote `null` to its output file (#228).

### Fixed

- **A second approval in one card could be skipped**
  ([#261](https://github.com/theaiteam-dev/conduit/issues/261)). A rank station took
  the last answer its card had received, even when it answered another question. A
  card with a second rank station, or one that rework sent back to its rank station,
  passed with the first answer, and nobody was asked. An answer now counts only for
  the run, card, station and attempt that asked. In a past case, the answer the
  station used (`selection_out`, or the journal's `hitl.selection`) has a
  `correlation_id` that names another station or attempt. The
  [installation notes](./docs/installation.md#approvals-that-an-older-version-skipped)
  have a read-only query that finds them.
- A run that waited at a rank station could release a held card with the same id in
  the run `default`, and a card held at a rank station for another cause, such as
  `effect_unresolved`, could be released by an old answer or ended by the timeout. A
  second question's timeout now runs, from its own start
  ([#261](https://github.com/theaiteam-dev/conduit/issues/261)).
- Two runs in one state database no longer share the outbox record of an
  effectful station ([#9](https://github.com/theaiteam-dev/conduit/issues/9)).
  When both had a card with the same id at the same station and attempt, as the
  children of a fan-out often do, the second run skipped the command and
  reported success, or was held at a transform or harness station. Starting a
  deleted run again skipped its effects too. A question to a channel is recorded
  under its run as well, and a changed input no longer drops the checkpoints of
  the run `default`.
- `conduit resume` no longer moves a card that has finished or moved on to
  `hold` because of an outbox record that its earlier step left pending.
- The check that a `worker.fallback` file is not the station's own output now
  uses the same project root as the run when `project_root` is an absolute path.
- A `security.bash.allow` that is not a list is now the load error
  `INVALID_BASH_ALLOW`. Before, loading such a flow could crash.
- A deterministic command that ran longer than `no_progress_minutes` at
  `--concurrency 1` no longer makes the run stop as `stalled` when the next
  station is due (#230).
- A deterministic station whose command cannot run in the engine's cgroup now
  holds its card with the reason and spends no attempt
  ([#244](https://github.com/theaiteam-dev/conduit/issues/244)). This happens
  when the host takes the cgroup away during a run. Before, a pooled worker
  scrapped the card, and at `--concurrency 1` the run ended with a fatal error
  and left the card `working`. The cause is `setup_failed` with
  `what: containment`. A pooled worker that cannot start the command for another
  reason, such as a missing program on a host without cgroups, also holds the card now, with
  `what: worker` and the real error.
- Changing `flow.yaml` during a run with `--concurrency` above 1 no longer
  affects its workers ([#240](https://github.com/theaiteam-dev/conduit/issues/240)).
  Each pooled worker used to load the file again. If it did not load at that
  moment, the worker scrapped a card that had never run, and a valid edit
  reached workers partway through the run. Workers now run the command from the
  flow loaded at run start and never open the file. `conduit resume` still
  loads the current file.
- Output longer than a pipe's buffer (64 KiB on Linux) is no longer cut short
  when the reader is slower than the command
  ([#216](https://github.com/theaiteam-dev/conduit/issues/216)).

## [2.2.0] - 2026-12-25

**Before upgrading:** stop every process that uses the state DB, back it up, and
upgrade them together. This release migrates the state DB to schema version 14,
and 2.1.0 cannot open it afterwards. Rolling back means restoring the backup.

### Added

- `conduit listen` resumes interrupted ingress runs at startup and on each
  sweep. This needs a matching flow name and path in the active allowlist
  and evidence of cgroup cleanup, a host reboot or a newer PID 1. A
  systemd restart can replace the old cgroup directory. The listener
  alerts once on refusal or after three interrupted resumes
  without a completed station. `conduit run status` shows recovery progress
  and the manual command when needed (#221, #46, #49).

- Harness stations can run their child as a second login, set per station
  with `worker.run_as` or for every station with `CONDUIT_HARNESS_USER`
  ([#181](https://github.com/theaiteam-dev/conduit/issues/181)). The child
  then cannot read the kernel's environment or its private files, cannot
  write in the project root outside the owned paths granted to that login
  (grants are not revoked), and cannot leave its cgroup. Under run_as,
  authenticate with an allowlisted token or key: a refresh made from the
  copied credentials file is lost. Linux only; the kernel needs `CAP_SETUID` and `CAP_SETGID`, and
  `conduit doctor` names any missing prerequisite. Without either setting,
  nothing changes. See docs/harness-containment.md.

- `conduit watch [--run <id>]` opens a read-only terminal view of a run's
  cards, stations, and status. It follows the newest run by default and
  requires a terminal at least 160 columns wide and 20 rows tall.
- An `agent-sdk` harness station can continue one Claude Code session per key
  across invocations with `worker.session.key`, a list of JSON paths into the
  station's first input. The kernel stores the session id in the state DB and the
  session files next to it, runs one invocation per key at a time, and starts a
  fresh session with a `session-lost` journal event when the stored one is gone.
  A session it could not store is journaled as `session-not-kept`. A re-invoked
  call (after a rate-limit park or a failed attempt) sends its prompt again into
  the resumed session. A resumed call is billed only what it added, not the
  session totals the CLI reports on resume.
  `conduit session drop <flow> <station> <key part>...` forgets a key's session.
  A keyed station may also run its child as another user (`worker.run_as` or
  `CONDUIT_HARNESS_USER`): the session's files are then kept in a directory that
  login owns and copied in and out as the login, and `conduit session drop`
  removes them as the login
  ([#182](https://github.com/theaiteam-dev/conduit/issues/182)). `conduit
  doctor`'s run-as check also checks that a session can be kept for the login.
  A resumed call whose reported session totals are below what was already
  billed (the CLI restores them from the transcript, which the child can
  rewrite) is billed its own requests and journals `session-totals-backwards`.
  See `docs/harness-containment.md`.
- The harness `usage` event carries `contextTokens`, the last request's context
  size, on the `agent-sdk` adapter, and `journal inspect` prints it.
- A deterministic station can keep `CAP_SETUID` and `CAP_SETGID` with
  `worker.switch_caps: keep`
  ([#191](https://github.com/theaiteam-dev/conduit/issues/191)), so its own
  command can switch users (`setpriv --reuid=<login> ...`). The kernel starts
  that station's process, and no other child, with both in its ambient set.
  Rejected at load on any other kind of station and off Linux. A kernel that
  does not hold them holds the station's card with a sentence, and
  `conduit doctor <flow>` reports it. `conduit explain` shows the key. The
  station can become any user and must drop both before it starts anything
  untrusted. See docs/harness-containment.md.
- An `agent-sdk` station can return its result as validated data by listing
  `StructuredOutput` in `worker.tools`. The engine checks the result against
  `output_schema.fields` and writes the first declared output, so the station
  needs no `Write` grant for it
  ([#207](https://github.com/theaiteam-dev/conduit/pull/207)). See
  docs/agent-sdk-structured-output.md.
- The `agent-sdk` tool gate accepts Git rules for single subcommands, such as
  `Bash(git status:*)`. They take precedence over a broad `Bash(git)` grant.
  Stations with only broad rules behave as before
  ([#210](https://github.com/theaiteam-dev/conduit/issues/210)). See
  docs/git-subcommand-policy.md.
- An `agent-sdk` station under `run_as` can use a service started for each
  invocation. Register it in `CONDUIT_HARNESS_AGENT_SDK_SERVICES` and select it
  with `worker.service`
  ([#211](https://github.com/theaiteam-dev/conduit/issues/211)). See
  docs/harness-adapter-registration.md.
- `conduit explain` draws a flow that names a shipped harness adapter the
  environment does not register. `run`, `resume` and `doctor` still require
  registration ([#171](https://github.com/theaiteam-dev/conduit/pull/171)).

### Changed

- `budgets.run.max_tokens` and `budgets.per_wave.max_tokens` now count cache
  reads and cache creation at a weight for the adapter that billed the call,
  instead of counting every token at 1: `claude-headless` and `agent-sdk`
  count cache reads at 0.1 and cache creation at 2, `codex-exec` and
  `codex-app-server` at 0.5 and 1, and other adapters at 1. A cache-heavy run
  that tripped its budget before may now finish under it. A flow can set
  `budgets.token_weights.cache_read` (0 to 1) or `.cache_creation` (0 to 2)
  to override a class for every adapter; `cache_read: 1, cache_creation: 1`
  restores the old count. `conduit run status` prints the budget figure beside
  the raw one when they differ. See ADR-0014
  ([#125](https://github.com/theaiteam-dev/conduit/issues/125)).
- The loader rejects `kind: agentic` with `RETIRED_WORKER_KIND`. The in-kernel
  tool loop was never built, so a flow that used it loaded and then stalled.
  Use `kind: harness` with an adapter
  ([#175](https://github.com/theaiteam-dev/conduit/pull/175)).
- **Behaviour change for deployments that grant the kernel `CAP_SETUID` and
  `CAP_SETGID`.** Since #184 (`run_as`, issue #181) the kernel takes both out
  of its ambient set at start, so no child inherits them. A deterministic
  station that switched users itself with the inherited capabilities (for
  example `setpriv --reuid=<login> ...`) now fails with `setresuid failed:
  Operation not permitted`. Declare `worker.switch_caps: keep` on that station
  ([#191](https://github.com/theaiteam-dev/conduit/issues/191)). Deployments
  that do not grant the capabilities are not affected.
- The state DB schema is version 14. It adds `harness_sessions`, per-run flow
  versions, resume reservations, attempt counts, stop notices and held
  subflow dependencies. Older databases migrate on open. Older binaries
  refuse a version 14 database. Runs without a per-run version need manual
  review before their first resume.

## [2.1.0] - 2026-11-10

### Security

- A harness could read the kernel's full environment
  ([GHSA-r69q-grh3-2r38](https://github.com/theaiteam-dev/conduit/security/advisories/GHSA-r69q-grh3-2r38)).
  The harness env allowlist decides which variables a harness child starts
  with, but the child runs as the same user as the kernel, so it could read
  `/proc/<kernel pid>/environ` and get every variable the allowlist left out.
  The kernel and every worker now make themselves non-dumpable at startup
  (`prctl(PR_SET_DUMPABLE, 0)`), which closes `/proc/<pid>/environ`, `mem`,
  `maps` and `fd/` to other processes without `CAP_SYS_PTRACE`. Linux only;
  other platforms have no `/proc/<pid>/environ`. If the call fails (no libc
  to reach `prctl` through, or the kernel refuses it), the process prints
  `warning: could not mark this process non-dumpable` on stderr and keeps
  running with its environment still readable, so treat that warning as an
  unpatched run. Affects every release up to and including 2.0.0. A deterministic station still inherits the kernel's
  environment and is readable while it runs; see `docs/harness-containment.md`.

### Added

- Transform calls record a cache split
  ([#156](https://github.com/theaiteam-dev/conduit/issues/156)). The OpenAI
  adapter reads `usage.prompt_tokens_details.cached_tokens`, or the
  `fireworks-cached-prompt-tokens` header when the body has no figure, and
  `ModelResponse` gains `cacheReadInputTokens`. Budgets are unchanged: a call
  with a split spends what it did without one. `conduit run status` prints a
  cache-reads section for harness and transform spans, and `conduit journal
  inspect` appends the split to each span line that has one.

## [2.0.0] - 2026-10-16

### Breaking

- **Breaking default:** `conduit listen` now binds its HTTP server to
  `127.0.0.1` instead of `0.0.0.0`. Anyone serving webhooks or the Slack Events
  API through a published container port or from another host must pass
  `--bind 0.0.0.0` (or the specific address to listen on) after upgrading.
  `listen` also starts no HTTP server when every served binding uses Slack
  Socket Mode ([#44](https://github.com/theaiteam-dev/conduit/issues/44)).
  The server starts only when a served flow has a webhook route or a Slack
  Events API binding. A new `--bind <addr>` flag sets the address. The startup log line
  says which case applied: no HTTP listener, loopback by default, or the
  `--bind` address.

  **Upgrade note:** before this change the server always bound `0.0.0.0`. A
  webhook or Slack Events API deployment that receives requests from another
  host, or through a published Docker port, now refuses those connections
  until you add `--bind 0.0.0.0`. In a container this applies even when a
  reverse proxy on the same host fronts it, because a published port does not
  reach the container's loopback. `docker-compose.operator.yml` now passes
  `--bind 0.0.0.0`; update any compose file, unit or script of your own the
  same way. Socket-Mode-only deployments need no change and no longer open
  port 3000.

### Added

- Harness event stream ([#70](https://github.com/theaiteam-dev/conduit/issues/70)).
  `HarnessInvocation` gains an optional `onEvent` sink beside `onProgress`,
  and `src/worker/harness-events.ts` defines the Conduit-owned `HarnessEvent`
  vocabulary: a vendored subset of the AI SDK `UIMessageChunk` shapes
  (`text-delta`, `reasoning-delta`, `tool-input-start`, `tool-input-available`,
  `tool-output-available`) plus `usage`, `rate-limit` and `lifecycle`, with no
  dependency on `ai` or `@ai-sdk/*`. The `claude-headless` adapter maps every
  stream-json line to events (one per whole content block) and brackets each
  call with a `lifecycle` start and one closing phase (`end`, `timeout` or
  `idle-timeout`). Events are numbered by `seq` from 0 within one call; a
  consumer that throws is ignored and cannot fail the call. Retained stdout,
  `HarnessResult` and the codex adapter are unchanged. The journal writer
  below (#71) is the consumer.
- Harness events in the journal ([#71](https://github.com/theaiteam-dev/conduit/issues/71)).
  The executor passes an `onEvent` sink on every harness `invoke()`, maker and
  gate critic, and `stampHarnessEvents` mints one `invocationId` per call, so
  a rate-limit re-invoke under the same attempt and a critic under the
  maker's attempt each get their own. A new `harness_events` table in the
  journal DB, keyed `(run, card, station, attempt, invocation_id, seq)`,
  keeps `tool-input-available`, `tool-output-available`, `usage`,
  `rate-limit` and `lifecycle` events; text and reasoning deltas are dropped.
  Rows carry the tool name, the path touched, `is_error`, a nullable exit
  code (parsed from a failed Bash call's `Exit code N` string, or the
  process exit on `lifecycle` end), usage, rate-limit windows and a receive
  timestamp. No prompt text and no tool input or output body is stored.
  Harness journal spans gain an `invocation_id` column so rows join to their
  span. `conduit journal inspect` and `conduit journal tail` print each
  harness span's rows beneath it, and the rows of a call with no span after
  the spans, labelled `(no span)`: a live call, so re-running `tail` follows
  it, or a call that never finished. Both stay
  read-only. An existing journal gains the table and column when it opens.
- One ingress run per external subject
  ([#36](https://github.com/theaiteam-dev/conduit/issues/36)). A webhook
  binding can declare `run_key`, the ordered JSON paths (with alternatives) or
  headers that identify the subject an event is about, such as a repository
  and a pull-request number. Every event with the same key is then a pass of
  one run instead of a run of its own, so the run's cards, journal, and token
  budget hold the subject's history. Keying is fail-closed: an event whose key
  does not resolve is refused (400, `rejected_run_key`). A new kernel
  operation, `conduit run --append-pass`, seeds the next pass
  (`entry-<run>-p<N>`) into a run whose previous pass concluded (every card in
  `done` or `scrap`, none held, including a pass that scrapped) and refuses any
  other run with exit 3 (75 on a lease conflict). The listener launches a
  finished run's next pass directly, folds events that arrive during a pass
  into one trailing pass (`coalesced`) whose substrate lists every event it
  covers under `events` (at most 50 events and 64 KiB, with the whole stamped substrate under
  100 KiB, oldest dropped first,
  flagged by `events_truncated`), keeps events for a
  run holding a card for a human the same way, and refuses a run stopped with
  unfinished cards (`run_not_appendable`) or at the binding's optional
  `max_passes` (`pass_limit`), alerting once per run. A pass that ran and
  scrapped is logged `pass_failed` and alerted, and is not re-driven. A pending pass
  is kept in the new `ingress_keyed_runs` table (schema v11) and survives a
  listener restart. The kernel records which events each pass consumed in the
  new `run_pass_events` table, from `conduit run --pass-event`, in the same
  transaction as the pass's entry card; the listener never launches a
  consumed event again (`already_applied`), even after losing a pass's exit.
  `conduit resume` of a run with more than one pass is capped at the run
  token budget earlier invocations left. A webhook binding can also declare `when`, ANDed
  `header`/`json_path` conditions (`in`, `not_in`, `present`); a delivery that
  does not match is acked and logged `filtered` without being accepted. All
  three fields are webhook-only and validated at boot. Keyed substrates carry
  `run_key`, `pass`, `events` and `events_truncated`; bindings without `run_key` behave exactly as before.
  `commitFanOut` now rejects a child id the run already uses
  (`child_id_collision`) and holds the parent, rather than throwing on insert.

- Fan-out children can read their own copy of a declared input
  ([#51](https://github.com/theaiteam-dev/conduit/issues/51)). A transform or
  harness station can now list inputs under `input_scope: { owned_dir: [...] }`,
  and those names resolve from the card's `owned_paths[0]` instead of the
  project root. Before this, `seed.json` was the only input a child could read
  from its owned directory, so a per-child file such as a patch shard had to
  travel JSON-escaped inside the seed. The effective card-scoped set is the
  declared list plus `seed.json`, so existing flows are unchanged. Load rejects
  names that are not declared inputs, rejects `feedback`, and accepts the block
  only on transform and harness stations (`INVALID_INPUT_SCOPE`). One resolver,
  `src/flow/resolve-input.ts`, now serves prompt rendering, both binding-stamp
  paths, the harness input mounts, the rank ask template and the gate critic,
  so an input cannot be rendered from one location and hashed or mounted from
  another. Sibling children with different shards get different binding
  stamps, and a changed per-child file re-executes that child on resume. A
  card-scoped input that cannot be read fails the render instead of falling
  back to the project-root file of the same name.

### Changed

- The `llexec` build stage's base image is pinned by digest
  ([#132](https://github.com/theaiteam-dev/conduit/issues/132)): `FROM
  alpine:3.20@sha256:d9e853e8... AS llexec`, the digest of the multi-arch index.
  The tag alone was mutable, so two builds of one commit could compile the
  Landlock helper with different toolchains. The runtime stage
  (`oven/bun:1.3.11-slim`) is still pinned by tag only.

### Fixed

- Fan-out owned paths resolve against the project root and stay inside it
  ([#124](https://github.com/theaiteam-dev/conduit/issues/124),
  [#73](https://github.com/theaiteam-dev/conduit/issues/73)). `commitFanOut`
  resolved a child's relative `owned_paths[0]` against the kernel's cwd, so a
  run whose cwd was not the project root (Docker, `--project-root`) rejected a
  valid proposal with `seed_path_out_of_bounds`; `skip_when` `source: seed`
  read `seed.json` from the cwd the same way. Both now resolve against the
  run's project root. A proposal whose `owned_paths` entry resolves outside the
  root (an absolute path elsewhere, a `..` escape, or a symlink pointing out)
  is rejected with the new `owned_path_out_of_bounds` code: nothing is seeded,
  and the parent is held with the child and path in its reason.
  The disjoint-ownership check compared raw strings, so `./a` and `a`, a
  relative and an absolute spelling of one dir, two symlinks to one dir, or
  `a` and `a/b` passed as disjoint; it now compares canonical paths, and a dir
  overlaps every path inside it, under both `reject` and `serialize`.
  `validateExpansion` and `commitFanOut` now require `projectRoot` in their
  options. Two seeded children whose `owned_paths[0]` resolve to one directory
  are rejected with the new `seed_path_conflict` code, with both child ids and
  the path in the hold reason: every `seed.json` is written before any child
  runs, so the second seed replaced the first even when `depends_on` ordered
  the two.
- A gate critic that runs on a harness adapter (`check.critic.harness`) is
  now probed and reported like a harness maker
  ([#35](https://github.com/theaiteam-dev/conduit/issues/35)). The binary
  probe behind `conduit run`/`resume`, `conduit doctor` and `conduit explain`
  all keyed on `station.kind === 'harness'`, so a critic on a `kind: transform`
  station was skipped: doctor passed with the critic's binary missing and the
  run scrapped the card at the first gate. All three now read one collector,
  `src/flow/station-harnesses.ts`. A missing critic binary fails with
  `HARNESS_BINARY_NOT_FOUND` naming `Station '<id>' critic harness adapter`;
  doctor prints `harness '<name>' (station '<id>' critic)` lines, including the
  usage-blind notice; explain shows `critic harness=`, `critic model=`,
  `critic agent=`, `critic tools=` and `critic usage-blind`, and now also shows
  a harness maker's `agent=`. Deploy note: `conduit doctor` and the run
  preflight now probe gate-critic harness binaries, so a deployment that uses
  `doctor` as a container health check goes unhealthy if a flow configures
  `check.critic.harness` with an adapter whose binary is not in the image.
  Check images before rolling out. Such a flow already failed at its first
  gate before this change.
- The binding stamp covers prompt content and harness skills
  ([#131](https://github.com/theaiteam-dev/conduit/issues/131),
  [#93](https://github.com/theaiteam-dev/conduit/issues/93)). A transform or
  harness station's `prompt_template_version` now folds the SHA-256 of the
  template it renders (its `prompt_file`, or the `worker.uses` composition of
  skills plus the local prompt), and a harness station folds its ordered
  `worker.uses` skill hashes as a transform station already did. Editing a
  prompt file or a skill without bumping `prompt_version` now re-runs the
  station on resume and cascades downstream; a `prompt_version` bump still
  forces a re-run. The journal's `prompt_template_version` column records the
  new value. A gate critic is unchanged: it writes no checkpoint and already
  renders its current prompt file on every check. Upgrade note: every
  transform and harness checkpoint written before this change carries the old
  stamp. A card that is mid-run at deploy time (halted, held for HITL, or
  crashed) re-runs the station it is at, once, on its first resume, and that
  card's downstream checkpoints are invalidated (SPEC §5 treats any stamp
  mismatch this way). An effectful station whose outbox intent (publish,
  commit) is already committed is not re-run: it reuses its checkpoint as
  before, so nothing publishes twice. Completed runs and new runs are
  unaffected. Because the stamp now needs the template, a station whose
  prompt file cannot be read holds its card on resume even when a checkpoint
  exists for it; before this change a checkpoint hit never read the prompt
  file.
- A storage error in the ingress re-drive sweep no longer escapes as an
  unhandled rejection ([#47](https://github.com/theaiteam-dev/conduit/issues/47)).
  `redriveOnBoot` catches per row, so one row whose bookkeeping throws (for
  example `SQLITE_FULL` from `incrementSpawnAttempts`) is reported in the new
  `RedriveReport.errored` and logged with the new `ingress_log` outcome
  `sweep_error`, and the sweep goes on to the next row. The periodic runner
  catches a sweep that fails as a whole, logs `sweep_error` with no event id
  when the journal allows, sends one alert per run of failed sweeps on the
  listener-global channel (`event=redrive-sweep`), and, when the failed sweep
  made no progress (it launched, recorded or deferred no
  row), ignores slot-release kicks until the next interval tick,
  which sweeps again. A throwing `onSweep`
  sink is caught too. A launched child is handed to its exit watcher before
  the writes that follow the launch, on the sweep, the hot path and the keyed
  pass launcher, so a storage error in those writes no longer frees the run
  slot of a running child (which let the next sweep launch a second process
  for the same row) or leaves its exit unrecorded. A `sweep_error` reason, in
  the log and in the alert, is cut to 500 characters.

- A duplicate webhook delivery names its run
  ([#52](https://github.com/theaiteam-dev/conduit/issues/52)). The answer was
  `200 {"outcome":"duplicate"}`, so a caller whose first `202` was lost in
  transit had no way to find the run its event started. It is now
  `200 {"outcome":"duplicate","run_id":"…"}`, read from the event's stored
  row. On a `run_key` binding the id is present only once the event was
  launched as a pass, folded into the pending pass or consumed by a pass; a
  redelivery that arrives while the first is still being routed, or after the
  run refused the event, carries no `run_id`. A refused pending pass now
  refuses every event folded into it, not only its latest: the older ones had
  stayed `coalesced` with no pending pass, so their duplicates named a run they
  never joined. See `docs/ingress-listener.md`.
- A transform gate critic that fails now scraps the card under a reason naming
  the failure ([#42](https://github.com/theaiteam-dev/conduit/issues/42)),
  where every failure used to scrap as `model-incompatible`:
  `critic-verdict-invalid: <validator error>` for a verdict that parsed but
  has the wrong shape, `critic-reject-without-findings`,
  `critic-verdict-unparseable`, `critic-output-truncated` and
  `critic-vision-unsupported`. `conduit run` and `conduit journal inspect`
  print the reason. A `model-incompatible` scrap from `runTransformStation`
  carries, as `validationError`, the validator error of the most recent
  response that parsed (within that response, the error of the
  highest-priority candidate). The critic reason quotes that error only when
  it is one of the critic schema's fixed errors. Transform makers
  and harness critics keep their reasons.
- Two `conduit run` launches of the same run id at the same moment no longer
  risk `fatal: UNIQUE constraint failed: runs.run_id`
  ([#48](https://github.com/theaiteam-dev/conduit/issues/48)). `registerRun`
  inserts the row with `ON CONFLICT(run_id) DO NOTHING` inside its existing
  `BEGIN IMMEDIATE` transaction, and a launch whose insert finds a row answers
  from that row as `existing` or `conflict`. The losing launch exits 1 with the
  lease-conflict message while the winner runs, or reports the run's state
  once it has finished. `blackbox/fault-concurrent-same-run-id.test.ts` starts
  two launches of one run id and checks that exactly one drives it.
- The state DB schema-mismatch error names the newer side and the remedy
  ([#50](https://github.com/theaiteam-dev/conduit/issues/50)). It used to say
  "Manual migration required", and Conduit has no migrate command. A DB newer
  than the binary now says it was written by a newer Conduit, to upgrade the
  binary or engine image, and that rolling back past a schema migration is not
  supported. A DB older than the oldest version the binary migrates says that
  no migration ran and why. Both name the state DB path. `docs/installation.md`
  documents that the image pin and the state DB schema are coupled and how to
  compare `PRAGMA user_version` with `SCHEMA_VERSION` before changing the pin.
- A gate critic on a child-entry station can see the child's inputs. The
  critic prompt was rendered with no card scope, so a critic that referenced
  `{{seed.json}}` threw at render and the card went to `hold`. `ownedPaths` and
  `ownedDirInputs` are now required fields on `GateReworkInput` and
  `HarnessGateConfig`, so a construction site that omits them fails to compile.

- Declared input names are confined to the directory they resolve from. Inputs
  were read with a bare `join(projectRoot, name)`, so a station declaring
  `inputs: ['../../../etc/passwd']` read that file. Reads now get the same
  lexical and symlink-aware escape check that output writes already had.

## [1.1.2] - 2026-09-21

### Fixed

- Harness gate critics are billed against the run and wave budgets
  ([#26](https://github.com/theaiteam-dev/conduit/issues/26)).

## [1.1.1] - 2026-09-21

### Fixed

- Triage: scan evidence is fenced instead of inlined in markdown
  ([#25](https://github.com/theaiteam-dev/conduit/issues/25)).

## [1.1.0] - 2026-09-12

### Added

- Automated issue triage flow ([#22](https://github.com/theaiteam-dev/conduit/issues/22)).

## [1.0.4] - 2026-09-11

### Fixed

- A rate limit hit at rework time parks the card and resumes instead of
  scrapping the run ([#7](https://github.com/theaiteam-dev/conduit/issues/7)).

## [1.0.3] - 2026-09-05

### Fixed

- Ingress alerts on re-drive failures ([#8](https://github.com/theaiteam-dev/conduit/issues/8)).

## [1.0.2] - 2026-08-31

### Added

- Journal now records the token split and provider capacity per call
  ([#5](https://github.com/theaiteam-dev/conduit/issues/5)). `output_tokens`
  was `0` on every priced row and `cache_read`/`cache_creation` had nowhere to
  go, because the harness path summed all four token classes into a single
  scalar and wrote it to `input_tokens`. The journal gains
  `cache_read_input_tokens` and `cache_creation_input_tokens`, `input_tokens`
  now means UNCACHED input only, and `model` is filled from what the provider
  actually billed. The `claude-headless` adapter reads
  `--output-format stream-json --verbose`, whose `rate_limit_event` records
  per-window utilization and reset times as journal attributes — so "what
  fraction of spend is cache reads" and "what did this run draw against the
  plan" are queries rather than inferences. `model` is attributed to the model
  that consumed the most tokens, since a normal agentic call bills two or more.
  The stream is filtered line-by-line as it arrives, so reading these events
  does not hold an entire multi-minute agent transcript in memory. Additive and
  nullable: existing journals migrate in place, pre-split rows stay readable,
  and run/wave budgets still count the same totals (they sum all four columns).

### Fixed

- A provider rate limit no longer destroys a run
  ([#3](https://github.com/theaiteam-dev/conduit/issues/3)). A 429 was
  indistinguishable from a crash — both surfaced as `harness-nonzero-exit`,
  because the adapter bailed on the exit code before parsing the stdout that
  carried the diagnosis — and the retry loop had no delay, so a session cap
  exhausted a card's whole attempt budget in about three seconds, scrapped the
  card, and discarded the paid work from earlier attempts along with it.
  `claude-headless` now classifies a 429 as `harness-rate-limited` and carries
  the provider's reset time; the executor parks the card behind
  `cards.release_at` without consuming an execution attempt, and every other
  retryable class gets bounded exponential backoff. A card gated behind a
  future `release_at` no longer trips the liveness watchdog as a stall — which
  also fixes a latent bug for fan-out staggers longer than
  `no_progress_minutes` — while the consumption andon still halts a run that
  cannot afford to wait the cap out. A single park is capped at one hour, so a
  reset hours away re-checks the budget and refreshes its estimate rather than
  becoming one long blocking sleep. Under the default 10-minute run budget a
  capped run halts on wall clock; what fixes #3 is that the card stays `ready`
  rather than terminal, so `conduit resume` has something to dispatch.

## [1.0.1] - 2026-08-29

### Fixed

- Scoped the bounded-rework cap to each gate instead of the whole card
  ([#1](https://github.com/theaiteam-dev/conduit/issues/1)). `rework_cap` is
  declared per gate, but it was compared against `cards.rework_count` — a single
  lifetime counter incremented on every rework anywhere in the flow — so reworks
  spent at an early gate silently consumed every later gate's budget. A gate
  declaring `rework_cap: 3` could behave as 2, 1, or 0 depending on unrelated
  upstream history, and under the default `cap_policy: scrap` a gate whose budget
  was already spent upstream scrapped the card on its first rejection, destroying
  work that never received the rework cycles the flow promised it. Each gate now
  gets its full declared budget, on both the synchronous and the pooled
  (`--concurrency` greater than 1) paths. `cards.rework_count` is unchanged and
  remains the card's lifetime total.

## [1.0.0] - 2026-08-27

### Added

- Released the deterministic Conduit kernel with explicit station transitions,
  quality gates, bounded rework, terminal outcomes, and durable journal state.
- Added deterministic, transformation, and harness-delegated stations with
  typed inputs and outputs, provider-independent OpenAI-compatible model calls,
  and per-call usage attribution.
- Added binding-stamped checkpoints, crash-safe resume, an idempotent outbox for
  side effects, and shared-database isolation across concurrent runs.
- Added deterministic fan-out/fan-in, bounded worker concurrency, ingress
  listeners, and durable Slack human-in-the-loop decisions.
- Added a non-root, multi-architecture Docker distribution for Linux amd64 and
  arm64, published at `ghcr.io/theaiteam-dev/conduit-engine`.
- Prepared the fresh open-source repository, community policies, public
  documentation, and repository metadata for the initial public release.
- Added a locally verified, model-free README quickstart and a decision guide
  comparing Conduit with Temporal, n8n, and LangGraph.

[Unreleased]: https://github.com/theaiteam-dev/conduit/compare/v3.0.0...HEAD
[3.0.0]: https://github.com/theaiteam-dev/conduit/compare/v2.2.0...v3.0.0
[2.2.0]: https://github.com/theaiteam-dev/conduit/compare/v2.1.0...v2.2.0
[2.1.0]: https://github.com/theaiteam-dev/conduit/compare/v2.0.0...v2.1.0
[2.0.0]: https://github.com/theaiteam-dev/conduit/compare/v1.1.2...v2.0.0
[1.1.2]: https://github.com/theaiteam-dev/conduit/compare/v1.1.1...v1.1.2
[1.1.1]: https://github.com/theaiteam-dev/conduit/compare/v1.1.0...v1.1.1
[1.1.0]: https://github.com/theaiteam-dev/conduit/compare/v1.0.4...v1.1.0
[1.0.4]: https://github.com/theaiteam-dev/conduit/compare/v1.0.3...v1.0.4
[1.0.3]: https://github.com/theaiteam-dev/conduit/compare/v1.0.2...v1.0.3
[1.0.2]: https://github.com/theaiteam-dev/conduit/compare/v1.0.1...v1.0.2
[1.0.1]: https://github.com/theaiteam-dev/conduit/compare/v1.0.0...v1.0.1
[1.0.0]: https://github.com/theaiteam-dev/conduit/releases/tag/v1.0.0
