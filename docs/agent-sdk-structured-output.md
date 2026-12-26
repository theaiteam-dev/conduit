# Agent SDK structured output

An `agent-sdk` harness station can opt into a terminal structured result by listing
`StructuredOutput` in `worker.tools`. Existing stations keep their file-writing
behavior unless they add that entry.

```yaml
worker:
  kind: harness
  harness: agent-sdk
  tools: [Read, StructuredOutput]
  prompt_file: prompts/check.md
  prompt_version: "1"
  output_schema:
    fields:
      - { name: answer, type: string, required: true }
outputs: [check.json]
```

Tell the agent to return `{ "answer": "..." }` through `StructuredOutput`.
The adapter supplies the SDK's `outputFormat` JSON schema from the declared
fields. The field types and rules are those of every
[`output_schema`](../SPEC.md#4-the-routing--flowyaml-the-engineconfig-seam),
checked by the same validator. In addition, undeclared fields are rejected, and a
list or `null` in a field declared `type: object` is refused, which other stations
still accept with a warning.

| `output_schema` | JSON Schema given to the SDK |
|---|---|
| `type` | `type` |
| `items` | `items: { type }` |
| `min_items`, `max_items` | `minItems`, `maxItems` |
| `unique: true` | `uniqueItems: true` |
| `min_length` | `minLength`, with the exact rule in `description` |
| `item_min_length` | the same two, inside `items` |

The Claude Code CLI in the pinned SDK (0.3.284) accepts all of these keywords, sends
them to the model as the tool's input schema and refuses a call that breaks one.
`minLength` counts whitespace at the start and end and `min_length` does not. The
tool gate denies a padded string that the CLI would let through, and the model gets
the reason and can call the tool again.

The first resolved declared output receives the JSON result. The card must own
the output entry itself, even if ordinary tool writes use the project boundary.
An existing symlink to an owned file cannot authorize an unowned output name. This includes
`output_scope: owned_dir`; no output filename is built into the adapter. Additional
outputs remain the agent's responsibility and still undergo normal collection.
A `Write` grant is unnecessary for the result itself. The normal tool gate checks
the main-thread terminal payload and the destination's project/owned-path boundary.
Subagents cannot submit the terminal result. Permission mode remains `default`,
and process containment, named-agent checks, and write confinement still apply.

Only a successful terminal result whose payload matches an approved terminal tool
call is written. The adapter validates again, rechecks the gate before publishing,
and atomically replaces the declared result with a complete JSON file.
The engine opens each output directory beneath the project root without following
symlinks. Creation, rename and cleanup use the same open directory descriptor.
Before starting the SDK, the adapter checks that a directory descriptor can be
traversed through `/proc/self/fd` on Linux or `/dev/fd` on other hosts. Systems
that expose descriptors without directory traversal fail before a model call.
If the destination changes or the descriptor path is unavailable, publication fails.

With `run_as`, a helper publishes the approved bytes as the station login using
the same directory checks. It writes a private temporary file and sets mode
`0640` for the login and its primary group just before rename. The engine must
belong to that group. It reads the result back without following symlinks and
compares it with the approved bytes. A later station using the same login can
read the result without a new grant on the producer's directory. Other logins
receive no additional access. Without `run_as`, results remain engine-owned
and private (`0600`).

Missing, invalid, unapproved, or failed results fail the invocation and retain known usage
for accounting. Normal executor artifact/schema/integrity checks still run.

This requires an engine containing this feature; listing a tool alone does not add
support to an older engine. No live API test is needed for the unit and executor
coverage: those tests inject a scripted SDK query.
