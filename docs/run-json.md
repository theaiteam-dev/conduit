# Read a run as JSON

These commands print one JSON object that a program can rely on. Use them
instead of opening the state and journal databases: the table layout carries no
version promise and it changes between releases.

| Command | Object on stdout |
|---|---|
| `conduit run status --run <id> --json` | `conduit.run-status/v1` |
| `conduit run usage --run <id> --json` | `conduit.run-usage/v1` |
| `conduit run export --run <id> [--harness-events]` | `conduit.run-export/v1` (always JSON) |
| `conduit run <flow.yaml> ... --json` | `conduit.run-status/v1` when the run ends |
| `conduit resume <flow.yaml> --run <id> --json` | `conduit.run-status/v1` when the run ends |

`conduit run usage` without `--json` prints the same rows as a text table.

`status --json`, `usage` and `export` also find a run by its ingress key: pass
`--flow <flow id> --run-key <part>`, with `--run-key` once per part in the order
the binding's [`run_key`](./ingress-listener.md#one-run-per-subject-run_key)
lists them. Give either `--run` or the key, not both. The text form of
`run status` takes the same options.

## Did the run succeed?

A run succeeded only when `outcome` is `"complete"`. Do not use `state` for
this: a run whose only card was scrapped has `state: "terminal"` and
`outcome: "halted"`. Do not use the exit code of `conduit resume` either, since
it is 0 whenever the engine drove the run, including when the run halted.

```bash
conduit run status --run job-1 --json | jq -e '.outcome == "complete"'
```

## Rules

- **stdout holds one JSON object and a newline.** The preflight lines, the
  progress text and the output of worker processes go to stderr. A process that
  is killed, or whose reader went away, may print nothing or part of an object,
  so treat anything that does not parse as a crash.
- **An error is an object too**, `conduit.error/v1`, with a nonzero exit code.
  See [Errors](#errors).
- **`status --json`, `usage` and `export` never write.** They open both databases
  read-only, do not migrate them, and create nothing when a file is missing.
  They read no engine setting except the two database paths, so a malformed
  `CONDUIT_HARNESS_*` value does not stop them. They need the same schema
  version as the engine that wrote the state database and answer
  `schema_mismatch` otherwise. SQLite needs its `-shm` file next to a database
  in WAL mode, so the directory must be writable: reading from a `:ro` mount can
  fail with `engine_error`.
- **Exit codes are those of the text commands.** `status`, `usage` and `export`
  exit 0 when the run exists and 1 otherwise. For an unknown run, `status --json`
  prints a status object with `state: "not_found"` and exits 1, and the other two
  print a `run_not_found` error and exit 1. Read `schema` first, then `state` or
  `code`, and use the exit code only as a second check. `run` and `resume` exit as
  described in [Run the flow](./installation.md#step-5--run-the-flow-with-conduit-run).
- **An object that could not be written exits nonzero**, for example when stdout is
  a file on a full disk. The reason is on stderr.
- **`resume --json` needs `--run`**, because a bare resume can drive several runs.
- **Times are ISO-8601 UTC strings** in fields that end in `_at`.
- **Token fields mean the same thing everywhere.** `input_tokens_total` is
  uncached input plus cache reads plus cache creation, whether or not the
  provider reported a split.

### Versions

Adding a field keeps the version, so a reader must ignore fields it does not
know. The same goes for a new value of `code`, `blocked_by`, `span`, `kind` or
`reason_class`. Renaming or removing a field, or changing what it means, gets a
new version in `schema`. The `attributes` of an exported span are passed through
as stored and are outside this promise.

## `conduit.run-status/v1`

```json
{
  "schema": "conduit.run-status/v1",
  "run_id": "job-1",
  "flow_path": "/flow/flow.yaml",
  "state": "halted",
  "outcome": "halted",
  "created_at": "2026-12-25T02:52:11.000Z",
  "driven": false,
  "release_at": null,
  "cards": { "total": 3, "done": 1, "scrapped": 1, "held": 0, "unfinished": 1 },
  "stopped_cards": [
    {
      "card_id": "entry-job-1", "lane": "scrap", "status": "scrapped", "station": "execute", "attempt": 1,
      "reason": "deterministic station 'execute' failed (exit 1)"
    }
  ],
  "passes": {
    "last": 1, "can_append": false, "blocked_by": "unfinished",
    "detail": "the run stopped with 1 unfinished card(s); resume it with conduit resume"
  },
  "ingress": null
}
```

| Field | Type | Meaning |
|---|---|---|
| `run_id` | string | The run. For a lookup by key that no run matches, the id the listener would give it. |
| `flow_path` | string or null | The flow file the run was started with. Null when the run has no record. |
| `state` | string | See the next table. |
| `outcome` | string or null | `complete`, `halted` or `parked`, as recorded when the last invocation ended. Null while a live process drives the run, and when none has recorded one. |
| `created_at` | string or null | When the run was registered. |
| `driven` | boolean | Whether the process that holds the run's lease is alive. |
| `release_at` | string or null | When the provider's rate limit is expected to clear. Set only when `state` is `parked`. |
| `cards` | object | Card counts. `total` is the sum of the other four. |
| `cards.done` | number | Cards in the `done` lane. |
| `cards.scrapped` | number | Cards in the `scrap` lane. |
| `cards.held` | number | Cards waiting for a person. |
| `cards.unfinished` | number | Every other card. A card in a terminal lane of the flow's own counts here, since only `done` completes a run. |
| `stopped_cards` | array | Every scrapped or held card. |
| `stopped_cards[].card_id` | string | The card. |
| `stopped_cards[].lane` | string | Its lane now, `scrap` or `hold` for most. |
| `stopped_cards[].status` | string | Its execution status. |
| `stopped_cards[].station` | string | The station it was at when it stopped. |
| `stopped_cards[].attempt` | number | The execution attempt it was on. |
| `stopped_cards[].reason` | string or null | The recorded reason. This is text for people and its wording can change. |
| `passes` | object | Whether the run can take another [pass](./installation.md#step-5--run-the-flow-with-conduit-run). |
| `passes.last` | number | The number of the run's latest pass. 1 for a run that never took another, 0 for one with no pass. |
| `passes.can_append` | boolean | Whether the run is in a state that `conduit run --append-pass` accepts. The token budget is not part of this: compare `budget.used` with `budget.max` in the usage object. |
| `passes.blocked_by` | string or null | Why not: `not_found`, `running`, `parked`, `held`, `unfinished`, `launch_failed`, `recovery_stopped` (the listener gave up resuming it) or `default_run` (the run without a `--run-id`, which takes no passes). |
| `passes.detail` | string or null | The same in words. |
| `ingress` | object or null | Null when no ingress event names the run. |
| `ingress.flow_id` | string or null | The binding's flow. |
| `ingress.run_key` | array of strings, or null | The key parts, for a run created by `run_key`. |
| `ingress.max_passes` | number or null | The binding's pass limit. |
| `ingress.pending_event_id` | string or null | The latest event waiting to become the run's next pass. |
| `ingress.events` | object | Counts of the run's events: `accepted` (waiting to launch), `failed` and `spawned` (launched). |

| `state` | Meaning |
|---|---|
| `not_found` | No such run. A keyed run whose first event is still queued reads this with `ingress` filled in. |
| `running` | A process is driving it. |
| `held` | At least one card is waiting for a person. |
| `parked` | Every unfinished card is waiting out a provider rate limit. |
| `halted` | It stopped, or its driver died, with unfinished cards. `conduit resume` continues it. |
| `launch_failed` | The launch ended before a card was created. Run the same `conduit run` again. |
| `terminal` | Every card has concluded. Read `outcome` for how. |

`driven` checks a process id, so it is right only when the command runs on the
same host and in the same pid namespace as the engine: use `docker exec` in the
engine's container, not a second container.

`conduit run --json` for a run id that already ran prints that run's status, as
does a repeat of a pass event the run has already taken. `conduit resume --json`
of an unknown run prints `state: "not_found"` and exits 0, like the text command.

## `conduit.run-usage/v1`

```json
{
  "schema": "conduit.run-usage/v1",
  "run_id": "job-1",
  "budget": { "used": 5000, "max": 6000, "raw": 14800 },
  "totals": { "calls": 4, "...": "the same fields as a row, from calls down" },
  "rows": [
    {
      "run_id": "job-1", "station": "review", "span": "harness", "adapter": "agent-sdk", "model": "claude-sonnet-5-5",
      "calls": 4, "calls_without_usage": 1, "calls_without_cache_split": 0, "calls_without_cost": 0,
      "input_tokens_total": 14000, "uncached_input_tokens": 1000, "cache_read_input_tokens": 12000,
      "cache_creation_input_tokens": 1000, "output_tokens": 800, "cost_usd": 0.12, "duration_ms": 81234
    }
  ]
}
```

There is one row per run, station, span, adapter and model. `totals` has the
fields from `calls` down, over all rows.

| Field | Type | Meaning |
|---|---|---|
| `budget` | object | The run token budget, child runs included. |
| `budget.used` | number or null | Tokens counted against the run budget, with [cache weights](../adr/0014-cache-weighted-token-budgets.md) applied, rounded up. Null when the flow file cannot be read, because the weights come from it. |
| `budget.max` | number or null | The flow's `budgets.run.max_tokens` as the file says now. Null when the file cannot be read or sets none. |
| `budget.raw` | number | Input and output tokens without weights. |
| `rows[].run_id` | string | The run that made the calls. A subflow's calls have the child run's id. |
| `rows[].station` | string | The station. |
| `rows[].span` | string | The kind of call: `transform`, `harness`, `harness-critic` and so on. |
| `rows[].adapter` | string or null | The adapter that made the calls. |
| `rows[].model` | string or null | The model. |
| `calls` | number | Model calls, including failed ones that were recorded. |
| `calls_without_usage` | number | Calls whose usage is unknown, for example a killed harness. Their tokens and cost are in none of the sums, and they are not counted in the next two fields. |
| `calls_without_cache_split` | number | Calls that reported tokens without saying how many came from a cache. Their tokens are in `input_tokens_total` and missing from the three fields below it. |
| `calls_without_cost` | number | Calls that reported tokens and no cost. Their cost is missing from `cost_usd`. |
| `input_tokens_total` | number | All input tokens. |
| `uncached_input_tokens` | number or null | Input not read from or written to a cache. Null when no call reported a split. |
| `cache_read_input_tokens` | number or null | Input read from a cache. Null when no call reported a split. |
| `cache_creation_input_tokens` | number or null | Input written to a cache. Null when no call reported it. Transform calls never do. |
| `output_tokens` | number | Output tokens. |
| `cost_usd` | number or null | The cost the providers reported. Null when no call reported one, never 0. |
| `duration_ms` | number or null | The calls' durations added up, so overlapping calls count twice. Null when none was recorded. |

- A stored cost of 0 is read as "not reported". Both Codex adapters always store
  0, and transform calls do when the gateway sends no cost header. Conduit has no
  price table: to get dollars from tokens, apply your own prices.
- A transform critic is recorded under the maker's station with the span
  `transform`. When both use the same model they share a row.
- A gateway that leaves `usage` out of a transform response is recorded as zero
  tokens, and does not count in `calls_without_usage`.
- A subflow station's spend is reported once, from the child run's own calls. It
  appears when the child returns. If the station recorded more than the child's
  calls account for, the difference is a row with the span `subflow`, no adapter
  and `calls: 1`.

## `conduit.run-export/v1`

The run's full record, for reports and replays. It holds no prompts and none
of the files stations wrote. It does hold gate findings, which are text a critic wrote. Reasons and span
`attributes` can hold error messages and file paths, so read an export before you
share it.

| Field | Type | Meaning |
|---|---|---|
| `run_id` | string | The run. |
| `status` | object | The run's `conduit.run-status/v1` object. |
| `cards` | array | Every card. |
| `card_log` | array | What happened to the cards, in the order it was recorded. |
| `spans` | array | Every journal row, in order. |
| `harness_events` | array | Tool calls and other events inside harness calls. Present only with `--harness-events`, since a long run has thousands. |

A subflow's child is a run of its own and is not included. Export it with the
`child_run_id` of the subflow station's span.

### `cards[]`

| Field | Type | Meaning |
|---|---|---|
| `card_id` | string | The card. |
| `parent_id` | string or null | The card that fanned out into it. |
| `lane`, `status` | string | Where it is, and its execution status. |
| `attempt` | number | The execution attempt it is on. |
| `rework_count` | number | Gate rejections over the card's lifetime. |

### `card_log[]`

Every row has every field. The ones its `kind` does not use are null.

| Field | Type | Set for | Meaning |
|---|---|---|---|
| `card_id`, `station` | string | all | The card and the station. |
| `attempt` | number | all | The execution attempt. |
| `kind` | string | all | `entered_lane`, `gate_verdict`, `terminal` or `skip`. |
| `source_lane`, `dest_lane` | string or null | `entered_lane` | The move. |
| `reason_class` | string or null | `entered_lane` | Why it moved. |
| `verdict` | string or null | `gate_verdict` | The gate's decision. |
| `findings` | array of strings, or null | `gate_verdict` | What the critic found. |
| `return_to` | string or null | `gate_verdict` | The lane a rejected card went back to. |
| `reason` | string or null | `terminal`, `skip` | Why the card stopped, or the predicate that skipped the station. |

### `spans[]`

| Field | Type | Meaning |
|---|---|---|
| `card_id`, `station` | string | The card and the station. |
| `attempt` | number | The execution attempt. |
| `name` | string | The full span name, for example `review.harness-critic`. |
| `span` | string | The name without the station, as in a usage row. |
| `adapter`, `model` | string or null | What made the call. |
| `usage_unknown` | boolean | The call was made and its usage could not be recovered. |
| `input_tokens_total`, `uncached_input_tokens`, `cache_read_input_tokens`, `cache_creation_input_tokens`, `output_tokens` | number or null | As in a usage row. Null when not reported. |
| `cost_usd` | number or null | As in a usage row. |
| `duration_ms` | number or null | How long it took. |
| `prompt_version` | string or null | The effective prompt version that went into the binding stamp. |
| `agent`, `agent_sha256` | string or null | The named harness agent and the hash of its definition file. |
| `binding_stamp` | string or null | The [checkpoint binding stamp](../SPEC.md). |
| `invocation_id` | string or null | The harness call. Joins to `harness_events`. |
| `child_run_id` | string or null | The child run of a subflow station. Its tokens are the child's, so do not add both. |
| `created_at` | string or null | When the row was written. |
| `attributes` | object | As stored. Outside the version promise. |

### `harness_events[]`

The `codex-exec` adapter records none. Every row has every field, and the ones
its `kind` does not use are null.

| Field | Type | Meaning |
|---|---|---|
| `card_id`, `station` | string | The card and the station. |
| `attempt` | number | The execution attempt. |
| `invocation_id` | string | The harness call. |
| `seq` | number | The event's place in that call. |
| `kind` | string | `tool-input-available`, `tool-output-available`, `usage`, `rate-limit`, `lifecycle` or `gate-decision`. |
| `received_at` | string | When the engine received it. |
| `tool_call_id`, `tool_name` | string or null | The tool call. |
| `path` | string or null | The file it named. |
| `exit_code` | number or null | A failed shell command's exit code. |
| `is_error` | boolean or null | Whether the tool call failed. |
| `tokens_total` | number or null | Input and output tokens of every class together, as the harness reported them. |
| `uncached_input_tokens`, `cache_read_input_tokens`, `cache_creation_input_tokens`, `output_tokens` | number or null | The split of `tokens_total`. |
| `cost_usd` | number or null | The reported cost. |
| `context_tokens` | number or null | The size of the last request's context. |
| `rate_limit_status` | string or null | The provider's rate limit status. |
| `rate_limit_windows` | array or null | Each limit window: `name`, `utilization` (number) and `resets_at` (string or null). |
| `phase` | string or null | The lifecycle phase. |
| `decision`, `gate_code` | string or null | The tool gate's answer and its code. |
| `agent_id` | string or null | The subagent the event came from. |
| `reason` | string or null | The recorded reason. |

## Errors

```json
{ "schema": "conduit.error/v1", "code": "run_not_found", "message": "run job-1 is not in the state database" }
```

Decide on `code`. `message` is text for people and its wording can change.

| `code` | Meaning |
|---|---|
| `usage` | The command line is wrong, or `--run-id` conflicts with an existing run's flow or input. |
| `invalid_run_id` | The run id has characters or a length that run ids cannot have. |
| `run_not_found` | `usage` or `export` of a run that does not exist. `status` reports this as a state instead. |
| `database_not_found` | A read command found no database file. |
| `schema_mismatch` | The state database was written by an engine with another schema version. |
| `invalid_flow` | The flow file does not load, or its version is not the one the run recorded. |
| `preflight_failed` | Something the flow needs is missing, such as an API key, a gateway URL or a harness binary. |
| `run_locked` | Another live process is driving the run. |
| `pass_refused` | The run cannot take the pass, or cannot be resumed. |
| `engine_error` | Anything else, including a malformed engine setting. |
