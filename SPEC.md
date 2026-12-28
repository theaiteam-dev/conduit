# Conduit — The A(i)-Team Engine

**A deterministic, model-independent flow-shop for LLM labor.**

> **Rev 2.** Incorporates the adversarial spec review (state machine, replay
> soundness, fan-in, liveness, claim atomicity, tool-bridge envelope, injection
> threat model) and is modeled on battle-tested patterns from the **A(i)-Team
> reference implementation**: the stage transition matrix, the deterministic
> tick/action-plan controller, dependency waves with cycle detection, the atomic
> instance pool, generation-keyed idempotency, and the enforcement-hook "Law."
> Where this spec says *"(A(i)-Team: …)"* the pattern is proven in production,
> not theoretical.

Conduit runs *flows* for knowledge work. A flow ingests a raw substrate
and excretes a finished product: a PRD becomes tested code; an idea becomes
campaign images; raw footage becomes a polished video. The structure underneath
all three is identical — which is the whole point.

> **The metabolism framing.** Every flow is a digestive tract: stations transform
> the work as it flows; quality gates keep defects out; a deterministic conveyor
> moves pieces between stations. The intelligence is *labor at the stations*, not a
> brain in the loop. Conduit is the anatomy; a flow is a metabolism configured on it.

---

## 0. Why this exists (the constraints that shaped it)

- **Cost.** A reference flow moved from a frontier-agent harness to a deterministic,
  cheap-model state machine and dropped roughly an order of magnitude in cost. (See
  §12 for the honest, apples-to-apples accounting — the headline figure is a
  *clean-path single run*, not the expected cost with rework.)
- **Model independence.** Frontier-only is a dead end for high-volume work. Conduit
  drives *any* model — frontier where judgment lives, cheap/local where it doesn't —
  chosen **per station**.
- **No host lock-in.** Conduit is **not** hosted on Claude Code or any single agent
  harness (CLI usage now bills as API; plans don't cover it; plugin formats don't
  port across harnesses). Conduit is the portable layer *above* model providers.
- **Determinism over vibes.** A long-lived LLM driving an orchestration loop is a
  liability — one such loop ran away for ~40 hours without converging. The flow is
  run by a deterministic kernel; LLMs are workers, never the conveyor.

---

## 1. Overview

Conduit pairs a **Deterministic Kernel** (Bun/SQLite) with LLM **labor** at stations.
The kernel owns all control flow — routing, WIP, transitions, recovery, budgets. The
LLMs only do work and judge work. This is the lean-manufacturing split applied to
agentic systems: the *flow* is deterministic; the *hands* are not.

### The Power Trinity

- **The Reasoning** — subagents (planners, workers, critics) that produce and judge.
- **The Muscle** — restricted tool-use (Read/Write/Bash) over a shared filesystem.
- **The Law** — the Kernel + Hooks that enforce state transitions, permissions,
  budgets, and integrity. The Law is *load-bearing*: it is the only guardrail, because
  Conduit runs its own runtime with no provider safety net behind it.
  *(A(i)-Team: the `block-*` enforcement hooks once being disabled let an agent
  `rm -rf` a directory — the Law is not optional.)*

### Runtime — why Bun (the kernel's foundation)

Bun is a **deliberate, load-bearing choice**, not an implementation detail: it is the
single binary that provides the whole foundational layer of The Law. Node adds
architectural friction (heavy `child_process`, native-binding compiles, separate build
tooling); Go/Rust slow prompt iteration. Bun hits the sweet spot for four reasons:

1. **Process spawning (`Bun.spawn`).** Flows lean on The Muscle — external CLIs (`git`,
   `gh`, `ffmpeg`) and worker harnesses. `Bun.spawn` sits on native OS calls (vfork),
   spawning subprocesses almost instantly and memory-efficiently with low-latency live
   stdout/stderr piping to the War Room. This is what makes dozens of concurrent lanes
   cheap to run.
2. **Native, zero-config IPC.** Bun-spawned worker harnesses talk to the Kernel directly
   via `process.send()` (optimized binary serialization) for `START_WORK`/`MARK_DONE`
   and peer handoffs — no sockets, no broker, none of the "proxy every message" tax that
   an LLM-in-the-loop orchestrator imposed.
3. **`bun:sqlite` baked into the binary.** The Journal of Truth is queried on every tick,
   transition, and heartbeat. Bun's in-process, synchronous SQLite (no native-binding
   compile, faster than `better-sqlite3`) gives the kernel a near-zero-overhead store.
4. **Native TypeScript + fast file I/O.** Hooks/adapters run as `.ts` with no compile
   step (instant Work-Bench iteration); `Bun.write`/`Bun.file` use native OS fast paths
   for the shared PROJECT_ROOT.

The payoff: the entire foundational layer — process control, IPC, state store, file I/O,
TS execution — lives in **one fast binary**, with no external DB driver, build tool, or
message broker.

**Two boundaries keep "Bun at the heart" from leaking:**

- **Bun runs the kernel and the worker *harness* — it does not constrain the *models or
  tools*.** A worker is a Bun subprocess (native IPC to the kernel), but inside it calls
  whatever it needs: a local model over HTTP, a Python tool, `ffmpeg`. Bun-native IPC is
  for kernel↔harness; external tools communicate over stdio/exit-code through the
  Tool-Bridge (§7). This is exactly what preserves **model independence** — Bun is the
  conveyor, not the labor.
- **`bun:sqlite` is fast, but SQLite is still single-writer.** "Query on every tick"
  scales on one host *because* §11 splits the transactional state DB from the hot
  append-only journal and uses WAL + `busy_timeout`. Bun's speed reduces lock-hold time;
  it does not remove the single-writer constraint (rev-1 M1). Multi-host scale needs a
  different store (§17 F1).

### Lean glossary (term → component)

| Lean / shop-floor term | Conduit component |
|---|---|
| Production line / routing | a **flow** defined in `flow.yaml` (a "workflow") |
| Station / work-cell | a **lane** with a worker and optional QC |
| Kanban card | a **card** (epic = parent, task = child) |
| WIP limit | per-station concurrency cap (never a global sum) |
| Pull system | a station pulls work only when it has capacity |
| Quality gate (QC) | a **check** station (LLM critic) with a back-edge |
| Rework loop | reject-to-an-earlier-station, bounded |
| Scrap bin | the `scrap` terminal lane (A(i)-Team: `blocked`) |
| Andon cord | the global run budget + liveness watchdog → halt + alert |
| Kitting (parts staged per work order) | card-scoped artifacts — `input_scope` / `output_scope: owned_dir` (§4) |
| Poka-yoke (mistake-proofing) | Hooks, schema validation, coercive parsing, path ownership |
| Jidoka (stop-the-flow) | forward-only across waves + hard-pause on defect; escalate, don't guess |
| Heijunka (load leveling) | global token bucket / rate limiting across lanes |
| Just-in-time | materialize expensive artifacts only on upstream approval |
| Standard work | a crystallized **skill** (a named, reusable unit) |
| Kaizen | the continuous-improvement loop (mutations) |
| Genba (the floor) | the **War Room** — live stream of the journal |

### Validated instances (same engine, three configs)

| Flow | Eats | Excretes | Notes |
|---|---|---|---|
| **A(i)-Team** | a PRD | tested code | multi-piece WIP; heavy checks; hard scrap cap |
| **Studio** (ad factory) | an idea | campaign assets + Meta CSV | batch fan-out; light checks; market-graded |
| **Autocut** | raw video | polished YouTube video | single-piece flow; medium checks; plan-first QC |

Built independently, they converged on the same kernel. Conduit extracts that kernel
so the flow becomes config. See Appendix A for the per-flow config mapping and
Appendix B for exactly which A(i)-Team mechanisms are adopted.

---

## 2. Design Principles

1. **Deterministic flow, non-deterministic labor.** The Kernel decides *what is legal
   next* (a finite state machine, §3). LLMs do the work and the judging. No LLM sits in
   the steady-state dispatch loop.
2. **The check is the quality engine.** Value comes from `work → check → bounded
   rework`. Separate the *maker* from the *inspector* (different prompt, often different
   model). The back-edge is what makes output *converge*.
3. **Check rigor ∝ 1 / (cheapness · speed · safety of your external signal).** Cheap,
   fast, safe ground truth (ad clicks) → light internal checks. Slow, expensive, risky
   (a prod bug) → heavy checks. This predicts the three flows' check depths.
4. **QC the cheapest faithful proxy; materialize expensive artifacts just-in-time.**
   Check the plan/prompt before rendering the image/video.
5. **Output-checkpoint is cost recovery — but only with a binding stamp (§5).** A
   completed station is skipped on resume *only if its inputs are unchanged*. Replaying
   a stale output across a model/prompt/config change is corruption, not recovery.
6. **Effectful stations are not pure (§5).** Publishing an ad, committing code, or
   calling a billed API has side effects a return-value checkpoint does not capture.
   Effectful work needs an idempotency key + intent log, not best-effort retry.
7. **Cost is input-context + expensive-output, not reasoning.** Critics emit tiny
   verdicts; they're expensive because they *read*. Levers: context diet, prefix
   caching, per-station model — far more than "use a smarter model."
8. **The Law is load-bearing.** Own runtime = no provider guardrails. Hooks +
   per-card path ownership + a positive Bash allowlist are the only thing between a
   cheap, less-aligned worker (processing untrusted substrate) and the filesystem.
9. **Escalate ambiguity; never guess.** On contradictory/unrecoverable state,
   hard-pause to `hold` and surface to a human. Don't auto-reverse, don't auto-mutate.
   *(A(i)-Team: the controller emits a bounded `needsJudgment` payload instead of
   guessing.)*
10. **Config is validated, not trusted.** `flow.yaml` and the Architect's generated
    child cards are checked by the Kernel at load/expansion (disjoint path ownership,
    legal transitions, acyclic deps) before anything runs. *(A(i)-Team: a cross-language
    fixture test fails CI if the Go and TS transition matrices ever diverge.)*

---

## 3. The State Machine (the centerpiece)

Routing is governed by **two orthogonal fields per card**, with a clear authority split
(this resolves the rev-1 ambiguity):

- **`lane`** — *where* the card is. Authoritative for **routing**. A lane is either a
  station defined in `flow.yaml` (work or QC) or a kernel terminal/control lane
  (`intake`, `done`, `scrap`, `hold`).
- **`status`** — the card's *execution sub-state* at that lane. Authoritative for
  **scheduling and recovery**. Universal across all flows (kernel-owned).

A card is **dispatchable** iff: `status = ready` **AND** `lane` is a work/QC station
**AND** the station is under its WIP cap **AND** a worker slot is free (§7). These are
ANDed at a single atomic claim point (§7).

### The universal `status` lifecycle (kernel-owned)

```
            deps unmet / no capacity
   intake ───────────────► waiting ──(deps met & WIP room)──► ready
   (transient; first tick                                      │ claim (atomic)
    moves card to first station)                               ▼
                              ┌──────────────► claimed ──START_WORK──► working
                              │                                          │ MARK_DONE
        re-hydrate (resume)   │                                          ▼
                              └── interrupted ◄── worker died ──   done_pending_ack
                                                                          │ Summary Hook
                            ┌─────── pass, mid-flow ───────────────────────┤
                            │                         pass, last station   │ fail (integrity)
                            ▼                                ▼             ▼
                   advance to next lane          (lane=done, status=complete)  back to working
                   (status → waiting/ready)                                   (bounded, §6)

   any ──needsJudgment / HITL──► status=held    ← STATUS only; lane is unchanged; card
                                                  resumes on HITL reply (status → ready)
   any ──dep-scrap escalation / escalate-timeout──► lane=hold  ← LANE change; kernel terminal
   any ──cap reached / unrecoverable──► scrapped
   parent fanned-out ──► awaiting_children ──(fan-in policy met)──► ready (assembler)
   ready ──SKIP (station's skip_when matched)──► next lane, status=waiting  ← station never runs
                                                 (lane=done, status=complete if last station)
```

Statuses: `waiting`, `ready`, `claimed`, `working`, `done_pending_ack`, `interrupted`,
`held`, `awaiting_children`, `complete` (lane=done), `scrapped` (lane=scrap).

> **`held` vs `hold`:** `status=held` is a pause-in-place — the card stays in its current
> lane waiting for a HITL response; no budget consumed, no worker slot held. `lane=hold` is
> the kernel terminal lane for cards moved there administratively (dep-scrap escalation,
> `escalate` on_timeout). They are orthogonal: a card in `status=held` never changes lane;
> a card in `lane=hold` has `status=held` but arrived there via an explicit lane transition.

> **Why this split matters (rev-1 bug C1):** reconcile keys off `status`+heartbeat
> (§10A/§11), *not* lane. A card that is `lane=review, status=working` is a critic
> running; the same card `lane=review, status=ready` is awaiting a critic slot. The two
> were indistinguishable before.

### The lane graph (per-flow, config) + the worked example

The lane graph is **config** (`flow.yaml` stations + their `on_reject` back-edges), but
every flow gets the same kernel terminal/control lanes and the same `status` FSM above.
The lane graph must be **validated at load** (Principle 10): all `on_reject` targets
exist, no orphan lanes, terminal lanes reachable.

The A(i)-Team flow is the canonical worked example — its transition matrix serves as the
reference model for how a real lane graph looks (note the **back-edges** that make it
cyclic, and the *earliest-flagged-station* rework routing):

```
ALL LANES: briefings → ready → testing → implementing → review → probing → done
                                                                   (+ blocked = scrap)

TRANSITION MATRIX (from → allowed to):
  briefings    → ready, blocked
  ready        → testing, implementing, probing, blocked, briefings
  testing      → implementing, blocked
  implementing → review, blocked
  review       → testing, implementing, probing, blocked     ← QC back-edges (rework)
  probing      → ready, done, blocked
  done         → (terminal)
  blocked      → ready                                        ← manual recovery from scrap

PIPELINE STATIONS (lane → worker, happy-path next):
  testing      → murdock  → implementing   (writes the tests = the executable proxy)
  implementing → ba       → review
  review       → lynch    → probing         (QC: reviews tests+impl together)
  probing      → amy      → done            (QC: probes for bugs beyond tests)
```

**Earliest-flagged-station rework (A(i)-Team, adopt):** when a QC station rejects, the
back-edge target is the *earliest* station implicated by the findings — a test-coverage
gap routes to `testing` (re-do the proxy) before `implementing`, not just "one step
back." Encode this as the critic's structured verdict naming `return_to`, validated
against the matrix.

### Edge-case transitions (every one must be defined)

| Event | Transition |
|---|---|
| Worker crash mid-`working` | → `interrupted`; reconcile re-hydrates (§9). Effectful side effects guarded by intent log (§5). |
| Provider **rate limit** mid-`working` (harness) | → back to `ready` at the SAME lane, `cards.release_at` stamped with the provider's reported reset. Consumes **neither** the rework cap nor the execution-attempt cap: the work never ran and nothing was billed. This holds on a rework invocation exactly as on the first — a cap that lands after a QC reject parks the card, it does not scrap it. The release gate (§8) keeps the card undispatchable until then, and the liveness watchdog does not read a gated card as a stall — but the **consumption andon still applies**, so a cap the run cannot afford to wait out halts it rather than idling: when every unfinished card waits on a provider and the soonest reset comes no earlier than the run's wall-clock deadline, the run halts at once and keeps the rest of its wall clock for the resume (§8). That halt is **parked and resumable**, not a failure: nothing is scrapped, the card stays `ready` behind its gate, the run is recorded `status='halted', outcome='parked'`, and the operator is told the soonest `release_at` and the `conduit resume` command. A gate counts as a cap only when the card_log attributes it to one — the fan-out stagger (§8) stamps the same `release_at` column, and a run holding only stagger gates was halted for some other reason, so it must read as a plain halt. Under the ingress listener (§4A) that resume is automatic: the exit watchers keep the event `spawned` and the sweep issues `conduit resume` once the gate passes. An **effectful** station is the exception to all of this: its invoke is the billed or irreversible act, so a cap says only how the invocation ended, not whether its side effects landed first. A pending outbox intent (§5) therefore escalates to `hold` rather than parking, since a park spends no attempt and would re-dispatch at the same idempotency key, which reconcile can only ever answer `escalate_hold`. Because a park consumes none of the four guards, the parks themselves are bounded: a card that hits the cap `MAX_CONSECUTIVE_RATE_LIMIT_PARKS` times in a row without the station running escalates to `hold` rather than parking again, so a failure misreported as a cap — or a cap that never clears — ends in front of a human instead of looping. |
| Card becomes `ready` at a station whose `skip_when` predicate matches (§4) | `SKIP`: → the station's declared `next`, `status=waiting` (or `lane=done, status=complete` when the station is the last one, as `INTEGRITY_PASS` does). Legal only from `ready`. The station never runs: no claim, no worker, no checkpoint (§5). Consumes **neither** the execution-attempt cap nor the rework cap. A `card_log` row records the predicate and the value it read. A predicate that cannot be evaluated (missing seed file or output checkpoint, missing field, type mismatch) holds the card (`status=held`, lane unchanged) instead of choosing skip or run. |
| A deterministic command cannot be started: a pooled worker reports `hold`, or the station cannot get a cgroup inside the kernel's own, in the kernel or in a worker | card held (`status=held`, lane unchanged) with the reason. The command never ran, so this consumes **neither** the execution-attempt cap nor the rework cap, and an effectful station's pending intent is discarded. That is safe only because the kernel itself saw the command never start: it runs effectful stations in-process, and either could not create the cgroup or got the wrapper's join failure, marked with a per-call token the command never sees. An intent with any doubt about it stays pending (§5). The other cards continue. The command never runs outside the kernel's cgroup instead. |
| A `ready` card's station declares `worker.host_lock` and another holder has the lock (§4) | Stays `ready` at the same lane. No claim, no worker slot and no attempt is spent, and the other cards continue. The kernel tries again about once a second. The liveness watchdog does not read the wait as a stall; the run's wall-clock budget counts it. When `wait_seconds` runs out, or the lock file cannot be used, the card is held (`status=held`, lane unchanged) with the lock named. |
| `MARK_DONE` fails the Summary Hook (integrity) | → back to `working`, counts against the **execution-attempt** cap (§7), not the rework cap. |
| QC reject, under cap | → `on_reject` lane, `attempt++`, `status=waiting`. |
| QC reject, cap reached, `cap_policy=scrap` | → `scrap`. |
| QC reject, cap reached, `cap_policy=proceed_with_findings` | → forward, findings attached to the card payload. |
| A card's dependency lands in `scrap` | dependent → `scrap` or `hold` per `on_dep_scrap` policy (default `hold` — escalate). |
| Station has no idle worker indefinitely | stays `ready`; the **liveness watchdog** (§8) alerts on no-progress, distinct from the consumption andon. |
| Card created (parent or child) | Starts as `(lane=intake, status=waiting)`. On the first tick the kernel evaluates deps; if satisfied, transitions to `(lane=<first_station>, status=ready)`; otherwise stays `status=waiting` until deps clear. `intake` is transient — no card lingers there. |
| `hold` with no human | A hold consumes no budget and lasts indefinitely by default. Setting `hold_timeout_seconds` requires an `on_timeout` action of `scrap`, `proceed_with_findings` or `escalate` (§4A). The loader rejects a timeout without an action. |
| Andon trips mid-flight | new claims blocked; in-flight workers **drain-and-checkpoint** (§8). |
| Parent fanned-out, child scraps | fan-in policy decides (§6): `all` → parent holds/scraps; `quorum(k)`/`best_effort` → proceed with the child dropped. |
| Parent fanned-out, child lands in `hold` | the child is not a survivor (§6): the parent holds (`child_held`) under every policy, `quorum(k)` and `best_effort` included. |

### Stop causes

Every move of a card to `scrap` or to a hold records a typed **stop cause**
(`src/run/stop-cause.ts`): a `code`, a `detail` whose shape depends on the code, and a
`message`. The cause is written to `cards.stop_cause_json` in the same statement as the
move and cleared when the card leaves `scrap` or the hold. The card's `terminal` card_log
entry carries it too, but the card's column is the current cause: the log keeps one
`terminal` entry per station and attempt, so a card held and then scrapped in one attempt
has only the hold there. A failed attempt that is retried records its cause on its journal
span. There is no `unknown` code: a stop that fits no code needs a new one, documented in
[`docs/run-json.md`](docs/run-json.md#stop-causes).

A run that ends without completing records its own cause in `runs.stop_cause_json`, the
one that ended the loop when several apply, whether the engine returned, threw or never
started. A completed run has none, and a new pass or a resume clears the last one. One
cause is derived when the run is read, never stored: `driver_died`, when unfinished cards
remain, the recorded lease holder is dead and it recorded no cause.

---

## 4. The Routing — `flow.yaml` (the engine/config seam)

A flow is **data**, not code. The same Kernel runs any flow by loading and validating
its routing. The document must be a mapping. When present, `stations` must be a
list of mappings.

**Unknown keys fail at load.** The loader reports every unknown key
(`UNKNOWN_KEY`) with its path and the station name where applicable. This
includes YAML merge keys (`<<`) and keys in the wrong block. For example,
a maker's timeout belongs at `worker.timeout_seconds`.
The [key table](src/flow/load.ts) covers every configuration
mapping. Authors choose the names inside `worker.params`, `check.critic.params`
and `channels.ingress.substrate`, and the names under `settings`. The loader checks `skip_when.equals` as a
scalar value. Child flow errors appear under `SUBFLOW_INVALID`.

Each `image_inputs` entry accepts only `path`, for example
`image_inputs: [{ path: frame.png }]`.

Use YAML booleans for `effectful` and `defaults.enforce_owned_paths`. Budget
limits must be finite numbers greater than zero. Cache weights have their own
ranges (§8). Deterministic commands always reject shell metacharacters, so
omit `security.bash.deny_shell_metachars` or set it to `true`.

**Deterministic commands are checked at load.** On a `deterministic` station,
`worker.command` and every entry of the `worker.args` list may contain only
letters `A-Z` and `a-z`, digits, and `_ . / : = @ , + -`. An empty argument is
allowed, and an empty `args:` means no arguments. The loader reports each entry with any other character
(`UNSAFE_COMMAND_ARG`), naming the station, the position, the value and the
characters. Each entry must be a string (`INVALID_COMMAND_ARG`). YAML reads
`5`, `1.50` and `true` as a number or a boolean and drops the original
spelling, so put them in quotes: `args: ["--threads", "5"]`. Put anything that
needs spaces, quotes or globs in a script file and pass its path (§7).

`security.network_egress` accepts `allow` and `deny`. The engine currently
imposes no network restrictions through this setting, including when it
is omitted. Setting `deny` produces a warning at load (§7, #173).

### Station kinds (the two axes)

Not every station is the same animal. Each is classified on **two orthogonal axes**, and
the classification — not a guess — determines its runtime, cost, safety surface, and
checkpoint semantics.

**Axis 1 — execution model (`kind`):**

| `kind` | What it is | Runtime | Cost shape |
|---|---|---|---|
| `deterministic` | no LLM — a command or function | `Bun.spawn` a CLI / call code; capture stdout+exit | ~$0 |
| `transform` | typed data in → LLM reasoning → typed data out; **no tools, no loop** | one model call + coercive-parse (§7); a Unix filter | input-dominated, cheap |
| `harness` | LLM with Read/Write/Bash in a **multi-turn loop**, run by an external agent CLI (Claude Code, Codex, opencode) | the adapter drives the CLI; containment profile (§7), plus the kernel's per-call gate on `canGatePerCall` adapters (`agent-sdk`, `codex-app-server`, `opencode`) | multi-turn, expensive |
| `subflow` | a nested `flow.yaml` run as one station | a child run under the parent's budgets | the child's stations |

> **`agentic` is retired.** It named an in-kernel tool loop (build-order step 9b) that was
> never built. The agent CLIs already own context management, compaction, subagents and
> edit recovery, tuned against their own models, and on `canGatePerCall` adapters the harness
> tier's per-call gate gives the kernel a pre-execution decision on every tool call without
> owning the loop. The
> loader rejects `kind: agentic` with `RETIRED_WORKER_KIND`. The retired design is in
> `docs/archive/agentic-tool-bridge-prd.md`.

**Axis 2 — effect (`effectful: true|false`, independent of `kind`):**
- **pure** — output is a function of input (a critic, a transcript parse). Replays
  cleanly from checkpoint (modulo the binding stamp, §5).
- **effectful** — billed external call or irreversible side effect (image-gen, publish,
  git commit, `ffmpeg` write). Needs the outbox + idempotency key (§5), *regardless of
  `kind`*.

The axes are independent. A critic is `transform`+pure. Image-gen is `transform`+effectful
(a single known external call, no tool loop). A Murdock-style coder is `harness`+effectful.
The assembler is `deterministic`+effectful (it publishes). `grep`/`ffprobe` are
`deterministic`+pure.

**Why this is the load-bearing distinction:**
- **The *full* Law (§7) is scoped to tool-using (`harness`) stations.** The per-call gate,
  arbitrary Bash, and the injection threat model exist *because there is a tool loop*. A
  `transform` station has no tools, no filesystem, no shell — its only safety surface is
  **output-schema validation**. A `deterministic` station still writes files and runs a
  command, so it gets a **Law-lite**: owned-path writes + an allowlisted command (no loop,
  no model, no injection vector). Every critic/briefer/director is a transform, so the
  scary surface is the tool-using minority.
- **The outbox (§5) is scoped to `effectful` stations, any kind.** Pure stations replay
  for free; effectful ones need idempotency.
- **`transform` and `deterministic` stations are Unix filters** — `stdin → stdout`,
  composable, fixture-testable (§14), cacheable. `harness` is the stateful exception (a
  worker at a bench, not a filter in a stream). The lean flow and the Unix pipe are the
  same shape; the back-edge (rework) is the one thing a pipe can't do.

> **MVP consequence (see §16):** a flow built only of `deterministic` + `transform`
> stations needs **none** of the tool-using surface. **Studio is exactly this** — so
> the first shippable Conduit omitted §7's tool-using surface entirely and still ran a
> customer's flow end-to-end. Coding-style flows (A(i)-Team) use `harness` stations.

This routing excerpt shows where each setting belongs. It omits worker
templates, schemas and the links between stations.

```yaml
flow: studio-ad-factory
project_root: ./campaign-2026
flow_version: 7                # bump on flow edits, pinned at the start of each pass (§5)

budgets:
  run:                         # consumption andon (§8)
    wall_clock_minutes: 90
    max_tokens: 2000000
    max_cost_usd: 20           # optional: dollars the providers report (§8); set max_tokens too
  per_wave:                    # subtree andon keyed by parent_id — all children of one parent card (rev-1 H3)
    max_tokens: 400000
    max_dispatches: 200
  token_weights:               # optional: overrides every adapter's cache weights (§8, ADR-0014)
    cache_read: 0.1            # range 0..1; unset = the billing adapter's default
    cache_creation: 1.25       # range 0..2; unset = the billing adapter's default
  per_card:
    max_execution_attempts: 5  # parse/integrity retries before scrap (rev-1 H5)
  liveness:
    no_progress_minutes: 5     # deadlock watchdog, distinct from consumption (rev-1 C5)

defaults:
  cap_policy: scrap            # scrap | proceed_with_findings
  on_dep_scrap: hold           # hold | scrap

stations:
  - id: brief
    worker: { kind: transform, role: briefer, model: gpt-4o-mini }
    wip: 25
    inputs:  [campaign_idea]
    outputs: [brief.json]      # owned paths — disjoint across concurrent cards (§9)

  - id: direct
    worker: { kind: transform, role: director, model: gpt-4o }
    wip: 10
    check:
      kind: gate               # gate | rank
      class: taste             # a label for the reviewer
      critic: { role: prompt-critic, model: gpt-4o, prompt_file: prompts/check.md }
      on_reject: direct        # back-edge target (validated against lane graph)
      rework_cap: 3
      progress_signal: findings_hash   # hash findings, NOT artifact (rev-1 H2)

  - id: generate
    worker: { kind: transform, role: image-executor, model: gemini-2.5-flash-image }
    effectful: true            # billed external call → intent log (§5)
    fan_out: 2                 # variants are the product, not candidates
    inputs:  [brief.json, seed.json]
    outputs: [asset.png]
    input_scope:
      owned_dir: [brief.json]  # each child READS its own copy (§9 card scope)
    output_scope: owned_dir    # …and WRITES into its own dir, not one shared name

  - id: review
    check:
      kind: rank
      class: risk              # author label for brand safety
      critic: { role: visual-reviewer, model: gemini-2.5-pro, prompt_file: prompts/rank.md }

  - id: assemble
    worker: { kind: deterministic, role: assembler }
    fan_in: { policy: quorum, k: 1 }     # proceed if ≥1 of the 2 variants survives (rev-1 C4)
    effectful: true            # publishes the CSV → idempotency key (§5)

terminal_lanes: [done, scrap, hold]

security:                      # the Law (§7)
  bash: { allow: ["ffmpeg", "ffprobe"], deny_shell_metachars: true }
  network_egress: deny         # warns at load, enforcement pending (#173)
```

**Output schema — `worker.output_schema.fields`.** Each entry names one top-level field of
the JSON object the station must produce:

```yaml
output_schema:
  fields:
    - { name: summary, type: string, required: true, min_length: 1 }
    - { name: detail, type: object }          # required defaults to false
    - name: names
      type: array
      required: true
      items: string
      item_min_length: 1
      min_items: 3
      max_items: 8
      unique: true
```

| Key | Applies to | Rule |
|---|---|---|
| `type` | every field | `string`, `number`, `boolean`, `object` or `array`. `object` should not hold a list or `null`, see below. `number` refuses `NaN` and infinities |
| `min_length` | `type: string` | fewest characters, not counting whitespace at the start and end, so whitespace alone counts as 0 |
| `items` | `type: array` | type of every item: `string`, `number`, `boolean` or `object`. Without it, items can be anything |
| `item_min_length` | `items: string` | `min_length` for every item |
| `min_items`, `max_items` | `type: array` | fewest and most items, both inclusive |
| `unique` | `items: string` or `items: number` | with `true`, no two items are equal. Strings are compared exactly |

An optional field may be absent, but when present it follows its rules. The loader rejects
an unknown type, a rule on the wrong type, a count that is not a whole number of 0 or more,
and `min_items` above `max_items` (`INVALID_OUTPUT_SCHEMA`), naming the station and field.
Transform output, a harness station's `outputs[0]` and an `agent-sdk` `StructuredOutput`
result go through one validator. Its error names the field, for example
`Field "names" has 2 items, needs at least 3`. An invalid answer spends an execution attempt
(§6 guard 2). The contents of an object and of object items are not checked. Use a
deterministic station for rules beyond these.

**Deprecated: a list or `null` in a field declared `type: object`.** A transform or harness
station's answer that has one is accepted, and the engine warns on stderr, once per station
and field in each `conduit run` or `conduit resume`, naming what it got and the fix. The next
major version refuses it. Declare a list as `type: array`, and let a field that can be empty
be left out (`required: false`). An `agent-sdk` `StructuredOutput` result, a
`worker.fallback` file and an item of a list with `items: object` never had this exception:
there a list or `null` is refused now.

**Card scope — `input_scope` / `output_scope` (fan-out children).** By default a
station's declared `inputs` are read from `<project_root>/<name>` and its declared
`outputs` written back there — a single static name per station. That is wrong for
homogeneous fan-out: N children of one `child_entry` station would all read the same
input and clobber the same output file, when §9 requires artifacts to be **disjoint
across concurrent cards**. The two knobs move that resolution into the card's own
directory (`owned_paths[0]`, where `seed.json` already lives):

| Knob | Governs | Applies to |
|---|---|---|
| `input_scope: { owned_dir: [<name>, …] }` | which declared **inputs** are READ from the card's dir | `transform` + `harness` stations |
| `output_scope: project_root \| owned_dir` | where declared **outputs** are WRITTEN and COLLECTED | `transform` + `harness` stations |

Only the names listed in `input_scope.owned_dir` move; every other declared input
still resolves from the project root, so a child can combine one shared artifact (a
style guide) with its own shard (its slice of a diff) in a single prompt. `seed.json`
is **reserved** and card-scoped with no declaration at all — the effective set is the
declared list ∪ `{seed.json}`. Both knobs are validated at load (a name that is not a
declared input, or the synthetic `feedback`, is rejected there, not at run time) and
both are **fail-closed** at use: a card-scoped input that cannot be read from the card's
dir throws rather than silently falling back to the project-root file of the same name,
which is precisely the shared artifact the per-child copy was meant to replace. Both are
also **confined**: a declared name that resolves outside the directory it is scoped to —
lexically via `..`, or through a symlink — is rejected on the read side exactly as it
already was on the write side, so reads and writes obey one rule. The
binding stamp (§5) hashes card-scoped inputs from the card's dir too, so sibling
children get distinct stamps and a changed per-child file re-executes on resume.

Every use of a declared output's location goes through one resolver
(`src/flow/resolve-output.ts`), so a writer and a reader cannot disagree about where
a file is. Under `output_scope: owned_dir` that covers the transform writer; for a
`harness` station, the paths the agent is told, the presence check, the JSON and
`output_schema` read of `outputs[0]`, and the artifact hashes on its journal span; the
gate critic, whose scope is the station's inputs plus outputs and which reads those
outputs from the card's dir; and a `deliver.files` entry that names a card-scoped
output, which is delivered from the card's dir. A downstream station reads a child's
output by listing it in its own `input_scope.owned_dir`.

A `harness` station writes its outputs itself, so a card-scoped one has three more rules:

- **Destination.** The kernel appends an "Output files" section to the rendered prompt,
  listing the absolute path of each declared output, and passes the same list as
  `HarnessInvocation.declaredOutputs`. The flow's template does not have to know the
  card's directory.
- **Checked before execution.** The card's dir must exist, must be inside the project
  root after symlinks are resolved (the harness integrity check snapshots only the
  project root, so it could not check writes anywhere else), and no output name may
  escape it. A card that fails any of these goes to `hold` before the harness runs, as a
  card-scoped input that cannot be resolved does. The harness owned-paths integrity
  check still runs on every attempt: for `kind: harness` it is unconditional, unlike the
  `defaults.enforce_owned_paths` opt-in that governs the transform and deterministic paths.
- **Freshness.** Before every attempt, including a retry within one dispatch, the kernel
  removes each card-scoped declared output that exists. A file present after the call
  was therefore written by that call: a file from a failed attempt or an earlier run
  is never collected as the new result, and a sibling's file is never at this card's
  path. An attempt that writes nothing fails as `harness-output-missing` and spends an
  execution attempt like any other output failure. Because of this removal, the loader
  rejects a card-scoped harness output that is also one of the station's card-scoped
  inputs or the reserved `seed.json`. A skip on resume (matching binding stamp) invokes
  nothing and removes nothing.

With the default `project_root` scope a harness station's outputs are not removed
before an attempt and the prompt is unchanged, as before this option existed.

Every knob here came from the three flows diverging or from a rev-1 finding. The seam
is the whole product: *the flow is config; the kernel is the engine.*

### One command at a time on a host (`worker.host_lock`)

A deterministic station may name a lock that one command on the host holds at a time,
across runs, flows, state databases and containers
([#230](https://github.com/theaiteam-dev/conduit/issues/230)):

```yaml
  - id: render
    worker:
      kind: deterministic
      command: bun
      args: [run, render.ts]
      timeout_seconds: 3600                                    # the command only
      host_lock: { name: heavy-render, wait_seconds: 14400 }   # wait_seconds is optional
```

- The lock is an exclusive `flock(2)` on `<CONDUIT_HOST_LOCK_DIR>/<name>.lock`, so
  `/usr/bin/flock` on that file takes part in it. The kernel creates the file when it is
  missing, never deletes it, and refuses a file that is itself a symlink. There is one holder. There is
  no count, priority or order among waiters.
- The kernel takes it **before the claim** (§3). A waiting card stays `ready` and holds no
  worker slot. `timeout_seconds` starts with the command. Without `wait_seconds` a card waits
  as long as the run may. The limit is checked when a try fails: a card that finds the lock free
  takes it, also when another station's work delayed the try past the limit. A resumed run
  starts the wait again. No lock is taken once the run's budget is spent.
- The wait uses the run's wall clock, and automatic resumes share that allowance (§8). A run
  with a card that waits for a lock is **not parked**, also when its other cards wait for a
  provider's reset past the deadline: the lock can free at any time, so the kernel keeps
  trying. If the wall clock ends first, the run stops with `budget_exceeded`.
- **The command inherits the locked file on descriptor 3**, through its worker when it runs in
  one, and nobody unlocks it explicitly. The lock therefore lasts as long as the command, also
  after a SIGKILL of the kernel. A process the command leaves behind with that descriptor open
  keeps the lock.
- The loader accepts it on a deterministic station that runs its command, and nowhere else
  (`HOST_LOCK_REQUIRES_DETERMINISTIC`). `name` is 1 to 64 lowercase letters, digits and `-`,
  and `wait_seconds` a whole number above 0 (`INVALID_HOST_LOCK`).
- **The command never runs without the lock.** `conduit run` and `conduit resume` refuse to
  start when a station of the flow needs a lock and `CONDUIT_HOST_LOCK_DIR` is unset or not a
  writable folder. A subflow's own flow is not part of that check: its card is held instead.
- The journal records the start of a wait as a `<station>.host-lock-wait` span and the lock
  being taken as a `<station>.host-lock` span with `waited_seconds`. `conduit run status` names
  the waiting cards while a process drives the run.

### A default output for an optional agent (`worker.fallback`)

A harness station may name a file that stands in for its output once enough attempts have
failed, so an agent the flow can do without does not scrap the card
([#234](https://github.com/theaiteam-dev/conduit/issues/234)):

```yaml
  - id: reviewer
    worker:
      kind: harness
      harness: claude-headless
      tools: [Read, Write]
      prompt_file: prompts/review.md
      prompt_version: "1"
      fallback: { file: fallbacks/review.json, after_attempts: 2 }
      output_schema:
        fields: [{ name: problems, type: array, items: object, required: true }]
    inputs: [draft.md]
    outputs: [review.json]
    next: edit
```

The kernel decides by the failed attempt's stop cause (§3), from a list of the causes that
allow a fallback (`src/controller/harness-fallback.ts`). A cause that is not on the list,
and any cause added later, gets none.

| What happened | Result |
|---|---|
| The call exited nonzero, timed out or was killed for being idle, or the adapter reports that it ended with no usable result | Counts. The fallback is used after `after_attempts` of these. |
| The declared output is missing, is not JSON or breaks `output_schema` | Counts, as above. |
| Provider rate limit | The card waits (§3). It counts as nothing and does not reset the count. |
| A run or wave budget is spent, also by the failed attempts themselves | The run stops or the subtree is scrapped (§8). The fallback is not used. |
| A write outside the owned paths, also by an attempt that then failed | Held (`integrity_violation`). |
| A tool gate `hold` | Held (`tool_gate_hold`). |
| The station cannot start as configured: a missing file, agent, login, capability or service, or a CLI that could not be started (also one that ends with exit code 126 or 127 and no result, as a script does whose interpreter is missing) | As without a fallback: held, or scrapped after the last attempt. |

- **The count is per visit.** A visit is one arrival at the station: a rework that brings the
  card back starts a new one with its full number of attempts. A wait for a rate limit or a
  restart of the kernel does not start the count again, since it is read from the journal.
  One failure in a visit that does not count turns the fallback off for that visit.
- **Failed attempts are paid for.** Their tokens and cost are in every budget. A budget is
  checked before the fallback is used. When it stops the run there, a resume with a new
  allowance uses the fallback without another call.
- **The write replaces the output whole**, through a temporary file and a rename, so nothing a
  failed attempt left survives. It lands only inside the card's owned paths, and under
  `run_as` it is made as the station's login. A write that fails holds the card
  (`setup_failed`, `what: fallback`).
- **Writes of failed attempts are checked.** On a station with a fallback the owned-paths
  integrity check runs after a failed or rate limited call as well, because the card may go on.
- **The file is read at dispatch**, checked by the load rules again, and its SHA-256 is part of the
  binding stamp (§5). A file that no longer passes holds the card before any call. Once the
  fallback is checkpointed, a resume skips the station. A kernel killed while it uses the
  fallback uses it again on resume, with no new call and one record.
- **It is visible.** The run completes, and `conduit run status`, its `--json` object
  (`fallbacks`), the summary of a stopped run, `conduit journal inspect`, a `fallback`
  card_log entry and a `<station>.fallback` span name the card, the station and the last failure's cause.

The loader accepts it only on a `kind: harness` station (`FALLBACK_REQUIRES_HARNESS`) with
exactly one declared output and no `check:`, `effectful: true`, `deliver:` or fan-out.
`after_attempts` is a whole number from 1 to `per_card.max_execution_attempts`
(`INVALID_FALLBACK`). `file` is a path relative to the flow's folder that stays inside it
with symlinks resolved, is not the station's own output, and holds JSON that passes
`output_schema`, list rules included (`INVALID_FALLBACK_FILE`). `conduit build` copies the
flow's folder, so the image has the file. A fallback works on `overlap: true` stations and
on the stations of fan-out children, each card on its own count.

### Run settings (`settings`)

A flow can declare values that each run chooses, so one file serves several models or
depths ([#220](https://github.com/theaiteam-dev/conduit/issues/220)):

```yaml
settings:
  reviewer_model: { type: string, default: glm-5p3-flash, env: REVIEWER_MODEL }
  depth:          { type: string, default: normal, enum: [quick, normal, deep] }
  review_seconds: { type: integer, default: 600, min: 60, max: 3600 }
  fixed_plan:     { type: boolean, default: false }

stations:
  - id: review
    worker:
      kind: transform
      model: ${settings.reviewer_model}
      timeout_seconds: ${settings.review_seconds}
```

**Settings are not for secrets.** Their values are stored in the state DB, printed by
`conduit run status` and passed to every deterministic command. Read a secret from the
environment instead. The loader refuses a `string` setting whose `env` name looks like a
credential's (it contains, for example, `TOKEN`, `SECRET`, `PASSWORD`, `AUTH` or
`API_KEY`), and an error about any other such variable does not show its value.

**Declaring.** `type` is `string`, `integer`, `number` or `boolean`. `min` and `max` go
with the two number types and `enum` with `string`. A setting without a `default` is
required: a run that has no value for it does not start. `env` names an environment
variable that can give the value. A name matches `^[a-z][a-z0-9_]*$`.

**Where a value comes from**, strongest first:

1. `conduit run <flow> --set name=value`, repeatable. The last one for a name counts.
2. The environment variable named by `env`. An empty one counts as not set.
3. The engine manifest, for a flow served by `conduit listen --manifest` (§4A).
4. `default`.

The first two are text and are converted strictly: `true` or `false`, and a number with
nothing before or after it. A manifest value or a default must already have the declared
type. Only the value that counts is checked.

**Using one.** A reference is the whole value, `${settings.name}`. It is replaced in the
parsed document with the typed value, before every other check, so a bad timeout fails
with the same code as one written in the file, and a value with quotes, newlines or YAML
syntax stays one string. Inside `{ }` or `[ ]` YAML needs quotes around it:
`{ max_tokens: "${settings.max}" }`. Any other `${...}` text is left as it is. A
reference is allowed in these fields and refused everywhere else, also in `command`,
`args`, `tools`, `security` and `run_as`, because those fix what a run may do:

| Block | Fields |
|---|---|
| `worker` | `model`, `timeout_seconds`, `idle_timeout_seconds`, values inside `params` |
| `check` | `rework_cap` |
| `check.critic` | `model`, `timeout_seconds`, values inside `params` |
| `budgets` | every number |

Deterministic stations get every setting as `CONDUIT_SETTING_<NAME>`, with the name in
upper case, from the kernel and from a pooled worker alike. `skip_when` can read a
setting (below).

**A run's values are fixed when its work starts.** The kernel resolves them before it
seeds anything and saves them, with their sources, in the transaction that seeds the
entry card (`run_settings`, §11). A launch that failed before it seeded a card resolves
them again when it is retried.

- `conduit resume` uses the saved values, also when the environment, the manifest or a
  default has changed since, and takes no `--set`. `conduit run` of an existing run id
  uses them too, and refuses a `--set` that differs.
- A new pass (§4A) resolves the values again and saves its own.
- After an edit of the flow file, a setting with no saved value takes its current value
  on the next resume, and that value is saved. This is also how a run from before this
  feature gets its values. The saved value of a removed setting is ignored. A saved
  value that no longer fits its declaration stops the resume with an error, before any
  run is driven.
- The binding stamp (§5) does not contain the settings. It changes when a value changes
  the station's model, as an edit of the file would.
- A `kind: subflow` child is its own run. It resolves its settings from the environment
  and its defaults. Nothing passes from the parent.

`conduit explain` and `conduit build` start nothing: they use the defaults and accept a
required setting that has no value. `conduit doctor <flow>` resolves the settings as
`conduit run` without `--set` would.

| Code | When |
|---|---|
| `INVALID_SETTING` | a declaration is wrong, its default included |
| `UNKNOWN_SETTING` | a reference, `--set`, the manifest or `skip_when` names a setting the flow does not declare |
| `INVALID_SETTING_VALUE` | a value does not fit its declaration, or differs from the one the run started with. The message names the source |
| `MISSING_SETTING` | a required setting has no value |
| `SETTING_NOT_ALLOWED_HERE` | a reference stands in another field, is only part of a value, or has a type the field does not take |

One load reports all of them.

### Removing old run folders (`retention`)

With `defaults.workspace: per_run` each run works in its own folder,
`<project_root>/.conduit/runs/<run-id>/` (#222). The optional `retention` block says when
the engine may delete the files in it. **Without the block nothing is ever deleted.** The
database history of a run (its row, cards, checkpoints, journal and usage) always stays.

```yaml
defaults: { workspace: per_run }
retention:
  completed_days: 14                 # days after a completed run's last activity
  failed_days: 30                    # the same for a run that ended in any other way
  max_size_gb: 20                    # limit for all of this flow's run folders together
  keep: ["**/*.json", "**/*.md"]     # files matching a pattern stay
  confirm:                           # asked before each run's files go
    command: bun
    args: [../../../is-delivered.ts]
    timeout_seconds: 30
```

| Field | Rule |
|---|---|
| `completed_days`, `failed_days` | Zero or more, fractions allowed. A kind without a limit is never removed by age. |
| `max_size_gb` | Above zero, in units of 10⁹ bytes of allocated disk space. While the folders use more, completed runs go before their age limit, oldest first, until the rest fit. Failed runs never go early. |
| `keep` | Glob patterns relative to the run folder. `**` crosses folders, and dotfiles match. A pattern is refused when it starts with `/` or `!`, or has a `..` part. |
| `confirm` | One command with the rules of a deterministic station (§7). `timeout_seconds` is 1 to 3600, 30 by default. |

The loader reports a wrong block as `INVALID_RETENTION`. It needs `workspace: per_run` and
at least one of the three limits.

**When.** `conduit listen` runs one pass a day for each served flow with the block, in a
child process. It takes no run slot and starts no run. `conduit runs prune <flow.yaml>`
runs a pass by hand, `--dry-run` reports what a pass would do now and changes no
file or record, and `--json` prints [`conduit.runs-prune/v1`](docs/run-json.md#conduitruns-prunev1).
One process at a time prunes a flow. A dry run does run `confirm`, without a cgroup of its
own, so a `confirm` command should only look and answer.

**Which runs.** A run is *completed* when it is recorded `done` with outcome `complete`.
It is *failed* when it halted, scrapped its cards, never launched, or lost its driver, and
nothing will continue it. A run's files are kept when any of these holds, and the report
names the first:

| Reason | The run |
|---|---|
| `live_process` | has a live lease holder or pooled worker, or lost its driver and nothing proves that the driver's commands ended (§4A, the same proof an automatic resume needs) |
| `held` | has a card that waits for a person |
| `parked` | waits for a provider's rate limit |
| `queued` | will be launched or resumed by the listener: a saved event, a failed launch under the cap, a reserved resume or a queued reply |
| `pending_pass` | has an event waiting to be its next pass |
| `waiting_for_resume` | was interrupted and will be resumed |
| `within_limit` | is not old enough, or its kind has no limit |
| `confirm_not_yet`, `confirm_failed` | was refused by `confirm`, or `confirm` gave no answer |
| `unknown_state` | has a status or outcome this version does not know, or a state that could not be read |
| `folder_refused` | is recorded with another project root, or its folder is a link or not a directory |
| `folder_newer` | has something in its folder with a modification time more than 60 seconds in the future, or an unfinished cleanup whose folder has a newer file |
| `nothing_to_remove` | has only files that match `keep` |
| `not_removable` | has files the engine could not remove, such as those of a `run_as` login (§7). They do not count as freed, and each pass tries again |
| `changed` | was active, or had its folder changed, while the pass ran |

A folder without a `runs` row is reported and left alone. Age counts from the last
activity: the newest of the last driver's last sign of life, the last journal row, the last
event, and the newest modification time of the folder or anything in it. For a keyed run
that covers its latest pass. A change after the run ended counts too, such as a marker file
that an app writes into a finished run's folder. The same time decides which run is oldest
for `max_size_gb`; a later change does not exempt a run from it.

**An old state database.** A database restored from a backup can name a run whose folder a
later pass has filled again since. Because modification times count, those files stay for
the full age limit from when they were written, unless the folders are over
`max_size_gb`: then a run that the database calls completed can go earlier. The state on
record can still be wrong: see
[what a restore does](docs/backup.md#what-you-see-after-a-restore). An unfinished cleanup
removes nothing when a file was written after its record, or in the same second.

**`confirm`** starts in the run folder, so a script in the project root is
`../../../<name>`. Keep it outside the run folder, where a worker could have written it.
Its exit code allows a deletion, so put it where no worker can write, such as a read-only
mount. The loader does not check that.
It reads `{ "run_id", "event_id", "outcome" }` from stdin, with `event_id` null for a run
started by hand and `outcome` `completed` or `failed`, and it gets the run's settings as
`CONDUIT_SETTING_*`. Exit 0 allows the cleanup and exit 10 means not yet. Any other exit, a
timeout or a command that cannot start keeps the files. After ten failures in a row the
pass stops asking. The command must not write in the run folder. A write there is a change
like any other, so the run is kept as `changed`, each time it is asked.
`GIT_OPTIONAL_LOCKS=0` is set so that `git status` does not write.

**Subflow children.** A child run works in its parent's folder and has none of its own.
The parent's folder is therefore judged by the parent and by every run recorded with a
project root in it: a child that is live, held, parked or resumable keeps the folder, and so
does the parent when only the child has finished. The latest activity of any of them
counts. A cleanup of the parent covers its children, and none of them can resume
afterwards. A pass over the child's own flow never touches the parent's folder. When a
cleaned parent takes a new pass, its subflow stations run new children, because the outputs
of the old ones are gone.

**One cleanup** happens in this order. `confirm` runs first, without a lease or a
transaction, and its exit 0 holds for this one removal in this pass. Whatever changes after
the answer in the run's state or folder is caught by the checks below. A change elsewhere,
such as in a branch that `confirm` looked at, is not. (1) One write transaction checks every rule except
`confirm` again, takes the run's lease and those of its children, and records the cleanup
in `run_cleanups`. (2) The files go with the leases held. (3) The record is marked finished
and the leases are put back as they were. Right before the first file goes, the folder's
newest modification time must be the one the decision was based on; otherwise the record is
undone and the run is kept as `changed`. The folder must be exactly
`<project_root>/.conduit/runs/<run-id>` and the run's recorded project root, compared by
real path right before the deletion.
Every entry is opened through its parent directory's descriptor without following links,
so a folder that is swapped for a link during the walk leads nowhere else. A link in the
folder is removed and what it names is not. Other mounts are not entered.
This needs Linux; elsewhere every folder is kept as `folder_refused`. A process that dies
in step 2 leaves an unfinished record, and the next pass finishes it with the `keep`
patterns the record holds, in the recorded folder only.

**Hard links.** A file with links in several of the flow's run folders counts once towards
`max_size_gb`, and is freed when its last link goes. An early removal that frees nothing
itself happens only when every other link is in a folder that may go early too.

**Afterwards** `run status` says when the files were removed, and it and the cost reports
give the same figures as before. `conduit resume` refuses the run, by hand and from the
listener. It also refuses a run whose recorded project root does not exist, which is what a
restored database without the cleanup's record leads to. `--project-root` overrides that.
A run whose cards had concluded can still take a new pass (§4A), which starts
with only the kept files. It first finishes a cleanup that was interrupted, and is refused
(exit 3) while files that should go cannot be removed, or when the flow no longer has the
block: nothing is deleted then. A flow that keeps a checkout or a
cache in the run folder between passes must be able to create it again. A cleaned run with
unfinished cards takes no pass;
`conduit run delete` removes its record so that the subject can start over.
`conduit run delete` refuses a run that a live process holds.

**Alerts.** The listener sends one alert to the flow's channel when a pass removed nothing
while more than ten runs are past their limit and blocked, when the folders still use more
than `max_size_gb` afterwards, when a directory in them could not be read and so was not
measured, or when the pass failed. The first three name the first kept run
and the reason. The database records the day's pass, so a restart repeats neither.

### Skipping a station (`skip_when`)

Fan-out children are homogeneous: each one walks the same station chain. A station can
declare a predicate that lets the kernel pass a card straight through to the station's
`next` without running it:

```yaml
  - id: write_tests
    skip_when: { source: seed, field: no_test_needed, equals: true }
    next: implement
```

- **`source: seed`** reads a top-level field of the card's `seed.json` (in
  `owned_paths[0]`, written at fan-out, §9). A relative `owned_paths[0]` resolves against
  the project root, not the kernel's working directory, and a `seed.json` that resolves
  outside the owned directory (through a symlink) holds the card.
- **`source: output`** (with `station: <id>`) reads a top-level field of the payload that
  an upstream `transform` station produced for the same card, from that station's latest
  checkpoint (§5). The station must declare the field in its `output_schema`, must reach
  this station through its `next` chain, and must not itself declare `skip_when`: a
  skipped station writes no checkpoint, so on a pass where it skips, the read would return
  its checkpoint from an earlier pass instead of the current one.
- **`source: setting`** reads the run's value of a declared setting, for example
  `{ source: setting, field: fixed_plan, equals: true }`. `equals` must have the
  setting's type.
- **`equals`** is a string, number or boolean. The comparison is strict equality, with no
  coercion.

The kernel evaluates the predicate each time a card becomes `ready` at the station
(including after its release gate, §8, has passed). A match fires `SKIP` (§3): the card
moves to the station's own `next`, so the skip adds no edge to the lane graph, and the
acyclicity and reachability checks are unchanged. A predicate the kernel cannot evaluate
(no seed file or checkpoint, the field is absent, or its value has a different type from
`equals`) holds the card rather than guessing between skip and run.

The loader rejects:

| Code | When |
|---|---|
| `UNKNOWN_KEY` | the predicate contains a key outside `source`, `field`, `equals` and `station` |
| `INVALID_SKIP_WHEN` | the predicate needs a mapping, a known source, a non-empty field and a scalar value. Only an output predicate can name a station, which must be an upstream transform declaring the field in its output schema. A setting predicate's `equals` must have the setting's type |
| `UNKNOWN_SETTING` | a `source: setting` predicate names a setting the flow does not declare |
| `SKIP_WHEN_WITHOUT_NEXT` | the station declares no `next` to skip to |
| `SKIP_WHEN_OUTPUTS_CONSUMED` | another station lists one of this station's `outputs` in its `inputs`; a skipped station writes none of them |
| `SKIP_WHEN_ON_REWORK_TARGET` | a `check.on_reject` targets this station; the card would skip again and return to the gate unchanged |
| `SKIP_WHEN_READS_SKIPPABLE` | a `source: output` predicate names a station that itself declares `skip_when`; a pass where that station skips would leave the reader looking at a stale checkpoint from an earlier pass |

---

## 4A. Channels — the flow's edges (triggers, HITL, delivery)

Stations are the *interior* of a flow; **channels are its edges** — how a run is triggered
and how the flow talks back to a human or system. A channel is a pluggable adapter
(`slack | cli | webhook | email | …`), **never a station**: stations transform work,
channels move it across the flow's boundary.

**Two directions:**

- **Ingress (trigger).** An external event becomes a parent card's substrate and starts a
  run — a Slack message in a watched channel, a webhook POST, a CLI invocation, a dropped
  file. Ingress maps the event onto the parent card's substrate and kicks Wave 1 (§9).
- **Egress** — four uses, each bindable per flow:
  1. **Status (genba)** — mirror the run's journal to a thread (a lightweight War Room for
     a non-technical operator).
  2. **HITL** — a `hold` lane or a `rank` selection solicits a human decision (§3, §4A).
  3. **Alerts** — andon / liveness-watchdog / scrap notifications (§8).
  4. **Delivery** — the final artifact (or a link) handed off.

**Formatting and delivery.** The assembly worker formats the result. For example,
a deterministic station can run a CSV formatter through `worker.command`.
The egress channel transports the file declared in `deliver.files` and handles
any human interaction.

**Flow-computed rank candidates.** A rank check may present a
shortlist the flow already produced instead of running a critic:
`check: { kind: rank, candidates_from: work/board.json }` (a JSON array of
strings or `{id, label}` objects; mutually exclusive with `critic`, validated
at load). Optional surfaces: `ask_template:` (rendered via the SAME
renderPrompt pipeline as worker prompts, scope-checked against the station's
`inputs`), `ask_attach:` (files uploaded with the ask through the
outbox-guarded delivery path; containment-checked against the project root),
and `selection_out:` (the recorded human selection written as a station
artifact on resume, so downstream stations consume the pick as an input).
Replies arrive over the channel: Socket Mode `interactive` envelopes
(action_id = correlation id) or plain thread replies under the ask (a 1-based
shortlist index, an exact label, or `= Free Form Name` as an explicit human
override); a confirmed reply spawns `conduit resume` for the parked run.

**An answer counts only for the question it answers.** A question is named by run, card,
station and attempt: its correlation ID is `hitl::<run>::<card>::<station>::<attempt>`. A
card with two rank stations is asked at each one, and a card that rework brings back to a
rank station is asked again. An answer to another question changes nothing: the card goes
on waiting, with no new message and the same deadline. An answer or a timeout moves only a
card that is held for its question (stop cause `awaiting_human`). A card held at a rank
station for another cause stays held.

**HITL over a channel = the `hold` lane wired to a channel.** The outbound message carries
a **correlation ID** (card/asset id). The human's reaction (emoji, button, reply) arrives
asynchronously, is mapped back to the card, and is injected as the selection / managerial
note (§3). After `hold_timeout_seconds`, the kernel applies the card's `on_timeout`
action (`scrap` | `proceed_with_findings` | `escalate`). `on_timeout` is **required** in
config whenever `hold_timeout_seconds` is set — the kernel rejects the config at load otherwise.
The safe default is `scrap` (fail closed); `proceed_with_findings` attaches "no selection
made" and continues; `escalate` re-posts the HITL prompt to an alert channel. For `rank`
selections, never silently auto-pick — use `proceed_with_findings` or `scrap`. Per §3,
`hold` consumes no budget and no worker slot.

**Channel egress is effectful (§5).** A send goes through the **outbox + idempotency key**,
so a resume never double-posts a delivery or double-asks an approval.

**File delivery (station-level `deliver:` block).** A station may declare
`deliver: { files: [...], thread_from?, caption? }` — the produced artifact(s) to hand off on
successful completion, addressed to whichever egress channel `resolveDeliveryChannel` selects
(the channel whose `uses` includes `delivery`; the first egress channel when none declare `uses`
at all). Validated at load: an empty `files` list, or a `deliver` block on a flow with no
delivery-capable egress channel (e.g. only a `hitl`-only channel declared), is rejected before
the flow ever runs. Declared files deliver **sequentially, in declared order**, each through the
same outbox-guarded send as any other effectful egress — Slack's three-step external upload
(`files.getUploadURLExternal` → raw byte POST → `files.completeUploadExternal`) — keyed by
`(flow_version, card, station, attempt, file)` **plus a content fingerprint**: a rework attempt
that produces a new artifact re-delivers, an unchanged same-attempt resume dedups. `thread_from`
names a field on the triggering ingress event's substrate (e.g. a Slack `thread_ts`); when the
substrate can't supply it (a CLI-triggered run, or a substrate missing that field) the file
delivers unthreaded and the skip is journaled — never a load-time or delivery error, since the
same flow may be Slack- or CLI-triggered. `caption`, when present, rides the upload's own
completion call as `initial_comment` — never a separate send. Any ambiguous or failed delivery (a
missing/empty file, an owned-paths breach, an unresolvable channel, or a pending intent a
`files.info`/thread-history reconciler cannot confirm) hard-pauses the card to `hold` rather than
re-running the station to force a retry; a reconciler that **can** prove the file already landed,
or definitively did not land, auto-resumes the safe crash window without a human.

**The ingress/always-on split (the one architectural fork).** Listening continuously on
Slack wants a long-lived process — but the kernel is a *per-run* daemon (§10A). Resolve it
by splitting: a **thin trigger-listener** (a webhook/events receiver whose only job is
"receive event → `conduit run`") stays up cheaply; the heavy per-run kernel is still
spawned per flow. Egress needs no listener — the running kernel posts directly. So
**egress-first is the MVP**: manual/CLI trigger, Slack for status/HITL/delivery; add the
ingress listener when you want hands-off triggering.

**Run identity: one run per delivery, or one run per subject.** By default an ingress run
is keyed on its event id, so every delivery is its own run, and `ingress_events` collapses
retries of that one delivery. A webhook binding may instead declare `run_key`, the ordered
parts (JSON paths into the body, with ordered alternatives, or headers) that name the
external subject the event is about, such as a repository and a pull-request number. The
run id is then derived from the flow id and the key, and each later event about the
subject is the next **pass** of that one run, so the run's cards, journal, and budget
hold the subject's whole history. Keying is **fail-closed**: a part that does not resolve
to a non-empty scalar refuses the event, with no fallback key. An optional `when` list
(ANDed `header`/`json_path` conditions testing `in`, `not_in`, or `present`) drops
deliveries the flow does not want before they are accepted; `max_passes` bounds how many
passes the listener admits. `when` is webhook-only, `run_key` and `max_passes` also work on a
poll (below), and all are validated at boot.

A pass is a kernel operation, `conduit run --append-pass`: it seeds a fresh entry card
(`entry-<run>-p<N>`, `N` derived from the cards table) into a run whose previous pass
**concluded**, and drives it through the same engine path. Concluded means: the run is
not parked, no live process holds its lease, it is not recorded `running`, and every one
of its cards rests in the `done` or `scrap` lane with none held. A pass that scrapped
concluded: for an unattended loop that is an ordinary bad outcome, and `conduit resume`
cannot bring a scrapped card to `done`, so refusing would block the subject for good. A
run the andon halted with unfinished cards, a run whose driver died, a run holding a card
for a human, and a parked run are refused, never reopened; each still has work a resume
finishes, and a parked run is resumed by the parked-run machinery, not by a pass. A run
whose first launch failed before seeding any card (no cards, recorded halted or left
`running` by a dead lease holder) is refused too: it has no pass to follow, and a plain
`conduit run` with the same run id retries that launch in place. A concluded run whose
files the retention rules removed (§4) takes a pass too, and starts it with only the kept
files. Checkpoints, outbox keys, rework counters, and
journal spans are all keyed per card, so a pass never replays or collides with an earlier
pass. The run's token budget and cost cap are ceilings over all passes together: `--append-pass` caps a
pass at what earlier passes left and refuses one when nothing is left, and `conduit
resume` of a run that has taken more than one pass applies the same cap and refusal. The
wall-clock budget is per pass: seeding a pass starts a new wall-clock allowance (§8). A pass's invocation may name the ingress events it covers
(`--pass-event`); the kernel records them in `run_pass_events` in the same transaction
that seeds the entry card. An invocation whose events are all already recorded exits 0
without seeding, so a repeated launch is a no-op; one that mixes recorded and new events
exits 3 and seeds nothing. `max_passes` is an admission limit applied by the listener, not a fifth
rework guard: it bounds how often the subject may re-enter the line, not how often a card
may be reworked inside a pass.

The listener routes an accepted keyed event by the state of its run (ingress/keyed-runs.ts):
no run yet, or a run whose launch failed before seeding, launches pass 1; a concluded run takes a new pass; a pass in flight, a parked or interrupted
run, or a run holding a card for a human **coalesces** the event into the run's single
pending pass, which launches once the run is free (the in-flight pass exits, or the
resume finishes), so N events during one pass cost one trailing pass rather than N; a run at `max_passes` or stopped outside recovery with unfinished cards
takes no pass. Once automatic recovery stops, refuse new events as
`run_not_appendable`. Keep the existing pending pass until manual recovery.
A pass that ran and concluded unsuccessfully is logged `pass_failed` and
alerted, and its event is not re-driven: it was not a launch failure. The channel hears
about a refusal, or about events waiting on a held run, once per run. Passes draw from the listener's run
slots like any launch, under a per-run slot id, and never bypass them.

A pass covers every event folded into it that no earlier pass consumed. The latest is the
pass's top-level input; the substrate also carries `run_key`, `pass`, and `events`, the
covered events oldest first (each with its event id, arrival time, and substrate), so a
flow sees each change without fetching the subject's state. The list is bounded: at most 50
events and 64 KiB, and the whole stamped substrate, base substrate included, at most 100 KiB,
so a large base substrate leaves less room for `events`. When a bound drops the oldest
events, `events_truncated` is true and the flow must fetch what it needs. The listener passes the covered event ids as
`--pass-event`, and before launching any event it checks `run_pass_events`: an event a pass
already consumed is marked spawned and logged `already_applied`, never launched again,
even when the listener lost that pass's exit.

**Scheduled ingress (`type: schedule`).** The listener is also the clock. A schedule
binding has one five-field `cron` and a required IANA `timezone`, and starts runs through
the same accept path, run id, launch cap and re-drive as a delivery. It opens no HTTP port.

*Clock changes.* When the hour field names hours, a time that does not exist runs once at
the first minute after the gap, and a time that occurs twice runs the first time only. An
hour field that starts with `*` is an interval: it runs at every real minute whose local
time matches, so it keeps its pace through both changes.

*Set times.* Without `poll`, each due time is one event, `schedule:<flow>:<time in UTC>`
(the flow's name percent-encoded),
with the body `{ "scheduled_for": <time> }`. Save the last handled time per flow
(`ingress_schedules`, §11). For a flow seen first, or with a changed `cron` or `timezone`,
record the current time and run nothing earlier. Of several missed times run only the
latest. When the flow's previous scheduled run is queued, live, parked, or will still be
launched again or resumed by the listener, skip the time and log `skipped_overlap`. A
held run, a halted run and one whose recovery stopped do not block, because they wait for
a person. With every slot busy the event waits as `accepted`.

*Polls.* With `poll`, a due time runs a script that prints a JSON array of objects, most
important first. Run it as a deterministic station's command: allowlist, no shell,
timeout, cgroup kill, and the flow's settings as `CONDUIT_SETTING_*`. Each item with a new
id becomes an event and a run **only while a slot is free**. Never save an item that
cannot start, because the next poll decides the order again. A flow that left items
because no slot was free polls again when one frees, after saved work and longest-waiting flow first. Do not start a
script while every slot is busy, or two for one flow. A poll also runs when the listener
starts. The binding needs a limit on concurrent runs. The id of an item
that became an event is remembered for good, in `ingress_events` like every event id. A
keyed item (`run_key`) whose run cannot take a pass yet is left unsaved, not coalesced,
and waits for the next poll. Drop a due time that comes during the flow's own poll. A
non-zero exit, a timeout, more than 1 MiB of output, output of another shape or a script
that cannot start is a failed poll: it starts nothing, is logged `poll_failed`, and never
stops the listener. Alert on the first failure in a row and on recovery, across restarts.
A successful poll that starts nothing writes no log row.

On shutdown start no scheduled run or poll, and kill a running poll script.

**Interrupted runs.** At startup and after every launch sweep, the listener
resumes due parks and then interrupted runs before draining pending passes.
Validation alone starts nothing. A `spawned` ingress event with a flow path
qualifies when its recorded lease holder is dead, regardless of run status.
Check PID and process start time where available. A `failed` event needs the
same recorded dead holder. The original flow name and path must match
a binding that passed validation at this boot. Refuse automatic recovery
if the binding is missing.

Keep each state database on [one host with one active PID namespace](docs/single-host-concurrency.md#explicit-non-goals).
For a driver using delegated cgroup v2, record the parent path, device,
inode, cgroup and mount namespaces, and cgroup mount identity on its lease.
A replacement in the same parent sweeps stale station cgroups before
dispatch. Before sending work to a pooled worker, record its PID and
start ticks if available. When the driver uses cgroups, the worker must
use the same parent, and one that cannot runs nothing and its card is held
(§3). Under the lease write lock, refuse automatic takeover
in that parent if a recorded worker survives or a station cgroup owned by
the dead driver or its workers cannot be confirmed empty after the sweep.
Keep the worker rows for inspection on refusal.

For a different parent, check the old path in the same namespaces and mount
view. Allow recovery if the directory is gone or a new inode replaced it.
Cgroup v2 forbids renames and removal of a populated subtree. If the same
directory survives, require `populated 0` in its `cgroup.events`. Missing
mounts, obscured paths, changed namespaces and unreadable evidence cannot
prove cleanup. Require separate restart evidence when the cgroup check
cannot prove cleanup or the old driver used process groups.

Record the Linux boot ID on each lease and reservation. Two valid,
different boot IDs prove the host rebooted. No process from the earlier
boot can still hold the lease, own a reservation or run a station.
For restart evidence on the same boot, require PID 1 to have started after
the dead driver. Linux ends all remaining processes when the namespace
loses PID 1. Compare start ticks only in the same time namespace and with
an unchanged boot epoch. Never infer ordering from wall time. Refuse and
alert once if either boot ID is missing or invalid or the restart evidence
is inconclusive.
Check the holder under the same write lock used to take the lease.

Record a clean verdict, its halt cause and the lease release in one
ownership check. A normal request for a human selection stays eligible
for a reply even after the supervisor exits. Check the held card's
station and attempt against the request. An escalation still requires
manual review. A reply cannot restart a budget halt or override a
refusal or the interruption limit. If the release fails, persist a stop
with the verdict when possible.
Require unfinished cards, no held card and no recorded park.
If all work waits on rate limits, wait until the first release. A launch
that seeded no card stays under the launch retry cap. Only the parent
drives a subflow child. Reserve an interrupted child separately and apply
the same containment check even on a manual parent resume. If child recovery
is refused or leaves a pending effect on hold, hold the parent too. A new
child attempt would lose the original child's outbox protection. Wait for a
surviving driver only within the parent's remaining time. If the child
committed all its cards to done before dying, keep that result. Record
the exact child when holding a parent. A manual parent resume may release
that hold once the child has completed. Verify the input and workspace
fingerprint even for a completed child. Deduct the interrupted child's
journaled spend from its remaining allowance before dispatch. Enforce
each caller's token ceiling with its own weights when resuming a child. Cost
has no weights, so one remainder covers every caller.
A fresh child keeps the numeric caps passed by its immediate parent.
If that parent inherited token limits during recovery, pass each remaining
limit and its cache weights to the fresh child as well. Enforce them
separately. Do not compare token counts measured with different weights.
Count cumulative usage once per child run ID. Keep the weighted amount
deducted per child when computing the allowance. Charge only the increase
if the child finishes after that calculation.

Start `conduit resume <flow> --run <id>` in event order, without waiting for
exit. Require a free run slot and suppress concurrent launches or resumes
for that event or run. Reserve the attempt durably before spawning. The
child must still own the reservation when it acquires the lease. Parked
runs and human replies also reserve their resumes. A reply records the pick
but cannot override a stop or the attempt limit. Log any suppressed resume.
If a driver or reservation is busy, keep the selection pending across
listener restarts. Recheck the card, station and attempt on each sweep.
Resume only if that selection still waits on a ready, ungated card.
Keep valid pending selections until the child acquires the lease. Clear
obsolete requests and stop on a permanent refusal. Charge a park or queued
reply provisionally against the interruption limit. Return that attempt
on lease acquisition. A shared version pin alone cannot authorize automatic
recovery. Check every selected flow version before driving a bare resume.
A new event on a concluded keyed run may start a pass under a different
version (§5). Preserve the checkpoint and pending outbox rules, and give the
resume only what is left of the run's allowance (§8). If nothing is left, refuse it.
Never rebind automatically. Log each attempt as `interrupted-resume` and a successful
completion as `interrupted-resume-complete`. Stop and alert once
with the manual command on refusal or after three interrupted resumes
without a completed station. Persist the count and stop decision across
restarts. Record the pending notice with the stop so a restart can
dispatch it. A station commit resets the count. A manual resume clears both.
Run status reports pending recovery or the stop and manual command.
If a resume halts on its budget after its listener has died, the next
listener records that stop and sends the alert.

**Shutdown.** `shutdown_grace_seconds` in the engine manifest is how long the first
SIGTERM or SIGINT waits for live runs. The default, 0, exits at once. Above 0, close the
run slot gate before the signal handler returns. Every launch must hold a slot, so
nothing starts afterwards: no accepted event, re-drive, scheduled run, keyed pass or resume, not even a
human reply, which otherwise skips a full pool. Check this at the seams that start a
process, so a start path that takes no slot fails at any time. Keep accepting events as
`accepted` and answer `queued`; waiting is not a launch attempt. Keep a human selection
pending. The next start launches or resumes all of them.

Wait only for runs this listener started. Do not wait for one whose unfinished cards are
all behind a rate limit's `release_at`, wait for a host lock (§4), or depend on one that
does: its command has not started, so ending the run loses no work. Judge a subflow
station by its child run. Log each awaited run's id, flow and stations at the start and once a
minute. Stop waiting when none is left, when time runs out or on a second signal. List the
runs still going when time runs out. In every case then send SIGTERM to the runs that are
left, which ends their subflow children and station commands too, and exit 0. The exit
code does not say whether runs were ended; the log and the run status do. Never send
SIGKILL, because only a run's kernel can kill its station commands. Wait up to 5 seconds
for the runs and their subflow children to exit, or not at all after a second signal, and
log any that has not. Such a run outlives the listener until it handles the signal. The runs ended this way are
interrupted runs, and the next start applies the rules above. Start these runs in their
own session, so a terminal's Ctrl-C reaches only the listener.

```yaml
channels:
  ingress: { type: cli }                      # cli | slack | webhook | schedule
  egress:
    - type: slack
      target: "#campaigns"
      uses: [status, hitl, alerts, delivery]  # any subset
      hold_timeout_seconds: 1800
      on_timeout: scrap                        # required when hold_timeout_seconds is set

stations:
  - id: deliver-photo
    worker: { kind: transform, model: editor }
    deliver:
      files: [work/edited.jpg]                 # non-empty; verbatim declared paths
      thread_from: thread_ts                   # optional — substrate field naming the reply thread
      caption: "here is your edit"             # optional — rides the upload as initial_comment
```

---

## 5. Cards, the Station Transaction & Checkpoint Soundness

### Card hierarchy
- **Parent (Epic):** the PRD / mission / campaign.
- **Child (Task):** dynamically spawned work items with `depends_on` edges and a
  declared owned-path set (`outputs`).

**Card payload (adopted from A(i)-Team's work-item shape):** `id, parent_id, type,
objective` (one behavioral sentence), `acceptance[]` (measurable criteria the critic
maps to), `context` (integration points), `outputs` (owned paths), `depends_on[]`,
`attempt` (rework generation), plus kernel fields `lane, status, owned_paths`. The
engine only reads the structural fields; the rest is opaque payload the worker/critic
interpret.

### The Start/Finish transaction (Bun IPC)
1. **START_WORK** — worker signals intent. Kernel performs the **atomic claim** (§7)
   and starts a **heartbeat lease** (§9).
2. **EXECUTION_LOOP** — worker reasons and invokes tools through the Tool-Bridge (§7).
3. **MARK_DONE** — worker emits a structured Work Summary + the typed station output.
4. **The Hook Gateway — deterministic only.** Runs the **Summary Hook**: a *pure code*
   integrity check (files created, modified or deleted ⊆ owned paths, output schema valid,
   artifacts exist).
   It does **not** run an LLM. *(Rev-1 H7 fix: the quality critic is a separate **QC
   station**, §6 — not inside this transaction.)*
5. **ACK_DONE** — Kernel commits the Work Summary, **checkpoints the station output**,
   and transitions the card.

### Checkpoint binding stamp (rev-1 C2 — replay soundness)
Each checkpoint is keyed by `(flow, card, station, attempt)` **and carries a binding
stamp**:

```
binding = hash(model_id, prompt_template_version, resolved_input_artifact_hashes, flow_version)
```

`prompt_template_version` covers everything that becomes part of the worker's prompt,
not only the declared `prompt_version`. On a `transform` or `kind: harness` station it
combines `prompt_version`, then the content hash of each `worker.uses` skill in declared
order, then the SHA-256 of the template the station renders (the skills and the local
`prompt_file` as composed, or the `prompt_file` alone). Editing a prompt file or a skill
therefore invalidates the checkpoint without a `prompt_version` bump, and a bump still
forces a re-run with the files unchanged. A `kind: harness` station that runs a named
agent folds in the agent's name and the SHA-256 of its definition file, which the kernel
locates in the adapter's configured plugin dirs. A station whose agent definition cannot be
located holds rather than stamping on the name alone. A gate critic writes no checkpoint and
is never skipped, so each check renders the critic's current `prompt_file`.

A harness station with a `worker.fallback` (§4) adds the SHA-256 of the fallback file to
the input hashes, so editing the file runs the station again. A station without one keeps
its stamp.

**Bump `flow_version` whenever you edit the flow definition.** The stamp
includes this version. It does not hash the whole YAML file, so a change such
as new command arguments could otherwise reuse a stale checkpoint. Deleting
only keys that the previous loader ignored leaves the definition unchanged
and needs no bump. Correcting a typo that activates a setting changes the
definition and requires a bump.

On resume, a completed station is skipped **only if its binding stamp matches the
current config.** On mismatch the checkpoint is **invalidated and the invalidation
cascades downstream** (any station whose `resolved_input_artifact_hashes` changed is
also invalid). Pin `flow_version` at run start and again when each appended
pass starts. After the previous pass concludes, the next pass can use the
current version even if it changed or the older run has only a shared pin.
Update the run's pin in the transaction that seeds the entry card and records
the pass events. Clear the previous resume reservation in that transaction
so a delayed supervisor cannot stop the new pass. A refusal, duplicate
delivery or rollback leaves both the pin and reservation unchanged.
Resuming a pass under a different version requires an explicit `--rebind`
and re-validates every stamp.

A station passed over by `skip_when` (§4) writes **no checkpoint**: it produced no
output, so there is nothing to stamp or replay. Resume needs no way to tell "skipped"
from "not yet run", because a skipped card has already left the station's lane and the
`card_log` records the skip. The loader's `SKIP_WHEN_OUTPUTS_CONSUMED` rule means no
downstream station's `resolved_input_artifact_hashes` can depend on a skipped station's
outputs, so cascade invalidation is unaffected. A `skip_when: { source: output }`
predicate reads a checkpoint directly rather than through `resolved_input_artifact_hashes`,
so the same gap reopens there: the loader's `SKIP_WHEN_READS_SKIPPABLE` rule closes it by
rejecting a predicate that names a station which itself declares `skip_when`, since that
station's checkpoint would go stale, not absent, once it skips.

### Effectful stations (rev-1 C3 — side effects aren't pure)
Effectfulness is orthogonal to `kind` (§4): a pure `transform` critic skips everything in
this subsection; an effectful `transform` (image-gen) and a `harness` coder both need it.

A station marked `effectful: true` may have committed real-world side effects
(published ad, git commit, billed API call) that a return-value checkpoint cannot undo
or detect. For these:

- Before the side effect, write an **intent record** to the `outbox` table:
  `(run, card, station, attempt, idempotency_key, intent, status=pending)`. The record
  belongs to one run: another run in the same database with the same card, station and
  attempt has its own, and neither reads the other's.
- Perform the side effect using the `idempotency_key` (passed to the provider where
  supported).
- On success, mark the outbox row `committed` and checkpoint.
- On resume, **check the outbox before retrying**: a `pending` row means "the side
  effect may have happened" → reconcile against the provider (or escalate to `hold`),
  never blind-retry. This is what stops a crashed `assemble` from publishing duplicate
  live ads. The hold applies to a card that is still at that station and attempt. A card
  that has finished or moved on is left where it is.
- Versions before schema 21 stored a station's record without its run (issue #9). The
  upgrade gives such a record to a run only when that run alone can have made it, and sets
  every other one aside. An unfinished card that may still act on a record that was set
  aside is noted in `outbox_unresolved`: when it reaches the station it is held with
  `effect_unresolved`, and nothing is sent.

> Distinguish **expensive-but-discardable** (regenerate an image — safe to re-run, just
> costs money) from **irreversible** (publish, commit, send) — only the latter needs the
> outbox; the former just needs the checkpoint so resume doesn't re-bill (rev-1 cost
> recovery).

---

## 6. The Quality System

Stations are **work** stations (produce) or **QC** stations (judge). Keep two checks
strictly separate (rev-1 H7):

- **Integrity check** — the deterministic Summary Hook in the DONE transaction (§5).
- **Quality check** — a *separate QC station* (its own lane, its own claim, its own
  worker slot) running an LLM critic with a back-edge. Critics are almost always pure
  `transform` stations (data in, verdict out, no tools), so QC adds little to the
  tool-using surface (§4) — it's cheap and safe by construction.

### Check archetypes (`check.kind`)

Omit `check` for a station without a quality check. When present, `check`
must be a mapping. An empty `check:` line fails with `INVALID_CHECK`.

- **`gate`** (default) requires `critic` and `on_reject`. A rejection returns
  the card for rework. The findings hash guard always runs, so the only
  supported `progress_signal` is `findings_hash`.
- **`rank`** takes exactly one source, a `critic` or `candidates_from` (§4A).
  A critic on either kind of check requires a non-empty `prompt_file`.
- **`market`** (planned, rejected at load) — the real grader is external (clicks, signups, watch-time). Internal
  critics become a cheap **pre-filter**; the fitness function lives downstream (§13).

**Model gate critics.** The optional `check.critic.role` labels the reviewer.
Both `check.critic.params` and `worker.params` must be mappings when present.
The adapter filters both through the same allowlist. A model gate critic
defaults to an empty params mapping. Set `check.critic.timeout_ms` to a
positive integer to bound each gateway attempt. The default is 300,000 ms
per attempt, with up to three retries after a timeout. Only model gate
critics accept `params` and `timeout_ms`. Only harness gate critics accept
`check.critic.timeout_seconds`, which bounds the whole invocation. Rank
critics use the gateway default and reject both timeout keys.

```yaml
check:
  kind: gate
  on_reject: draft
  critic:
    role: draft-reviewer
    model: reviewer
    prompt_file: prompts/review.md
    params: { reasoning_effort: low }
    timeout_ms: 30000
```

### Check classes (`check.class`)

`check.class` is a free label. The engine does not change routing or
enforcement based on its value. Flow authors are responsible for configuring
the checks their flow requires.

- **Taste checks** (`taste`) may be relaxed when market feedback can reliably
  replace them.
- **Risk checks** (`risk`) for brand, safety, legal and compliance constraints
  **are mandatory**. Authors must never weaken or retire them, regardless of
  the cost or quality of market feedback (§13). An ad can convert well while
  violating a brand rule, and the first conversion comes after publication.

### The rework loop and its FOUR bounding guards
The back-edge makes the flow cyclic, not a DAG — DAG engines structurally cannot
express it (this is why Conduit is a state machine, not Airflow). It is bounded by
**four** independent mechanisms (rev-1 added #2 and #4 over the original three):

1. **Per-card, per-gate rework cap → scrap** (or `proceed_with_findings`). Graceful.
   `rework_cap` is declared on each station's `check:` block, so the counter it bounds
   is scoped to the **(card, gate)** pair — a gate declaring `rework_cap: 3` grants that
   card three cycles *at that gate*, independent of what any other gate in the flow has
   already spent. (`cards.rework_count` remains the card's lifetime total across all
   gates; it is history and prompt-threading, not a budget.)
   *(A(i)-Team: `rejection_count ≥ cap → blocked`, enforced in the planner, not just
   the API.)*
2. **Per-execution-attempt cap.** Integrity-fail / parse-fail retries are bounded
   separately from quality rework (rev-1 H5) → on exhaustion, scrap with a
   `model-incompatible`/`integrity` reason. A transform maker whose output parsed but broke
   its `output_schema` gives `model-incompatible: <validator error>`. A transform gate critic's failure
   scraps under a reason naming its class instead: `critic-verdict-invalid:
   <validator error>` (parsed, failed the verdict schema),
   `critic-reject-without-findings`, `critic-verdict-unparseable`,
   `critic-output-truncated` or `critic-vision-unsupported`. A harness critic
   uses the matching `harness-critic-*` reasons.
3. **Progress monotonicity — on the *findings*, not the artifact** (rev-1 H2). A
   rejection whose **critic findings hash** matches the previous attempt's = "same
   defect, no progress" → exhausts the cap immediately. Hashing the artifact is wrong:
   LLM output churns cosmetically (false "progress") and can't be byte-compared.
4. **Budgets at three scopes** (rev-1 C5/H3): per-card, **per-wave/subtree** — a *wave*
   is operationally all cards sharing a `parent_id`, so token/dispatch consumption is
   tracked by `parent_id` partition and exceeding the cap scraps that subtree without
   halting the whole run — and the global **andon** (wall-clock + tokens) — *plus* the
   separate **liveness watchdog** (§8) that catches a *stalled* flow the consumption
   budgets miss. The run and wave token budgets count cache classes at weights for the
   adapter that billed each call (§8).

### Fan-in failure policy (rev-1 C4)
`fan_in: { policy: all | quorum(k) | best_effort }`. Defines what a scrapped or held child
does to the assembler and parent. A **survivor** is a child in a terminal lane other than
`scrap` or `hold`. A child in `hold` was escalated to a human, not finished: its output is
unchecked, and an integrity breach leaves the out-of-bounds write on disk. The kernel has no
merge step that could filter it out (the resume station reads what is on disk), so **a held
child holds the parent under every policy**, journaled as `fan-in child_held`. `all` → one
scrap also holds the parent (A(i)-Team: don't ship a partial product), journaled as
`fan-in child_scrapped`. `quorum(k)`/`best_effort` tolerate **scrapped** children only: they
proceed and record the dropped (scrapped) children. Under these two a held child holds the
parent as soon as it is seen, without waiting for in-flight siblings. **`k` is a count (integer,
`1 ≤ k ≤ fan_out`):** the minimum number of survivors for the fan-in to proceed. `k: 9` with
`fan_out: 10` = tolerate one scrapped child. A count, not a ratio — no rounding ambiguity
on small fan-outs, and the loader validates it against `fan_out` at load time. A child
that can never complete must not deadlock the parent — the liveness watchdog (§8) is the
backstop.

### Plan-first QC (Principle 4)
Put a gate on the station that drafts the prompt or plan. Set its `next` to
the expensive generation station and its `check.on_reject` back to the drafting
station. In the §4 example, `direct` checks the prompt before `generate` spends
money on an image. Use the default `scrap` cap policy to stop after exhausted
rework. A later `rank` check selects among candidates (§4A).

---

## 7. The Worker Runtime, Tool-Bridge & Atomic Claim (highest-risk surface)

Conduit drives arbitrary models with no host harness, so this layer carries the most
risk and gets the most poka-yoke.

> **Scope (the key simplification).** The atomic claim (below) applies to *every*
> station. The **tool-call loop and the Law apply to `harness` stations only** (§4). A
> `transform` station makes a single model call with no tools — its only Law is
> output-schema validation; a `deterministic` station runs one allowlisted command. Since
> most stations (every critic, briefer, director) are transforms, the bulk of this
> section does not apply to them — and a flow with no harness stations (Studio) needs
> none of it.

> **Model calls for `transform` stations are kernel-mediated.** A transform worker never
> calls a model provider over the network itself — the **kernel's per-model adapter** makes
> the call on its behalf, and it's where the coercive parser, retries, token accounting,
> and prompt-cache prefixing live, uniformly across providers. A `harness` station's CLI
> calls its provider itself; the kernel reads its usage from the CLI's output.

> **`kind: harness` is the tool-using tier.** A `kind: harness` station delegates its tool
> loop to an external headless agent CLI. Conduit does not run its own tool loop: the
> in-kernel Tool-Bridge (build-order step 9b) is retired (§4). The Law below is enforced
> in two ways. On an adapter with `canGatePerCall` (`agent-sdk`, `codex-app-server`,
> `opencode`) the kernel's per-call gate decides every tool call before it runs: the tool
> allowlist, the Bash positive allowlist, write ownership on the file-write tools, and the
> web-tool denial. One exception on `agent-sdk`: another `PreToolUse` hook's `updatedInput`
> can replace an input the gate approved; the adapter detects that only after the call runs
> and holds the card with `input_rewritten`. Around every call sits a **containment profile** at the process
> boundary: mandatory owned-paths integrity at MARK_DONE, secrets-by-allowlist,
> process-tree termination through a per-invocation cgroup where the host allows it and the
> process-group kill otherwise, Landlock write confinement of overlapped calls (ADR-0013),
> the ADR-0003 container wall, and the adversarial gate as the quality control. An adapter
> without `canGatePerCall` (`claude-headless`, `codex-exec`) gets the profile only. Two Law
> controls are not yet enforced for harness stations: network egress denial
> ([#173](https://github.com/theaiteam-dev/conduit/issues/173)) and write confinement of
> serial calls and gate critics ([#174](https://github.com/theaiteam-dev/conduit/issues/174)).
> See [`docs/harness-containment.md`](docs/harness-containment.md) for the full profile.

### Overlapping harness calls (ADR-0012, ADR-0013)

Under `--concurrency K` a `kind: harness` station runs one card at a time unless it declares
`overlap: true`. A harness call on the serial path holds the tick loop until it returns, and
its integrity check is the serial rule: every path created, modified or deleted under the
project root between the call's baseline snapshot and its post-invoke snapshot must lie inside
the card's `owned_paths`, or the card holds. A delete is a write. A deleted path no longer
resolves, so it is checked at the location it had in the baseline snapshot: the canonical
project root joined with its path below the root, with no symlink below the root resolved
(the snapshot walk never descends a symlink), against the owned paths mapped the same way.
Resolving it after the call would let a call delete a sibling's file and then replace the
sibling's directory with a symlink into its own owned dir.

A harness station may declare `overlap: true` (station level, beside `wip`; rejected on any
other `kind`). Its cards then run as overlapping calls, up to `min(K - in-flight, wip)` at a
time (in-flight: workers already running in the run when the batch is admitted), when
every admission condition holds:

- **Static, validated at load:** the station has no `check:` block, is not `effectful`, is
  not a fan-out station (declares neither `fan_out` nor `child_entry`), and has no `deliver` block; the flow sets
  `defaults.enforce_owned_paths: true`, so the per-call gate confines file-tool writes to the
  card's `owned_paths`; and its adapter has `canGatePerCall`. The loader checks the adapter
  when it is given the adapter registry. The executor checks it again at dispatch, since the
  registry is engine configuration, and runs a card whose adapter cannot gate per call on the
  serial path, journaling `overlap_fallback` on its spans and warning once per station.
- **Write confinement, at dispatch (ADR-0013):** the adapter has `canConfineWrites`, and
  the host's write-confinement probe succeeded (below). When either fails, every candidate
  runs on the serial path with the reason journaled as `overlap_fallback`; an unavailable
  probe is also warned once per run. No overlapped call runs unconfined.
- **Dynamic, at dispatch:** the card declares non-empty `owned_paths`, every one of them exists
  (a confinement rule names an existing file or directory), and they are disjoint
  (canonicalized) from those of every member already admitted to the batch. A card that fails
  any of these runs on the serial path under the serial rule after the batch, with the reason
  journaled as `overlap_fallback`. A card over the K or `wip` cap stays `ready` for a later
  pass. A batch of one card runs on the serial path, unconfined, as any serial call does.

Harness members and transform members never overlap each other: a dispatch pass runs the
transform batch, then the harness batch. Each member runs in its own attribution scope, so
its spend folds into the run and wave budgets under its own card.

**The overlap integrity rule.** A member's window runs from just before its baseline snapshot
to just after its post-invoke snapshot, or to the moment its invoke throws, or to the moment
the attempt exits on any other error. The kernel records
each window on a logical clock and which other members' windows intersected it. Each path in a
member's diff is classified as: inside its own `owned_paths` → allowed; inside the
`owned_paths` of a member whose window intersected its own → attributed to that member, not a
breach, and journaled on the member's `<station>.harness` span as `overlap_attributed` (each
sibling card id with its count of paths and the first 20 of those paths, project-root-relative);
anywhere else → a breach, and the card holds. Paths
are canonicalized as the integrity check canonicalizes them: a symlink by its target, and a
path removed since the snapshot (a sibling deleting a temporary file in its own directory) by
its parent directory. The serial checks apply to every path not attributed: symlink canonicalization, fail-closed on a
path that does not resolve (a deleted path is checked at its baseline location, as above), and a
hold, not a retry, on a breach. The disjoint ownership
invariant (§9) makes the attribution unambiguous. Because a path that no member owns cannot be
attributed, a breach by one member holds every member whose diff contains it.

An overlapped call takes both snapshots with a walk that yields to the event loop every 10 ms,
so one member's snapshot stalls the other members' stdout handling, idle timers and gate
answers for at most one step of the walk. A step reads and hashes one file synchronously, so a
single large file can still block the event loop for as long as that read takes. The serial
path's snapshots stay synchronous.

**Write confinement (ADR-0013).** Every member of a harness overlap batch runs its whole
process tree under Landlock, through the `llexec` helper, which the adapter's spawn chains
after the cgroup wrapper (the shell joins the invocation's cgroup, execs `llexec`, and
`llexec` applies the ruleset and execs the CLI). The ruleset handles the write-type file
rights of the highest Landlock ABI the kernel reports and grants them only beneath the call's
writable set: the card's canonical `owned_paths`, a per-call temp dir (`TMPDIR` points at it,
and the XDG cache and state dirs on adapters that do not already run-scope them), the
adapter's run-scoped config dirs (`CLAUDE_CONFIG_DIR`, which is created for a confined call
whatever the adapter's isolation setting, `CODEX_HOME`, the opencode `HOME` and XDG root),
and `/dev`. Reads and executes are not restricted. The ruleset is inherited by every
descendant and cannot be removed, so a command that calls `setsid()` or double-forks stays
confined. A write outside the set fails at the syscall with `EACCES`, before anything changes
on disk: into a sibling's `owned_paths` by an allowlisted executable (`cp`, `tee`, `sed -i`,
`mv`, a script the agent wrote), through a symlink into them, or to a shared project file.
`llexec` never runs the command unconfined: any failure to build or apply the ruleset exits
before the exec, and the call fails as a spawn failure does. Each overlapped span records
`write_confinement: "landlock"`.

**run_as (issue #181).** A harness station may set `worker.run_as: <login>`, and engine config
may set `CONDUIT_HARNESS_USER` for every adapter; the station's value wins. The loader rejects a
value that is not a login name (`INVALID_RUN_AS`), `run_as` on a station that is not a harness
station (`RUN_AS_REQUIRES_HARNESS`), and an adapter without `canRunAs`
(`HARNESS_ADAPTER_CANNOT_RUN_AS`). Before the first attempt the executor checks the login, the
kernel's `CAP_SETUID` and `CAP_SETGID`, cgroup containment, and that every declared output lies
inside the card's owned paths, then gives the owned paths to the login's primary group (an owned path may not be the project
root or contain the kernel's state or journal database),
opening each entry without following links and changing it through its descriptor; any
failure holds the card with a sentence naming the station, the login and the reason. A grant
is not revoked. After the call the kernel reads each declared output without following links, so a
symlink the child left in its place counts as a missing output. The child runs under umask 002, so the kernel can change and remove what it
creates in an owned path. The
adapter's spawn runs `setpriv` between the cgroup join and `llexec`, so the child runs with the
login's ids and groups, no capabilities and `no_new_privs`, and only `cgroup.kill` ends it.
With neither setting, the call is made as before. Gate critics are not switched.

**Invocation service (issue #211).** An `agent-sdk` harness station may select one
`worker.service` by name from `CONDUIT_HARNESS_AGENT_SDK_SERVICES`. The effective
`run_as` must match its operator-configured login. A keyed session is incompatible
(`INVALID_HARNESS_SERVICE`). Each invocation starts a fresh provider and tears it
down before returning, including on timeout, hold and failure. Only the CLI
child gets the returned bindings. A detected binding in a collected output
holds the card with journal outcome `service-binding-leaked`. If scanning fails,
the card is held with `service-binding-scan-failed`. The journal
omits the value. See the [provider contract](docs/harness-adapter-registration.md#provider-contract).

**Environment of a station's command.** A `kind: deterministic` command receives the engine's
environment, and a harness child only its adapter's allowlist. The engine takes nothing from
the folder it starts in, where stations may write: it starts every Bun process of its own
(workers, child engines, helpers) with `--no-env-file`, `--env-file=/dev/null` and
`--config=/dev/null`, so that neither a `.env` there sets a variable nor a `bunfig.toml` there
runs a script. Every `.tsx` file of the engine names its JSX runtime, because a `tsconfig.json`
there could replace it. The first process needs `--no-env-file --config=/dev/null` from whoever
starts it; the images set them. See
[Files Bun reads at start](docs/installation.md#files-bun-reads-at-start-and-what-a-station-receives).

**switch_caps (issue #191).** A kernel granted `CAP_SETUID` and `CAP_SETGID` for `run_as` takes
both out of its ambient set at start, so no child inherits them. A `kind: deterministic` station
may set `worker.switch_caps: keep` so that its own command can switch users. The loader rejects
any other value (`INVALID_SWITCH_CAPS`), the key on any other kind of station or on a rank station
(`SWITCH_CAPS_REQUIRES_DETERMINISTIC`), and the key on a platform that is not Linux
(`SWITCH_CAPS_REQUIRES_LINUX`), each naming the station. Before the first attempt, and before an
effectful station's outbox intent, the executor checks that the kernel holds both in its permitted
and inheritable sets; otherwise the card holds with a sentence naming the station and what is
missing, and no attempt is spent. The spawn raises both into the kernel thread's ambient set,
creates the child and lowers them again in one synchronous call. Ambient capabilities belong to
the thread that raised them, so that station's process, and no other child, starts with both in its ambient, permitted and effective sets; its inheritable and
bounding sets and `no_new_privs` are the kernel's. A raise that fails at the spawn holds the card
the same way and discards the unfired intent. Such a station is never sent to the worker pool. Its
command can become any user and is responsible for dropping both before it runs anything
untrusted. Without the key a deterministic station starts as before.

The kernel decides once per process whether confinement is available: it locates the
helper (`CONDUIT_LLEXEC`, a source-checkout build, or `llexec` on `PATH`), reads the ABI,
and runs a real write test through it: a write inside the writable path must succeed, and
creating a file outside it, truncating an existing file outside it, and hardlinking that
file into the writable path must each be refused. The same commands run unconfined first
and must all succeed, so a refusal is Landlock's and not an unwritable scratch dir. The ABI must be 3 or higher (Linux 6.2 or later): ABI 1 and 2 do not
check `truncate(2)`, so a member could empty a sibling's file, and the diff would attribute
that to the sibling. On a lower ABI the probe reports confinement unavailable, naming the
kernel minimum, and the cards run serially. `conduit doctor` reports the result.

**The overlap rule with confinement.** The overlap integrity rule above is unchanged and
stays the backstop. On its own it cannot detect a write by one member into another
overlapping member's `owned_paths`, because both diffs attribute it to the owner (ADR-0012's
gap). Confinement closes that gap for file contents: the write is refused before it happens,
so a path the rule attributes to a sibling was written by that sibling. A write under the
project root and outside every member's `owned_paths` is refused too, and the diff would still
hold the card if one appeared. These remain outside confinement:

- metadata changes: `chmod`, `chown`, `utimes` and extended attributes are not write rights
  in Landlock, so a member can change a sibling's file modes but not its contents;
- writes made on the call's behalf by a process that is not confined (a daemon reached over
  a socket);
- network egress, which Landlock does not filter here.

**Per card, unchanged.** Rate-limit parks, retries and their backoff, idle and wall-clock
timeouts, `child_stagger_seconds` and the consumption andon act on each member as they do on
a serial call. The batch waits for its slowest member, retries included, before the next
dispatch pass. Each member checks the andon after its own call, so a batch can exceed the
token budget by up to K calls (the soft ceiling of §8).

**Reporting.** Each span of an overlapped call records `concurrent: true` and the call's start
(`started_at_ms`). `ready_waiting` on such a span counts the dispatchable cards not admitted
to its batch. `conduit run status` reports busy time per station and in total as the union of
call intervals, and waited card-time over overlapped calls as, at each moment, the largest
`ready_waiting` among the calls running then. A span without `started_at_ms`, including every
span of a journal written before overlap existed, adds its full duration.

### Keyed harness sessions (issue #180)

A `kind: harness` station on the `agent-sdk` adapter may declare `worker.session.key`, a
non-empty list of JSON paths into the station's first declared input. The loader rejects it
on any other adapter, naming the adapter, on a station with `overlap: true`, and in a flow
with no `flow:` name. The key's resolved values, with the flow name and station id, name one
session. An invocation with a key continues that session's conversation: the kernel stores
the session id in the state DB and the session's transcript next to it, and passes both to
the next invocation with the same key. At most one invocation uses a key at a time; an
invocation that cannot take the key within its call timeout plus 60 seconds, or whose key
does not resolve, holds the card. A keyed call always runs with a run-scoped Claude
configuration directory. When the stored transcript is missing or the CLI refuses it, the
call starts a fresh session, journals a `lifecycle session-lost` event and continues. A
rate-limit park does not end a session: the re-invocation resumes it. A re-invoked call,
after a park or a failed attempt, sends its prompt again into the resumed session, which
already holds the earlier attempt's turn, so a keyed station's prompt must tolerate being
seen twice. A call whose session the kernel could not store journals `lifecycle
session-not-kept`, keeps the previously stored session, and keeps its own outcome. A resumed
call is billed what it added to the session: the CLI's reported session totals minus the
totals already billed, which the kernel stores with the session, per model, token class and
cost, floored at zero. A call that ends without reporting totals is billed nothing and leaves
the stored totals unchanged, so the next resumed call bills what it spent. Without stored
totals a resumed call is billed its own requests and journals `lifecycle
session-baseline-missing`. The CLI restores the totals from the transcript, which the child
can rewrite; a resumed call whose reported totals are below the stored ones is billed its
own requests and journals `lifecycle session-totals-backwards`. When the child runs as another user (`run_as`, issue #182), the
session's files are kept in a directory that login owns and are copied in and out as that
login, without following a link; the stored totals stay the kernel's. A session kept in one
mode, or by one login, is not resumed in the other or by another: that call starts a fresh
session with `session-lost`. Sessions are not part
of the binding stamp, and a checkpoint skip on resume does not invoke the harness or touch
the session. `conduit session drop` removes a key's session. Storage and readers are in
[`docs/harness-containment.md`](docs/harness-containment.md).

### The atomic claim (rev-1 C6)
deps + WIP + worker-slot must become true at a **single linearization point**. They live
in different substrates (deps/WIP in SQLite; worker slot is physical), so the claim is a
single SQLite transaction that *also* reserves the pool slot:

```sql
-- one transaction; either all of it commits or none
INSERT INTO active_workers(card, station, slot, lease_until)
SELECT :card, :station, :slot, :lease
WHERE (SELECT count(*) FROM active_workers WHERE station=:station) < :wip
  AND NOT EXISTS (SELECT 1 FROM active_workers WHERE slot=:slot)
  AND deps_satisfied(:card);
-- then, in the same txn: UPDATE cards SET status='claimed' WHERE id=:card AND status='ready';
```

No claim is split across two substrates; a partial claim cannot happen. WIP occupancy is
measured from `active_workers WHERE station=:station` — the slot registry — not from
`cards.status`, which would miss `claimed` and `done_pending_ack` rows that also hold
slots. *(A(i)-Team used a single-substrate atomic hardlink for this; Conduit's DB+pool
split is harder and needs this in-transaction reservation.)*

### The tool-call loop
- **Sanitization sandwich (out).** Strict delimiters frame untrusted content — but this
  is **defense-in-depth, not the primary control** (rev-1 H6). Stable, cacheable context
  goes *first* (system + shared rubrics/brand), volatile per-card content *last*, so
  prefix caching actually fires (§12).
- **Coercive parsing (in) — poka-yoke.** Parse worker output *tolerantly*
  (schema-aligned recovery from fenced/garbled/prose-wrapped responses). A parse miss is
  a *paid re-bill* and happens on frontier models too. **Bounded:** parse retries count
  against `per_card.max_execution_attempts` (rev-1 H5); on exhaustion → scrap with
  `model-incompatible`, or, for a gate critic, a named `critic-*` reason (§6
  guard 2). Parse-miss rate is a first-class journal metric (§11).
- **Harness adapters.** The tool loop and its function-calling protocol belong to the agent
  CLI. A harness adapter (`src/worker/harness-adapter*.ts`) drives one CLI, maps its tool
  calls onto the gate's vocabulary, and reads its usage. A model is used through whichever
  CLI supports it; `opencode` takes any `provider/model`.
- **The Law (permissioning).** Before any tool runs, the per-call gate (on an adapter with
  `canGatePerCall`) checks:
  - **Path ownership** — writes, deletes included, ⊆ the card's `owned_paths`, with
    **symlink + relative-path resolution** (resolve to canonical absolute, reject escapes)
    (rev-1 H6).
  - **Bash positive allowlist** — only listed executables; **no shell metacharacters**
    (no pipes/redirects/`;`/backticks/`$()`). Denylists are
    insufficient against a cheap model + untrusted substrate. A deterministic station's
    command and arguments may contain only letters, digits and `_ . / : = @ , + -`. The
    loader refuses anything else before any station runs (§4), and the spawn check refuses
    it again, by the same function, naming the station and the argument. The harness tier's per-call
    gate, which runs commands in a real shell, applies this rule through a fail-closed shell
    lexer: it accepts literal single quotes, double quotes with no `$`, backtick, `\` or `!`,
    and `|` between programs that are each on the allowlist, and refuses every other
    construct, including `;`, `&&`, `||`, `&`, redirects, here-docs, `$`, backticks, globs,
    braces, `~`, control characters, and an assignment or quoted word in program position
    (`docs/harness-containment.md`). The approved string is the string that runs, with
    nothing expanded.
  - **Network egress denial is pending (#173).** The Law requires default
    denial for content-processing workers to prevent data exfiltration.
    The engine does not enforce it yet. The harness gate denies `WebFetch`
    and `WebSearch`, but an allowlisted Bash program and the CLI
    process itself can reach the network, and the container's network policy is the only
    boundary today (`docs/harness-containment.md`, "Network posture"). A plain
    `unshare --net` cannot be used because the CLI calls its model provider itself; the
    planned control is a per-invocation network namespace whose only route out is a proxy
    that allows the adapter's provider hosts
    ([#173](https://github.com/theaiteam-dev/conduit/issues/173)).
- **Injection threat model (explicit, rev-1 H6).** Ingested substrate (scraped ideas,
  video transcripts, PRDs) is **adversarial input**. Delimiter framing can be defeated;
  the real controls are the Law above. Assume the worker will attempt whatever the
  substrate tells it to.
- **Stream-piping (genba).** Worker output streams to the War Room + journal live.

---

## 8. Flow Control, Scale & the Two Andons

- **WIP is per station, never a global sum.** Dispatchable iff deps satisfied **AND**
  target station under WIP **AND** a worker slot free — ANDed at the atomic claim (§7).
  *(A(i)-Team: WIP is per-stage; never summed across stages.)*
- **Pull, not push.** Never dispatch into a full station; an idle worker pulls the next
  eligible card; the WIP cap is enforced atomically at claim (a soft counter races).
- **Single-piece vs multi-piece.** Autocut = one piece + intra-station concurrency;
  A(i)-Team / Studio-at-scale = many pieces + per-station WIP. Same kernel.
- **Fan-out / fan-in.** A parent explodes into N children (waves, §9); a deterministic
  assembler ($0) fans them back in per the fan-in policy (§6) and formats the flow's
  native artifact (§4A).
- **Heijunka (load leveling).** A global **token bucket** paces LLM requests across all
  lanes. *Watch (rev-1 F2):* under throttle, idle workers holding slots while waiting on
  the bucket can drop effective WIP below configured caps — dispatch should be
  bucket-aware.

### Two distinct andons
1. **Consumption andon** — wall-clock + tokens at run/wave/card scope, and reported cost at
   run scope. Trips on a *busy* runaway.

**Budget tokens (issue #125, ADR-0014).** `max_tokens` at run and wave scope compares
against a weighted total, not raw tokens: uncached input and output count at 1, and cache
reads and cache creation at weights for the adapter that billed the call. Each adapter
declares its defaults in one table: `claude-headless` and `agent-sdk` 0.1 and 2 (Anthropic
cache reads and 1-hour cache writes), `codex-exec` and `codex-app-server` 0.5 and 1 (OpenAI's
least favourable cached-input discount), `opencode` and the transform adapter 1 and 1 (the
provider is not known), and 1 and 1 for any adapter not in the table. A flow's
`budgets.token_weights.cache_read` (range 0 to 1) or `.cache_creation` (range 0 to 2), when
set, overrides that class for every adapter; the loader rejects anything else with
`INVALID_TOKEN_WEIGHTS`. Transform calls, every harness fold (the gate critic with its own
adapter's weights), the subflow roll-up (one share per adapter of the child's spend) and the
journal-derived remaining budget of a run that takes passes all resolve weights this way.
Tokens the data does not account for count at 1 (not at the highest class weight; reported
classes keep their weights): a call with no cache breakdown counts its whole total
at 1, a span with no known adapter counts each class the flow does not set at 1, and a
breakdown that does not account for the whole reported total counts the difference at 1,
which the journal records as uncached input so a journal-derived budget counts it too. The
journal keeps raw figures; `conduit run status` prints the budget figure beside the raw one
when they differ.

**Cost cap (issue #236).** `budgets.run.max_cost_usd` stops a run whose calls have reported
that many dollars. It is checked wherever the token budget is, after each call, so the call in
flight finishes and the run can end slightly over. The cap counts what the token budget counts:
transform calls and critics, harness makers and critics, failed and rate-limited attempts that
reported their usage, and subflow children. A child runs under what is left of its parent's
cap or its own, whichever is lower. The andon line states the spend and the limit, and the stop
cause is `budget_exceeded` with `budget: "cost"`.

- The figure is the one the provider's tool or gateway reports. On a subscription it is an
  estimate at list prices, not a bill. A paid call made inside a deterministic station's
  command is not seen at all.
- The loader refuses the cap (`COST_CAP_WITHOUT_COST`) when a maker or `check.critic` uses an
  adapter that never reports a cost (`codex-exec`, `codex-app-server`), unless the model the
  call would use is in `CONDUIT_FREE_MODELS` (§11). A subflow child under a cap is checked the
  same way, by the parent's load and again by its own when it starts.
- A call that reports no cost does not stop the run. The driver warns once that the cap may be
  missing some spend, and `run status` counts such calls. Set `max_tokens` as well, because it
  bounds those calls too.
- There is no cost cap at wave or card scope, across runs, or before a call.

**Allowances across resumes (issue #226).** A run gets one allowance of `max_tokens` and
`max_cost_usd` when it is launched, and one of `wall_clock_minutes` for each pass. A resume that no person
asked for shares them: the listener's resume after an interruption, after a rate-limit park, or
after a human reply gets only what is left. A subflow child follows the resume of its parent. This holds for every run,
so neither a completed station nor a new process adds budget. When nothing is left of one of them,
the resume is refused with a `budget_exceeded` cause, and the listener stops recovery and
alerts once (§4A).

- *Tokens* already spent are read from the journal, weighted as above. The total is a lower
  bound: a harness call that was killed leaves no journal row, so its tokens are not in it
  (issue #201).
- *Cost* follows the token rules, with the reported dollars in the journal. A call with no
  reported cost adds nothing.
- *Wall clock* already used is the time drivers have run the engine, kept in
  `runs.driven_seconds`. The driver saves it every 5 seconds, at exit and on SIGTERM. Waiting in
  the process for a rate limit or a host lock counts. Time with no driver never does: after a crash, while
  parked, or while a card waits for a person after the driver has exited.
- A manual `conduit resume` starts a new allowance. For a run with one pass that is tokens, cost
  and wall clock. For a run with several passes it is wall clock only, because its passes share one
  token budget and one cost cap. Later automatic resumes deduct from the new allowance.
- A new pass gets a new wall clock and no new tokens or cost.

2. **Liveness watchdog** (rev-1 C5) — "no card has changed lane in `no_progress_minutes`
   AND no worker is active" → **immediate** deadlock alert *with the blocking reason*.
   Catches a *stalled* flow (dep scrapped, `hold` with no human, no idle worker) that
   consumes nothing and would otherwise hang until wall-clock. Scheduled waiting is not a stall:
   a card behind a future `release_at`, or one waiting for a host lock (§4).

**Andon drain semantics (rev-1 M4):** on trip, **new claims are blocked but in-flight
workers complete-and-checkpoint** (so the budget is a soft ceiling — the alert reports
the overshoot). Hard-kill is reserved for hung workers past their heartbeat lease.

---

## 9. Dynamic DAG & Waving

Conduit unfurls the plan at runtime rather than following a static script.

- **Wave 1 (Definition).** The parent card is processed by the **Architect** (planner
  LLM) and a **Reviewer** (critic). *The Architect is an LLM for the decomposition
  judgment only — never in the steady-state dispatch loop.* The Wave-1 Architect↔Reviewer
  loop is itself **rework-capped** (rev-1 L5) → escalates to `hold` on exhaustion.
- **Dynamic expansion + validation.** On approval, the Architect explodes the plan into
  child cards; the Kernel runs **dependency analysis adopted from A(i)-Team's
  `deps-check`**: a DFS **cycle detection** over `depends_on` (illegal data-dependency
  cycles are rejected) and categorization into `ready` (deps in a terminal lane) vs
  `waiting`. **Waves are emergent** — a card unblocks when its deps reach a terminal lane.
- **Disjoint ownership invariant (rev-1 H4).** Before committing children, the Kernel
  **validates that owned-path sets across concurrently-eligible cards are disjoint** —
  or forces a `depends_on` serialization edge for a shared path. Paths are compared in
  canonical form (the confinement step below resolves them first), so two spellings of
  one path (`./a` and `a`, a relative and an absolute form, two symlinks to the same
  directory) are the same path, and a directory overlaps every path inside it (`a` and
  `a/b` are not disjoint). The Architect (an LLM)
  proposes; the Kernel (deterministic) enforces. This closes the "two cards both own
  `config.ts`" race that path-ownership alone misses. The overlap integrity rule for
  harness calls (§7) depends on this invariant: it attributes a touched path to the one
  in-flight card that owns it.
- **Owned paths confined to the project root.** A child's `owned_paths` are model output.
  The Kernel resolves every entry against the run's project root, never against its own
  working directory, canonicalizes it with symlinks resolved in its longest existing
  prefix (the resolver the integrity check uses, §7), and rejects the whole proposal with
  `owned_path_out_of_bounds` when an entry lands outside the canonical root: an absolute
  path elsewhere, a `..` escape, or a symlink pointing out. It runs before the
  disjointness check, which compares the same canonical paths. The rejection writes no
  `seed.json` and seeds no child, and holds the parent with the child and the path in its
  reason. This one check covers every later use of the path: the `seed.json` write, the
  card-scoped input reads, `skip_when` `source: seed`, and the child's own writes.
- **One seed per directory.** The Kernel writes every child's `seed.json` into its
  `owned_paths[0]` before any child runs, so two seeded children whose first owned path
  resolves to the same directory (compared by the realpath the write uses, so `./a` and
  `a` are one directory) would leave only the second seed. Such a proposal is rejected
  with `seed_path_conflict` whether or not `depends_on` orders the two children: the
  disjointness check above serializes overlapping children, and serialization does not
  delay the seed writes. The parent is held with both child ids and the path in its
  reason. Nested directories (`a` and `a/b`) hold separate `seed.json` files and do not
  conflict here.
- **Two axes of motion, deliberately different:**
  - **Forward-only across waves.** An implementation failure → **hard pause for a human**
    (`hold`), never an automatic "nuclear reversal" to Wave 1 (state rot).
  - **Cyclic within a card's station progression.** The `work → check → rework` back-edge
    *is* a cycle, first-class and bounded by the four guards (§6).

---

## 10. The Controller — the deterministic tick (adopted from A(i)-Team)

The Kernel's scheduler is a **pure planner** that, each tick, reads board + deps + pool +
checkpoint + liveness state and emits a bounded **action plan** — then executes it. It is
the proven A(i)-Team controller, generalized.

- **Action kinds:** `dispatch`, `move`, `release`, `reclaim`, `setup-lane`/`spawn`,
  `fan-in`, `block`/`scrap`, `final-assemble`, plus a `needsJudgment` escalation channel.
- **Idempotent action IDs (generation-keyed).** Each action ID encodes the card's rework
  generation: `flow:card:dispatch:g<attempt>:worker:seq`. Dedup is keyed on the
  generation, so a *re-dispatch after a legitimate rework bounce* (new generation) is
  allowed, while a *duplicate of the same generation* is suppressed. *(A(i)-Team: this
  exact scheme — generation-keyed IDs — fixed a bug where prefix-dedup blocked legitimate
  rework re-dispatch.)*
- **Reclaim / compensation.** A dispatch whose effect never materialized (worker slot
  busy past the reclaim threshold with the card unstarted) is released and its action
  dropped so the next tick re-dispatches — a built-in saga/timeout compensation.
- **Fail-closed.** On any unreadable state the planner emits zero actions + a
  `needsJudgment` payload rather than guessing (Principle 9).
- **Adaptive cadence.** The tick returns its own next-wake interval — short when work is
  flowing, long when idle — so the loop is cheap at rest.

---

## 10A. Process Model — a resident per-run daemon

The kernel is a **long-lived process for the duration of a run** — not a tick re-entered
from outside. (A(i)-Team had to re-enter via `ScheduleWakeup` because it lived inside a
REPL it couldn't keep resident; Conduit owns its runtime.) Three reasons it can and should
be resident:

- **The deterministic loop is ~free to keep alive.** The runaway risk A(i)-Team feared was
  an *LLM* re-reading context every tick; Conduit's loop is Bun code — it can't run away in
  token cost and costs nothing to keep resident.
- **IPC requires a live parent.** Workers are `Bun.spawn` subprocesses that report back via
  `process.send`; if the kernel exited between ticks their `MARK_DONE` would be orphaned.
- **It enables event-driven scheduling.** The kernel reacts to worker IPC (a station
  finished → re-plan) and to lease/timer events, with a slow periodic safety tick as
  backstop — lower latency and less idle churn than polling.

**A run uses one version of `flow.yaml`.** The kernel reads and validates it when the run
starts, and nothing the run dispatches reads it again
([#240](https://github.com/theaiteam-dev/conduit/issues/240)). A pooled worker never opens
the file. `START_WORK` carries the station's command, arguments, timeout, the run's
command allowlist and the run's settings (§4) as `CONDUIT_SETTING_*` variables, all from the flow the kernel validated, and the worker applies the
allowlist again before it spawns. For a station with a host lock (§4) it says that the worker
inherited the locked file. Editing, breaking or removing `flow.yaml` during a run
therefore changes nothing that run executes. This covers `flow.yaml` only: scripts, prompt
files and a subflow's own `flow.yaml` are read when a station that uses them starts.

The kernel validates every `START_WORK` before it claims the card. A malformed one holds the
card with the invalid field named, spends no execution attempt and is never a scrap. A
`START_WORK` message may be up to 8 MiB, more than the longest argument list Linux accepts,
and a larger one holds the card in the same way. A worker's own messages stay limited to
64 KiB. A worker that receives a message it cannot validate runs nothing and reports no
outcome, so the card returns to `ready` when its lease expires.

`conduit resume` starts a new kernel process, so it reads `flow.yaml` again and uses that
version, for its workers too. It refuses a file that does not validate, or whose
`flow_version` differs from the run's pin without `--rebind` (§5), before it changes any
card. An edit that keeps `flow_version` is not detected and takes effect on resume, except
that the run keeps its saved setting values (§4).

**But the database is the authority, not process memory.** The §10 tick stays *stateless* —
each cycle recomputes the plan from SQLite (idempotent action IDs and all). The daemon is a
*convenience over the DB*, not the source of truth. If the host dies mid-run,
`conduit resume` reconciles from SQLite (heartbeat leases → `interrupted` → re-hydrate;
checkpoints → no re-billing; outbox → no double side-effects) and continues. Crash recovery
is identical to A(i)-Team's; only *where the loop runs* differs.

**Lifecycle.** `conduit run <flow.yaml>` spawns the kernel; it drives the flow to a terminal
state and exits. `conduit resume` re-attaches to an interrupted run. An **always-on
multi-flow service** (`conduitd` accepting a queue of runs across a fleet) is deferred — it
hits the multi-host boundary (§17 F1) and the SQLite single-writer ceiling (§11). The thin
**trigger-listener** (§4A) launches `conduit run` and recovers interrupted or parked
runs with `conduit resume`.

---

## 11. Persistence — The Journal of Truth (`conduit.sqlite`)

Split into a **transactional state store** and a **hot append-only journal** to avoid
write-lock contention at batch scale (rev-1 M1).

**State DB (transactional, low-volume):**

| Table | Purpose |
|---|---|
| `cards` | `id, parent_id, lane, status, attempt, wave, owned_paths`, and the current stop cause (§3) |
| `station_outputs` | checkpointed typed output per `(card, station, attempt)` + **binding stamp** (§5) |
| `outbox` | effectful-side-effect intent log + idempotency keys, per run (§5). An empty run id marks a record from before schema 21 whose run is not known |
| `outbox_unresolved` | the keys that a run may not act on, because the upgrade to schema 21 could not tell whose record it was (§5) |
| `active_workers` | claimed slots, pooled worker identity (`pid`, `pid_start_time`) and **heartbeat lease** (`lease_until`) (§9, rev-1 H8) |
| `runs` | per-run lease including clock and cgroup identity (`holder_clock`, `holder_cgroup`), workspace, flow version, status, outcome, halt cause, stop cause (§3), last sign of life of a driver (`last_active_at`) and automatic recovery state (`resume_attempts`, `resume_claim`, `resume_stopped`) |
| `run_settings` | the setting values each pass started with, and their sources (§4) |
| `run_cleanups` | runs whose files the `retention` rules removed: when, with which `keep` patterns, whether it finished, and the run whose folder it was (§4) |
| `retention_passes` | per flow: when the listener last started its daily pass, and the process that is pruning now (§4) |
| `pending_hitl_resumes` | selections awaiting lease acquisition by the next driver |
| `resume_notices` | pending operator notifications for stopped recoveries |
| `subflow_holds` | child run and attempt that a held parent must recheck |
| `ingress_events` | ingress dedup log and launch ledger, keyed on `event_id` — prevents a listener restart from re-triggering billed runs (§4A). Each row also carries `spawn_state` (`accepted`, `spawned`, `failed`; for keyed runs, `coalesced` into a pending pass or `refused`), `spawn_attempts`, and the attribution the re-drive relaunches from (`flow_id`, `flow_path`, `run_id`, `substrate_json`). Only `accepted` and `failed` rows below the launch cap can retry a launch. For seeded runs with a dead recorded holder, `spawned` and `failed` events use the separate resume limit (§4A, Interrupted runs). |
| `ingress_keyed_runs` | per-run state for a `run_key` ingress binding: the subject key, `max_passes`, the pending event, and the alert-once flag, so a pending pass survives a listener restart (§4A) |
| `ingress_schedules` | per scheduled flow: its `cron` and `timezone`, the last set time handled, the last poll with its outcome and item count, and whether the poll is failing (§4A) |
| `run_pass_events` | which pass of a run consumed each ingress event, written by the kernel with the pass's entry card, so no event is launched twice and a pass lists every event it covers (§4A) |

**Journal DB (append-only, high-volume, separate file/WAL):**

| Table | Purpose |
|---|---|
| `journal` | OTel spans, worker "thoughts," tool i/o, **per-station token/cost attribution**, and **config provenance**: a stamped station execution's spans record its binding stamp (§5), effective `prompt_template_version`, and harness agent with its definition-file SHA-256 |
| `work_summaries` | one-to-many chain-of-custody summaries per card |
| `mutations` | proposed improvements — *human-gated* (§13) |
| `post_mortems` | run summaries + success metrics |

- **Liveness by lease, not PID (rev-1 H8).** A worker is alive iff its heartbeat lease is
  unexpired — PIDs are reused and meaningless across restarts/hosts. Reconcile uses the
  lease.
- **Cost attribution is first-class**, aligned to **OpenTelemetry GenAI** conventions so
  it ports to standard backends. The journal can emit the per-station cost table for any
  run on demand. **Never parse provider transcripts for telemetry** — the journal is the
  source of truth.
- **A missing cost is unknown, never $0** (issue #235). A call's cost is the figure its
  provider reported, and an explicit 0 is a figure. When the provider reports none, or one
  that is not a finite number of 0 or more, the journal stores NULL and the call's tokens
  count as usual. Every total states how many calls it leaves out: `$1.24 + 3 calls with no
  reported cost`, or `unknown` when no call has a figure. A subflow span records its child's
  count, grandchildren included, as `calls_without_cost`. The operator may name the models
  that cost nothing in `CONDUIT_FREE_MODELS`; a call to one with no reported figure costs 0.
  Conduit has no price table and never derives a cost from tokens.
- **Retention (rev-1 M2):** journal rows compact to summaries after N runs; large tool
  i/o goes to content-addressed blobs with the journal holding refs. The journal has a
  size budget.
- **Backup** (issue #232). `conduit backup` copies the state DB, then the journal, each as
  one moment, with SQLite's `VACUUM INTO`, and then every keyed session (§7) that the state
  copy names, under that session's lease. State first: the kernel journals before it moves a
  card, so the journal copy has the rows behind every card in the state copy. It never migrates a
  database, holds no write lock while it copies and takes no run slot. A session that is in
  use or cannot be read is left out and named, and the backup is then not reported as
  complete. The backup has a manifest with the size and SHA-256 of every file, and it
  replaces the previous one only when all of it is written and checked. Run folders are not
  in it. A restored state DB does not know the effects (§5) that ran after the backup, so
  the operator must look for them before the listener resumes runs:
  [`docs/backup.md`](docs/backup.md).
- **Secret handling (rev-1 L2):** prefer *not logging* secrets (allowlist what reaches the
  journal; never put raw env into worker context) over regex masking, which has guaranteed
  false negatives. Masking is defense-in-depth.

---

## 12. Cost Model & Economics (honest accounting)

The cost structure dictates the levers:

- **Text stations are input-dominated.** Critics emit tiny verdicts; they're expensive
  because they *read* rubrics/brand/prior-work. → Levers: context diet (the manifest),
  **prefix caching** (stable context first — this *constrains* the §7 sandwich layout),
  and per-station model choice (input-rate-driven).
- **Expensive-artifact stations are output-dominated** (image/video gen) — the
  incompressible floor. → Lever: produce *fewer* (plan-first QC), not cheaper input.
- **Checkpointing recovers cost** (§5): a failure at station N never re-pays 1…N-1.

**Honest figures (rev-1 M6).** The headline ~$0.21 is a **clean-path single run** (no
rework, no parse misses). The design's *normal* path includes rework, so:

```
E[cost] = clean_path + E[rework_cycles] × (maker + critic) + E[parse_misses] × maker_input
```

Compare like-for-like (frontier-clean vs conduit-clean, or both-with-rework) — the
order-of-magnitude claim must not pit a frontier *debugging session* against a conduit
*clean run*.

**Caching assumptions are explicit and testable (rev-1 M5).** Prefix caching only helps
if: the provider/model supports it, the shared context is a stable *prefix*, and the cache
**TTL outlives batch drain time** (provider caches are often ~5 min; a 200-child batch
under WIP + write contention can drain slower → late children miss the cache). Treat
batch-with-cache as a separate model from the single-run figure; pin the stable-prefix
ordering as mandatory.

---

## 13. Continuous Improvement (Kaizen)

**One pipe, an open signal bus:** `observe → propose mutation → Acceptance Bar → human-gate →
apply` (the `mutations` table + the Analyst). Kaizen is **not a fixed set of loops** — any signal
that joins to provenance and proposes a bounded change is a trigger. Signals move along **two
orthogonal axes**:

- **Taste calibration** — the **calibration cascade**: the internal critic, the human, and the
  market sit on a latency/fidelity gradient, and **each cheaper, faster signal is a learned proxy
  for the next, truer one** (tune the critic to predict the human's picks; calibrate the human's
  taste against the market). Adjusts `taste` gates; **bidirectional** (can loosen or retire a taste
  gate). Principle 3 read as a *learning* hierarchy.
- **Defect closure** — **escaped-defect** signals (code review, CI, incidents — human *or* agent)
  that reveal a defect class the in-flow check missed. Adjusts the **check** (rubric or a new Hook);
  **monotonic-tightening only**.

Every mutation, whatever its trigger or axis, clears **one Acceptance Bar** before it is applied:
**sufficient (and, for noisy signals, verified) signal → class-correct → backtested improvement over
the incumbent on held-out data → human gate → canary with a regression threshold.** Acceptance is a
declared threshold, not a judgement call. The full sketch — both axes, the bar, joins, ingest
shapes, open questions — is in [`docs/feedback-loops.md`](docs/feedback-loops.md) and
[`prd/drafts/kaizen-pipe.md`](prd/drafts/kaizen-pipe.md).

- **Now — skill crystallization (frequency-triggered).** The Analyst watches the journal
  for repeated work and proposes promoting it to **standard work** (a named skill,
  ideally deterministic/templated). The automated "$3 → $0.21" move. Needs only the
  journal. *Candidate filter = cost × repetition, gated by a **substitutability** signal
  (rev-1 M8): only propose where output **variance** across repetitions is low and the
  Skill-Lab check-pass-rate stays high — frequency ≠ value.*
- **Next — HITL preference (selection-triggered).** Accumulated human decisions — every
  `hold` selection, `rank` pick, and reject + managerial note — are *already journaled* and
  keyed to the card (§4A), so this loop needs **no new ingestion infra** and is available from
  day one of any HITL flow. It tunes the critic's rubric toward human selections (sharpening
  the cheap pre-filter so the human is bothered less) and can **retire its own gate**: when the
  human stops overriding the critic, drop the `hold` to auto-proceed. Cheaper than market —
  **build it before market.**
- **Next — defect closure (escaped-defect-triggered).** The correctness axis. A recurring defect
  class caught *after* the in-flow check — a branch-vs-main code review, a CI failure, an incident —
  proposes **tightening that check** (sharper rubric clause or a new deterministic Hook). Findings
  join to the card via the **integrity-gate write-set** (`file → card`, durable, git-independent),
  conveniently aided by a `Card:`-trailer micro-commit while a branch is unsquashed. Journal/VCS-only
  → no attribution infra → **build before market.** Gate on recurrence + verification (an LLM
  reviewer hallucinates; CI flakes); a single finding is ordinary `check → rework` (§6), not a
  mutation.
- **Later — market feedback (outcome-triggered).** Real signal (clicks, signups,
  watch-time) drives "more like the winners"; the internal critic degrades to a cheap
  pre-filter. Needs attribution infra → **defer it**; you can't tune a loop before the flow
  reliably produces cheap assets. Ingest the cheap, **deterministic** way first — a CSV/Excel
  export channel (schema-validated, no agentic surface) before any API poll or agentic
  discovery.

**Two joins are the spine.** Learning connects an outcome to the decisions that caused it:
**attribution** (`outcome ↔ asset` — the only non-backfillable piece, rev-1 F3) and
**provenance** (`asset ↔ prompt/rubric/model/skill` — already in the journal). They rendezvous
on a stable asset ID. Provenance joins on the journal row rather than the checkpoint, which is
per-run and deleted on invalidation: each span a stamped station execution writes carries its
own binding stamp, effective `prompt_template_version`, and agent name and definition-file
SHA-256.

**Preserve attribution at export.** Have the assembly worker include a stable
asset ID in the exported CSV or tracking parameters. Verify that the ID
survives every downstream hop because attribution cannot be backfilled
(rev-1 F3). Automatic tagging is planned.

**Tune taste; tighten checks; never loosen risk.** Taste calibration adjusts market-replaceable
`taste` gates; defect closure *tightens* a check of any class — tightening a risk check because a
defect escaped is the goal, not a violation. What is forbidden is the *loosening* direction on risk:
no mutation may **loosen or retire** a `risk` gate (brand/safety/legal), which stays at least as hard
as it is regardless of signal (§6). Precisely: **loosen/retire ⊆ taste; tighten ⊆ any class.** And
**mutations are never auto-applied (rev-1 M7)**: every mutation clears the Acceptance Bar above and a
human gate (don't let a narrow Hook-test alone promote — reconcile with Principle 9), and is graded
on **held-out** data, never the signal that produced it. Skills/tunes are **versioned**, rolled out
with a canary, and watched post-promotion for check-pass/rework-rate regression, with a rollback
path.

---

## 14. The Work Bench

- **Skill Lab.** Run a single station/skill against mock data in isolation — to observe
  output changes, A/B a station's model, and measure a candidate model's **parse-miss
  rate** before it's allowed on a flow (§7). `transform`/`deterministic` stations are
  Unix filters — fixture-test them directly (`echo input.json | station`); `harness`
  stations need the full harness and are tested against recorded tool-loops.
- **Hook Tests (mandatory).** Every enforcement Hook ships with unit tests. The Law must
  be *deterministic and tested*. *(A(i)-Team: an untested/disabled Law is how a flow
  learns to `rm -rf` the wrong directory.)*
- **Config contract test (adopted from A(i)-Team).** A fixture test validates `flow.yaml`
  and the kernel's understanding of it agree — and (if any rule is mirrored across
  languages) fails on divergence, exactly as A(i)-Team's Go/TS stage-matrix fixture does.

---

## 15. Execution Lifecycle

1. **Boot.** Verify `project_root`, provision tools, run the Bench, pin `flow_version`,
   **state-reconcile** (lease-based, §11): cards `working` without a live lease →
   `interrupted` → re-hydrate (checking the outbox for effectful stations, §5).
2. **Wave 1 (Definition).** Parent → Architect + Reviewer (rework-capped).
3. **Expansion.** Architect explodes into child cards; Kernel validates **acyclic deps +
   disjoint owned paths** before committing (§9).
4. **Execution.** The deterministic tick (§10) dispatches via atomic claim; per-station
   WIP, budgets, the Law, and heartbeat leases are enforced.
5. **Quality.** QC stations gate/rank; rework loops run, bounded by the four guards.
6. **Assembly.** Deterministic fan-in (per policy) emits the native artifact via its
   adapter; assets are tagged; effectful publishes go through the outbox.
7. **Audit & Retro.** The Analyst distills the journal into a post-mortem and proposes
   (human-gated) mutations.

---

## 16. Implementation Priority

Ordered so the kernel that proves the flow-shop comes first and the highest-risk surfaces
are de-risked early.

The station taxonomy (§4) let the **highest-risk surface (the tool-using stations and the
Law) be deferred** — a `transform`+`deterministic` flow (Studio) shipped without it.

1. **State DB + the state machine (§3).** The `(lane, status)` model, transition matrix
   loader + validator, and the deterministic tick skeleton (§10). Nothing else is correct
   without this.
2. **The atomic claim + heartbeat lease (§7, §11).** The single-linearization-point claim
   and lease-based reconcile.
3. **IPC bridge + the `transform` worker runtime (§4, §7).** A single model call +
   coercive-parse + one model adapter + output-schema validation. No tools, no Bash, no
   path-ownership — this is the cheap, safe majority of stations.
4. **Checkpoint with binding stamp + the outbox (§5).** Cost recovery *and* effectful
   safety together — the difference between recovery and corruption.
5. **The rework engine + four guards + fan-in policy + liveness watchdog (§6, §8).**
6. **Output adapters + asset tagging + the egress channel (§4, §4A, §13).** Format the
   artifact (Meta CSV) *and* the Slack egress channel — status thread, HITL selection,
   alerts, delivery. A customer's flow needs the human loop, so egress is in the MVP.
7. **The Bench + Hook tests + config contract test (§14).** Make the Law testable before
   relying on it.

   > **◆ MVP flow.** Steps 1–7 run any `transform`+`deterministic` flow end-to-end —
   > **Studio ships here**: CLI/manual trigger, Slack for status/HITL/delivery, none of
   > the tool-using surface built.

8. **The ingress trigger-listener (§4A).** A thin webhook/Slack-events receiver that
   shells out to `conduit run` — turns hands-off triggering on without making the kernel
   always-on. Small; deferred past the egress-first MVP.
9. **Tool-using stations + the Law (§7).** Delivered as `kind: harness`: external agent
   CLIs under the per-call gate (the Bash positive allowlist, path ownership, the web-tool
   denial) and the containment profile. The in-kernel agentic Tool-Bridge first planned
   for this step is retired (§4). Remaining Law work: network egress denial (#173) and
   Landlock confinement of serial calls (#174).
10. **The Analyst (kaizen pipe), skill-detection trigger only (§13).** Market-feedback
    deferred.

---

## 17. Future-watch (tracked, not yet designed)

- **F1 — Multi-host scale-out.** SQLite, sockets, the token bucket, snapshots, and leases
  assume **one host**. Documented as the boundary; horizontal scale needs a different
  store (Postgres/Redis) and a distributed claim.
- **F2 — Bucket vs WIP interaction (§8).** Global throttle + local pull can collapse
  throughput; may need bucket-aware dispatch.
- **F3 — Market-loop attribution (§13).** Asset tagging is non-backfillable; verify the
  ID survives every hop before relying on it.
- **F4 — OTel GenAI conventions** are still evolving; pin the version, expect churn.

---

## Appendix A — The Three Flows, mapped

| Aspect | A(i)-Team | Studio (ad factory) | Autocut |
|---|---|---|---|
| Substrate → product | PRD → tested code | idea → assets + CSV | raw video → YouTube |
| Station kinds (§4) | harness + transform + deterministic | **transform + deterministic** (no harness) | transform + deterministic (no harness) |
| Needs the §7 tool-using surface? | yes | **no** | no |
| Flow | multi-piece WIP | batch fan-out/fan-in | single-piece + intra-station concurrency |
| Check depth (Principle 3) | heavy (4 gates) — expensive outer loop | light — cheap market signal | medium |
| `check.kind` | gate | rank → market | gate |
| `cap_policy` | scrap | proceed / market-graded | proceed_with_findings |
| Plan-first QC | code *is* its own proxy | critique prompt before image gen | critique edit plan before render |
| Effectful stations | git commit | publish CSV / ads | render + upload |
| Cost floor | input context | image generation | render |

The engine is identical across all three. The columns are entries in `flow.yaml`.

## Appendix B — Patterns modeled on the A(i)-Team reference implementation

| Conduit mechanism (§) | A(i)-Team pattern | Why it's proven |
|---|---|---|
| Lane graph + transition matrix (§3) | explicit stage enum + validated transition matrix, cross-language fixture-tested | runs every mission; fixture catches matrix drift between implementations |
| Earliest-flagged-station rework routing (§3) | handoff enforcement routing to the earliest implicated stage | routes test-coverage gaps to `testing` before `implementing`, not just "one step back" |
| Deterministic tick / action plan (§10) | pure planner that reads board state and emits a bounded action plan | replaced an LLM orchestrator that ran away 40h |
| Generation-keyed idempotent action IDs (§10) | action IDs encode the card's rework generation | fixed prefix-dedup that was blocking legitimate rework re-dispatch |
| Reclaim / timeout compensation (§10) | reclaim-stuck-slots pass on each tick | recovers dispatches whose effects never materialized |
| Rework cap → scrap, in the planner (§6) | planner-side cap enforcement, not just API-layer | bounds runaway in the durable layer where it can't be bypassed |
| Wall-clock backstop (§8) | controller-level wall-clock budget | the andon that would've stopped the 40h run |
| Per-station WIP, atomic claim (§7, §8) | atomic single-substrate claim for slot + WIP together | "WIP is per-stage, never global" |
| Dependency waves + DFS cycle detection (§9) | dep-check with DFS cycle detection and ready/waiting categorization | emergent waves; rejects illegal dep cycles before dispatch |
| `needsJudgment` fail-closed escalation (§10) | structured escalation payload instead of guessing on ambiguous state | "escalate ambiguity, never guess" |
| The Law = enforcement hooks + tests (§7, §14) | enforcement hooks with mandatory unit tests | a disabled hook once allowed an `rm -rf` — the Law is not optional |
| Work-item payload shape (§5) | `objective / acceptance / context / outputs / depends_on` item shape | the maker/critic contract that lets a critic map findings to criteria |
| OTel-aligned per-agent cost telemetry (§11) | per-agent token-usage aggregation in observer hooks | per-station cost attribution without parsing provider transcripts |

> The flow is config. The kernel is the product.
