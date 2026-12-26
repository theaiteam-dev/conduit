# blackbox/

Black-box test suite for Conduit. Tests here exercise the shipped binary /
CLI surface only — **no imports from `src/`** — so they verify what a real
user or CI consumer actually sees, not internal implementation details.

## Layout

- `harness/journey-harness.ts` — the shared fakes + reusable assertions
  (`startJourneyHarness()`). The **only** module in this suite that owns the
  fake Slack server, the fake model gateway, workspace scaffolding, and spawn
  observation. Kept separate from `src/test-harness/`, which drives
  white-box crash/reference-flow tests against the executor directly.
- `unknown-flow-key.test.ts` checks that a misspelled gate critic blocks
  run, resume, explain, doctor and build. A marker file detects dispatch.
- `unsafe-command-arg.test.ts` checks that an unsafe argument on the second
  station blocks the same commands before the first station runs (#229).
- `output-schema-lists.test.ts` checks that an answer with too few list items
  fails its station with the field named, on a transform and a harness station,
  that a corrected answer passes, and that `conduit explain` reports a bad
  `output_schema` (#228). A list or `null` in a `type: object` field passes with
  one warning.
- `pool-flow-snapshot.test.ts` breaks, removes, edits and blocks `flow.yaml`
  during a run with `--concurrency 2` and checks that the workers still run the
  flow from run start. It also checks that `conduit resume` uses the current
  file (#240).
- `start-folder.test.ts` plants `.env`, `.env.local` and a `bunfig.toml` with a
  `preload` script in the folder the kernel starts in. With the documented start
  command, no value reaches a station and the script runs in no process: at
  `--concurrency` 1 or 2, in a subflow child, in a run of the listener and in the
  resume after a reply, also when a station writes the `bunfig.toml` during the
  run. A file named with `--env-file` reaches every station. It runs in the
  `blackbox` job with the rest of the directory.
- `run-settings.test.ts` runs one flow file with values from `--set`, the
  environment, the engine manifest and the defaults (#220): bad values start
  nothing, a resume and a listener restart keep the values a run started with,
  a new pass of a keyed run takes the current ones, and `CONDUIT_SETTING_*` is
  the same at `--concurrency` 1 and 4. The recovered run needs cgroup v2.
- `scheduled-ingress.test.ts` serves flows with a `schedule` binding (#219): a
  poll that prints nothing, one that prints more items than there are run
  slots, a listener restart, a failing poll script, a set time missed while the
  listener was down, SIGTERM during a poll with and without a grace, and
  `--validate`. It never waits for a clock minute.
- `run-retention.test.ts` cleans up the folders of real runs (#222): a flow
  without a `retention` block loses nothing, `--dry-run` changes nothing, the
  history and usage stay the same, a resume is refused and a new pass works,
  `confirm` decides per run, links are not followed, and the listener cleans once
  a day and alerts once when the folders stay over `max_size_gb`.
- `rank-answers.test.ts` answers rank stations with `conduit reply` against a
  local Slack stand-in (#261): two questions in one card are both asked and each
  gets its own answer, a waiting run leaves an answered card of another run held,
  and the query of the installation notes names an approval that was skipped.
- `outbox-two-runs.test.ts` runs a fan-out twice against one state database
  (#9): each run publishes once, a resume repeats nothing, and a deleted run
  can start again. A database from before the fix is upgraded without a second
  publish, and the query of the upgrade notes names the run that was skipped.
- `host-lock.test.ts` runs two flows with their own state databases that share
  a `worker.host_lock` (#230), at `--concurrency` 1 and 2: their commands never
  overlap, `flock(1)` takes part, a SIGKILL of the kernel keeps the lock until
  the command ends, a wait past `wait_seconds` or a symlinked lock file holds
  the card, and a missing folder refuses the run. It needs `flock`.
- `listener-shutdown.test.ts` sends real signals to a listener with
  `shutdown_grace_seconds` during a run: the run finishes, an event and a human
  reply sent meanwhile are handled by the next start, and the time limit, a
  second signal, Ctrl-C, a rate-limited run, a run waiting for a host lock and no run each end the wait as
  documented (#223).
- `golden-journey.test.ts` — the FR-1 golden Studio journey (WI-679): signed
  Slack event → real `conduit run` → HITL rank ask → Socket Mode reply →
  real `conduit resume` → terminal `done`, asserted entirely through public
  surfaces. This is the **worked example** every fault variant below builds on.
- `fault-*.test.ts` — fault variants of the golden journey (see "The standing
  rule" below). `fault-stalled-slack.test.ts` (WI-680) is the first shipped
  example.
- `fanout-owned-paths.test.ts`: fan-out owned paths (issues #73 and #124),
  with the kernel's cwd different from the project root. A proposal of
  relative child dirs seeds each `seed.json` under the project root, and a
  `skip_when: { source: seed }` predicate reads it from there. A proposal of
  existing dirs outside the project root is rejected: no child is seeded,
  nothing is written, and the parent is held with `owned_path_out_of_bounds`,
  the child and the path in its reason. Driven through
  `startJourneyHarness({ concurrentFanOut: true, fanOutOwnedPaths, skipChild })`.
- `harness/fake-claude.ts`: a scenario-driven stand-in for the headless
  Claude Code CLI. The harness-flow journeys point the shipped
  `claude-headless` adapter at it through engine config
  (`CONDUIT_HARNESS_CLAUDE_HEADLESS_COMMAND`). It reads a scenario JSON file
  named by `FAKE_CLAUDE_SCENARIO` (on the adapter's env allowlist), picks a
  role by a substring of the prompt, and uses a per-role counter file so call 1
  and call 2 can behave differently. Per call it can write files, emit
  stream-json lines (system/init, assistant tool_use, user tool_result,
  `rate_limit_event`, `result` with usage and `total_cost_usd`, optionally
  preceded by earlier `result` events with a cumulative `modelUsage`), delay, exit
  with a given code, go silent for the idle timeout, and spawn a `setsid`
  sleeper that writes its pid. Every invocation appends its argv, cwd and pid
  to a log. The stream shapes are copied from the recorded CLI fixture
  (`fixtures/harness/claude-stream-json.ndjson`), not imported.
- `harness/harness-flow.ts`: `startHarnessFlow()`, the scaffolding for
  `kind: harness` journeys. It writes a temp project (flow.yaml, prompts,
  inputs), temp state and journal DBs, the fake-claude scenario and a
  `#!/bin/sh` wrapper that execs it with the running bun binary (the adapter
  scrubs the child env, so `bun` may not be on its PATH). It runs the real
  `conduit run`, `conduit run status`, `conduit journal inspect` and
  `conduit doctor` as subprocesses. No Slack or listener. `journalSpans()` is
  a read-only journal DB read for span usage and binding-stamp columns
  (`binding_stamp`, `prompt_template_version`), which no CLI prints.
  With `stubSink`, it also serves the stub's call counter, log and barriers
  over HTTP on 127.0.0.1 (`startStubSink`), for a stub that runs
  write-confined and so cannot write the stub dir; the server appends to the
  same log file `stubLog()` reads.
- `harness-happy-path.test.ts`: one harness maker writes its declared output
  and the card reaches `done`; checks exit code, `run status` occupancy, the
  `<station>.harness` span and its usage, and the argv the kernel passed.
- `fault-concurrent-same-run-id.test.ts`: two `conduit run` launches of one
  run id start at the same moment (issue #48), over five fresh workspaces.
  Neither prints a constraint error, the stub is called once, and the card
  reaches `done` with one `research.harness` span. The other launch exits 1
  with the lease-conflict message naming the run, or, if the winner already
  finished, exits 0 after reporting the run's state.
- `harness-gate-critic.test.ts`: a harness maker gated by an agentic
  (`check.critic.harness`) critic. The critic rejects then passes, and the
  card goes back through the maker to `done`; a second case always rejects
  and the per-gate `rework_cap` scraps the card.
- `transform-critic-scrap-reason.test.ts`: a transform maker gated by a
  transform critic, against a fake OpenAI-compatible gateway on
  `CONDUIT_BASE_URL` (issue #42). The critic answers `{"accept": true}`,
  prose with no JSON, or a verdict cut off at `finish_reason: length`, and the
  card is scrapped as `critic-verdict-invalid: <validator error>`,
  `critic-verdict-unparseable` or `critic-output-truncated`; `conduit run`
  and `journal inspect` both print the reason, and neither prints
  `model-incompatible`.
- `transform-cache-tokens.test.ts`: three transform stations against a fake
  OpenAI-compatible gateway on `CONDUIT_BASE_URL` (issue #156). One answers
  with `usage.prompt_tokens_details.cached_tokens`, one with the
  `fireworks-cached-prompt-tokens` header only, one with no cache figure.
  `run status` prints each station's cache reads and share of input, and
  "no cache figure" for the third; `journal inspect` appends the split to the
  two spans that have one; the span columns hold uncached input and cache
  reads summing to `prompt_tokens`.
- `run-json.test.ts`: a program reads runs through stdout only (issue #216).
  `run --json` at concurrency 1 and 2 prints one object, equal to what
  `run status --json` prints, while a preload makes every pooled worker write to
  its own stdout. A budget halt exits 1 with its status and `resume --json`
  completes it, `run usage` counts a subflow's call once, an object longer than a
  pipe's buffer arrives whole, the read commands leave both database files
  byte-identical, and failures are `conduit.error/v1` objects. It runs in the
  `blackbox` job with the rest of the directory.
- `fault-resume-budget.test.ts`: resumes the listener starts share one run
  budget (issue #226). A webhook run loses its driver to SIGKILL after every
  station and stops at its total token budget. A run with no tokens left is not
  resumed and sends one alert across a listener restart. A run whose calls
  reach `max_cost_usd` over two drivers is not resumed again. A run that was down for
  longer than its wall-clock budget resumes with what is left of it.
- `stop-causes.test.ts`: a program tells runs that all ended `halted` apart by
  `cause` in `run status --json` (issues #217 and #208). A command that fails
  until its card is scrapped, a command killed for its timeout and one that
  exits 137 on its own, both in a pooled worker, a spent wall-clock budget, and
  a gateway that answers HTTP 400, for `run` and for `resume`. A driver killed
  with SIGKILL reads `driver_died`. It runs in the `blackbox` job with the rest
  of the directory.
- `unknown-cost.test.ts`: a model call whose gateway reports no cost is unknown
  in every total, never $0 (issue #235). A priced call, one with no cost header,
  and a subflow and its own subflow with one unpriced call each: `run status`,
  `run usage --json`, `journal inspect` and the halted-run summary count what is
  missing. `CONDUIT_FREE_MODELS` turns the missing figures of the models it names
  into 0 and leaves a reported figure alone.
- `cost-cap.test.ts`: `budgets.run.max_cost_usd` halts a run on the cost its
  calls reported (issue #236). A gateway that prices each call: a transform
  call, a gate critic and a subflow child that pass the cap, a second pass and a
  manual resume, a cap from a run setting, calls that report no cost, and a
  Codex station refused at load unless its model is free.
- `harness-fallback.test.ts`: an optional agent that always crashes does not
  stop the run (issue #234). After two failed calls the station finishes with
  its `worker.fallback` file, the next station reads it, and `run status`, its
  JSON object and `journal inspect` name it. A second attempt that works is
  kept. A token budget the failed calls reach stops the run, and a resume uses
  the fallback without another call, as does a resume after the engine was
  killed at the next station. It runs in the `blackbox` job with the rest of
  the directory.
- `cache-aware-budget.test.ts`: the run token budget counts cache reads at
  the billing adapter's weight, 0.1 for `claude-headless`, unless the flow's
  `budgets.token_weights` sets one (issue #125, ADR-0014). Two Claude harness
  stations each bill 600 uncached input, 70 output and 6,350 cache reads
  against `max_tokens: 6000`: with the adapter default the run completes and
  `run status` prints `budget tokens: 2610 of run max_tokens 6000 (raw 14040;
  cache weights per adapter)`; with a flow `cache_read: 1`, or the same raw size reported as
  uncached input, it halts on the tokens andon before the second station. The
  journal keeps the raw figures, and an out-of-range weight is refused at load
  with `INVALID_TOKEN_WEIGHTS`. It runs in the `blackbox` job with the rest of
  the directory.
- `harness-critic-budget.test.ts`: the run token budget counts the critic's
  spend (issue #26). Maker alone is under budget, maker plus critic is over,
  and the run halts on the tokens andon; a control run with more budget
  completes. The halt prints one andon line, and `run status` reports the run
  halted with its resume command (#83).
- `harness-critic-visibility.test.ts`: a `kind: transform` station whose
  only harness is its gate critic (issue #35). With the critic's binary
  missing, `conduit doctor` prints a FAIL line for the critic and exits
  nonzero, and `conduit run` refuses to start with `HARNESS_BINARY_NOT_FOUND`
  naming the critic. With it present, doctor prints the critic's ok line and
  `conduit explain` shows its adapter, model and tools with a `critic ` prefix.
  The journey serves a stub `/models` so doctor's exit code turns on the
  critic alone.
- `harness-claude-session-usage.test.ts`: a Claude call's tokens are the
  session total from `modelUsage`, not the last `result` event's `usage`
  (issue #108). The maker's call emits two results, as a session with a
  background subagent does; a run budget above the last turn's usage but
  below the session total halts on the tokens andon before the second station
  runs, and a control run with more budget completes. Runs once behind
  `claude-headless` and once behind `agent-sdk`.
- `prompt-edit-resume.test.ts`: editing a prompt or a skill between a halt
  and a resume re-runs the station that renders it (issues #131 and #93). A
  harness maker using one `worker.uses` skill, gated by a harness critic,
  halts on the tokens andon after its checkpoint is written; `conduit resume`
  then reuses the checkpoint when nothing changed, re-runs the maker when its
  `prompt_file` or the skill's `SKILL.md` changed (with `prompt_version`
  unchanged, and a different `prompt_template_version` on the journal row),
  and re-runs only the critic, with the new text, when the critic's prompt
  changed.
- `harness-idle-timeout.test.ts`: `worker.idle_timeout_seconds` kills a
  silent call, which is retried up to `max_execution_attempts` and then
  scrapped as `harness-idle-timeout`. A `setsid` sleeper spawned by the stub
  must be dead after the run when `conduit doctor` reports cgroup
  containment; under the process-group fallback that one assertion is skipped
  with a logged reason, or fails when `CONDUIT_REQUIRE_CGROUP_CONTAINMENT=1`.
  `blackbox.yml` sets that variable and creates a runner-owned cgroup before
  the suite, the same way `test.yml` does, so CI must take the cgroup branch.
- `harness-rate-limit-park.test.ts`: a blocking provider rate limit parks the
  card with no attempt consumed, and `run status` reports the run parked with
  its resume command, including when the park outlasts the wall-clock budget
  (#84).
- `harness/fake-codex-app-server.ts`: a scenario-driven stand-in for
  `codex app-server`, run behind the shipped `codex-app-server` adapter
  through `stub:` on `startHarnessFlow()`. `--version` prints the codex
  version the adapter checks against; `app-server` speaks the line-delimited
  JSON-RPC on stdio (initialize, thread/start, turn/start, turn/interrupt) and
  then, inside the turn, sends one approval request per scenario step: a
  shell command (`item/commandExecution/requestApproval`) or a file add
  (`item/started` fileChange, then `item/fileChange/requestApproval`). It runs
  the command or writes the file only when the kernel answers `accept`, then
  sends `thread/tokenUsage/updated` and `turn/completed`. Each turn logs its
  role, call number, argv, cwd, pid, the thread/start params and every
  decision received, in fields `stubLog()` reads, plus the turn's start and
  end times and the `TMPDIR` it ran with. With a `sinkUrl` in the scenario it
  uses harness-flow's stub sink instead of files, and a call's `barrier`
  waits there, as fake-claude-sdk does. The message shapes are copied from
  the adapter's unit-test peer, not imported.
  `harness/fake-codex-app-server.smoke.test.ts` drives it directly as a
  JSON-RPC client, including the sink and a barrier.
- `codex-app-server-gate.test.ts`: the per-call tool gate (issue #21) on a
  real `conduit run` with `enforce_owned_paths`. In one turn the fake asks
  for an allowlisted `cat`, a `curl`, a redirect, a write of the declared
  output and a write outside the project root; the kernel accepts exactly the
  first and fourth, only those effects happen, the card reaches `done`, and
  `journal inspect` prints one `gate-decision` row per request under the
  `research.harness` span, whose usage is the fake's token total. A second
  case drops `enforce_owned_paths`: the gate then confines writes to the
  project root, so the output write is accepted and the out-of-root write is
  still declined. A third case declines every call, so the output is never
  written and the card is scrapped as `harness-output-missing` after
  `max_execution_attempts`.
- `harness/fake-opencode.ts`: a scenario-driven stand-in for
  `opencode serve`, run behind the shipped `opencode` adapter through `stub:`
  on `startHarnessFlow()`. It binds 127.0.0.1 on a free port, prints the
  listening line the adapter reads, and checks HTTP Basic auth against
  `OPENCODE_SERVER_PASSWORD` on every request, the event stream included (a
  wrong password gets 401 and an `auth-rejected` log line). When the prompt
  arrives it plays the role's steps over the SSE stream: a running tool part
  plus a `permission.asked` per bash, write or `external_directory` step, or a
  `question.asked`. It runs the command or writes the file only when the
  adapter answers `once`, then reports the assistant message's tokens and
  goes idle. Every log line carries the fields `stubLog()` reads plus a
  `kind` (`serve`, `prompt`, `answer`, `question-reject`, `abort`,
  `auth-rejected`, and `done` with the call's start and end times and its
  `TMPDIR`); a bash answer also logs the command's exit code. With a
  `sinkUrl` it uses the stub sink and a call's `barrier`, as fake-claude-sdk
  does. The shapes are copied from the adapter and its unit-test fake, not
  imported. `harness/fake-opencode.smoke.test.ts` drives it directly to prove
  the auth check rejects a wrong or missing password, and to exercise the
  sink and a barrier.
- `opencode-gate.test.ts`: the per-call tool gate (issue #21) on the
  `opencode` adapter in a real `conduit run`. In one invocation the fake asks
  for an allowlisted `cat`, an `ls`, a pipeline, an `external_directory` read
  and a write of the declared output; the fake records `once` for the first
  and last and `reject` for the rest, only those effects happen, the card
  reaches `done`, and `journal inspect` prints one `gate-decision` row per ask
  under the `research.harness` span, whose usage is the fake's tokens. A
  second case sends a question: the adapter holds, aborts the session, and
  the card lands in `hold` at attempt 0 with the call's usage billed.
- `harness/fake-claude-sdk.ts`: a scenario-driven stand-in for the Claude
  Code CLI as the Agent SDK drives it, run behind the shipped `agent-sdk`
  adapter through `stub:` on `startHarnessFlow()`. The adapter hands it to the
  real `@anthropic-ai/claude-agent-sdk` as `pathToClaudeCodeExecutable`, and
  the fake speaks the CLI side of the SDK's stream-json control protocol: it
  answers the SDK's `initialize` control request and records the PreToolUse
  `hookCallbackIds` it registers, takes the prompt from the `user` message on
  stdin, and per scenario step sends an `assistant` `tool_use` message and a
  `hook_callback` control request carrying the PreToolUse hook input. It
  performs the step (runs the Bash command, writes the file) only when no hook
  answered `permissionDecision: "deny"`, stops the turn on `continue: false`,
  then sends a `result` message with usage and cost and exits when the SDK
  closes stdin. A relative `file_path` is resolved against the cwd before it
  is reported, as Claude Code's file tools take absolute paths. When no hook
  was registered nothing runs and the log says `ungated`. Each invocation logs
  its role, call number, argv, cwd, pid, the callback ids, every hook answer
  and what it did, in fields `stubLog()` reads; it can also spawn a `setsid`
  sleeper. With a `sinkUrl` in the scenario it claims its call number and
  sends its log line through harness-flow's stub sink instead of files, and a
  call's `barrier` waits there until a given number of calls have arrived, so
  a journey can prove two calls ran at once. The sink client is
  `harness/stub-sink-client.ts`, shared by all three fakes. The protocol shapes are read from
  the installed SDK (`sdk.mjs`, `sdk.d.ts`), not imported.
  `harness/fake-claude-sdk.smoke.test.ts` drives it with the SDK's `query()`
  and a test hook, without conduit, including the sink and a barrier.
- `agent-sdk-gate.test.ts`: the per-call tool gate (issue #21) on the
  `agent-sdk` adapter in a real `conduit run`. With `enforce_owned_paths`, one
  call makes an allowlisted `cat`, a `curl`, a redirect, a Write of the
  declared output and a Write outside the project root; the hook allows the
  first and fourth, only those effects happen, the card reaches `done`, the
  argv shows stream-json mode, `--setting-sources=` and the station's
  `--allowedTools`, and `journal inspect` prints one `gate-decision` row per
  call under the `research.harness` span, whose usage is the fake's result
  message. A second case drops `enforce_owned_paths`, and the out-of-root
  Write is still denied. A third case calls `AskUserQuestion`: the hook
  answers `continue: false`, the fake runs nothing after it, and the card
  lands in `hold` at attempt 0 with the result message's usage on the span. A
  fourth case runs the same hold under `max_tokens` below that usage, and the
  run halts on the tokens andon, so the held call's spend reaches the run
  budget. A fifth case checks that a `setsid` sleeper spawned by the CLI is
  dead after the run, with the same cgroup skip and require logic as
  `harness-idle-timeout.test.ts`.
- `agent-sdk-session.test.ts`: a keyed `agent-sdk` session (issue #180)
  across five `conduit run`s of a station with `session.key`. fake-claude-sdk
  keeps its transcript under `$CLAUDE_CONFIG_DIR/projects/` and resumes it on
  `--resume=<id>`. The second run with the same key resumes the first run's
  session and sees its prompt; another key starts fresh; after the stored
  transcript is deleted, the next run starts fresh, `journal inspect` prints
  `lifecycle session-lost` and the run completes; after `conduit session
  drop`, the key starts fresh. Every call ran in a run-scoped config dir,
  removed after its run, with `--setting-sources=`.
- `landlock-overlap.test.ts`: Landlock write confinement of overlapped
  harness calls (issue #122, ADR-0013) on the `agent-sdk` adapter, under
  `conduit run --concurrency 3`. A deterministic station fans out to three
  children of an `overlap: true` station. With confinement available, c1 and
  c2 meet at a barrier in fake-claude-sdk and their spans carry
  `concurrent: true` and `write_confinement: landlock`; c1's allowlisted
  `cp`, `truncate` and `rm` into c2's owned dir, over a shared project file
  and through a symlink into c2's dir all fail and leave the files unchanged,
  and every card reaches `done`. c3, whose second owned path does not exist,
  runs serially with that `overlap_fallback`. `conduit doctor` reports the
  Landlock ABI. A control run with `CONDUIT_LLEXEC` naming a missing file
  runs every child serially with the "write confinement unavailable"
  fallback, warns once, the same attacks land, and the serial integrity check
  holds c1. When `conduit doctor` reports no write confinement, the confined
  case is skipped with the doctor line, or fails when
  `CONDUIT_REQUIRE_LANDLOCK=1`. `blackbox.yml` builds the helper with
  `scripts/build-llexec.sh` and sets that variable, as `test.yml` does.
- `landlock-overlap-adapters.test.ts`: the same confined and control cases on
  the `codex-app-server` and `opencode` adapters, whose servers run each
  command themselves, so the confinement must hold for the server's own
  children. The confined case also checks that c1 and c2 each ran with their
  own `conduit-call-tmp-*` TMPDIR and that the kernel's TMPDIR is empty after
  the run: no call temp dir, run-scoped `CODEX_HOME` or opencode dir left.
- `fault-ingress-sweep-storage-error.test.ts`: a storage error in the
  listener's re-drive sweep (issue #47). It seeds a failed `ingress_events`
  row attributed to the journey flow and adds a trigger that fails every UPDATE of that table with SQLite's
  disk-full message (`faults.setIngressStorageFault`,
  `faults.seedFailedIngressEvent`), with the sweep interval shortened through
  the `redriveIntervalMs` harness option. The listener must keep serving,
  print one `event=redrive-sweep` alert across several failed ticks, log
  `sweep_error`, count no attempt, and re-drive the row once the trigger is
  dropped.
- `stale-temp-dir-sweep.test.ts`: the first run in a kernel removes the
  run-scoped temp dirs (`conduit-call-tmp-`, `conduit-claude-config-`,
  `conduit-codex-home-`, `conduit-opencode-`) whose owner is gone, a dead pid
  or a reused pid with another start time, and keeps a live owner's dir,
  untagged and malformed names, other prefixes, and a file or symlink with a
  matching name. A dead owner's credentials link is dropped without touching
  its target, a dir the sweep cannot remove does not stop the run, and the
  run's own `conduit-claude-config-` dir, tagged with the kernel's pid and
  start time, is gone after the run.
- `schema-mismatch.test.ts`: a state DB stamped with a schema version the
  binary cannot open (issue #50). Stamped far above the binary's version,
  `conduit run status` exits nonzero and says the DB was written by a newer
  Conduit and to upgrade the binary or image; stamped at version 1,
  `conduit doctor` says the DB is older than the oldest version the binary
  migrates and no migration ran. Both leave `PRAGMA user_version` unchanged,
  and the version the message says the binary supports is the one the CLI
  stamps on a fresh DB.
- `no-internal-imports.test.ts` + `harness/import-scan.ts` — the zero-imports
  gate (AC-1): a TypeScript-compiler-API scan that fails if any file under
  `blackbox/` imports anything resolving into `src/`.
- `webhook-duplicate-run-id.test.ts`: a duplicate webhook delivery names the
  run the original started (issue #52). It boots `conduit listen` with two
  HMAC-signed webhook flows of one deterministic station each, one unkeyed and
  one keyed on `run_key`, without the journey harness or Slack. Per route it
  POSTs the same delivery twice: the first answers `202` `accepted` with a
  `run_id`, the second `200 {"outcome":"duplicate","run_id":…}` with the same
  id, and `conduit run status --run <id>` finds that run.
- `pool-cgroup-lost.test.ts`: a station makes the kernel's cgroup read-only
  during the run (issue #244). The next station's command does not run, and its
  card is held there with the reason and no attempt spent, in a pooled worker
  and in the kernel. An effectful station leaves no pending intent. It needs
  cgroup v2 and a user other than root, and is skipped without them. With
  `CONDUIT_REQUIRE_CGROUP_CONTAINMENT=1`, as in CI, it fails instead when it
  cannot create a cgroup.
- `backup-restore.test.ts`: `conduit backup`, `backup verify` and a restore
  (issue #232). Backups run in a loop while a run writes, and each one passes
  `verify` and has the journal row behind the lane of each card in its state copy. The listener
  is then stopped, the backup takes the place of the databases, and the held
  run shows the same figures, is answered and finishes. A second journey
  restores into a new directory, resumes a run that lost its driver there, and
  continues a keyed `agent-sdk` session. In both, the effectful station runs
  once.
- `scaffold.test.ts` — pins the plumbing in this file (test-script scoping,
  the required `blackbox` CI job's name and unfiltered trigger).

## Platform requirements

**This suite requires Linux.** The harness observes the `conduit run`/`resume`
grandchildren the listener spawns by reading `/proc` (`SpawnObserver` in
`harness/journey-harness.ts`), which exists only on Linux; `startJourneyHarness()`
throws at boot on any other platform rather than dying later at an opaque
`waitFor` timeout. CI runs on `ubuntu`. macOS/Windows contributors should run
the suite inside a Linux container or VM.

## Running

```sh
bun run test:blackbox        # the suite itself
bun run typecheck:blackbox   # tsc --noEmit against blackbox/tsconfig.json
```

Both are **intentionally separate** from `bun run test`/`bun run typecheck`
(scoped to `src/` only). CI runs them in their own required job, `blackbox`,
alongside the `tests` job in `.github/workflows/test.yml`; a PR cannot merge
until both pass. See `.github/workflows/blackbox.yml` for the CI wiring and the
burn-in record that preceded promotion. `.github/workflows/release.yml` runs
the suite again, with the unit suite and the mutation check, before it
publishes, because a squash merge produces a tree no PR check ran on.
`scaffold.test.ts` pins both.

`blackbox/tsconfig.json` extends the root `tsconfig.json` and scopes
`include` to this directory — it is what makes `typecheck:blackbox` a real
signal. Before it existed, nothing type-checked files under `blackbox/`, so a
call to a method that didn't exist on `Harness` only surfaced at runtime.

## The standing rule: every production bug becomes a fault variant

**When you fix a bug that was found in production (or found live against the
shipped binary during review, the same category), the fix is not done until
this suite has a fault variant that reproduces the failure mode and asserts
the fix holds.** This is how the golden journey earns its name — it's not a
static demo, it's a growing net.

A fault variant does **not** need to be a 1:1 reproduction of the original
bug's exact trigger. It needs to exercise the same *failure class* against
the real shipped binary, through the same public surfaces the golden journey
already uses, so a future regression in that class is caught the same way.

## How to add a fault variant

Use `golden-journey.test.ts` as the structural template and
`fault-stalled-slack.test.ts` as the template for injecting a fault
mid-journey. The steps:

1. **Boot the harness.** `const h = await startJourneyHarness()` in
   `beforeAll`, `await h.cleanup()` in `afterAll`. Boot spawns a real
   `conduit listen` child (temp state+journal SQLite DBs, temp workspace, a
   scaffolded flow), a fake Slack Web API + Socket Mode server, and a fake
   OpenAI-compatible model gateway — all wired to the child purely via env
   (`SLACK_API_BASE_URL`, `CONDUIT_BASE_URL`, `CONDUIT_SLACK_SIGNING_SECRET`,
   DB paths). Never import anything from `src/` to do this — `startJourneyHarness`
   is the only sanctioned way in.

2. **Inject your fault before triggering the journey**, if it's a
   pre-existing condition:
   - `h.faults.setStall(surface, true)` — the named fake-Slack endpoint
     (`"chat.postMessage"`, `"files.getUploadURLExternal"`, `"upload_bytes"`,
     `"files.completeUploadExternal"`, `"apps.connections.open"`) accepts the
     request and never responds, up to a 10-minute internal cap (so a broken
     bound in the child will time the *test* out, not hang forever).
   - `h.faults.setDuplicateDelivery(true)` — every `sendSignedEvent` /
     `sendInteractiveResponse` call fires its payload twice, for testing
     exactly-once / idempotency guarantees.
   - Environment-variable faults (e.g. a short `SLACK_FETCH_TIMEOUT_MS`) must
     be set on `process.env` **before** calling `startJourneyHarness()` — the
     harness spreads `process.env` into the spawned child's env at boot, so
     setting it after boot has no effect on that child.

3. **Trigger the journey.** `await h.sendSignedEvent(event)` POSTs a
   correctly-signed webhook event to the child's real `/slack/events` route
   (the v0 HMAC scheme mirrors production exactly). Then
   `await h.waitFor(() => h.spawns.runInvocations().length >= 1, {...})` to
   observe the real `conduit run` child the listener spawns — never assume
   it happened, wait for it.

4. **If your variant needs a HITL reply**, discover the ask's correlation id
   (not printed by any CLI surface — see step 6) via
   `h.assert.explainField(cardId, "reason", { runId })` until it matches
   `/^hitl::/`, then call `await h.sendInteractiveResponse(correlationId, value)`.
   **Trap:** pass `correlationId` **verbatim** as the interactive action id —
   it already carries the full `hitl::<runId>::<cardId>::<station>::<attempt>`
   format from `executor.ts`. Prefixing it again (`` `hitl::${correlationId}` ``)
   double-prefixes to `hitl::hitl::...`, which the production correlation
   lookup never finds, so the resume silently never spawns. This bit the
   harness itself once (WI-679) — don't reintroduce it in a variant.

5. **Assert the outcome through a real public surface, not a DB read.**
   - `h.assert.exitCode(spawnRecord, 0 | 1)` — derives the run's actual
     kernel outcome (0 = reached `done`, 1 = reached `scrap`) fresh from the
     journal DB each call; throws a distinct "not yet resolved" error if the
     run is still parked (e.g. at `hold`), so you can `waitFor` on it safely.
   - `h.runConduit(args: string[])` — spawns `conduit <args>` for real
     against the harness's live DBs/env and returns `{stdout, stderr,
     exitCode}`. **This is the run-narration surface**:
     `h.runConduit(["journal", "inspect", cardId, "--run", runId])` prints the
     ask (`hitl.ask`), the human selection (`hitl.selection`), and the
     terminal transition (`entered_lane: ... → done`). **`conduit explain`
     is NOT this** — it renders only the *static* flow diagram from a flow
     path, has no run/journal awareness, and fails `loadFlow` if you pass it
     a run id. Use `journal inspect`, not `explain`, whenever an AC calls for
     "the journey visible on `conduit explain`" — that's a composite-surface
     reading the reviewers have already accepted (see WI-679/680's review
     trail), not a literal `explain` invocation.
   - `h.listenerStderr()` — the listener child's accumulated stderr,
     continuously buffered since spawn. Useful for listener-level failures,
     but **not** for run-level ones: the listener discards its spawned
     `run`/`resume` children's stderr (`main.ts`'s `spawnConduitRun`), so a
     named failure inside a run/resume always lives in `runConduit`'s output,
     never here.
   - `h.assert.artifactContent(relPath)` — reads a file from the scaffolded
     project workspace (e.g. `"delivery.txt"`).
   - `h.slack.posts()` / `.uploads()` / `.completeUploadCount()` — the fake's
     recorded traffic, for exactly-once assertions across a resume boundary.
     `completeUploadCount()` increments **only** on `files.completeUploadExternal`
     — never on `getUploadURLExternal` or the raw byte upload — so it's the
     correct "one real delivery" counter.
   - `h.assert.explainField(cardId, field, opts?)` is a raw journal-DB
     `SELECT` — legitimate for discovering internal-only data no CLI prints
     (like the correlation id above), but **not** a substitute for a public-surface
     assertion on anything an AC claims is user-visible. If reviewers can't
     tell the difference from the test alone, add a comment explaining why
     the DB read is the correct choice for that specific lookup (see
     `golden-journey.test.ts`'s step 4 for the pattern).

6. **No fixed sleeps, anywhere.** Every wait in the harness and in every
   shipped test is `h.waitFor(condition, { timeoutMs, intervalMs? })` —
   condition-polled with a bounded timeout. A fixed `sleep()` in a fault
   variant either flakes (too short) or silently hides a real hang (too
   long, masked by an unrelated pass). If you're tempted to add one, there's
   almost always a real condition to poll instead (a spawn count, a
   `runConduit` narration marker, an assertion that stops throwing).

7. **Verify determinism before submitting**: run your new test file 3
   consecutive times locally. The suite is a required CI check, so a flaky
   fault variant blocks every PR, not just yours.

### Available fault knobs today

| Knob | Effect |
|---|---|
| `h.faults.setStall(surface, on)` | Named fake-Slack endpoint accepts and never responds (bounded internally at 10 min) |
| `h.faults.setDuplicateDelivery(on)` | Every signed event / interactive reply is delivered twice |
| `process.env.SLACK_FETCH_TIMEOUT_MS` (set before boot) | Short-circuits the child's Slack fetch bound, so a stall settles fast in tests |

If your bug needs a fault knob that doesn't exist yet, add it to
`journey-harness.ts` (the harness's own smoke test —
`journey-harness.smoke.test.ts` — must stay green) rather than working around
its absence inside a test file.

## Seeded backlog: known production bugs awaiting a fault variant

These are real production-discovered failure classes that do **not** yet
have a fault variant in this suite. Picking one up means writing a
`fault-*.test.ts` following the guide above; check it off here once it lands.

- [ ] **In-flight liveness false positive** — the liveness watchdog kills a legitimately still-in-flight
      call (false-positive stall detection under real latency, not a hang).
- [ ] **Misreported fetch timeout** — an implicit fetch timeout is misreported as a different
      failure class on the observability surface (the *shape* of the error
      is wrong, not just its presence).
- [ ] **Silent terminal outcome** — a card silently exits to `scrap`/`hold` with no failure
      surfaced anywhere a human would see it. **Partially materialized**
      this mission as WI-686 (a sync-path FSM bypass found via this very
      suite); WI-681 is planned as its shipped fault variant — check WI-681's
      status before starting this one from scratch.
- [ ] **Swallowed gateway error** — a model/gateway error response body is swallowed instead of
      surfaced, so the operator sees a generic failure instead of the
      upstream's actual error detail.

## Suite ground rules

- **Zero imports from `src/`.** Enforced by `no-internal-imports.test.ts`
  (`harness/import-scan.ts`), which walks the real TypeScript AST of every
  `.ts` file under `blackbox/` and fails on any import/export/require/`import
  x = require(...)` whose specifier resolves into `<repoRoot>/src`. This
  isn't a style preference — it's what makes the suite prove the *shipped
  binary* works, not just the in-process kernel. If you need something from
  `src/`, you almost certainly want a public surface instead (spawn the
  binary, hit the fake server, read `runConduit`'s output) — see "How to add
  a fault variant" above.
- **Scoped typecheck.** `blackbox/tsconfig.json` extends the root config and
  scopes `include` to this directory; `bun run typecheck:blackbox` runs
  against it. The root `bun run typecheck` stays `src/`-only. Both block
  merges: a type error here fails the required `blackbox` job.
- **Required CI, after burn-in.** `.github/workflows/blackbox.yml` runs
  `test:blackbox` and `typecheck:blackbox` on every PR in a job named
  `blackbox`, which the `main` ruleset requires by name. Keep that name, and
  keep `pull_request` unfiltered: a renamed or path-filtered required check
  never reports, and every PR waits on it. Never name it `tests`, which the
  ruleset reads as the `test.yml` gate. The suite ran advisory-only from
  2026-08-27 until its promotion on 2026-09-26 (48/48 executed runs green).
