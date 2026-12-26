# Harness Containment Profile

What `kind: harness` stations enforce, what they don't yet, and which adapter gives which
claim. See [SPEC §7](../SPEC.md#7-the-worker-runtime-tool-bridge--atomic-claim-highest-risk-surface)
for the Law, and
[`prd/done/agentic-harness-worker.md`](../prd/done/agentic-harness-worker.md) for the full
design.

## One tool-using tier

`kind: harness` is Conduit's only station kind for tool-using workers. Its worker is an
external headless agent CLI (Claude Code, Codex, opencode) wrapped in Conduit's transform
contract, and the CLI owns the tool loop. The in-kernel Tool-Bridge (`kind: agentic`,
build-order step 9b) is retired, and the loader rejects `kind: agentic` with
`RETIRED_WORKER_KIND`. Its trigger was a flow needing per-tool-call pre-execution gating
that the harness tier could not provide, and the supervised adapters below now provide it.

The claim depends on the adapter:

- **Supervised adapters** (`agent-sdk`, `codex-app-server`, `opencode`) put every tool call
  past the kernel's gate before it runs, inside the containment profile below. Use these
  when a flow needs the Law's per-call controls.
- **Unsupervised adapters** (`claude-headless`, `codex-exec`) get the containment profile
  only: Conduit cannot see or gate individual tool calls inside the CLI. A write inside the
  project root but outside the card's owned paths is caught after the fact by the integrity
  check; a write outside the project root is not, because the check scans only the project
  tree.

Two Law controls are not yet enforced for any harness station: network egress denial
([#173](https://github.com/theaiteam-dev/conduit/issues/173), see
[Network posture](#network-posture-full-egress-in-v1)) and write confinement of serial calls
and gate critics ([#174](https://github.com/theaiteam-dev/conduit/issues/174)). This
document exists so the claim is never implied to be stronger than it is.

## Supervised adapters

An adapter that sets `canGatePerCall` runs the harness loop with a callback into the
kernel, and the kernel decides every tool call before it runs. Three are shipped
([#21](https://github.com/theaiteam-dev/conduit/issues/21)):

- `agent-sdk` drives the Claude Code CLI through `@anthropic-ai/claude-agent-sdk` `query()`
  and calls the kernel's gate from `hooks.PreToolUse`. The hook fires for the main agent and
  for subagents, and an `allowedTools` rule does not bypass it. The adapter also passes the
  SDK's `tools` option, set to the built-in tools the station's `tools` list allows
  (`Bash(curl:*)` gives `Bash`), so the model is not offered a built-in the gate would refuse
  and each request carries fewer tool definitions. A waived `unrestricted_tools` station is
  offered every built-in.
- `codex-app-server` drives `codex app-server` and answers Codex's approval requests from the
  gate. See [the Codex adapter](#the-codex-app-server-adapter) below for how Codex's tools
  map onto the gate, and for what is not gated.
- `opencode` drives `opencode serve` over HTTP and answers its `permission.asked` events from
  the gate. See [the opencode adapter](#the-opencode-adapter) below.

The claim is a pre-execution decision on each call. The CLI still owns the loop, and the
kernel sees one call at a time. The gate
(`src/worker/harness-gate.ts`) enforces:

- **Tool allowlist.** A tool not in the station's `tools` is denied.
- **Bash positive allowlist.** Use `Bash(<exe>)` or `Bash(<exe>:*)` for an executable.
  A bare `Bash` entry allows the tool and no executable.
  [Scoped Git rules](git-subcommand-policy.md) such as `Bash(git status:*)` restrict
  Git to the listed subcommands, even alongside a broad Git grant. The gate reads the
  command with a small shell lexer (`src/worker/bash-lexer.ts`) and refuses anything it
  does not recognise, before the allowlist is consulted (code `shell_metacharacter`). It
  accepts:
  - plain words made of letters, digits and `_ . / : = @ , + % -` (a word may not start
    with `=`, which zsh expands to a path);
  - single-quoted text, taken literally;
  - double-quoted text that contains no `$`, backtick, `\` or `!`, also literal;
  - quoted and plain parts joined into one word (`-H'Accept: x'`);
  - `|` between commands. Every segment's program must be on the allowlist.

  It refuses `;`, `&&`, `||`, `&`, `|&`, parentheses, every redirect (`>`, `>>`, `<`, `2>`,
  `&>`, here-docs, `<(...)`), `$` and backticks outside single quotes, `\` outside single
  quotes, unquoted `* ? [ ] { } ~ # ! ^`, an unterminated quote, any control character
  (newline and tab included, quoted or not), and an empty command or pipeline segment. A
  program name must be an unquoted word and must not be an assignment, so `FOO=bar curl x`
  and `'curl' x` are denied. So `psql -c 'SELECT id FROM "Job"'` and
  `curl -s URL | jq '.items[0]'` pass when `psql`, `curl` and `jq` are listed, and
  `psql -c "SELECT id FROM \"Job\""` does not, because it uses `\` inside double quotes.
- **Write ownership.** Write, Edit, MultiEdit and NotebookEdit targets must resolve inside
  the card's owned paths, with symlinks resolved on both sides, including a write through
  a dangling symlink, where the flow sets `defaults.enforce_owned_paths` and the card
  declares owned paths, the same condition as the other integrity checks. Otherwise the
  targets must resolve inside the project root, by the same rules: not enforcing ownership
  opens the project root to the file tools, not the host.
- **No network tools.** `WebFetch` and `WebSearch` are always denied.
- **Human questions hold.** `AskUserQuestion` moves the card to `hold`: the adapter ends
  the harness process and the executor holds the card without spending an execution
  attempt. It does not park a live process.

A gate critic on a supervised adapter may write only its verdict file. A station on a
supervised adapter must list its tools: an empty list, or `unrestricted_tools: true`, would
deny every tool, so the loader rejects both (`HARNESS_GATED_ADAPTER_NEEDS_TOOLS`).

What it does not cover:

- Arguments beyond the scoped Git checks. With a broad Git grant alone,
  `git -C / ...` and `git config` pass, and a
  script the agent wrote can then be run. Some programs run arbitrary code or write files
  from their arguments: `sh`, `bash`, `env`, `xargs`, `find` (`-exec`), `psql` (`\!`),
  `curl -o`, `tee`, `sed -i`, `awk` (`system()`). Listing one of them allows what it can
  do, so the Bash allowlist constrains only what the flow author chooses to list.
- A Bash write that bypasses the path check. Redirects are refused, but a write by an
  allowlisted program to a path in its arguments is not. The MARK_DONE owned-paths
  integrity check stays mandatory as the backstop on both paths and holds the card after
  the call for a change it sees inside the project root. It sees files created, changed and
  deleted there, so an `rm` outside the owned paths but inside the project root holds the
  card too; a write or `rm` outside the project root is not seen. An overlapped call (`overlap: true`) also runs under Landlock write
  confinement, which refuses such a write at the syscall when it targets anything outside
  the call's writable set, including the owned paths of a card whose call overlapped this
  one. Metadata changes and writes an unconfined process makes on the call's behalf are not
  refused (see the "Not covered" list under
  [Write confinement of overlapped calls](#write-confinement-of-overlapped-calls)).
- Reads outside the project root, and a symlink swapped between the check and the write.
- The input of `Agent` and of any other listed tool that is not a file tool.
- On `agent-sdk`, an input rewritten by another `PreToolUse` hook after the gate approved
  it. The adapter detects the rewrite after the call runs and holds the card (below). It
  does not prevent it.

The SDK reports a hook denial nowhere (`result.permission_denials` stays empty), so the
adapter emits a `gate-decision` event for every call the gate sees. It is journaled in
`harness_events` with the decision, code, tool name, subagent id when there is one, and a
reason cut to 200 characters. No tool input body is stored. `conduit journal inspect` and
`tail` print it. A hold answers the call with a deny and `continue: false`, so the CLI stops and emits its
result message (about 15 ms in a live run), and the thrown error carries that call's usage
and cost. Every later call is denied without asking the gate. If no result arrives within 5
seconds the process is killed, and the error then carries no usage.

On `agent-sdk`, hooks other than the gate's run beside it: plugin hooks load with their
plugin (`settingSources: []` does not stop them), and an agent file can declare hooks in
its frontmatter. A deny from either the gate or another hook wins. Hooks that block or
observe are allowed. A `PreToolUse` hook that returns `updatedInput` is different: it
replaces the tool input after the gate approved the original, and the gate cannot pin the
approved input, because the hook that answers last wins
([#109](https://github.com/theaiteam-dev/conduit/issues/109)). The adapter detects the
rewrite instead. It records the input the gate approved for each `tool_use_id`, and its own
`PostToolUse` and `PostToolUseFailure` hooks, which receive the same `tool_use_id` and the
input that ran, compare the two as JSON values. On a mismatch it journals a `gate-decision`
hold with code `input_rewritten` and ends the call as a gate hold does: the executor holds
the card without spending an execution attempt, and the call's usage is billed. This
applies to subagent calls too. The rewritten call has already run, so this is a backstop
like the MARK_DONE integrity check, not a pre-execution control. Other calls the model
issued in the same turn also run before the hold stops the CLI (observed live with two Bash
calls in one turn, both rewritten). A call that reaches `PreToolUse` and never reports a
post event is not treated as a rewrite.

Every invocation is a fresh session: `agent-sdk` does not resume one.

#### Named agents and plugin dirs on `agent-sdk`

`agent-sdk` runs named agents and loads plugin dirs from the same engine config as
`claude-headless`: `CONDUIT_HARNESS_AGENT_SDK_AGENT` and
`CONDUIT_HARNESS_AGENT_SDK_PLUGIN_DIRS`, a station's `agent:` and a critic's
`check.critic.agent` ([#109](https://github.com/theaiteam-dev/conduit/issues/109)). The
adapter passes the agent to the SDK as `agent` and each plugin dir as a local plugin, and the
SDK hands the CLI `--agent` and `--plugin-dir`. The kernel hashes the same definition file
into the binding stamp that it hashes for `claude-headless`, and holds a card whose agent it
cannot locate, at load and at dispatch.

On this path the CLI does not fail on an agent it cannot find. It runs its default agent and
reports success (observed with `claude` 2.1.290; `claude -p` exits 1 instead). So the
adapter checks that the CLI loaded the agent the kernel hashed:

- every `system`/`init` message must list the agent in `agents`, and
- every main-thread tool call (no `agent_id`) must carry the agent as `agent_type`.

A miss on either ends the call and holds the card without spending an execution attempt, as
a gate hold does. A miss at init ends the call before the first assistant message. A miss on a tool call
denies that call with `continue: false`, journals a `gate-decision` hold with code
`agent_not_loaded`, and bills the result the CLI emits. A subagent's call carries its own
`agent_type` and an `agent_id`, so the check does not apply to it; the gate still does.

Plugin hooks load with the plugin and run alongside the gate, on the main thread and in
subagents, as described above: a deny from either side wins, and a `PreToolUse` hook that
rewrites the input is detected after the call runs and holds the card.

### The `codex-app-server` adapter

Codex has no hook that runs before a tool. It has an approval policy instead: under
`untrusted`, `codex app-server` sends the client a request before every shell command and
every patch, including the commands a subagent runs and the nested commands issued by its
`exec` code-mode tool, and it waits for the answer. The adapter sets `untrusted` on the
thread and again on every turn (the policy can be overridden per turn), answers each request
from the gate, and never sends `acceptForSession` or an amendment decision, since those let
later calls skip the gate. It answers only `accept`, `decline` or `cancel`.

How each request reaches the gate:

- **Shell commands** go to the gate as a `Bash` call. Codex shows the command as a string such
  as `/usr/bin/zsh -lc 'cat a.txt'`. The adapter removes the shell wrapper and gates the
  script, but only when the shell is a bare name or lives in `/bin`, `/usr/bin` or
  `/usr/local/bin`; a wrapper at any other path is gated as the raw string. A station
  lists `Bash(cat:*)` for `cat a.txt`. Codex has no Read, Glob or Grep tool: it reads files through shell commands, and those entries in `tools` have no effect
  here. A string the adapter cannot read as a word list is declined. A working directory
  outside the project root is declined before the gate is asked, because the gate does not
  see it.
- **Patches** carry no paths in the request. The adapter takes them from the `fileChange` item
  Codex announced just before, and gates every path: an added file as `Write`, an updated
  file as `Edit`, a delete as `Write`, and a move as `Edit` on the source and `Write` on the
  destination. One denied path declines the whole patch. A request with no announced item, an
  add or delete that carries a `move_path`, or one that asks for a session-wide write grant, is declined. A station that lets the model
  patch files lists `Write` and `Edit`.
- **MCP tool approvals** go to the gate as `mcp__<server>__<tool>`, which the gate always
  denies.
- **Any other request** (`item/permissions/requestApproval`, `item/tool/requestUserInput`,
  a dynamic tool call, a token refresh) is answered with a JSON-RPC error and journaled as a
  deny. The adapter never leaves a request waiting and never accepts one it does not
  understand. `AskUserQuestion` has no Codex counterpart, so with the shipped gate a Codex
  call is never held: `hold` is reachable only through a custom gate.

A decline gives the model no reason, and it tries other ways. Every retry is gated again.
After the first hold, every request is declined without asking the gate, and the hold is
answered with `cancel`, which denies the call and interrupts the turn. Codex reports no token
usage for an interrupted call, so the usage on a held call is what Codex had reported before
it, and the model call in flight when the hold began is not counted. If the turn has not ended
5 seconds after a hold, the process is killed.

What it does not cover, beyond the gaps listed above for every gated adapter:

- **The sandbox does not confine anything on a host without `bwrap`.** The adapter sends
  `workspace-write` (read-only would stop a station from writing its output, and
  `danger-full-access` is never sent). On the host where this was checked, `bwrap` was not
  installed, and a command the gate had allowed wrote a file outside the project root. The gate
  and the MARK_DONE integrity check are the enforcement there. Behavior with `bwrap` present was
  not observed.
- **Ungated built-in tools.** Web search runs without an approval request, so the adapter
  passes `-c web_search="disabled"`. It also turns off the other built-ins that do not ask
  (`apps`, `browser_use`, `computer_use`, `image_generation`, `view_image` and the plugin
  features, listed in `CODEX_APP_SERVER_ARGS`). With those flags a model asked to list its tools
  named neither `list_mcp_resources` nor `read_mcp_resource`, which ran ungated without them.
  That is the model's own report from one codex version. A tool that a newer Codex adds without an
  approval request would not be gated. The list was checked against codex-cli 0.159.1, and
  `conduit doctor` shows the installed version and notes when it differs. The adapter also
  reads the version on the first invoke for each binary path and writes one stderr line when it
  differs from 0.159.1. A version it cannot read is reported once per path and probed again on
  the next invoke. It still runs.
- **Subagent creation** is not asked. The commands a subagent runs are, and carry the
  subagent's thread id as `agentId`.
- **Usage carries no cost.** Codex reports tokens only, so the cost is unknown (NULL in the
  journal, never 0), as for `codex-exec`. `CONDUIT_FREE_MODELS` declares a model that costs
  nothing.

The app-server starts detached, in its own cgroup where the host allows it, and is killed with
`killContained` on a timeout, an idle timeout, a hold and every other exit. Codex starts each
command in its own session, so the group kill alone would leave one running. The child gets a
run-scoped `CODEX_HOME` holding an empty `config.toml` and a link to the operator's
`auth.json`, so the operator's Codex configuration, skills, plugins and MCP servers do not
reach it. The directory is removed on every exit path. The child's env is the allowlist plus
`PATH` and `CODEX_HOME`. Every invocation is a fresh, ephemeral thread.

The run-scoped directory is created by `mkdtemp` with mode 0700, as
`conduit-codex-home-<pid>-<start time>-*` in the temp dir. `removeRunScopedCodexHome` removes it
on every exit path; a kernel killed by SIGKILL or a crash between creation and removal leaves
it behind, and the next `runExecutor` in any kernel removes it (see "Stale run-scoped temp
dirs" below). What remains until then is an empty `config.toml` and a link to `auth.json`,
not a copy of the credentials.

### The `opencode` adapter

The adapter runs one `opencode serve` per invocation and starts it with the permission
`{"*":"ask"}`, so every builtin tool call raises a `permission.asked` event and waits for a
reply. It reads the event stream (SSE) and answers each ask from the gate. It uses raw HTTP,
not the `@opencode-ai/sdk` package, because that package's types differ from the 1.15.10
server (`permission.updated` there, `permission.asked` here). It sends `once` or `reject` and
nothing else. `always` would persist for the rest of the server's life, so no code path can
send it. A reject carries the gate's reason as its message, so the model can try another way.

An ask names a category (`bash`, `edit`, `read`, ...), not a tool, and not the absolute path.
The real tool name and input are on the matching `message.part.updated` tool part, joined by
`callID`, which can arrive after the ask. The adapter waits up to 3 seconds for it, re-fetches
the message once, and rejects the ask if the part is still missing. How each category reaches
the gate:

- **`bash`** goes to the gate as `Bash` with the command from the tool part. The ask's
  `patterns` are the parsed sub-commands (`ls && echo hi` gives `["ls","echo hi"]`), so they
  are only a cross-check: one pattern must equal the command, several must all appear in it.
  A mismatch is rejected. A `workdir` outside the project root is rejected.
- **`edit`** covers write, edit, multiedit and apply_patch. `write` is `Write`, `edit` and
  `multiedit` are `Edit`. A patch is gated once per file from the ask's `metadata.files`
  (add: `Write`, update: `Edit`, delete: `Write`, move: `Edit` on the source and `Write` on the
  destination), and one denied path rejects the whole patch. A patch with no file list, or an
  unknown file type, is rejected. A move needs a `movePath`.
- **`read`** is `Read`, **`glob`** is `Glob`, **`grep`** is `Grep`. **`list`** is gated as
  `Glob`; the `list` tool was not in the live tool set, so its ask shape is assumed. Every path
  must resolve, symlinks followed, inside the project root, or the ask is rejected before the
  gate sees it. The gate itself does not confine reads.
- **`webfetch`** is `WebFetch`, **`websearch`** and `codesearch` are `WebSearch`. The gate
  denies all three.
- **`task`** is `Agent`. **`todowrite`** is `TodoWrite` and **`skill`** is `Skill`: the gate
  allows them only when the station's `tools` list names them.
- **`external_directory`** is always rejected and the gate is not asked. It is the route to
  files outside the project root, and nothing in `tools` can open it.
- **`question`** is always a hold. **`lsp`**, **`doom_loop`** and any category the adapter does
  not know, an MCP tool included, are rejected as `tool_not_allowed` without asking the gate.
  MCP tools were not run: no MCP server is configured, so none should exist.

A station's `tools` list is the gate's allowlist, as for `agent-sdk`: list `Read`, `Glob`,
`Grep`, `Write`, `Edit` and `Bash(<exe>:*)` entries, and `Agent` for subagents. `unrestricted_tools`
and an empty list are refused at load.

Subagents. The `task` tool creates a child session (`session.created` with a `parentID`). The
adapter tracks the session tree from that event. Asks from a child arrive on the same stream
and get the same checks, with the child's session id as `agentId` (observed live). An ask from a
session outside the tree is rejected.

Hold. Aborting at the ask loses the usage of the step in flight, so the order is: reject the
ask, deny every later ask without asking the gate, wait until the message that owns the call
reports tokens or the session goes idle (at most 5 seconds), then `POST /session/:id/abort`
for every session in the tree and end. The server is killed on every exit path. The thrown
error carries the usage summed so far, and a live hold returned non-zero usage. The question
tool exists only with `OPENCODE_ENABLE_QUESTION_TOOL`, which is never set. A `question.asked`
that arrives anyway is rejected (`POST /question/:id/reject`) and held.

Usage is the last value per assistant message id, summed over every session in the tree. Cost
is what opencode reports: it was present for OpenAI and was not looked at for other providers.
A model or provider opencode has no price for reports 0, and Conduit records that 0 as reported.
A billed message with no cost makes the whole call's cost unknown.

Errors. A 401 or a `ProviderAuthError` is a `harness-nonzero-exit` classified as an
authentication failure. An `APIError` with status 429, or rate-limit wording on a retryable
error, or a `session.status` of type `retry` with rate-limit wording, is `harness-rate-limited`;
the adapter aborts every session in the tree on the retry status instead of waiting out
opencode's backoff.
That rate-limit shape is inferred from the schema: no live run hit a provider limit. HTTP 426
(free `opencode/*` models need opencode 1.18 or newer) and a server that dies before the session
is idle are `harness-nonzero-exit`. An abort the adapter sent is not an error. The wall-clock
timeout and an idle timeout (no event other than a heartbeat) kill the server and throw
`harness-timeout` and `harness-idle-timeout`.

What it does not cover, beyond the gaps listed above for every gated adapter:

- **An approved Bash command can bypass later asks.** It runs as the same user as the server, so
  it can read the server's password (from its environment or `/proc/<pid>/environ`), find the
  loopback port and answer later `permission.asked` events with `once`. Allowlisting an executable
  that can make HTTP requests (curl, python, node, ...) allowlists that bypass. The container is
  the boundary for that case.
- **Allowlisted `OPENCODE_*` variables are dropped** from the child env, since
  `OPENCODE_PERMISSION` or `OPENCODE_CONFIG` could override the ask rules and
  `OPENCODE_SERVER_USERNAME` would break the Basic auth.
- **Tool asks are the only gate.** A builtin that raised no ask would run ungated. None was
  seen with `"*":"ask"`.
- **A model call opencode makes for itself** (a title, for instance) is not a tool call.
- **`tool.execute.before`.** A plugin hook that runs inside the server would be stricter and
  fires in subagents, but it needs `OPENCODE_PURE` off, so the adapter does not use it.
- **`always` persistence** is mitigated by never sending it and by the fresh run-scoped data
  directory, not by the server.
- **A free-text tool result** is opencode's, not the gate's. The journal keeps the tool name,
  the path and an error flag or exit code, never the body.

The server starts detached, in its own cgroup where the host allows it, and is killed with
`killContained` on a timeout, an idle timeout, a hold and every other exit. opencode runs bash
commands in their own session, which survives a group kill, so the cgroup is the boundary that
reaches them. The server binds `127.0.0.1` on a random port and requires HTTP Basic auth with a
random per-invocation password on every request, the event stream included. The adapter refuses
a server that reports any other address.

The child gets a run-scoped, empty `HOME` and four run-scoped XDG directories (config, data,
state, cache), all removed on every exit path, and `OPENCODE_DISABLE_PROJECT_CONFIG`,
`OPENCODE_DISABLE_CLAUDE_CODE`, `OPENCODE_DISABLE_EXTERNAL_SKILLS`,
`OPENCODE_DISABLE_DEFAULT_PLUGINS` and `OPENCODE_PURE` set to 1. With these, `AGENTS.md` in the project, project
MCP servers and project plugins did not load. Its env is the allowlist plus `PATH` and those
variables. An allowlisted `HOME` is replaced by the run-scoped one: opencode loads
`~/.opencode/` (config, agents, commands, MCP servers) from `os.homedir()` whatever the XDG
roots say, falling back to the passwd entry when `HOME` is unset, and an `allow` rule there is
merged after the adapter's `"*":"ask"` and wins, so no ask reaches the gate. With the operator's
`HOME`, a `~/.opencode/opencode.json` holding `bash: allow` left `bash → allow` as the last
matching rule; with the run-scoped one it did not (opencode 1.15.10). Bash commands the agent
runs see the same empty `HOME`, so they do not read the operator's git or shell config either.
Credentials are the `auth.json`
entry for the model's provider only, passed as `OPENCODE_AUTH_CONTENT`, and never logged or
journaled. A call fails before spawning if that provider has no entry and no allowlisted
provider variable. An OAuth entry is copied, so a token the child refreshes is discarded with
the directory. Every invocation is a fresh session. The model must be set as `provider/model`.

## The containment profile

Because the kernel can't gate what happens inside the harness's own loop, containment is a
**documented profile at the process boundary** instead of per-call enforcement. These
hold it together:

- **Mandatory owned-paths integrity gate.** Every persistent change the harness makes inside
  the project root is checked against the card's `owned_paths` in the MARK_DONE transaction.
  The before and after snapshots cover only the project root, so a write outside it (to a
  sibling directory, say) is not detected; on a serial call nothing else stops it until #174
  extends write confinement to serial calls. Unlike the supervised adapters'
  pre-execution write gating, this is a **post-hoc, boundary check**: the harness can attempt any write
  during its run, but a change inside the project root and outside `owned_paths` (after
  the overlap attribution below) hard-pauses the card to `hold` rather than advancing it. For harness stations this check is **mandatory, not opt-in** — it
  cannot be disabled via `defaults.enforce_owned_paths: false` the way it can for other
  station kinds. Under `overlap: true` (ADR-0012) a touched path inside the owned paths of a
  card whose call overlapped this one is attributed to that card instead of failing the
  check; every other path is checked as above.
- **Secrets by explicit allowlist only.** The harness child process's environment contains
  only variables named in engine configuration (e.g. the harness's own auth token) — never
  the kernel's environment inherited wholesale. Allowlisted names live in engine config
  (trusted), never in `flow.yaml` (validated, untrusted). An allowlisted `HOME` is more
  than a variable: it hands a CLI the operator's home directory, including its config. See
  [The child's configuration surface](#the-childs-configuration-surface).
  Unless `run_as` is set ([below](#running-the-child-as-another-user-run_as)), the harness
  runs as the same user as the kernel, so the allowlist alone would not keep the
  kernel's environment from it: any process of that user can read `/proc/<pid>/environ`.
  The kernel and each `__worker` process therefore make themselves non-dumpable at start
  (`prctl(PR_SET_DUMPABLE, 0)`, `src/cli/non-dumpable.ts`), which leaves that file readable
  only with `CAP_SYS_PTRACE`. Do not grant the container `CAP_SYS_PTRACE` or run it as root
  for harness flows. Two limits remain. The flag is reset by `execve`, so a **deterministic
  station**, which inherits the kernel's full environment, is readable by a harness while
  both run; a secret meant only for a deterministic station is better passed to it some
  other way than the kernel's environment (a file the harness cannot read, or a separate
  container). And a harness reads the allowlisted env of another harness running beside it.
  Off Linux, or where `prctl` cannot be called, the kernel prints a warning and runs without
  this protection
  ([GHSA-r69q-grh3-2r38](https://github.com/theaiteam-dev/conduit/security/advisories/GHSA-r69q-grh3-2r38)).
- **Process-tree termination.** A timeout, idle timeout or run halt kills everything the
  harness started, not a lone pid, so a harness that has spawned its own subprocesses (a
  shell, a browser, a language server) doesn't leave them running. See
  [Process-tree termination](#process-tree-termination) below for the mechanism, what it
  requires of the host, and what happens on a host that lacks it.
  The evidence is the containment conformance suite,
  [`src/worker/harness-containment.conformance.ts`](../src/worker/harness-containment.conformance.ts).
  Each shipped adapter runs it through its own spawn path with a stand-in binary that
  starts two grandchildren, one backgrounded in the binary's own process group and one
  started with `setsid` in a new session, and must show that each grandchild's pid is gone
  and its sentinel file stops changing after the timeout.
  `src/worker/harness-containment-registry.test.ts` fails if an adapter ships without a
  conformance call. The deterministic station runner and the harness runner, two separate
  spawn paths, both pass the same suite, and both also run its exit scenarios: when the
  command exits 0 or nonzero before its timeout, the runner kills what the command started
  before it returns, so a grandchild does not outlive a station or a harness invocation
  that finished on its own
  ([#10](https://github.com/theaiteam-dev/conduit/issues/10),
  [#17](https://github.com/theaiteam-dev/conduit/issues/17)). For the harness runner this
  also keeps a grandchild that inherited the stdout/stderr pipes from stalling the output
  drains past its actual finish. Both runners also kill every live station process tree
  when the kernel receives SIGINT, SIGTERM or SIGHUP, or exits; a SIGKILLed kernel cannot do
  this, which is why the container boundary below still matters.
  Deployment guidance additionally recommends running the container as a dedicated non-root
  user for agentic/harness flows. [`deployment-hardening.md`](deployment-hardening.md) is
  that guidance in full.
- **Write confinement of overlapped calls.** A call that runs as a member of a harness
  overlap batch runs under Landlock, which refuses a write outside the card's owned paths,
  the call's own temp and config dirs, and `/dev` before it happens. Serial calls are not
  confined.
  See [Write confinement of overlapped calls](#write-confinement-of-overlapped-calls).
- **Optional idle timeout.** `timeout_seconds` bounds the whole invocation, so a harness
  stuck on a hung tool call runs until that bound. `idle_timeout_seconds` adds a second
  bound, reset by every stdout line: if no line arrives for that long, the runner kills the
  process group as it does on the wall-clock timeout
  ([#31](https://github.com/theaiteam-dev/conduit/issues/31)). `codex-app-server` and
  `opencode` run a server rather than a one-shot process and keep their own idle timer:
  codex resets it on every stdout JSON-RPC line, opencode on every SSE event except
  `server.heartbeat`. It applies only to
  `kind: harness` stations and must be a positive integer below the wall-clock timeout
  that applies (`timeout_seconds`, or the 300-second default). An idle kill fails as
  `harness-idle-timeout` rather than `harness-timeout`, and is retried the same way: it
  spends an execution attempt, bounded by `max_execution_attempts`, and is never parked.
- **A fallback never covers a safety stop.** `worker.fallback`
  ([#234](https://github.com/theaiteam-dev/conduit/issues/234)) lets a card go on with a
  default output after its agent failed `after_attempts` times. Only failures of the agent
  count: a nonzero exit, a timeout, an idle kill, no usable result, or an output that is
  missing or invalid. A write outside the owned paths and a tool gate `hold` still hold the
  card, a rate limit still waits, and a spent budget still stops the run. On such a station
  the owned-paths check also runs after a call that failed, because the card may continue. A
  provider that refuses the login makes the CLI exit nonzero, so that does lead to the
  fallback: read `fallbacks` in `conduit run status --json`. See
  [SPEC §4](../SPEC.md#a-default-output-for-an-optional-agent-workerfallback).
- **The ADR-0003 container wall.** [ADR-0003](../adr/0003-packaging-and-distribution.md)'s
  Docker packaging is the outer containment boundary for what a harness does inside its
  loop — the container, not the kernel, bounds the blast radius. Network-policy
  restriction, if you want it, is an operator-owned container/deployment control, not
  something the kernel imposes for this kind.
- **The adversarial gate as the quality control.** Because the kernel can't inspect a
  harness's tool calls, the check that catches a corrupted or injected result is the
  existing `check:` gate machinery — a critic station (itself possibly a harness or
  transform) re-deriving and attacking the maker's output, journaled and rework-bounded
  like any other gate.

What this profile does **not** claim: that the kernel prevents a compromised or
prompt-injected harness from doing something unwanted *during* its run. It claims the
blast radius is bounded — by owned-paths (a change inside the project root that escapes
the owned paths is caught before it advances the card; a write outside the project root
is not, until #174), by the env allowlist and the non-dumpable kernel (there's little worth
exfiltrating, unless a deterministic station holds a secret while a harness runs), by the
container (the operator's network/process boundary), and by the adversarial gate
(corrupted output gets caught before it ships) — and that every attempt is legible in the
journal (hashes and usage, never raw transcripts).

## Process-tree termination

Claude Code's Bash tool runs every command in a new session (`setsid`), and so does any
tool that daemonizes. A process-group kill cannot reach such a command: it has left the
group ([#77](https://github.com/theaiteam-dev/conduit/issues/77)). The runners therefore
use two mechanisms together.

**cgroup v2, where the host allows it.** Each invocation, harness or deterministic station,
runs in its own cgroup, `conduit-<kernel pid>-<kernel start time>-<n>`, created under the cgroup the kernel
itself runs in. The child joins it before it runs: the runner spawns
`/bin/sh -c 'echo $$ > <cgroup>/cgroup.procs && exec <command>'`, so the command is in the
cgroup before it can fork. Creating a new session or process group (`setsid`, `nohup`, a
daemonizing fork) does not move a process out of its cgroup, so every descendant started
that way stays in it. On every path that kills the
process group (wall-clock timeout, idle timeout, the post-exit reap, and the kernel's
signal and exit handlers), the runner also writes `1` to the cgroup's `cgroup.kill`, which
SIGKILLs every process in it, and then removes the cgroup. A kernel that is SIGKILLed
leaves its cgroups behind; the next kernel started in the same cgroup kills whatever is
still in them and removes them. It treats a cgroup as left behind when no running process
has both the pid and the start time in its name, so a dead kernel's cgroup is reaped even
after another process has been given its pid
([#81](https://github.com/theaiteam-dev/conduit/issues/81)).

The cgroup does not contain a command that moves itself out on purpose. Descendants run as
the kernel's user, and that user can write the parent cgroup's `cgroup.procs` (the
requirement below), so a command that writes its own pid there leaves the invocation's
cgroup and survives `cgroup.kill`. The mechanism covers commands that detach the ordinary
ways, which is what Claude Code's Bash tool and backgrounded shell jobs do. It is not a
boundary against a harness that sets out to evade it; the container is that boundary.
A harness run with `run_as` cannot do this: the parent cgroup belongs to the kernel's user,
so the write is refused, and `cgroup.kill` reaches the child whatever user it runs as
([Running the child as another user](#running-the-child-as-another-user-run_as)).

This requires:

- Linux with the cgroup v2 (unified) hierarchy mounted at `/sys/fs/cgroup`;
- kernel 5.14 or later, for `cgroup.kill`;
- write access, for the user the kernel runs as, to the cgroup the kernel runs in. A
  systemd user session provides this: processes started from a login shell run in a
  cgroup the user owns. No controllers are enabled on the created cgroups.

The kernel checks this once per process, by creating a probe cgroup, moving a real process
into it, and killing it through `cgroup.kill`. `conduit doctor` reports the result as the
`process-containment` probe.

**The process-group kill, always.** Each child is also its own process group (it is
spawned detached), and every kill path still SIGKILLs the group. Where cgroups are
available this is a second mechanism alongside `cgroup.kill`; where they are not, it is the
only one.

**Where cgroup containment is unavailable** (no cgroup v2, an older kernel, or a read-only
or root-owned `/sys/fs/cgroup`, which is the default in a Docker or Podman container), the
kernel falls back to the process-group kill alone. It does not refuse to run. It prints a
warning naming the reason once per process, and `conduit doctor` reports
`process-containment: ok — warning: process group only (<reason>)`. On such a host the
process-tree guarantee is weaker: **a command that calls `setsid`, which includes every
command Claude Code's Bash tool runs, can outlive its invocation.** The container boundary
is then what bounds it, and a stopped container takes it down.

**Where it stops working during a run**, for example because the host made the kernel's
cgroup read-only, the kernel does not fall back. A deterministic command that cannot get
its own cgroup is not run. Its card is held at that station with the cause `setup_failed`
(`what: containment`) and the reason, no execution attempt is spent, and other cards
continue. This is the same in the kernel and in a pooled worker, which also refuses a
station when it cannot use the cgroup its kernel uses. A harness call that cannot get a
cgroup is a failed attempt like any other.

Inside a container, the mechanism needs a writable cgroup namespace and a cgroup the
kernel's user owns. The next section sets up both.

The kernel's own tests require the cgroup mechanism in CI
(`CONDUIT_REQUIRE_CGROUP_CONTAINMENT=1`); on a development host without it, the tests that
need it are reported as skipped with the reason.

### Starting a container with `conduit-entry`

The engine image includes `conduit-entry`, a start script for deployments that want cgroup
containment or `run_as`. It is not the default entrypoint. Start the container as root and
name it:

```sh
# Rootless Podman, which deployment-hardening.md recommends
podman run --systemd=always --stop-signal=SIGTERM \
  --user root --entrypoint conduit-entry <image> doctor

# Docker 28 or later
docker run --security-opt writable-cgroups=true \
  --user root --entrypoint conduit-entry <image> doctor
```

The arguments are `conduit` arguments, as with the default entrypoint. For a listener that
runs as a service, [`examples/deploy/`](../examples/deploy/README.md) has these settings,
with only the capabilities the script needs, for Compose (`compose.conduit-entry.yaml`) and
Quadlet.

- **`--systemd=always`** mounts the container's own cgroup read-write. It also makes
  `podman stop` send SIGRTMIN+3, which ends the engine at once instead of letting a listener
  shut down, so set `--stop-signal=SIGTERM` with it. Podman refuses it together with
  `--init`, which is not needed here.
- **Docker** mounts `/sys/fs/cgroup` read-only unless `writable-cgroups=true` is set. Older
  versions make it writable only with `--privileged`, which removes more isolation than this
  recovers. Without a writable cgroup, expect the fallback.

**Started as root, the script:**

1. creates a cgroup below the container's own, gives it to `conduit` and moves itself in;
2. sets `HOME` to `conduit`'s home if the runtime set it to root's;
3. becomes `conduit` through `setpriv`, with `no_new_privs`, and with `CAP_SETUID` and
   `CAP_SETGID` as its only capabilities, for [`run_as`](#running-the-child-as-another-user-run_as);
4. starts the engine, under `tini` when it is PID 1.

Each step replaces the last process, so no root process of the script remains. Under rootless
Podman the container's root is the unprivileged host user. If the cgroup cannot be set up, the
script says so on stderr and starts the engine anyway: `conduit doctor` reports the fallback
and a station with `run_as` holds its card. If it cannot switch to `conduit`, the engine does
not start.

**Started as any other user**, it only starts the engine, under `tini` when it is PID 1.

**What stays root.** With `--init`, the runtime's own init is PID 1 and runs as root for as
long as the container does. Leave `--init` out. `docker exec` and a `HEALTHCHECK` also run as the
container's user, which is root here: pass `--user conduit` to `exec`, and start a health
check's command with `setpriv --reuid=conduit --regid=conduit --init-groups --inh-caps=-all
--bounding-set=-all --`.

**What the engine could still do.** With `CAP_SETUID` a compromised engine can become uid 0 in
the container and change files root owns, the engine's source included unless the root
filesystem is read-only. It gains no other capability by doing so. `run_as` needs the grant;
without it, a station with `run_as` holds its card.

**What the caller can influence.** The script names every program by absolute path and reads
one variable, `HOME`, which only the engine receives. Neither `PATH` nor an argument can
choose what runs as root. Two things are outside its control. Loader variables such as
`LD_PRELOAD` act on any dynamically linked program, this script's shell included, before its
first line. Whoever can mount files over the image can replace the script. Both belong to
whoever writes the container's configuration, who can also choose another entrypoint.

CI runs `scripts/test-container-entry.sh`, which tests the script under Docker and rootless
Podman.

## Write confinement of overlapped calls

A station that declares `overlap: true` runs several cards' harness calls at once
([ADR-0012](../adr/0012-overlapping-ungated-harness-calls.md)). Their integrity diffs
attribute a touched path inside a sibling's owned paths to that sibling, so on its own the
diff cannot tell a sibling's own write from one another member made there. Each member of an
overlap batch therefore runs its whole process tree under Landlock, an unprivileged Linux
security module ([ADR-0013](../adr/0013-os-enforced-write-confinement-of-overlapped-harness-calls.md),
[#122](https://github.com/theaiteam-dev/conduit/issues/122)).

**Mechanism.** The adapter's spawn runs the CLI through `llexec`
([`native/llexec/llexec.c`](../native/llexec/llexec.c)), a small static helper, after the
cgroup wrapper: the shell joins the invocation's cgroup and execs `llexec <writable
paths> -- <cli>`, and `llexec` creates a Landlock ruleset that handles the write-type file
rights of the highest ABI the kernel reports, grants them beneath each writable directory,
and only write and truncate on a writable path that is a file, sets `no_new_privs`,
restricts itself, and execs the CLI. Reads and executes are not handled, so they stay
allowed everywhere. The ruleset is inherited by every descendant and cannot be
removed, so a Bash-tool command that calls `setsid()` stays confined. A write outside the
set fails with `EACCES` (`Permission denied`) and changes nothing. `llexec` never runs the
CLI unconfined: if it cannot open a writable path or apply the ruleset, it prints a line
starting with `llexec:` and exits 121 before the exec, and the call fails as a spawn failure
does.

**The writable set** of one call is the card's canonical `owned_paths` (each must exist
when the batch is admitted, or the card runs on the serial path), a per-call temp dir,
the adapter's run-scoped config dirs, and `/dev`. Per adapter:

| Adapter | Run-scoped dirs granted | Env pointed into the per-call temp dir | How the set was established |
|---|---|---|---|
| `agent-sdk` | `CLAUDE_CONFIG_DIR`, created for every confined call whatever `_ISOLATE_CONFIG` says | `TMPDIR`, `TMPPREFIX`, `XDG_CACHE_HOME`, `XDG_STATE_HOME` | strace of `claude -p` 2.1.296, then a live confined call through the adapter |
| `codex-app-server` | `CODEX_HOME` (run-scoped on every call) | `TMPDIR`, `TMPPREFIX`, `XDG_CACHE_HOME`, `XDG_STATE_HOME` | a live confined call through the adapter (codex 0.161.0) under strace |
| `opencode` | the run-scoped root holding `HOME` and the four XDG dirs | `TMPDIR`, `TMPPREFIX` | a live confined call through the adapter (opencode 1.15.10, `openai/gpt-4.1-mini`) under strace |

In each live call the agent wrote its own output file with its file tool and then ran
`cp` into a sibling's dir; the copy failed with `Permission denied`, and strace showed no
other refused write except the ones below. What the Claude Code CLI writes outside its
config dir: version locks under `$XDG_STATE_HOME/claude/locks` and logs under
`$XDG_CACHE_HOME/claude-cli-nodejs`, which default to the operator's home, hence the XDG
variables; here-document files from its zsh, named with the filename prefix `$TMPPREFIX`
(default `/tmp/zsh`, so `/tmp/zshXXXXXX`; the adapters set it to `<per-call temp dir>/zsh`,
a prefix and not a directory);
and a unix socket under `/tmp/cc-socks-<uid>`, which is refused, and the call works without
it. The `.credentials.json` in a run-scoped config dir is a link to the operator's file, so a
refreshed OAuth token written through the link would be refused. No refresh happened in the
verification runs.

**Detection.** The kernel decides once per process whether confinement is available. It
finds the helper (`CONDUIT_LLEXEC`, which must name an executable file; else
`native/llexec/build/llexec` in a source checkout, built by `bun run build:llexec`; else
`llexec` on `PATH`, where the engine image installs it), asks it for the Landlock ABI, and
runs a real write test through it: a write inside the writable path must succeed, and
creating a file outside it, truncating an existing file outside it, and hardlinking that
file into the writable path must each be refused. The same commands first run unconfined
and must all succeed, so a refusal comes from Landlock and not from an unwritable scratch
dir. `conduit doctor` reports the result as the `write-confinement`
probe. When the probe fails, every card of an `overlap: true` station runs on the serial
path, its spans carry `overlap_fallback: "write confinement unavailable: <reason>"`, and the
run warns once. No overlapped call runs unconfined. An adapter without `canConfineWrites`
is treated the same way, with its own reason.

This requires Linux 6.2 or later (Landlock ABI 3) with `landlock` in the active LSM list
(`/sys/kernel/security/lsm`). ABI 3 is the first that checks `truncate(2)`; on ABI 1 or 2 a
confined member could empty a sibling's file and the diff would attribute it to the
sibling, so the probe reports confinement unavailable there ("the kernel reports Landlock
ABI 2, and overlap needs ABI 3 (Linux 6.2 or later)") and the cards run serially. `llexec`
itself works from ABI 1 (Linux 5.13); under ABI 1 it refuses every cross-directory rename or
link, even inside the writable paths. A default Docker container allows the Landlock syscalls: the engine image
probe passes in one (Docker on a 6.8 host kernel). Docker Desktop's VM kernel was not
checked. CI builds the helper and sets `CONDUIT_REQUIRE_LANDLOCK=1`, so the
write-confinement tests fail rather than skip if the runner loses Landlock; on a
development host without it they are reported as skipped with the reason.

**Evidence.** The containment conformance suite runs a write-confinement case for every
adapter with `canConfineWrites`, through its real spawn path, with a stand-in binary
([`src/worker/landlock-write-fixture.sh`](../src/worker/landlock-write-fixture.sh)) that
tries `cp`, `mv` and a symlink into a sibling's dir, a `setsid` child writing there, and an
append to a shared project file. Every one must be refused while the call's own dir, its
`TMPDIR` and its run-scoped config dirs stay writable; a control case runs the fixture
unconfined and requires the sibling writes to land.

**Not covered:**

- Metadata. `chmod`, `chown`, `utimes` and extended attributes are not Landlock write
  rights, so a member can change a sibling's file modes or times, though not its contents.
- Writes made on the call's behalf by a process that is not confined, such as a daemon
  reached over a socket.
- Network egress (see [Network posture](#network-posture-full-egress-in-v1)).
- Reads. Everything the kernel's user can read stays readable.
- `/dev`. The whole of `/dev` is writable, so a member can write `/dev/shm` entries a
  sibling created and any device file the kernel's user can open. None of it is a
  sibling's `owned_paths` (ADR-0013 records why `/dev` is not narrowed).
- Serial calls, gate critics and deterministic stations. They run as before, with the
  integrity diff as the backstop.

**Stale run-scoped temp dirs.** The per-call temp dir (`conduit-call-tmp-`) and the
adapters' run-scoped dirs (`conduit-claude-config-`, `conduit-codex-home-`,
`conduit-opencode-`) live in the OS temp dir, and the last three can hold a link to the
operator's credentials. Each adapter removes them on every exit path, but a kernel that is
SIGKILLed or crashes runs no cleanup. Each dir is therefore named
`<prefix><pid>-<start time>-<random>` after the kernel that made it, the same owner tag the
cgroups carry, and the first `runExecutor` in each kernel process removes the dirs under
those prefixes whose owner is gone, by the same rule as the cgroup sweep
(`worker/stale-temp-dirs.ts` `sweepStaleRunScopedDirsOnce`, which runs
`sweepStaleRunScopedDirs` once per process). It keeps this kernel's own dirs, a
live owner's, an owner it cannot decide about, and untagged names, which is what a host
without `/proc` produces. Removal drops a credentials link without touching its target, and
a dir it cannot remove, such as another user's, is skipped. Under `run_as` the dirs belong
to the `run_as` user, so the sweep skips them and a SIGKILLed kernel leaves them, holding
that user's copy of the credentials, until someone removes them as that user or as root.

## Running the child as another user (`run_as`)

By default a harness child runs as the kernel's user. Everything that user can read, the
child can read, and everything it can write inside or outside the project root, the child
can write until the MARK_DONE check catches it. `run_as` runs the child as a second login
instead ([#181](https://github.com/theaiteam-dev/conduit/issues/181)). It is set per
station with `worker.run_as: <login>`, or for every harness station with the engine
variable `CONDUIT_HARNESS_USER`; the station's value wins, as for `model`. With neither
set, nothing below runs and a call is made exactly as before. Every shipped adapter
supports it. An adapter that does not declare `canRunAs` is rejected at load
(`HARNESS_ADAPTER_CANNOT_RUN_AS`) or at boot when the engine default would reach it.
A station may set `run_as` and a keyed session (`worker.session.key`) together; the
session's files then belong to the login ([Keyed sessions under `run_as`](#keyed-sessions-under-run_as),
issue #182). `run_as` is not part of the binding stamp.

**The switch.** The child is started through util-linux `setpriv`, after it joins its
cgroup and before Landlock: `setpriv --reuid --regid --init-groups --inh-caps=-all
--ambient-caps=-all --no-new-privs`. Real, effective and saved uid and gid become the
login's, the supplementary groups become the login's own, inheritable and ambient
capabilities are cleared, and `no_new_privs` is set, so nothing the child runs, a setuid
binary included, can gain privilege. `HOME` is the login's home.

**What it adds to the profile.** Tested in the engine image, per adapter, by the run_as
cases of the containment conformance suite, and by `src/worker/run-as.container.test.ts`:

- The child cannot read the kernel's `/proc/<pid>/environ`, nor any other process of the
  kernel's user, including a deterministic station running at the same time (one of the
  two limits of the non-dumpable flag above).
- The child cannot read a file the kernel's user wrote with mode 0600, or a directory with
  0700. This covers the state DBs and the operator's credentials when their modes are set
  that way.
- The child can write the card's owned paths, and the OS refuses every other write in the
  project root that has not been granted (below) before the MARK_DONE check runs. The
  check is unchanged and stays the backstop. Before each call the kernel gives each file
  and directory it owns under the owned paths to the login's primary group, adds group
  read and write (and search and setgid on directories), and leaves the rest of the
  project root alone. Declared outputs must lie inside the owned paths
  (`output_scope: owned_dir` does this); otherwise the card holds before the call,
  because the child could not write them. An owned path may not be the project root, nor
  contain the files `CONDUIT_STATE_DB`, `CONDUIT_JOURNAL_DB` or `CONDUIT_DB` name, because
  the grant would give the login's group those files; the card holds with a sentence
  naming the path. After the call the kernel reads each declared
  output without following links: the owned path and every directory below it are opened
  with `O_NOFOLLOW` through their parent's descriptor, and the output must be a regular
  file. A child that leaves a symlink where an output belongs, to a file only the kernel
  can read, gets the output treated as missing.
- The login's groups are the child's groups (`--init-groups`), and the grant gives the owned
  paths to its primary group. Use a dedicated login with its own primary group that no other
  account is in, and no supplementary group that confers privilege (`docker`, `sudo`, `wheel`,
  `adm`): any member of that primary group can write every owned path granted to it, and the
  child holds every group the login has. `conduit doctor` checks that the kernel's user is in
  the group, not who else is.
- The grant never follows a path twice, because a child of the same login can write
  directories granted earlier and swap an entry for a symlink at any moment. Each entry
  is opened with `O_NOFOLLOW` through its parent's descriptor, checked with `fstat`, and
  changed with `fchown` and `fchmod` on that descriptor, and the owned path is reached
  from the canonical project root one component at a time the same way. It skips
  symlinks, entries that are neither files nor directories, entries another user owns,
  and files with more than one hard link. It holds the card, with a sentence, when an
  owned path lies outside the project root or passes through a symlink, or when the
  kernel cannot open one of its own entries. The container suite swaps a file and a
  directory for symlinks between the check and the change and shows the targets
  outside the owned path keep their group and mode.
- The child runs under umask 002, so what it creates in an owned path is group-writable
  and its directories keep setgid. The kernel's user, a member of the group, can change
  and remove it afterwards, as later stations and workspace cleanup need.
- The child cannot move itself out of its cgroup, so `cgroup.kill` ends every process it
  started, including one that called `setsid()` and ignores SIGTERM.
- The child holds no capabilities and cannot signal the kernel or its other children.

**What it does not change.**

- **Network egress.** Unchanged; [#173](https://github.com/theaiteam-dev/conduit/issues/173)
  tracks it.
- **Reads of anything world-readable**, which includes a project root with the usual 0644
  and 0755 modes. `run_as` separates writes and the kernel's private files; set modes on
  anything else the child must not read.
- **Writes anywhere world-writable**, such as `/tmp`, and anything the login itself owns.
- **Two children run as the same login** can read each other's environment and files.
- **Grants last.** A grant is not revoked after the call, and every granted owned path
  shares the login's group. A child run as that login can therefore write any owned path
  granted earlier, another card's included, in this run or an earlier one. The OS refuses
  a write into a sibling card's dir only while that dir has not been granted.
  A regular file with more than one hard link in an owned path is not granted and stays
  read-only to the child: another link to it could sit outside the owned path, and a
  child could have made the link itself to a kernel-owned file, so granting it would
  grant that file.
- **Gate critics** still run as the kernel's user: the critic writes `verdict.json` at the
  project root, which the switch would refuse. Deterministic stations run as the kernel's
  user, as before; one that must switch users itself declares `worker.switch_caps: keep`
  ([below](#a-deterministic-station-that-switches-users-itself-switch_caps)).
- **Token refresh.** A link to the operator's credentials would only work if the login could
  read the operator's file, so the kernel copies it instead: it reads `.credentials.json`
  (Claude) or `auth.json` (Codex) and writes a 0600 copy, owned by the login, into the
  call's run-scoped dir. The operator's file keeps its owner and mode. A token the child
  refreshes is written to the copy and lost with it. If the provider rotates refresh
  tokens on use, a refresh made from the copy could also leave the operator's stored
  login unable to refresh; this has not been measured. Under `run_as`, authenticate with
  an allowlisted token or key variable (`CLAUDE_CODE_OAUTH_TOKEN` or `ANTHROPIC_API_KEY`,
  `OPENAI_API_KEY` or `CODEX_API_KEY`). `conduit doctor`'s `run-as` probe prints a notice,
  not a failure, naming each adapter that would authenticate from a copy. `codex-exec`
  builds no run-scoped dir: its child reads the login's own `~/.codex`, or an allowlisted
  key.
- **Per adapter.** `claude-headless` and `agent-sdk` always construct the config dir under
  `run_as`, as if `_ISOLATE_CONFIG` were set, since the child cannot read the operator's
  `~/.claude`. Every run-scoped dir (config, `CODEX_HOME`, the opencode XDG root, the
  per-call temp dir) is created, checked and removed by a helper running as the login,
  because the kernel holds no `CAP_CHOWN`.

**What the deployment needs.** `conduit doctor` checks each item and names the one missing:
the login exists, is not root, is not in group 0, is not the kernel's own user, and has an
absolute home; `setpriv` is installed; the kernel holds `CAP_SETUID` and `CAP_SETGID` in
its permitted and inheritable sets; cgroup containment is available (`run_as` is refused on
the process-group fallback, because the kernel cannot kill another user's processes
without it); the kernel's user is a member of the login's primary group; and a process
started as the login, in a new session with SIGTERM ignored, is ended by `cgroup.kill`.
When the state DB is a file, it also makes the login's directory for a scratch session key
under `harness-sessions/`, has the session helper write and read a file in it as the login,
and removes it, so a keyed station that could not keep its session is named before a run
(issue #182). A station whose `run_as` fails any of these holds the card with the same
sentence. To set it
up in a container, add the login in an image built from the engine's:

```dockerfile
FROM <image>
USER root
RUN useradd --system --create-home --shell /bin/false conduit-agent && \
    usermod -aG conduit-agent conduit
USER conduit
```

and start it with [`conduit-entry`](#starting-a-container-with-conduit-entry), which grants
the capabilities and the cgroup:

```sh
podman run --systemd=always --stop-signal=SIGTERM --user root --entrypoint conduit-entry \
  -e CONDUIT_HARNESS_USER=conduit-agent <image> doctor
```

The kernel takes the two capabilities out of its ambient set at start and
raises them only around a spawn that switches, so other children, deterministic stations
and gate critics included, start with none. The one exception is a deterministic station that
declares `worker.switch_caps: keep` (next section). They stay in the kernel's permitted and
inheritable sets; a child without `run_as` that executed a file carrying inheritable file
capabilities could still gain them. The engine image has no such file: `getcap -r /`, run
after installing `libcap2-bin` (the image does not ship it), lists none. The bounding set above limits the worst case to those two.
`scripts/run-as-container-test.sh` runs the run_as tests in the engine image this way, and
CI runs it with `CONDUIT_REQUIRE_RUN_AS=1`, so a missing prerequisite fails the job instead
of skipping.

## A deterministic station that switches users itself (`switch_caps`)

Since the kernel lowers `CAP_SETUID` and `CAP_SETGID` from its ambient set at start, a
deterministic station inherits neither. A station whose own command switches users, for
example `setpriv --reuid=<login> --regid=<login> --clear-groups --inh-caps=-all
--ambient-caps=-all -- <untrusted child>`, then fails with `setresuid failed: Operation not
permitted`, and under `no_new_privs` it has no way to get them back. Such a station declares
it ([#191](https://github.com/theaiteam-dev/conduit/issues/191)):

```yaml
- id: sandbox
  worker:
    kind: deterministic
    command: setpriv
    args: [--reuid=conduit-agent, --regid=conduit-agent, --clear-groups,
           --inh-caps=-all, --ambient-caps=-all, --no-new-privs, --, run-tool]
    switch_caps: keep
```

`keep` is the only value. The loader rejects the key on any station that is not a
deterministic station running its command (a harness child switches with `run_as`; a rank
station's command never runs) and on a platform that is not Linux, naming the station.
`conduit explain` shows `switch_caps=keep` on the station, so a reader of the flow sees which
station holds the power.

**How the grant reaches one child.** The spawn of a keyed station is made inside
`withSwitchCapabilities`, the same helper the `run_as` switch uses: both capabilities are raised
into the ambient set of the kernel thread that spawns, `Bun.spawn` creates the child, and both
are lowered again before the call returns. The raise, the spawn and the lower are one
synchronous call, so nothing else runs on that thread between the raise and the lower. Ambient
capabilities belong to the thread that raised them, so a child started from any other thread
never inherits them. A keyed station is never sent to the worker pool, whose processes start without them. The container suite starts a second deterministic station, a
harness child through the harness spawn path, and a transform call while a keyed station runs,
and each shows `CapAmb` zero.

**What the station's process holds.** `CAP_SETUID` and `CAP_SETGID` in its ambient,
permitted and effective sets. Its inheritable and bounding sets are the kernel's, and it keeps
`no_new_privs` when the kernel has it. Beyond the kernel's own permitted and inheritable sets,
it holds only the two capabilities above; its ambient set holds them although the kernel's does not.

**What it is trusted with.** The station can become any user, root included; with the
recommended `--bounding-set=-all,+setuid,+setgid`, a process that becomes root holds at most
those two capabilities. It runs as the kernel's user until it switches, with everything that
user can read and write. Its own code is responsible for dropping both capabilities before it
starts anything untrusted. For a station that runs as a non-root user, `setpriv
--inh-caps=-all --ambient-caps=-all` does that, and `--no-new-privs` stops the child gaining
any back. That recipe is not enough for a station that is root: an exec as root takes the new
permitted set from the bounding set, which still holds both, so a root station must switch to
a non-root user before it execs anything untrusted (a switch to a non-root uid clears the
permitted and effective sets, unless the process set `PR_SET_KEEPCAPS` first, which keeps the
permitted set across the switch; the station's code must not set it). A keyed station that execs an untrusted program without
dropping them hands that program the power to become any user. Put the key on
as few stations as possible, and keep their commands fixed in the flow.

**Ending what the station starts.** A deterministic station gets a cgroup when the host has one,
and at a timeout the kernel ends everything in it with `cgroup.kill`, whatever user a process runs
as. Without cgroup containment only the process-group kill is left: a descendant that switched to
another user cannot be signalled by the kernel's user, the failed signal is ignored, and that
process outlives the station and its timeout. The key is still accepted there, because the
deployments it is for include hosts with no delegated cgroup. The station's own code must end
what it starts as another user, or the deployment must provide cgroup containment. `conduit
doctor <flow>` keeps `switch-caps` ok in that case and adds a notice saying so.

**When the kernel does not hold them.** Before the first attempt, and before an effectful
station writes its outbox intent, the executor checks that the kernel holds both in its
permitted and inheritable sets. Otherwise the card holds with a sentence naming the station and
what is missing, and no attempt is spent. A raise that still fails at the spawn holds the card
the same way and discards the unfired intent. `conduit doctor <flow>` adds a `switch-caps`
probe when a station declares the key: Linux, both capabilities held, and a child started with
them raised holds both in its ambient set. Grant the capabilities as for `run_as` above.

## The child's configuration surface

A harness CLI assembles its behaviour from configuration it finds, not only from the
argv and env the kernel builds. For `claude -p`, allowlisting `HOME` (which subscription
auth needs) hands the child the operator's `~/.claude`: installed and skills-dir plugins,
user agents, `settings.json` and its hooks, the user `CLAUDE.md`, and the account's
claude.ai MCP connectors. That surface differs between operators, is not in `flow.yaml`,
and is not in the binding stamp, so two operators resuming the same flow at the same stamp
can get different child behaviour.

**Default: inherited.** With no extra configuration, a `claude-headless` station with
`HOME` allowlisted runs with the operator's user-level Claude configuration. This is the
behaviour before issue #29, kept so existing deployments do not change underneath their
operators.

**With `CONDUIT_HARNESS_CLAUDE_HEADLESS_ISOLATE_CONFIG=1`: constructed.** Each invocation
gets a `CLAUDE_CONFIG_DIR` the adapter creates, holding only a symlink to the operator's
`.credentials.json` (or nothing, when an auth variable such as `CLAUDE_CODE_OAUTH_TOKEN` is
allowlisted), and `--strict-mcp-config`. The directory is deleted when the invocation ends.
Verified against `claude` 2.1.282: subscription auth works, and the child loads no user
plugin, user agent, user settings or hooks, user `CLAUDE.md`, or MCP server. Plugins and
agents then come only from what engine config declares with
`CONDUIT_HARNESS_CLAUDE_HEADLESS_PLUGIN_DIRS`. The opt-in E2E test
`src/integration/harness-e2e-claude-agent.test.ts` shows an ambient agent answering when
the child can see ambient config, and a same-named `--plugin-dir` agent answering, with the
ambient one unreachable, under isolation.

A named `agent:` is part of the binding stamp in both modes: the kernel locates its
definition file in the configured plugin dirs and folds the name and the file's SHA-256
into `prompt_template_version`, and a station whose agent it cannot locate holds rather
than runs. A `--plugin-dir` plugin takes precedence over an installed plugin of the same
name, so without isolation the declared agent is still the one that runs; the rest of the
operator's configuration still loads alongside it.

What isolation does **not** fence, stated so the claim stays narrow:

- **The project root's own configuration.** `CLAUDE.md`, `.claude/settings.json` and
  `.claude/agents/` inside the project root still load. They belong to the project the flow
  operates on rather than to the operator, but they are not hashed into the stamp either.
- **Account-level state.** The CLI fetches account state into the run-scoped dir as it
  runs, including account-synced skills (observed: `anthropic-skills:*` appearing on a
  second invocation against a reused dir). That content follows the logged-in account, not
  the machine. A fresh dir per invocation keeps most of it from arriving, since it is
  synced in the background; the kernel does not guarantee that.
- **Built-in skills and agents** that ship with the CLI binary, and admin-managed (policy)
  settings, which apply regardless of the config dir.
- **Other plugin files.** Only the agent's definition file is hashed. A changed skill, hook
  or command inside a plugin dir does not move the stamp.
- **Token refresh.** The CLI replaces `.credentials.json` with an atomic rename that does
  not follow the symlink, so a token refreshed inside the child is discarded with the
  run-scoped dir and the operator's file keeps the old token. A long-lived
  `CLAUDE_CODE_OAUTH_TOKEN` on the allowlist avoids this.
- **`codex-exec`.** No equivalent fence exists for codex-exec yet; its allowlisted `HOME`
  still exposes the operator's codex configuration.
- **`codex-app-server`.** It is always constructed, with no opt-out: every invocation gets a
  `CODEX_HOME` holding an empty `config.toml` and a symlink to the operator's `auth.json`, and
  `HOME` reaches the child only when the allowlist names it. The link is used instead of a copy
  so that a refreshed login token is written to the operator's file if Codex rewrites
  `auth.json` in place. Whether it does was not observed, because no token refresh happened in
  any run. If Codex replaces the file instead, the link is lost with the directory, as for
  Claude above. An allowlisted `OPENAI_API_KEY` or `CODEX_API_KEY` avoids the question.
- **`opencode`.** It is always constructed, with no opt-out: the four XDG directories are
  run-scoped and only the model provider's credential entry is passed in, as
  `OPENCODE_AUTH_CONTENT`. A credential the child refreshes is not written back to the
  operator's `auth.json`.

## Keyed sessions on `agent-sdk`

A station with `worker.session.key` (issue #180, `agent-sdk` only) continues one Claude
Code session per key across invocations. The kernel keeps two things per key:

- **The session id**, in the state DB table `harness_sessions`, keyed by flow name,
  station id and the key's resolved values. The same row holds the lease that lets only
  one invocation use a key at a time.
- **The session's files**, next to the state DB in `harness-sessions/<hash>/`, where
  `<hash>` is the first 32 hex digits of the SHA-256 of the flow, station and key.
  `key.json` in that directory names the flow, station and key it belongs to, so an
  operator can find a key's files without computing the hash. `session/projects/<cwd
  slug>/` holds the transcript, `<id>.jsonl`, and the `<id>/` directory of its subagent
  transcripts, as Claude Code writes them. Nothing else from the config dir is kept:
  no credentials, settings, plugin or account state.

**Who can read them.** Directories are created mode 0700 and files 0600, owned by the
kernel's OS user. Any process running as that user can read them, which includes every
harness child: a transcript holds the whole conversation, including tool output, so
whatever a call read (file contents, command output, an echoed secret) is on disk until
the key is dropped. During a keyed call the kernel copies the key's `projects/` tree
into the call's run-scoped `CLAUDE_CONFIG_DIR`, so the child reads its own session there,
and copies the transcript back when the call ends; the run-scoped dir is deleted as for
any isolated call. A keyed call always gets a run-scoped config dir, whatever
`CONDUIT_HARNESS_AGENT_SDK_ISOLATE_CONFIG` says, so it loads no operator plugin, user
agent, user settings or user `CLAUDE.md`. Under `run_as` the files are the login's
instead; see [Keyed sessions under `run_as`](#keyed-sessions-under-run_as).

**What resuming carries.** A resumed session replays every earlier turn for the key.
Text a previous call took in, such as an issue body, is part of every later call's
context until the key is dropped; it is not re-checked by the gate, which sees tool
calls, not context. Size and cost grow with the transcript: the `usage` event's
`contextTokens` reports the last request's context size, so a flow can watch it.

A re-invoked call sends its prompt again into the resumed session. After a rate-limit
park, the session already holds the parked attempt's prompt and whatever the model did
before the cap, and the re-invocation adds the same prompt as a new turn. The same holds
for a retry after a failed attempt, since a failed call's session is kept too. Write a
keyed station's prompt so that seeing it twice in a row is harmless, for example by
saying what to do when the work is already done.

**Lost and refused sessions.** When the stored transcript is missing, or the CLI refuses
the resume ("No conversation found with session ID"), the call starts a fresh session,
journals a `lifecycle session-lost` event and continues; the new id replaces the old.
When the kernel cannot keep a call's session (the copy back failed, or the config dir
held no regular transcript for the reported id), it journals `lifecycle session-not-kept`
after the call's `end`; the stored session stays as it was, so the key's next call
resumes the older one, and the call's own outcome does not change.

**Links in the config dir.** The child writes the run-scoped config dir, so the kernel
treats every path in it as untrusted. Both copies keep only regular files and real
directories: entries are inspected with `lstat`, files are opened with `O_NOFOLLOW` and
checked on the open descriptor, and a symlink, FIFO, socket or device is skipped, never
followed. A transcript that is not a regular file counts as no transcript. Modes are set
only on the copies the kernel creates. One race remains: a directory can be swapped for a
link between its `lstat` and the read of its entries, because Node has no `openat` walk;
it needs a process of the child's still running after the call, which containment kills
except for a `setsid` descendant under the process-group fallback. The copies under
`run_as` do not have this race (below).

**How a resumed call is billed.** On `--resume` the CLI reports `modelUsage` and
`total_cost_usd` as the whole session's running totals, earlier invocations included. The
kernel stores a billing baseline, `baseline.json` (0600, read back under the same no-link
rule and parsed as untrusted), beside the transcript and replaced in the same rename: what
it has billed for the session so far. A resumed call is billed the reported totals minus
the baseline, per model and token class and for cost, floored at zero; a model new to the
session is billed in full. The baseline sits in the key's directory, which a harness child
running as the same OS user can write: a serial child that rewrites it can lower or raise
what the next resumed call is billed, so a keyed session's budget figures are not
tamper-proof against the child. A fresh session, including the one after `session-lost`, starts
from zero. A call that ends without a result message (a park, a timeout, a crash) reported
nothing and is billed nothing, and it leaves the baseline as it was, so the next resumed
call's difference includes what the interrupted turn spent. A resumed call with no readable
baseline journals `lifecycle session-baseline-missing` and is billed its own requests (each
assistant message's usage, once per request), which leaves out the side-task requests only
`modelUsage` reports; its cost is the reported total scaled by its share of the reported
tokens, or unknown when the result has no token breakdown to scale by. The returned usage, the budget folds and the journaled usage event all get the
billed figure. The baseline never enters the child's config dir.

The CLI restores a session's totals on `--resume` from a cost entry it writes into the
transcript, and the transcript is the child's: a child that rewrites or truncates it
between calls lowers the totals the next resumed call reports. When a resumed call's
reported cost, or any token class or cost of a model the baseline holds, is below the
baseline, or a model of the baseline is missing, the baseline does not describe the
session. The call is billed its own requests, as when the baseline is missing, and
journals `lifecycle session-totals-backwards`; its result's totals become the next
baseline. This holds with and without `run_as`. It does not catch a rewrite that leaves
every total at or above the baseline: a child with a write tool or a shell can raise the
restored totals to just under what an honest call would report. The call is then billed the
raised total minus the baseline, which can be near zero, so it is under-billed by up to its
own spend. A station whose child has no write
tool and no shell is not exposed. Tracked in issue #190.
`conduit session drop <flow> <station> <key part>...` removes a key's id and files, and
is refused while an invocation holds the key.

### Keyed sessions under `run_as`

Under `run_as` the call's run-scoped config dir belongs to the login, mode 0700, so the
kernel can neither copy a transcript out of it nor stage one into it (issue #182). The
key's files then live in a directory the login owns, and a helper the kernel starts as the
login moves them. The key's directory gains two entries:

| Path | Owner | Mode | Holds |
|------|-------|------|-------|
| `harness-sessions/` and `harness-sessions/<hash>/` | kernel | 0700 | as above |
| `<hash>/run-as/` | kernel, group = the login's primary group | 0710; 01730 while a login's directory is made or removed | one directory per login |
| `<hash>/run-as/<uid>/` | the login | 0700 | `session/projects/<cwd slug>/<id>.jsonl` and `<id>/`, files 0600, directories 0700 |
| `<hash>/run-as-baseline.json` | kernel | 0600 | the billing baseline |

The login's directory is made by the same function that makes every other directory a
`run_as` child writes, as the login, before the call and while the key's lease is held. A
directory that cannot be made (the kernel's user is not in the login's group, or the
helper cannot run) holds the card with a sentence naming the login, and `conduit doctor`
checks it beforehand. An entry already at `run-as/<uid>` that is a symlink, not a
directory, or another user's is refused before anything runs as the login, so nothing
acts on what a link points at, and the card holds with the same sentence.

**How the files move.** The helper is `src/worker/run-as-session-helper.ts`, run by the
kernel's `bun` through the same switch as the child, with its working directory set to
`<hash>/run-as/`. The directory change is made before the switch, so the helper starts
inside a directory the login can search but could not reach by name: every directory above
it is the kernel's, mode 0700. Before it opens anything the helper makes itself
non-dumpable (`prctl(PR_SET_DUMPABLE, 0)`), which closes its `/proc/<pid>/cwd` and
`/proc/<pid>/fd/` to other processes of the login, and it refuses to run if that fails.
`execve` makes a process dumpable again, so the time Bun takes to start and load the
helper, before that call, stays open. Before the call it copies the stored session into the
config dir; after the call, on every path, it copies the session the CLI reported into a
new `session.new-*` and renames it into place. The kernel reads nothing from inside the
login's directory, and nothing from the helper but its exit status: staged, kept, no
session, or failed.

**Links.** A child of the same login can write the config dir while the helper copies out
of it (it sits in the OS temp dir), and can reach the login's directory through a
descriptor to `run-as/` (below). The helper therefore opens every entry with
`O_NOFOLLOW` through its parent's descriptor (`/proc/self/fd/<parent>/<name>`), checks it
on the descriptor it got, lists and enters directories only through descriptors, and
creates every copy through the destination's descriptor with `O_EXCL`, as the owned-path
grant does. A symlink, FIFO, socket or device is skipped, never followed, and so is a
directory swapped for a link between the helper's look and its open. The kernel never
opens a path inside the login's directory.

**Who can read a kept session.** The login, and therefore every child run as that login.
That includes children of other stations, other flows and other keys that run as the same
login: two stations that share a login and hold different keys can each read the other's
kept session. A process of the login can open the call's config dir in the OS temp dir
while the call runs. It can also open `/proc/<pid>/cwd` of a session helper in the moment
between the helper's start and its `prctl` call, and so get a descriptor to `run-as/` that
it can keep after the helper exits. With that descriptor it reaches `run-as/<uid>/` of its
own login at any time, not only while a helper runs. Give a station whose sessions must
stay apart its own login. The kernel's user can see that the login's directory exists and
remove it as the login, and cannot read inside it. A third user can read none of it:
`harness-sessions/` and `<hash>/` are the kernel's, mode 0700, and `run-as/<uid>/` is the
login's, mode 0700; a second login sharing the key holds no group on another login's
directory.

**What a login can do to `run-as/`.** It has no path to it: `harness-sessions/` and `<hash>/`
are the kernel's, mode 0700, so it reaches `run-as/` only through a descriptor it kept (see
above). Through that descriptor it can search the directory, and it cannot list it, or
rename or remove its own directory there. It can also add entries while the directory is
open (01730) to its group, which is while its own login's directory is made and while
`session drop` removes that login's directory from `run-as/`; at any other time the group
cannot write. Every member of the login's primary group has the same access to the open directory. The
kernel's user is itself a member of that group, so the group always has a second member; a
member alone reaches nothing: no path leads to `run-as/` for anyone but the kernel's user,
and a process of the login can get a descriptor to it only through the helper's `/proc`
window described above. A group member that is not the login cannot, because dereferencing
another process's `/proc/<pid>/cwd` is a ptrace access check (`PTRACE_MODE_READ_FSCREDS`,
proc_pid_cwd(5)) that a different uid fails without `CAP_SYS_PTRACE`. Keep the group free of other
accounts all the same (see the `run_as` section above).
It cannot rename or remove another user's entry (the sticky bit). An entry it adds under a
uid name is refused when that login's next call prepares its directory, so the call holds
with a sentence: a login can stop another login that shares a key from keeping a session
under it, until the key is dropped. It cannot make the kernel follow a link or read
anything: the kernel opens no path inside `run-as/` but the directory itself. It takes
`lstat` of the entries there, to refuse a link or another user's entry under a uid name, and
opens nothing it finds. `session
drop` removes every entry that is not the kernel's as its owner.

**Billing under `run_as`.** The baseline stays the kernel's, in `run-as-baseline.json`
beside the login's directory, so a child cannot rewrite it. It is written before the
helper's copy and moved into place only after the copy is in place. A helper that ends with
anything but success or "no session" (a non-zero exit, a signal, a spawn error) leaves the
kernel unable to tell whether the new session was installed, so the kernel removes the
baseline too: the next resumed call journals `lifecycle session-baseline-missing` and is
billed its own requests, which is right whether or not the swap happened. The child cannot
write the baseline. The transcript is still the login's, and the CLI restores the totals it
reports from it, so a child can lower them (caught, and billed from the call's own
requests, as described above) or raise them to just under what an honest call would report
(not caught; issue #190). Every other billing rule above is unchanged.

**Failures.** A stage that fails partway is removed by the helper (and again by the
kernel, as the login, if the helper died first), and the call starts a fresh session with
`lifecycle session-lost`. A keep that fails journals `lifecycle session-not-kept` and removes
the baseline, because the stored session may or may not be the new one; the call that
follows resumes with `session-baseline-missing`. Neither changes the call's outcome.
Neither copy has a size limit, in either direction, and the login's directory is on the
state DB's filesystem; a bound is tracked with issue #188.

**Turning `run_as` on or off, or changing the login.** A session is kept where the mode it
ran in keeps it: by the kernel in `<hash>/session/` without `run_as`, and in
`<hash>/run-as/<uid>/` with it. The other mode does not look there, so the first call
after `run_as` is turned on or off for a station, or after its login changes, starts a
fresh session with `lifecycle session-lost`, and the new session's id replaces the stored
one. Nothing is migrated, and nothing throws. The files of the earlier mode or login stay
until the key is dropped.

**Dropping.** `conduit session drop` removes every entry under `run-as/` that is not the
kernel's as the login that owns it, whatever its name or type (`rm -rf` as that login
removes a link, not what it points at), then the rest of the key's directory. It reads
`run-as/` again after each pass, and fails with a sentence if entries are still appearing
after four. That needs `CAP_SETUID` and `CAP_SETGID`,
as the kernel has; a `session drop` run without them fails and keeps the stored id. A key
with more than one login's directory can lose some of its files before a removal fails, so
the message says some files may already be gone and asks for the drop to be run again.

## Network posture: full egress in v1

**Harness stations have full network egress in v1.** This is stated plainly, not implied
away: v1 does **not** attempt kernel-level egress restriction for `kind: harness`. The
harness needs to reach its own model provider, and research-style tools (web fetch, web
search) need to reach the open web, so a plain `unshare --net` denial would break the
harness's own purpose. A per-invocation network namespace whose only route out is a proxy
allowing the provider hosts is tracked in
[#173](https://github.com/theaiteam-dev/conduit/issues/173).

This is a deliberate departure from the Law's default-deny posture, made acceptable because
the rest of the profile holds together: the env allowlist and the non-dumpable kernel keep
the exfiltratable surface to the harness's own auth token and whatever a concurrently running
deterministic station or harness holds in its environment, the container is the operator's network-policy boundary if
one is wanted, and the journal stores artifact hashes and usage rather than raw
transcripts.

At the container level this can be restricted today:
[`examples/deploy/`](../examples/deploy/README.md#the-egress-proxy) has a proxy with a domain
allowlist, and the network or nftables rules that stop a program that ignores it. They apply
to the whole container, so every station shares one allowlist. They do not replace #173.

## Operator-owned upgrades

The checkpoint binding stamp for a harness station incorporates the **adapter name**, the
**model id**, and the **prompt version**, with a named **agent's name and definition-file
hash** folded into the prompt version when the station runs one. A change to any of them
invalidates the checkpoint and cascades downstream on resume, exactly like any other
station.

The harness **binary version is deliberately excluded** from the stamp, as are the
adapter's engine config (`_COMMAND`, `_ENV`, `_PLUGIN_DIRS` beyond the agent file,
`_ISOLATE_CONFIG`) and, without isolation, the operator's own CLI configuration. Upgrading the
installed `claude`/`codex`/harness binary on the host or in the container does not
invalidate existing checkpoints. This means **the operator owns harness upgrades and their
behavioral consequences** — if a harness upgrade changes output format or behavior
mid-flight, that's a deployment decision the operator made, not something the kernel
detects or protects against. Adapters guard against the sharpest edge of this (structured
output modes plus contract tests against recorded outputs), but a behavior change that
still parses is the operator's to notice.

## What stays the same as a transform station

Everything upstream and downstream of the tool loop is the same kernel machinery a
`transform` station gets: the atomic claim, declared inputs and typed `output_schema`
validation with coercive parsing, `check:` gates in both directions with journaled
`gate_verdict` rows and all four rework guards, per-attempt journaling (harness identity,
model, duration, artifact hashes, usage, and the binding stamp, effective
`prompt_template_version`, agent and agent definition hash that produced the attempt), wall-clock timeout (plus an optional idle timeout) and execution-attempt caps,
liveness-watchdog integration so an in-flight attempt counts as progress, and the outbox +
idempotency discipline for effectful stations. The tool loop is the only new freedom; the
contract around it is unchanged.

Declared outputs resolve the way a transform's do. By default they are collected from the
project root. With `output_scope: owned_dir`, which fan-out children use so that siblings
sharing one station definition do not overwrite one file, they are collected from the
card's `owned_paths[0]`: the kernel lists each destination path at the end of the prompt,
holds the card before running the harness if that directory is missing, outside the
project root, or escaped by an output name, and removes each declared output before every
attempt so that only a file the current call wrote is collected. SPEC §4 ("Card scope")
has the full rules.

## Recommended deployment

- Run agentic/harness flows in the [ADR-0003](../adr/0003-packaging-and-distribution.md)
  container, never bare-metal against a shared host.
- Use a **dedicated non-root container user** for agentic/harness flows, so a compromised
  or misbehaving harness process is bound by that user's OS-level permissions in addition
  to the containment profile above.
- Restrict egress at the container, because the kernel does not do this for you in v1. Use
  the proxy and rules in [`examples/deploy/`](../examples/deploy/README.md#the-egress-proxy).
- On Linux, set `CONDUIT_HARNESS_USER` (or `worker.run_as`) so harness children run as a
  second user, separate from the kernel and its files. See
  [Running the child as another user](#running-the-child-as-another-user-run_as).
