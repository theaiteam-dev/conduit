# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Status

**MVP kernel + harness precursor tier shipped with Phase 1 exit criterion met (v0.3.1).** Build-order steps 1–7 (deterministic substrate:
transform + deterministic stations, atomic claim, tick planner, checkpoint binding stamps, exactly-once
recovery), 7.6 (multimodal image inputs), 7.7 (Docker packaging), 8.1 (deterministic fan-out/fan-in +
rank/HITL), 8.2 (ingress listener, including one run per subject for a webhook `run_key`: events
become passes of that run via `conduit run --append-pass`, routed by `src/ingress/keyed-runs.ts`), **9c (harness tier: `kind: harness` station wrapping
external headless agent CLIs, the tier for all agentic work)**, and **engine-config adapter registration (per-run projectRoot binding)**
are complete and driven by `runExecutor`. The owned-paths integrity gate, checkpoint cascade invalidation,
the per-wave subtree budget, and the harness adapter registry (environment-config populated at boot) are
wired. Phase 1 exit criterion met: research flow runs end-to-end with real adapters (claude-headless,
codex-exec) and self-serve E2E evidence via `CONDUIT_E2E_CLAUDE=1`. Step 9b, the in-kernel agentic
Tool-Bridge, is **retired**: the loader rejects `kind: agentic` (`RETIRED_WORKER_KIND`) and agentic work runs
on harness stations. Remaining: the harness Law gaps (network egress denial, #173; Landlock confinement of
serial calls and gate critics, #174) and the **kaizen** loop (step 10) — see the build order in
`SPEC.md §16` and `docs/build-order.md`.

## What this is

Conduit is a **deterministic, model-independent flow-shop for LLM labor** — a lean-manufacturing assembly line applied to knowledge work. The kernel is a Bun/SQLite state machine; LLMs are workers at stations, never in the control loop.

The central insight: three independently-built systems (A(i)-Team for code, Studio for ad assets, Autocut for video) converged on the same kernel architecture. Conduit extracts that kernel so **the flow becomes config (`flow.yaml`), not code**.

## Orientation — read in this order

1. `docs/philosophy.md` — the worldview (why shaped this way)
2. `README.md` — the pitch, glossary, and build order
3. `SPEC.md` — the full design (state machine, `flow.yaml` schema, quality system, cost model)
4. `adr/` — why each major decision was made

## Core concepts

### The vocabulary (lean → Conduit)

| Lean term | Conduit component |
|---|---|
| Production line | a `flow` defined in `flow.yaml` |
| Station | a lane with a worker and optional QC |
| Kanban card | a `card` (epic = parent card, task = child) |
| Quality gate | a `check` station (LLM critic) with a back-edge |
| Rework loop | reject-to-an-earlier-station, bounded by four guards |
| Scrap bin | the `scrap` terminal lane |
| Andon cord | the global run budget + liveness watchdog → halt |
| Standard work | a crystallized **skill** (named, reusable) |

### Station taxonomy — the key distinction (SPEC §4)

Every station is classified on two orthogonal axes:

**Axis 1 — execution `kind`:**
- `deterministic` — no LLM; a command or function (`ffmpeg`, `git`)
- `transform` — one LLM call, typed data in/out, **no tools, no loop** (most critics/briefers)
- `harness` — LLM with Read/Write/Bash in a multi-turn loop, run by an external agent CLI; adapters with `canGatePerCall` put every tool call past the kernel's gate
- `subflow` — a nested flow run as one station

(`agentic`, an in-kernel tool loop, is retired; the loader rejects it.)

**Axis 2 — `effectful: true|false`:**
- `pure` — replays cleanly from checkpoint
- `effectful` — billed call or irreversible side effect (image-gen, git commit, publish) → needs the outbox + idempotency key

This matters because **the Law (§7) applies only to `harness` stations**. A `transform`-only flow (Studio) ships without any of the tool-using safety surface. The MVP can be built without it.

### The state machine — `(lane, status)` (SPEC §3)

Each card has two orthogonal fields:
- **`lane`** — *where* the card is (routing). Either a station from `flow.yaml` or a kernel terminal (`intake`, `done`, `scrap`, `hold`).
- **`status`** — execution sub-state (scheduling). Universal: `waiting → ready → claimed → working → done_pending_ack`, plus `interrupted`, `held`, `awaiting_children`, `scrapped`.

A card is dispatchable iff: `status=ready` AND lane is a work station AND under WIP cap AND a worker slot is free — ANDed in a **single atomic SQLite transaction**.

### The quality system (SPEC §6)

Quality comes from `work → check → bounded rework`, not from one smart call. Keep two checks strictly separate:
- **Integrity check** — deterministic Summary Hook in the DONE transaction (files ⊆ owned paths, schema valid)
- **Quality check** — a separate QC station (LLM critic, usually a pure `transform`, back-edge to an earlier lane)

Rework is bounded by **four independent guards**: per-card, **per-gate** rework cap → scrap (`rework_cap` is declared on each station's `check:` block, so the counter it bounds is scoped to the `(card, gate)` pair — `cards.rework_count` stays the card's lifetime total, which is history, not a budget), per-execution-attempt cap, progress-monotonicity on findings hash (not artifact), and budgets at card/wave/run scope + liveness watchdog.

### The Law (SPEC §7)

Because Conduit runs its own runtime with no provider safety net, the Law is the **only guardrail**:
- Path ownership — writes ⊆ card's `owned_paths`, symlink-resolved
- Bash positive allowlist: only listed executables. Deterministic stations allow no shell metacharacters, checked when the flow loads and again at the spawn by one function (`unsafeCommandTokens`); the harness per-call gate reads the command with a fail-closed shell lexer that also accepts literal quoting and `|` between allowlisted programs, and refuses separators, redirects and expansions
- Default-deny network egress is required for content workers. Enforcement is pending (#173). Setting `security.network_egress: deny` only produces a warning.

The Law applies to `harness` stations only (enforced pre-execution by the per-call gate on `canGatePerCall` adapters, except that on `agent-sdk` another `PreToolUse` hook's `updatedInput` can replace an approved input, which the adapter detects only after the call runs and holds as `input_rewritten`; egress denial, #173, and serial-call write confinement, #174, are not yet enforced). It is load-bearing; hooks must have unit tests. A disabled hook is how a flow learns to `rm -rf` the wrong directory.

### Checkpoint soundness (SPEC §5)

Each checkpoint carries a **binding stamp**: `hash(model_id, prompt_template_version, input_artifact_hashes, flow_version)`. A completed station is skipped on resume **only if the binding stamp matches**. Mismatch invalidates and cascades downstream. Effectful stations additionally use an outbox + idempotency key (never blind-retry a publish/commit).

## Runtime and packaging decisions

- **Bun** (ADR-0002): the kernel runtime. One binary provides `Bun.spawn` (vfork, cheap), native `process.send` IPC (no broker), in-process `bun:sqlite` (no driver), and zero-compile TypeScript. The kernel and userland are one language, hot-loadable.
- **Docker-first** (ADR-0003): distribute as Docker images with Bun baked in. `conduit.sqlite` + project root must live on a mounted volume — never the ephemeral container FS. Secrets via env/-e, never baked into an image layer. Harness stations get container-level blast-radius containment.

## Build order

See [`docs/build-order.md`](./docs/build-order.md) for the canonical sequence. Steps 1–7 ship the MVP (Studio, no tool-using surface); 7.6–7.7 add multimodal input and Docker packaging; 8.1–8.2 add deterministic branching/HITL and the ingress listener (all shipped). Step 9 shipped as the harness tier (9a, 9c) with 9b retired; step 10 (kaizen) remains.

### Built-as-library vs. driven-in-production

Some kernel modules are **fully implemented and unit-tested but not yet called by the production executor** (`src/controller/executor.ts` / `runExecutor`). This is deliberate — they are later-build-order capabilities waiting for their step — **not dead code or bugs**. Do not assume `runExecutor` exercises them just because the tests are green; the unit tests drive the modules directly, and some integration/crash tests drive the `src/test-harness/` scaffolding (`crash-oracle.ts`, `reference-flow-runner.ts`) rather than `runExecutor`.

**Wired into `runExecutor` today:** the `(lane, status)` FSM (`statemachine/transitions.ts` — the executor routes every post-work transition through `transition()`), the effectful outbox + idempotency discipline (`checkpoint.ts` `writePendingIntent`/`commitIntent`/`reconcileOnResume`, gated on `station.effectful`), `cap_policy` (`flow.defaults.capPolicy`, applied via the FSM) with guard #1's counter derived **per `(card, gate)`** from the card_log (`quality/rework.ts` `countGateReworks`) rather than the card's lifetime `rework_count`, the atomic claim, checkpoint skip-on-resume (binding-stamp match), **binding-stamp cascade invalidation** (`cascadeInvalidation` — a stale upstream stamp on resume invalidates downstream checkpoints), the **MARK_DONE owned-paths integrity gate** (`worker/integrity.ts` `checkIntegrity` — opt-in per flow via `defaults.enforce_owned_paths`; a write outside `owned_paths` hard-pauses to `hold`), the **per-wave/subtree budget** (`aggregateByWave`/`checkWaveBudget` — guard #4's wave scope; an over-budget `parent_id` subtree is scrapped without halting the run), **fan-out / fan-in** (`dag/expand.ts` `commitFanOut`/`validateExpansion`/`evaluateFanIn` — acyclic-deps + disjoint-ownership validation, child seeding, quorum/all/best-effort merge; issues #73 and #124: `validateExpansion` and `commitFanOut` take the run's `projectRoot` (required on `ExpandOptions`), resolve every proposed `owned_paths` entry against it through `canonicalOwnedPaths`, never against the kernel's cwd, and reject the proposal with `owned_path_out_of_bounds` when an entry lands outside the canonical root by an absolute path, a `..` escape or a symlink, which holds the parent with the child and path in its reason; the disjoint-ownership check then compares those canonical paths with `ownedPathSetsIntersect`, so two spellings of one path, or a dir and a path inside it, overlap under both `reject` and `serialize`; and since every `seed.json` is written before any child runs, `commitFanOut` rejects two seeded children whose `owned_paths[0]` share a realpath with `seed_path_conflict`, whatever their `depends_on`), **card-scoped input resolution** (issue #51: `flow/resolve-input.ts` `resolveInputPath` is the one resolver for the transform and harness binding-stamp hashers, `renderPrompt`, the harness input mounts and the gate critic's mounts; names in a station's `input_scope.owned_dir`, plus the reserved `seed.json`, resolve from the card's `owned_paths[0]` against `projectRoot`, everything else from `projectRoot`, and every read is confined to the directory it resolves from. A card-scoped input on a card with no owned dir fails closed: the stamp hashes `''`, render throws, and a harness station holds the card), **card-scoped declared outputs** (issue #98: `flow/resolve-output.ts` `resolveDeclaredOutputs` is the one resolver for declared-output locations, used by the transform writer, the harness maker's destinations, stale-file removal, presence check, `outputs[0]` JSON/schema read and artifact hashes, and `deliver.files` via `resolveDeliverFile`; the gate critic reads a station's card-scoped outputs through `resolveInputPath` with `cardScopedArtifactNames`, which joins them to the same `resolve(projectRoot, owned_paths[0])`. `output_scope: owned_dir` is allowed on transform and harness stations. On a harness station the kernel appends an "Output files" section with each absolute path to the prompt and passes `HarnessInvocation.declaredOutputs`, holds the card before invoking when the owned dir is missing, outside the project root or escaped by an output name, and removes each card-scoped output before every attempt so only a file the current call wrote is collected; the loader rejects a card-scoped harness output that is also a card-scoped input or `seed.json`. The default `project_root` scope keeps its prompt and its no-removal behaviour), **rank QC + HITL selection** (`quality/rank.ts` `runRankCheck` — short-list, hold for a human pick, `conduit reply`), **harness-critic spend folded into the run/wave budgets** (issue #26: `quality/gate.ts` `runHarnessGateCheck` binds the `HarnessResult` it used to discard and returns a `CriticUsage` on every `GateDecision` branch, including the failure ones, since a critic that timed out or returned a garbled verdict was still billed; `runGateCheckOrAdvance` folds it via `foldHarnessUsage` BEFORE its andon check, so a budget-busting critic trips on its own spend, and journals it as `<station>.harness-critic`, a name kept deliberately distinct from the maker's `<station>.harness` because `countConsecutiveRateLimitParks` keys its streak on that exact string. Only the AGENTIC critic populates `criticUsage`: a transform critic's spend already folds through `trackingAdapter`, so populating it there would double-count, and a regression test pins that asymmetry. `check.critic.model` now reaches `HarnessInvocation.model` with station-over-adapter precedence, reading the loader's `''` as absent rather than as a model name. A harness throw that carried usage is billed rather than written off: `worker/harness-adapter.ts` `usageFromThrow` is the single reader, the claude and codex adapters attach a recovered figure to their classified throws, and both the maker catch and the rate-limit park fold it), **named harness agents** (issue #28, and #109 for `agent-sdk`: a `claude-headless` or `agent-sdk` station's `agent:` or `check.critic.agent` resolves through `worker/harness-adapter.ts` `resolveHarnessAgent` against `CONDUIT_HARNESS_<NAME>_PLUGIN_DIRS` at load and again at dispatch, and a miss holds the card; the maker folds the agent name and definition-file SHA-256 into `prompt_template_version` via `computeAgentAwarePromptTemplateVersion`, on top of the version every transform and harness station stamps (`prompt_version`, then the ordered `worker.uses` skill hashes, then the SHA-256 of the rendered template via `computePromptContentAwarePromptTemplateVersion`, issues #93 and #131; the executor reads the template once and both hashes and renders it), and the critic, which writes no checkpoint, records them only on its journal span. On the SDK path the CLI runs its default agent, without an error, when it cannot find the requested one, so `agent-sdk` also checks the init message's `agents` list and each main-thread tool call's `agent_type`, and a miss ends the call with `HARNESS_GATE_HOLD_CODE`, which holds the card), **run-scoped `CLAUDE_CONFIG_DIR` isolation** (issue #29, opt-in via `_ISOLATE_CONFIG`, always on for a write-confined `agent-sdk` call, issue #122, and for any call under `run_as`, issue #181: `worker/claude-config-isolation.ts` builds a per-invocation dir holding only a credentials link), **keyed `agent-sdk` sessions** (issue #180: a harness station's `worker.session.key`, JSON paths into its first input, validated at load by `flow/load.ts` `validateHarnessSession`, which names the adapter when it is not in `SESSION_CAPABLE_HARNESS_ADAPTERS`, and rejects `overlap: true` and a flow without `flow:`; before the maker invokes, `controller/harness-session.ts` `prepareHarnessSession` resolves the key through `resolveRunKey`, takes the per-key lease in the state DB's `harness_sessions` (`run/harness-sessions.ts`, pid plus start time as `run-lock.ts` does, waiting up to the call timeout plus 60 s and then holding the card), and passes `HarnessInvocation.session`; `worker/harness-session-store.ts` is the one place that decides where a key's files live (`harness-sessions/<hash>/` next to the state DB) and copies the transcript into the call's run-scoped config dir and back; under run_as (issue #182) the call's config dir is the login's, so the files live in `<hash>/run-as/<uid>/`, a 0700 directory the login owns, made by `ensureRunAsOwnedDirs` with `within` while the lease is held (`ensureRunAsSessionSlot`; its parent `run-as/` is the kernel's, group the login's, 0710), and `worker/run-as-session-helper.ts`, started as the login by `callRunAsHelper` with its working directory there, copies them in and out with every entry opened `O_NOFOLLOW` through its parent's descriptor, while the billing baseline stays in the kernel's `run-as-baseline.json`; a session kept in one mode or by one login is not found in another, which is `session-lost`; a keyed call always gets a run-scoped config dir, a missing or refused transcript starts a fresh session with a `lifecycle session-lost` event, a session the adapter could not copy back emits `session-not-kept` after `end` and keeps the stored one, a resumed call is billed against the billing baseline stored beside the transcript (`worker/harness-session-billing.ts`: the CLI reports `modelUsage` and `total_cost_usd` as the whole session's totals on `--resume`, so each result is rewritten to current minus baseline before the usage event and `buildKnownUsage` read it; a missing or malformed baseline falls back to the call's own assistant-message usage and emits `session-baseline-missing`, and so does a resumed result whose totals are below the baseline, emitting `session-totals-backwards` (`totalsWentBackwards`; the CLI restores the totals from the transcript, which the child can rewrite, issue #182)), both copies keep only regular files and real directories (`lstat`, `O_NOFOLLOW`, links never followed), a re-invoke after a rate-limit park resumes the stored id, and `conduit session drop` forgets a key, removing every non-kernel entry under `run-as/` as its owner; the `usage` event's `contextTokens` is the last main-thread request's context size), journal provenance on stamped station spans (`binding_stamp`, effective prompt version, `agent`, `agent_sha256`), the consumption andon, the liveness watchdog (`checkLiveness`/`checkConsumptionAndon` — a card gated behind a future `cards.release_at` counts as scheduled, not stalled), the **rate-limit park** (a `harness-rate-limited` adapter throw re-readies the card behind `release_at` via the FSM's `RATE_LIMITED` event, consuming no execution attempt — on a rework invocation too, though an **effectful** station escalates to `hold` instead of parking, because its pending outbox intent would re-dispatch at the same idempotency key and reconcile can only answer `escalate_hold`; because no rework guard bounds a park, consecutive parks are counted from the `<station>.harness` journal spans and the `MAX_CONSECUTIVE_RATE_LIMIT_PARKS`th hard-pauses the card to the `hold` lane instead of parking again; a run the consumption andon halts while every unfinished card is so parked — or `waiting`/`awaiting_children` on one that is — is recorded `outcome='parked'` by the CLI (`run/run-state.ts` `getRunParkedRelease`, which asks `soonestRateLimitGate` whether the card_log attributes the gate to a provider cap, since the fan-out stagger stamps the same `release_at` column; re-confirmed against the cards by `getRunState`) and stays resumable — the ingress listener resumes it itself once the gate passes (`ingress/parked.ts`, skipping any event whose launch is already in flight); bounded backoff via `worker/harness-retry.ts` paces every other retryable class), the **harness idle timeout** (issue #31, opt-in per station via `worker.idle_timeout_seconds`: `worker/harness-runner.ts` `runHarnessProcess` kills the process group when no stdout line arrives for `idleTimeoutMs`. The two adapters that drive a long-lived server instead of a one-shot process carry their own copy of the guard, because `runHarnessProcess` cannot drive a session: `codex-app-server` resets it on every stdout JSON-RPC line, and `opencode` on every SSE event except `server.heartbeat`, which proves the server is up, not that the model is working. A change to idle-timeout semantics must be made in all three. `checkLiveness` runs only between ticks and a harness station awaits one `invoke()` for the whole tick, so these adapter-side timers are the only check on a hung harness call; the mid-call `onProgress` stamp from #33 does not provide one. An idle kill throws `harness-idle-timeout` and is retried like `harness-timeout`: it spends an execution attempt and is never parked), **per-invocation cgroup containment** (issue #77: `worker/cgroup-containment.ts`; both `runDeterministic` and `runHarnessProcess` spawn each command in its own cgroup v2 `conduit-<pid>-<start time>-<n>` (the start time keeps the stale-cgroup sweep correct when a dead kernel's pid is reused, issue #81) and write `cgroup.kill` alongside every process-group kill, so a descendant that called `setsid()`, as every Claude Code Bash-tool command does, dies with its invocation. That holds while the descendant stays in the invocation's cgroup: commands run as the kernel's user, who can write the parent cgroup, so one that writes its own pid into the parent's `cgroup.procs` escapes, and the container is the boundary for that case (issue #79). A child run with `run_as` (issue #181) cannot: `worker/run-as.ts` starts it through `setpriv` (other ids, its own groups, no inheritable or ambient capabilities, `no_new_privs`, its own `HOME`), chained by `prepareContainedCommand` after the cgroup join and before `llexec` under umask 002 (so the kernel can change and remove what the child creates), and refused there under the process-group fallback. `worker.run_as` on a harness station, or `CONDUIT_HARNESS_USER` on every adapter (station wins), is validated by the loader (`INVALID_RUN_AS`, `RUN_AS_REQUIRES_HARNESS`, `HARNESS_ADAPTER_CANNOT_RUN_AS`) and prepared by the executor through `prepareRunAsCall` (login, switch capabilities, cgroup, declared outputs inside the owned paths, owned paths granted to the login's primary group by `grantOwnedPathsToRunAsUser`, a walk that opens every entry `O_NOFOLLOW` through its parent's descriptor and changes it with `fchown`/`fchmod`, since a same-login child can swap granted entries; grants are not revoked), which holds the card on failure; every adapter declares `canRunAs` and creates its run-scoped dirs as the login through `ensureRunAsOwnedDirs`, copying credentials rather than linking them. The kernel lowers `CAP_SETUID`/`CAP_SETGID` from its ambient set at start and raises them only around a switching spawn (`withSwitchCapabilities`). Gate critics, and deterministic stations without `worker.switch_caps: keep`, are not switched. A deterministic station with `worker.switch_caps: keep` (issue #191; loader codes `INVALID_SWITCH_CAPS`, `SWITCH_CAPS_REQUIRES_DETERMINISTIC`, `SWITCH_CAPS_REQUIRES_LINUX`) is the one other child started with both in its ambient set: `runDeterministic` makes its spawn inside `withSwitchCapabilities`, the executor holds the card first when `checkKeepSwitchCapabilities` fails, and `conduit doctor` checks it as `switch-caps`. `conduit doctor` checks it as `run-as` (`worker/run-as-probe.ts`; with a file-backed state DB that includes keeping a keyed session for the login, issue #182), and `scripts/run-as-container-test.sh` runs the run_as tests in the engine image. `resolveContainment` detects the mechanism once per process with a real probe; a host where that fails, such as a default Docker container with a read-only `/sys/fs/cgroup`, falls back to the process-group kill alone, warns once on stderr, and `conduit doctor` reports which mechanism is in use), and the **event-driven worker pool** (`conduit run --concurrency K>1`): real out-of-process workers (`worker/worker-entry.ts`, spawned via the `makeWorkerPool`/`buildWorkerPool` seam as `conduit __worker`), START_WORK/MARK_DONE over Bun IPC (codec-validated by `worker/ipc-protocol.ts`), with the command, arguments, timeout and allowlist in START_WORK, taken from the flow loaded at run start, so a worker never opens `flow.yaml` (issue #240), and a worker that cannot run the station at all, for example because it cannot use the kernel's cgroup, answers MARK_DONE `hold` with a reason, which holds the card with no attempt spent (issue #244; the in-process path does the same for a `CgroupUnavailableError`), the K-bounded concurrency cap (run-level `concurrency` ANDed with station `wip` via the atomic claim), `beginWork`-stamped leases + live `reconcile` for hung-worker reclaim, MARK_DONE token attribution into the run/wave budgets, and `watchdog.planDrain` (drain/hard-kill on andon trip — now driven against genuinely concurrent in-flight workers). Only PLAIN PURE deterministic stations are POOLED as out-of-process workers; transform/harness/fan-out/effectful/`enforce_owned_paths` stations, and a deterministic station with `worker.switch_caps`, stay in-process. **(v10)** Under `concurrency>1`, plain TRANSFORM siblings ready in one tick run as *overlapping in-process adapter calls* (the fan-out reviewer case) — per-call token attribution isolated via `AsyncLocalStorage`, K-bounded, with fan-out/effectful/gated/deliver/rank transforms excluded and still serial. **`kind: harness` stations run one card at a time under any K unless they declare `overlap: true`** (issue #30, ADR-0012): `poolEligible` admits only `kind: deterministic` and the transform overlap batch only `kind: transform`, so a harness station without `overlap` falls through to the synchronous `await executeStation(...)` and the tick loop dispatches nothing else until it returns. A gated harness station never overlaps, because its gate path (`runGateCheckOrAdvance`: critic call, per-gate rework counter, back-edge transition) is serial in-process logic enforcing SPEC §6. `overlap: true` is validated at load by `flow/load.ts` `validateOverlap` (harness only; no `check:`, not effectful, not fan-out, no `deliver:`, `defaults.enforce_owned_paths: true`, and an adapter with `canGatePerCall` when the registry is given to the loader). Under K>1 the dispatch pass collects such cards, runs the transform batch first, then admits harness cards (`controller/harness-overlap.ts` `isOverlapHarnessStation`, adapter `canGatePerCall` re-checked from the registry, adapter `canConfineWrites` and an available write-confinement probe (issue #122, ADR-0013), non-empty `owned_paths` that all exist and are disjoint from every admitted member by `canonicalOwnedPaths`/`ownedPathSetsIntersect`, at most `min(K - in-flight, wip)`) and runs them through `controller/settle-all.ts` `allSettledOrThrow` (every member settles before the first member's throw is rethrown, and any other member's throw is written to stderr; the transform batch uses it too), each in its own `attributionStore.run({cardId})` scope, so `foldHarnessUsage` credits the right card. A card failing a dynamic condition runs on the serial path after the batch with `overlap_fallback` on its spans; a card over a cap stays ready; a batch of one runs serially. **Landlock write confinement of overlapped calls** (issue #122, ADR-0013): each batch member's `invoke()` carries `HarnessInvocation.confinement` (the helper and the card's canonical owned paths), and the adapter runs its whole process tree under `llexec` (`native/llexec/llexec.c`, a static helper the engine image installs at `/usr/local/bin/llexec`; `bun run build:llexec` builds it in a checkout), chained after the cgroup wrapper in `worker/cgroup-containment.ts` `prepareContainedCommand`. The writable set is the owned paths plus a per-call temp dir (`TMPDIR`, `TMPPREFIX`, and the XDG cache/state dirs on `agent-sdk` and `codex-app-server`), the adapter's run-scoped config dirs (`CLAUDE_CONFIG_DIR`, created for every confined `agent-sdk` call whatever `_ISOLATE_CONFIG` says; `CODEX_HOME`; the opencode HOME/XDG root) and `/dev` (`worker/landlock-confinement.ts` `confinedWritableSet`), so a Bash write into a sibling's owned paths, through a symlink, or from a `setsid` child fails with `EACCES`. `resolveWriteConfinement` probes once per process with a real write test and requires Landlock ABI 3 (Linux 6.2, the first that checks `truncate(2)`), `conduit doctor` reports it as `write-confinement`, and when it fails every overlap candidate runs serially with `overlap_fallback: "write confinement unavailable: ..."` and one warning per run; overlapped spans carry `write_confinement: "landlock"`. Serial harness calls, gate critics and deterministic stations are not confined. The per-call temp dir and the adapters' run-scoped dirs (`conduit-call-tmp-`, `conduit-claude-config-`, `conduit-codex-home-`, `conduit-opencode-`) are named `<prefix><pid>-<start time>-*` with the cgroups' owner tag (`worker/owner-tag.ts`), and `runExecutor` calls `worker/stale-temp-dirs.ts` `sweepStaleRunScopedDirsOnce` at its start, removing once per process the ones a SIGKILLed kernel left behind, by the cgroup sweep's `isOwnerGone` rule (`isOwnerPairGone`). The overlap integrity rule below is unchanged and stays the backstop. Each member records its window on the batch's `OverlapWindows` (opened before its baseline snapshot, closed after its post-invoke snapshot or on a throw, and closed by `closeOpenFor` in a `finally` on any other exit), takes both snapshots with `snapshotTreeAsync` (yields every 10 ms, though reading one large file still blocks the event loop for that read; the serial path keeps the synchronous `snapshotTree`), and `classifyOverlapTouched` drops from its diff each path inside an intersecting member's owned paths, journaled as `overlap_attributed` on the span (per sibling: card id, path count, and up to `OVERLAP_ATTRIBUTED_SAMPLE_CAP` project-relative paths); every other path goes through the unchanged harness integrity check, so a write no member owns holds every member whose diff contains it. Overlapped spans carry `concurrent: true` and `started_at_ms`, and their `ready_waiting` counts ready cards not in the batch (`countReadyNotAdmitted`). Every harness maker and critic span records `ready_waiting`, and `conduit run status` reports per-station and total harness busy time as the union of call intervals against run wall clock (`run/harness-occupancy.ts`; a span without `started_at_ms` adds its whole duration, so older journals still report). **Transform cache reads** (issue #156): `worker/openai-adapter.ts` reads `usage.prompt_tokens_details.cached_tokens`, or the `fireworks-cached-prompt-tokens` header when the body carries no figure, into `ModelResponse.cacheReadInputTokens`, and then `inputTokens` is uncached input (the issue #5 convention); a figure that is not a non-negative integer, or exceeds `prompt_tokens`, records no split, and a malformed body figure does not fall back to the header. `worker/adapter.ts` `modelResponseTokens` (uncached input + cache reads + output) is the raw sum the station's own usage reports; `runTransformStation` writes the figure to the span's `cache_read_input_tokens` and leaves `cache_creation_input_tokens` NULL. `conduit run status` prints cache reads per station and their share of input (`run/cache-usage.ts`, over every span with usage; a span with NULL cache columns counts as a call with no figure, never as 0%), and `conduit journal inspect` appends the split to each span that has one. **Cache-weighted token budgets** (issue #125, ADR-0014): `tokensSpent` and the per-card wave tokens hold budget tokens, not raw tokens. `control/token-weights.ts` is the one place the weighting lives, and `resolveTokenWeights(override, adapterName)` the precedence: each adapter's defaults come from the one table in `worker/adapter-cache-weights.ts` (`claude-headless`/`agent-sdk` 0.1 read, 2 creation; `codex-exec`/`codex-app-server` 0.5, 1; `opencode` and the transform adapter `openai-compatible` 1, 1; unknown 1, 1), and a class the flow's `budgets.token_weights` sets (`cache_read` 0 to 1, `cache_creation` 0 to 2, validated at load as `INVALID_TOKEN_WEIGHTS`) overrides it for every adapter. `trackingAdapter` adds `weightedModelResponseTokens` with the transform adapter's weights, and `foldHarnessUsage(usage, adapterName)` takes the call's `KnownUsage` and the billing adapter's name, not a number, and adds `weightedUsageTokens`; the gate critic's fold passes the critic's adapter, not the maker's. Tokens the data does not account for count at 1: no breakdown counts the whole total at 1, and a breakdown that does not cover the reported total counts the difference at 1, which `harnessJournalUsage` also adds to the span's `input_tokens` so journal-derived budgets count what the executor did. A subflow child returns its spend grouped by adapter (`run/run-passes.ts` `runUsageByAdapter`, recursing into grandchildren), which the parent folds one share per adapter (`subflowFoldParts`) with its own override, and records summed on the `<station>.subflow` span; `runBudgetTokens` (behind `remainingRunTokens` and the status line) weights each journal span by its `adapter` column and replaces a subflow span with its child run's spans through `child_run_id`; `conduit run status` prints `budget tokens: ... (raw ...; cache weights per adapter)` when the figures differ (`run/budget-usage.ts`, override read from the run's flow file). The journal keeps raw figures. An optional `child_stagger_seconds` on the fan-out station gates siblings behind `cards.release_at` so the first child warms a shared prompt-prefix cache before the rest fire. **`skip_when`** (issue #32): a station may declare `skip_when: { source: seed | output, field, equals }`, validated at load (`flow/load.ts` `validateSkipWhen`: the station declares `next`, no other station reads its outputs, no gate's `on_reject` targets it, and a `source: output` predicate does not name a station that itself declares `skip_when`, since that station's checkpoint would go stale rather than absent once it skips). Before `planTick`, `applySkipWhen` evaluates it via `controller/skip-when.ts` `evaluateSkipWhen` (seed.json in `owned_paths[0]`, read through `resolveInputPath` so a relative dir resolves against `projectRoot` and the read is confined to it, or the latest checkpoint of an upstream transform through `readLatestCheckpoint`) once per dispatchable card, not once per loop iteration: a `run` decision is memoized for the lifetime of the `runExecutor` call, keyed by `(card, lane, attempt)`, so a card a wip cap or a busy station keeps waiting does not re-read its seed.json or re-query the checkpoint on every later tick; a new execution attempt or a new lane is a fresh key. A match fires the FSM's `SKIP` event: the card moves to the station's `next` with no claim, no worker, no checkpoint and no counter change, and the card_log records an `entered_lane` row with reasonClass `skip` plus a `skip` row naming the predicate and value (shown by `conduit journal inspect`) — both rows are written only after `applySkipWhen` re-confirms the card is still `ready` inside a `BEGIN IMMEDIATE` transaction on the state DB, so a concurrent writer that moved the card first (the same window `advanceCard`'s journal-first ordering tolerates via `INSERT OR IGNORE` dedup on replay, here closed by taking the write lock before journaling) leaves no phantom skip in the journal. An unreadable predicate holds the card in place — through the same `withVerifiedReadyCard` re-check, so a concurrent writer racing a hold gets the same treatment as one racing a skip, rather than being overwritten by `escalateToHold`'s own unguarded UPDATE. The **harness event journal** (issues #70 and #71): every adapter except `codex-exec` (`claude-headless`, `agent-sdk`, `codex-app-server`, `opencode`) emits `HarnessEvent`s (`worker/harness-events.ts`, `worker/harness-events-claude.ts`) to `HarnessInvocation.onEvent`, and the executor passes a sink on every harness `invoke()`, maker and gate critic alike. `stampHarnessEvents` mints one `invocationId` per call and stamps it with the attempt: the maker mints inside its retry loop, so a rate-limit re-invoke under the same attempt gets a new id, and the critic's id is minted in the executor and threaded through `runGateRework` to `runHarnessGateCheck`. `worker/harness-events-journal.ts` `createHarnessEventJournalSink` writes only `tool-input-available`, `tool-output-available`, `usage`, `rate-limit`, `lifecycle` and, for a per-call-gated adapter, `gate-decision` to the journal DB's `harness_events` table, keyed `(run, card, station, attempt, invocation_id, seq)`, and drops the deltas. It stores no prompt text and no tool input or output body: a tool call is recorded by name and the path it touched, a result by its error flag and, for a failed Bash call, the exit code parsed from its `Exit code N` error string (NULL otherwise). A write failure is swallowed, so a journal error cannot fail a billed call. Every `<station>.harness` and `<station>.harness-critic` span carries the same `invocation_id`, which is how rows join to their span, and `conduit journal inspect` / `tail` print each harness span's rows beneath it, plus the rows of any invocation with no span, labelled `(no span)` (a live call, or one that never finished), read-only. The `codex-exec` adapter emits no events, so its calls have spans with an id and no rows. The **per-call tool gate** (issue #21): an adapter with `canGatePerCall` receives `HarnessInvocation.gate`, built per invoke by `createHarnessToolGate` (`worker/harness-gate.ts`) from the station's `tools`, and consults it through `callGateFailClosed`, so a throw or a malformed answer is a deny. Three adapters do: `agent-sdk` (`worker/harness-adapter-agent-sdk.ts`, the Claude Code CLI driven through the Agent SDK, consulted from `hooks.PreToolUse`; other hooks run beside the gate and a deny from either wins, but another `PreToolUse` hook's `updatedInput` replaces an approved input and the gate cannot prevent it, so the adapter records each approved input per `tool_use_id` and its `PostToolUse`/`PostToolUseFailure` hooks hold the card, code `input_rewritten`, when the input that ran differs: detected after the call runs, not prevented, issue #109) and `codex-app-server` (`worker/harness-adapter-codex-app-server.ts`, `codex app-server` under the `untrusted` approval policy, which asks before every shell command and patch, subagents' included: the adapter unwraps the shell wrapper to a `Bash` call, gates every path of a `fileChange` item as `Write`/`Edit`, gates MCP approvals as `mcp__<server>__<tool>`, answers any other server request with a JSON-RPC error, and sends only `accept`, `decline` or `cancel`, never `acceptForSession`) and `opencode` (`worker/harness-adapter-opencode.ts`, a per-invocation `opencode serve` started with `permission: {"*":"ask"}` and read over raw HTTP and SSE: each `permission.asked` is joined by `callID` to its tool part for the real tool and path, mapped to the gate's Claude vocabulary, and answered `once` or `reject` only, never `always`; `external_directory` is always rejected, a `question` is a hold, and the server needs a random Basic-auth password on every request). The gate enforces the tool allowlist, the Bash positive allowlist (`Bash(<exe>)` and `Bash(<exe>:*)` entries only; the command is read by `worker/bash-lexer.ts` `lexBashCommand`, a fail-closed shell lexer used only by the gate, which accepts plain words, literal single quotes, double quotes with no `$`, backtick, `\` or `!`, and `|` between programs that are each allowlisted, and refuses every other construct (separators, redirects, here-docs, expansions, globs, braces, `~`, control characters, an assignment or quoted word as a program) as `shell_metacharacter`; `checkCommandAllowed`, through `unsafeCommandTokens`, keeps the stricter argv rule for deterministic stations), write ownership on the file-write tools, and denies `WebFetch` and `WebSearch`. It receives `ownedPaths` only when the flow sets `enforce_owned_paths` AND the card declares some, the condition `runOwnedPathsIntegrity` uses; without them it confines file-tool writes to the canonical project root rather than allowing any path, because the harness integrity check scans only the project root and would never see a write outside it. A gate critic may write only `verdict.json`. A `hold` decision (`AskUserQuestion`) ends the process and throws `HARNESS_GATE_HOLD_CODE`: the executor holds the card through `escalateToHold` without spending an execution attempt, on the maker path and, through `GateDecision` `hold`, the critic path, and the recovered usage goes through the existing folds. Every call the gate sees emits a `gate-decision` event, journaled as its own `harness_events` kind because the SDK reports a hook denial nowhere. The MARK_DONE integrity check stays the backstop for Bash writes, and a hold stops the CLI with `continue: false` so it emits its result message, which the thrown error carries as usage; every later call is denied without asking the gate, and a CLI that emits no result within 5 seconds is killed and bills nothing. `codex-app-server` answers a hold with `cancel`, which interrupts the turn, and Codex reports no usage for an interrupted call, so the thrown usage is only what `thread/tokenUsage/updated` had reported (summed per thread, last total each, no cost) and the call in flight is not counted. Its `tools` list is the same gate allowlist, except that Codex has no Read, Glob or Grep tool (reads are shell commands needing `Bash(<exe>)` entries) and the shipped gate never holds a Codex call: `createHarnessToolGate` holds only `AskUserQuestion`, which Codex has no counterpart for, so the adapter's hold path (above) runs only for a gate that returns `hold` on another call. It runs in its own cgroup with a run-scoped `CODEX_HOME` (always, no opt-out), with web search and the other built-ins that do not ask turned off by `-c`, and the `workspace-write` sandbox confines nothing on a host without `bwrap`. On a hold `opencode` rejects the ask, denies later asks unasked, waits (5 s bound) for the step in flight to report tokens, then aborts the session, so the thrown usage includes that step. It sums the last value per assistant message over the session tree (child sessions carry the subagent's `agentId`), runs in its own cgroup with run-scoped XDG directories and only the model provider's credential entry, and needs a `provider/model` (no default). Its rate-limit shape is inferred, not observed.

**Interrupted ingress recovery is wired into the listener and executor** (#221, #46, #49). After boot re-drive and every sweep, `ingress/interrupted.ts` resumes seeded ingress runs with a dead holder and requires the same dead holder for failed events. The flow name and path must still match a validated binding. Automatic resumes, including children, require cgroup cleanup or restart evidence. After a sweep, check pooled worker PIDs and start times and require empty or removed station cgroups. Sweep the same delegated parent or verify that the old directory was removed, replaced or left empty in the same namespaces and mount view. Otherwise require two valid boot IDs proving a host reboot or a newer PID 1 on the same boot and clock. Use one host with one active PID namespace per state DB. A driver records its verdict and releases its lease together. A clean budget halt stays stopped. The listener skips held and parked runs, waits for rate gates, uses the parked slot gate and drains keyed passes afterwards. Empty launches keep their launch cap. Schema v14 stores the flow version, reservation, stop flag and attempt count on each run. `run/interruption.ts` checks the unique reservation and flow version with the lease. A parked resume or queued reply reserves an attempt until it takes the lease. The pending selection survives preflight. A budget halt cannot be resumed by a reply. The listener rechecks a busy selection on later sweeps for that card and attempt. A reply cannot override a stop or the attempt limit. Unfinished runs with only a shared version pin need manual review. After a pass concludes, the next pass pins the current flow version in its seed transaction. The state DB keeps stop notices until dispatch and records the child a held parent needs to complete. On child resume the executor enforces each caller's token ceiling with that caller's weights. A cumulative child report adds only spend beyond the amount deducted at resume. Executor station commits and manual resume reset the count. Three interrupted resumes without progress or a refusal stop recovery and alert once. See SPEC §4A.

**Listener shutdown grace is wired into `conduit listen`** (#223, manifest `shutdown_grace_seconds`). Every launch takes a run slot, and `ingress/launch-gate.ts` `gateLaunches` wraps the spawn, respawn and resume seams so that a launch without a slot throws at any time. A new start path must call `RunSlots.tryAcquire` first and use the gated seams in `startListener`. The first signal closes the gate (`RunSlots.close`), `ingress/drain.ts` `drainRuns` waits, and `ingress/owned-runs.ts` ends the runs that are left. Runs are started `detached` only when the grace is above 0. See SPEC §4A.

**Named host locks are wired into `runExecutor`** (#230, `worker.host_lock`, deterministic stations only). `takeHostLock` in the dispatch loop runs before the claim on both the pooled and the in-kernel path. A held lock gates the ready card behind `release_at` for a second, and the liveness check counts it as scheduled. `worker/host-lock.ts` opens and locks the file. The command inherits it on fd 3 (a pooled worker first, `START_WORK.hostLock`), and every holder only closes its copy: never call `LOCK_UN` or delete the file. `run/host-lock-waits.ts` reads who waits from the `<station>.host-lock-wait` and `<station>.host-lock` spans, for `run status`, the listener's `isOnlyWaiting` and `getRunParkedRelease`, which never calls a run with a waiting card parked. See SPEC §4.

**Automatic resumes share one run budget** (issue #226, SPEC §8). A resume with a listener's reservation (`run/interruption.ts` `isAutomaticResume`) gets what is left of the run's current allowance: `cmdResume` deducts journaled tokens since `runs.tokens_before_allowance` and the seconds in `runs.driven_seconds` (schema v16), and refuses with exit 6 when either is spent, keeping its dead lease on the run so that a restarted listener finds it and still alerts. `run/run-allowance.ts` holds the rules. `trackDriveTime` saves the driven time every 5 seconds, at engine exit and on SIGTERM, around every `runEngine` call; a new place that drives the engine needs it too. A manual resume, and a subflow child under one (`manual` on the claim), starts a new allowance. Seeding a pass sets both columns to 0: the wall clock starts again, and all of the run's token spend counts, because passes share one token budget. A run whose every card waits on a provider past the wall-clock deadline parks at once instead of sleeping to the deadline, because that sleep would spend the clock its resume needs.

**Agent SDK invocation services are wired into `runExecutor`.** A station can select one `worker.service` from `CONDUIT_HARNESS_AGENT_SDK_SERVICES`. The loader checks the effective `run_as` login and rejects keyed sessions and incompatible workers with `INVALID_HARNESS_SERVICE`. Each invocation provisions and tears down its own provider. See [SPEC](SPEC.md) and the [provider contract](docs/harness-adapter-registration.md#provider-contract).

**Agent SDK structured results are wired into `runExecutor`.** Listing `StructuredOutput` in an `agent-sdk` worker’s tools sets the SDK’s `outputFormat` from `output_schema.fields`. Its answers go through `flow/schema.ts` `validateAgainstFields`, the one validator transform and harness stations also use (issue #228); a new field rule belongs there, in `outputSchemaProblems` (the load check) and in `structuredOutputSchema` (the SDK's JSON Schema). The card must own the first declared output entry. The adapter matches the successful result to a gate-approved main-thread payload and rechecks permission before publishing through `src/worker/structured-output-file.ts`. With `run_as`, a helper publishes as the station login and the engine checks the gate again and verifies the bytes. See [Agent SDK structured output](./docs/agent-sdk-structured-output.md) for the schema, directory requirements and file permissions.

**Built but NOT yet driven by `runExecutor`:** none of the kernel substrate remains library-only — the remaining unshipped work is the harness Law gaps (#173, #174) and kaizen (step 10), which are new surfaces rather than wired-vs-unwired modules.

**Outside `runExecutor` by design:** `src/watch/` (issue #89, `conduit watch`) only reads. It opens the state DB and journal with SQLite's read-only flag rather than through `openConduitDB`, which migrates; folds journal rows through one pure projection (`projection.ts` `foldEvents` then `deriveView`, the same calls for live and replay); and renders the War Room TUI with `@opentui/react`, pinned to exactly 0.5.12. Do not wire it into the executor or give it a write path (PRD §7). A datum the view needs and the journal lacks renders "not recorded" and belongs in `schema-gaps.ts`, not in a write from the watcher.

**Run settings** (issue #220, SPEC §4 "Run settings") are wired into the loader, the CLI, `runExecutor` and the listener. `flow/settings.ts` checks the declarations, picks each value and replaces `${settings.name}` in the parsed document before every other check in `loadFlow`; its `allowedField` is the one list of fields that take a reference. `LoadFlowOptions.settings` says where values come from, and every reader of a flow file must pass the right one: `set`, `manifest` and the environment for a new run or pass, `saved` (`run/run-settings.ts` `readRunSettings`) for a run that has started, and `mode: 'declared'` for a command that starts nothing. A new raw read of `flow.yaml` must go through `resolveSettings` and `substituteSettings`, as `readFlowBudgetView` does. `cmdRun` saves the values in the seed transaction (`run_settings`, schema v17, one row per pass), `cmdResume` loads the flow per run with that run's values and reads them again under the lease. The listener passes the manifest's values in `CONDUIT_MANIFEST_SETTINGS`, separate from `--set` so that `env` still wins over them; the child consumes it, so stations and subflow children never see it. Deterministic commands get `CONDUIT_SETTING_<NAME>` through `deterministicCardEnv` on both spawn paths (`START_WORK` carries them). Values are stored and printed: never use a setting for a secret.

**Scheduled ingress** (issue #219, SPEC §4A) is wired into the loader and `conduit listen`. `ingress/schedule.ts` turns `cron` and `timezone` into due times and owns the clock-change rules, because `croner`'s own differ between patterns: do not call `croner` elsewhere. `ingress/scheduler.ts` has one timer, compares the clock with `ingress_schedules` on each wake, and starts runs only through `runSpawnPath`. Polls start only from `startPolls`, at the end of a recovery sweep, so saved work gets the free slots first. The script runs through `runDeterministic`. A poll item must never be saved without a slot: check `RunSlots.free()` in the same tick as `runSpawnPath`. `previousRunBlocks` reads `getRunState` and does not classify runs itself.

**The JSON run objects** (issue #216, `docs/run-json.md`) are a published contract: `src/run/run-json.ts` is the only module that builds them, and `run-json.test.ts` pins their exact keys. Adding a field keeps the version; renaming, removing or redefining one needs a new version. `run status --json`, `run usage` and `run export` (`cli/run-json-commands.ts` `cmdRunRead`) read through `withReadOnlyConduitDB` and must never write or migrate. `run --json` and `resume --json` go through `driveWithJson`, which sends all other output to stderr, pooled workers' stdout included, so a new refusal in `cmdRun` or `cmdResume` goes through `refuse` with an error code and nothing may write to `process.stdout` directly (`cli/stdout.ts` `writeStdout`).

**Unknown cost** (issue #235, SPEC §11). A call's cost is a number or null, never a stand-in 0. `worker/call-cost.ts` reads a provider's figure (`parseCost`, `parseCostHeader`) and applies `CONDUIT_FREE_MODELS` (`callCost`); every adapter goes through it. `run/run-cost.ts` is the one place that adds up cost: `runCost` over `leafRows`, and `addCost`/`spanCost` for a caller that already holds spans. Its `CostTotal` has the reported dollars and the number of calls with no figure, so do not sum `cost_usd` anywhere else or print the dollars without the count. A subflow span carries its child's count as `attributes.calls_without_cost`. Rows from before #235 hold 0 for both cases and count as 0.

**Cost cap** (issue #236, `budgets.run.max_cost_usd`, SPEC §8) is wired into the loader, `runExecutor` and the CLI. `runExecutor` keeps `costSpent` beside `tokensSpent`, and `foldCost` is the only thing that adds to it: `trackingAdapter` and `foldHarnessUsage` call it for the usage they fold, `executeSubflowStation` for a child's report minus `deductedCostUsd`, and each maker, park and critic branch with unknown usage calls it with null, which triggers the one warning. A station checks every run budget through `BudgetGate.check`; do not call `checkConsumptionAndon` with a subset of the figures. Cost follows the token rules in `admitAppendPass`, `cmdResume` (`runs.cost_before_allowance`, schema v18) and `buildProductionDeps`' subflow driver, and `--budget-cost-usd` carries a parent's remainder to its child. Dollars have no weights, so there is no cost counterpart to `callerBudgets`. The loader's `validateCostReporting` asks `HarnessAdapter.reportsCost`; a new adapter that never reports a cost must implement it.

**Typed stop causes** (issues #217 and #208, SPEC §3 "Stop causes") are wired into `runExecutor` and the CLI. `src/run/stop-cause.ts` holds every code and its `detail` type. `escalateToHold`, `scrapCardDirect` and a `terminal` `appendCardLog` take a `CardStopCause` as a required argument, `advanceCard` does not accept the `scrap` lane, and `runExecutor` returns `RunStopCause | null` from every exit of its loop. Do not add an `unknown` code or a default: a new stop gets a code that fits it, or a new code with a row in `docs/run-json.md` and a case in `stop-causes.test.ts`, whose table does not compile without one. SQL that scraps or holds a card, or that takes it back out, must write or clear `cards.stop_cause_json` in the same statement. Read a card's current cause from that column, not from `card_log`, and a run's through `getRunStopCause`, which derives `driver_died`. Text from a harness adapter goes through `safeErrorText` or `redactEnvSecrets` before it is stored.

When you pick up a later build-order step, prefer **wiring the existing library module into `runExecutor`** over re-implementing its logic inline — then point the integration/contract tests at the real executor path so the SPEC guarantee becomes one the shipping binary actually provides.

## Docs are an input, not a cleanup step

Parts of this repo are **normative**: SPEC.md does not describe what the kernel
happens to do, it states what the kernel must do. The Law (§7), the four rework
guards (§6), the binding stamp (§5), and the `(lane, status)` FSM (§3) are
specified behaviour, and `CLAUDE.md`'s wired-vs-library inventory is what steers
every agent session. Code that contradicts them is wrong even when its tests are
green — and prose left behind by a change quietly misleads the next agent.

[`drift`](https://github.com/fiberplane/drift) binds those documents to the
symbols they govern. `drift.lock` records, per binding, an AST fingerprint of
the target at the moment someone last vouched for the prose. It is a routing
table, not a correctness checker: it tells you *which paragraph to re-read*,
never that a paragraph is right.

Two obligations, at two different moments. They are separate on purpose — one is
an input to the work, the other is only answerable once the work has settled.

**Once, when you scope a task** — not per edit — name the files the task will
touch:

```bash
bun run docs:governing src/quality/rework.ts src/controller/gate-rework.ts
# -> SPEC.md
```

Anything it prints makes claims about the code you are about to change. **Read
those sections and implement against them.** Silence means nothing is bound and
there is nothing to read — the common case, and it costs nothing. Do not skip
this because a change looks small: issue #1 was a one-line cap comparison whose
correct behaviour was specified in SPEC §6.

Run it once per task, not once per edit. Editing a file five times does not make
SPEC §6 say anything new.

**At commit time** — enforced by `.githooks/pre-commit`. Two different commands,
and the difference matters:

```bash
bun run docs:check       # SCOPED to your staged files — what the hook runs.
bun run docs:check:all   # the WHOLE corpus. Informational; see below.
```

The scoped form covers deletions and both sides of a rename, since a binding
whose target no longer exists is precisely what needs flagging, and it fails
closed — if it cannot determine what is bound, it errors rather than reporting a
clean bill of health. (The `docs` CI job runs the same
`scripts/docs-check.sh` over a commit range instead of the index.)

Reach for `docs:check:all` only when you want the repo-wide picture. It is
deliberately **not** what gates anything: unscoped, a single stale anchor
anywhere fails you for drift you did not introduce, which is how a check earns a
permanent `--no-verify`.

The commit is the unit here because "is this prose still true?" cannot be
answered while the code is still moving; asking per-edit asks before the answer
exists, and invites rewriting a SPEC paragraph three times as one change
settles.

A stale anchor is an obligation, not an error. Re-read the section it names,
then either fix the prose or confirm it still holds — re-stamping **the document
the check named**, which is not always `SPEC.md` (`CLAUDE.md` and
`docs/installation.md` carry anchors too):

```bash
drift link <doc> --doc-is-still-accurate     # e.g. drift link SPEC.md ...
```

`drift link` **refuses** to re-stamp a stale anchor without that flag. Passing it
is an assertion that you re-read the doc. Do not pass it to make the hook or CI
pass — a `drift.lock` diff that re-signs anchors while changing no prose is
exactly what reviewers look for.

**When adding or renaming a governed symbol**, update the binding
(`drift link <doc> <file#Symbol>` / `drift unlink`) in the same change.

Bindings are deliberately **symbol-level** (`file#Symbol`), not file-level: a
binding to all of `src/controller/executor.ts` would flag on nearly every PR and
train everyone to re-stamp reflexively, which is worse than no binding. And the
binding set is deliberately small — `adr/`, `docs/archive/`, `docs/history/`,
`prd/`, `CHANGELOG.md` and the `examples/`+`fixtures/` prompt templates are
**never** bound. An ADR is a dated record of a decision and is *supposed* to
describe the world as it was; prompt templates are runtime inputs, not docs.

## A green suite does not mean a budget is wired

`foldHarnessUsage` is how a billed harness call reaches the run and wave
budgets. There are five call sites, all in `src/controller/executor.ts`: the
gate critic, the rate-limit park, the maker throw, the maker success, and the
subflow roll-up. Deleting any one of them breaks no type, no schema and no
journal row — the row is written by a different line — so the only thing that
goes wrong is that `tokensSpent` is too low, on exactly the runs that cost the
most. Issue #26 shipped that way, and an early version of #26's own tests
passed with one of the folds removed, because the assertion read the journal
instead of the accumulator.

`bun run test:mutation` (`scripts/mutation-check.ts`) deletes each fold site in
turn and requires a named test to fail. It runs in the required CI gate and
takes a few seconds. It mutates temporary copies of `src/`, never the checkout. Two obligations follow:

- **Assert on the accumulator, not the journal.** A test that proves usage was
  *recorded* does not prove it was *counted*. Reach for `tokensSpent`, or for a
  budget that trips.
- **If you move, rename or add a fold site, update the manifest in the same
  change.** A `find` string that no longer matches fails the check rather than
  skipping it, deliberately: a silently skipped mutant is the same failure mode
  the script exists to catch. `--list` prints each site and what goes wrong
  without it.

The manifest is small on purpose: the five fold sites, the three lines that add
cost to the cap of issue #236 (a transform call, a harness call, a subflow
report) with the deduction for a resumed child, plus the line in
`src/worker/harness-events-claude.ts` (`claudeResultBreakdown`) that makes a
Claude harness call's token figure the session total from `modelUsage` rather
than the last result message's `usage` (issue #108), five lines in
`src/control/token-weights.ts` (the cache-read term that counts a transform
call's cache reads in its budget, issues #156 and #125; the cache-read weight
every harness fold applies; the remainder that counts a harness total its
breakdown does not account for; and the per-adapter weight lookup and the flow
override in `resolveTokenWeights`), and two in `src/controller/executor.ts`:
the line in `harnessJournalUsage` that journals that remainder, and the critic
fold's own adapter (issue #125), and one in `src/worker/harness-adapter-agent-sdk.ts`:
the line that rewrites a resumed keyed session's result to what the call added
over the stored baseline, since the CLI reports the whole session's totals on
resume (issue #180). Since #125 each fold site passes
the call's usage, not its token count, so the weighting happens inside
`foldHarnessUsage`. Its guard lists were
found by mutating and seeing what broke, not by guessing. Keep them that way.

## Design principles to apply consistently

- **Deterministic flow, non-deterministic labor.** The kernel decides what's legal next; LLMs only produce and judge. No LLM in the steady-state dispatch loop.
- **Escalate ambiguity; never guess.** On contradictory/unrecoverable state → hard-pause to `hold`, surface to a human. Don't auto-reverse.
- **Config is validated, not trusted.** `flow.yaml` is checked at load (disjoint path ownership, legal transitions, acyclic deps) before anything runs.
- **The check is the quality engine.** The back-edge is the point; separate maker from inspector (different prompt, often different model).
- **Two andons, not one.** The consumption andon (wall-clock + tokens, busy runaway) and the liveness watchdog ("no progress + no active worker", deadlock/stall) are distinct and both necessary. Scheduled waiting is neither: a card behind a future `release_at` is not a stall, and only the consumption andon bounds how long a run may wait for it.

## Key mechanisms modeled on A(i)-Team

The kernel design is substantially proven — the same patterns run in production across three flows. See SPEC Appendix B for the full conceptual mapping. Key ones:
- Lane graph + transition matrix
- Deterministic tick / action plan (replaced a runaway LLM orchestration loop)
- Generation-keyed idempotent action IDs (fixes prefix-dedup blocking legitimate rework)
- Dependency waves + DFS cycle detection
- `needsJudgment` fail-closed escalation

## Maintainer-only: A(i)-Team Integration

> This is a private maintainer workflow. External contributors do not need the
> A(i)-Team plugin or any `/ai-team:*` commands; follow
> [`CONTRIBUTING.md`](./CONTRIBUTING.md) instead.

Maintainers use the A(i)-Team plugin for PRD-driven development.

### When to Use A(i)-Team

Use the A(i)-Team workflow when:
- Implementing features from a PRD document
- Working on multi-file changes that benefit from TDD
- Building features that need structured test → implement → review flow

### Commands

- `/ai-team:plan <prd-file>` - Decompose a PRD into tracked work items
- `/ai-team:run` - Execute the mission with parallel agents
- `/ai-team:status` - Check current progress
- `/ai-team:resume` - Resume an interrupted mission

### Workflow

1. Place your PRD in the `prd/` directory
2. Run `/ai-team:plan prd/your-feature.md`
3. Run `/ai-team:run` to execute

The A(i)-Team will:
- Break down the PRD into testable units
- Write tests first (TDD)
- Implement to pass tests
- Review each feature
- Probe for bugs
- Update documentation and commit

**Maintainers:** do not work on PRD features directly without using
`/ai-team:plan` first.
