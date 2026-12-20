# Local Git commands on supervised harness stations

For an `agent-sdk` station, list each Git subcommand in the station's existing
`tools` list. For example, a coder or review responder in a disposable clone
can stage and commit changes with this list.

```yaml
tools:
  - Read
  - Edit
  - Write
  - "Bash(git status:*)"
  - "Bash(git diff:*)"
  - "Bash(git add:*)"
  - "Bash(git commit:*)"
```

A verifier can inspect the clone with a separate list.

```yaml
tools:
  - Read
  - "Bash(git status:*)"
  - "Bash(git diff:*)"
  - "Bash(git log:*)"
```

Both lists deny direct `git push`, `git send-pack` and every other unlisted
Git subcommand. Only the first allows `git commit -m 'fix parser'`. Put
publication in a separate deterministic station that validates the diff and
has exclusive access to publishing credentials.

## Matching

The [per-call gate](harness-containment.md) checks each Bash pipeline segment
after shell quote removal, including calls from subagents. A rule matches a
literal subcommand composed of lowercase ASCII letters, digits and hyphens,
starting with a letter. For `diff`, `show` and `log`, scoped rules reject `--output`
and its abbreviations before the `--` path separator. For example, `git diff -- push` passes, while
`git status | git p'us'h` fails with `not_allowlisted`.

Before the subcommand the gate accepts only `--no-pager` and `-P`.
Start the worker in its intended clone. Scoped rules reject all `-C`
directory overrides, including relative paths. Missing subcommands, unknown
options and config overrides such as `-c` and `--config-env` are denied.
The SDK still applies its own permissions after the gate. Use plain
`git commit ...` in the clone for the SDK's literal prefix rule to match.

A rule beginning with `Bash(git` followed by whitespace activates scoped
matching. Only the exact `Bash(git <subcommand>:*)` form adds a subcommand.
Unsupported patterns grant nothing. Scoped rules take precedence over
`Bash(git)` and `Bash(git:*)` in either order. Without scoped rules those
broad grants still allow all Git commands, including push. A bare `Bash`
grants no executable.

## Isolation

This check applies to the literal program name `git` in calls routed through
the gate. Avoid granting other paths to Git, wrappers, interpreters or tools
that can execute arbitrary commands. Git aliases, helpers, hooks and repository
configuration can run code. Other arguments and helpers can still read or write files outside the clone.
The verifier example does not enforce filesystem read-only access.
Keep the worker under a separate `run_as` identity in a disposable clone,
isolate credentials and enforce filesystem and network restrictions separately.
