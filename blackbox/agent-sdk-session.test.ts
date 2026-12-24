/**
 * Harness journey: a keyed agent-sdk session continues across runs (issue #180).
 *
 * The real `conduit run` builds the agent-sdk adapter from engine config and
 * the adapter runs the real `@anthropic-ai/claude-agent-sdk` `query()` with
 * fake-claude-sdk as its CLI. The fake keeps its transcript under
 * `$CLAUDE_CONFIG_DIR/projects/`, resumes it on `--resume <id>` and refuses an
 * id it cannot find, as Claude Code does. Its log entry lists the prompts the
 * resumed transcript held, so a later run proves it saw an earlier run's
 * conversation.
 *
 * The station keys its session on `$.repo` and `$.number` of its input. Runs,
 * in order, each a separate `conduit run` with its own run id:
 *
 *   1. key (acme/repo, 7): a fresh session, no `--resume`.
 *   2. same key: `--resume=` with run 1's session id, and the transcript holds
 *      run 1's prompt.
 *   3. key (acme/repo, 8): a fresh session; another key sees nothing.
 *   4. key 7 after its stored transcript was deleted: no `--resume`, a fresh
 *      session, a `session-lost` row under the span in `journal inspect`, and
 *      the run completes.
 *   5. `conduit session drop` for key 7, then key 7 again: a fresh session.
 *
 * Every keyed call ran with a run-scoped CLAUDE_CONFIG_DIR, never the
 * operator's, that is gone after the run, and with `--setting-sources=`.
 *
 * BLACK-BOX: imports only the harness-flow module, the fake's types and bun:test.
 */

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import type { FakeClaudeSdkLogEntry, FakeClaudeSdkRole } from "./harness/fake-claude-sdk";
import { startHarnessFlow, type CliResult, type HarnessFlow, type HarnessStub } from "./harness/harness-flow";

const TIMEOUT_MS = 120_000;
const FLOW_NAME = "bb-agent-sdk-session";

const SDK_STUB: HarnessStub = {
  adapter: "agent-sdk",
  script: join(import.meta.dir, "harness", "fake-claude-sdk.ts"),
  binName: "claude",
  scenarioVar: "FAKE_CLAUDE_SDK_SCENARIO",
  // A keyed call always runs in a run-scoped config dir, which needs a credential source to build.
  allowlist: ["ANTHROPIC_API_KEY"],
};

const FLOW_YAML = `
flow: ${FLOW_NAME}
project_root: .
flow_version: 1
budgets:
  run: { wall_clock_minutes: 2, max_tokens: 100000 }
  per_card: { max_execution_attempts: 2 }
  liveness: { no_progress_minutes: 1 }
terminal_lanes: [done, scrap, hold]
stations:
  - id: wake
    worker:
      kind: harness
      harness: agent-sdk
      model: claude-bb-session-model
      tools: [Write]
      prompt_file: prompts/wake.md
      prompt_version: "1"
      session:
        key: ["$.repo", "$.number"]
      output_schema:
        fields:
          - { name: summary, type: string, required: true }
    inputs: [event.json]
    outputs: [result.json]
    next: done
channels:
  ingress:
    type: cli
`;

describe("agent-sdk journey: a keyed session continues across runs", () => {
  let f: HarnessFlow;
  const runs: CliResult[] = [];
  let drop: CliResult;
  const runIds: string[] = [];

  /** One `conduit run` with its own run id and event. The previous event file is removed first, since it is the run's own input. */
  async function runEvent(n: number, event: Record<string, unknown>): Promise<CliResult> {
    rmSync(join(f.projectRoot, "event.json"), { force: true });
    const runId = `${f.runId}-${n}`;
    runIds.push(runId);
    return f.conduit(["run", f.flowPath, "--input-inline", JSON.stringify(event), "--run-id", runId]);
  }

  /** The key's session directory under the state DB's directory. */
  function storeDirs(): string[] {
    const root = join(f.root, "harness-sessions");
    return existsSync(root) ? readdirSync(root).map((d) => join(root, d)) : [];
  }

  beforeAll(async () => {
    f = startHarnessFlow<FakeClaudeSdkRole>({
      flowYaml: FLOW_YAML,
      files: { "prompts/wake.md": "ROLE:WAKE {{event.json}}\n" },
      entryInput: "event.json",
      stub: SDK_STUB,
      env: { ANTHROPIC_API_KEY: "sk-blackbox-unused" },
      roles: [
        {
          name: "wake",
          promptIncludes: "ROLE:WAKE",
          calls: [{ steps: [{ label: "write-output", tool: "Write", input: { file_path: "result.json", content: JSON.stringify({ summary: "awake" }) } }] }],
        },
      ],
    });

    runs.push(await runEvent(1, { repo: "acme/repo", number: 7, note: "remember zebra" }));
    runs.push(await runEvent(2, { repo: "acme/repo", number: 7, note: "repeat the word" }));
    runs.push(await runEvent(3, { repo: "acme/repo", number: 8, note: "another subject" }));
    // Delete key 7's stored transcript; key 8's stays.
    const firstSession = f.stubLog<FakeClaudeSdkLogEntry>()[0]!.sessionId;
    for (const dir of storeDirs()) {
      const projects = join(dir, "session", "projects");
      if (!existsSync(projects)) continue;
      for (const slug of readdirSync(projects)) rmSync(join(projects, slug, `${firstSession}.jsonl`), { force: true });
    }
    runs.push(await runEvent(4, { repo: "acme/repo", number: 7, note: "after the file was lost" }));
    drop = await f.conduit(["session", "drop", FLOW_NAME, "wake", "acme/repo", "7"]);
    runs.push(await runEvent(5, { repo: "acme/repo", number: 7, note: "after the drop" }));
  }, TIMEOUT_MS);

  afterAll(async () => {
    await f?.cleanup();
  });

  test("every run exits 0", () => {
    expect(runs.map((r) => r.exitCode)).toEqual([0, 0, 0, 0, 0]);
  });

  test("run 2 resumed run 1's session and saw its prompt; run 1 started fresh", () => {
    const [one, two] = f.stubLog<FakeClaudeSdkLogEntry>();
    expect(one!.resume).toBeNull();
    expect(one!.history).toEqual([]);
    expect(two!.resume).toBe(one!.sessionId);
    expect(two!.sessionId).toBe(one!.sessionId);
    expect(two!.history.join("\n")).toContain("remember zebra");
  });

  test("another key started its own session", () => {
    const log = f.stubLog<FakeClaudeSdkLogEntry>();
    expect(log[2]!.resume).toBeNull();
    expect(log[2]!.sessionId).not.toBe(log[0]!.sessionId);
  });

  test("a deleted transcript gives a fresh session, a session-lost row and a completed run", async () => {
    const log = f.stubLog<FakeClaudeSdkLogEntry>();
    expect(log[3]!.resume).toBeNull();
    expect(log[3]!.sessionId).not.toBe(log[0]!.sessionId);
    const status = await f.conduit(["run", "status", "--run", runIds[3]!]);
    expect(status.stdout).toContain(`run ${runIds[3]}: terminal (outcome=complete)`);
    const inspect = await f.conduit(["journal", "inspect", `entry-${runIds[3]}`, "--run", runIds[3]!]);
    expect(inspect.exitCode).toBe(0);
    expect(inspect.stdout).toContain("lifecycle session-lost");
  });

  test("session drop forgets the key, and its next run starts fresh", () => {
    expect(drop.exitCode).toBe(0);
    expect(drop.stdout).toContain(`session ${FLOW_NAME}/wake ["acme/repo","7"]: dropped`);
    const log = f.stubLog<FakeClaudeSdkLogEntry>();
    expect(log[4]!.resume).toBeNull();
    expect(log[4]!.history).toEqual([]);
  });

  test("every keyed call ran in a run-scoped config dir with no setting sources, removed after its run", () => {
    for (const entry of f.stubLog<FakeClaudeSdkLogEntry>()) {
      expect(entry.configDir).not.toBeNull();
      expect(entry.configDir!).toContain("conduit-claude-config-");
      expect(existsSync(entry.configDir!)).toBe(false);
      expect(entry.argv).toContain("--setting-sources=");
    }
  });
});
