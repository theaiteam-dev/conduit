/**
 * Fallback journey (issue #234): an optional agent that always crashes does not
 * stop the run. `worker.fallback` gives the next station a default output.
 *
 * Each crash writes half a file to the output path and still bills its tokens,
 * as a CLI that dies late does. Asserted through the shipped CLI:
 *   - the run completes after `after_attempts` calls, the next station reads the
 *     fallback, and `run status` (text and JSON), `journal inspect` and the
 *     summary of a run that stopped later all name it;
 *   - `run usage` has the tokens of both failed calls, and a token budget they
 *     reach stops the run. A resume then uses the fallback and calls no agent;
 *   - an engine killed after the fallback resumes without a new call and with
 *     one fallback on record.
 *
 * BLACK-BOX: imports only the harness-flow module, bun:test and node built-ins.
 */

import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { startHarnessFlow, type FakeClaudeCall, type HarnessFlow } from "./harness/harness-flow";

const TIMEOUT_MS = 90_000;
const DEFAULT = '{\n  "summary": "no review",\n  "problems": []\n}\n';
/** 150 tokens, on the result event the CLI printed before it died. */
const CRASH: FakeClaudeCall = { writeFiles: { "review.json": '{"summary": "half a' }, exitCode: 1, stderr: "agent crashed" };

const flowYaml = (reader: string, maxTokens = 100_000) => `
flow: bb-harness-fallback
project_root: .
flow_version: 1
budgets:
  run: { wall_clock_minutes: 2, max_tokens: ${maxTokens} }
  per_card: { max_execution_attempts: 4 }
  liveness: { no_progress_minutes: 1 }
terminal_lanes: [done, scrap, hold]
security:
  bash: { allow: [bun, cp, "false"] }
stations:
  - id: reviewer
    worker:
      kind: harness
      harness: claude-headless
      tools: [Read, Write]
      prompt_file: prompts/review.md
      prompt_version: "1"
      timeout_seconds: 30
      fallback: { file: fallbacks/review.json, after_attempts: 2 }
      output_schema:
        fields:
          - { name: summary, type: string, required: true }
          - { name: problems, type: array, items: string, max_items: 5 }
    inputs: [topic.md]
    outputs: [review.json]
    next: reader
  - id: reader
    worker: { kind: deterministic, ${reader} }
    inputs: [review.json]
    next: done
`;
const COPY = "command: cp, args: [review.json, seen.json]";

describe("harness journey: an optional agent's fallback", () => {
  let f: HarnessFlow;
  afterEach(async () => { await f?.cleanup(); });

  function start(yaml: string, calls: FakeClaudeCall[] = [CRASH], files: Record<string, string> = {}): void {
    f = startHarnessFlow({
      flowYaml: yaml,
      files: { "prompts/review.md": "ROLE:REVIEWER Review topic.md.\n", "topic.md": "A draft.\n", "fallbacks/review.json": DEFAULT, ...files },
      entryInput: "topic.md",
      roles: [{ name: "reviewer", promptIncludes: "ROLE:REVIEWER", calls }],
    });
  }
  const file = (name: string) => readFileSync(join(f.projectRoot, name), "utf8");
  const json = async (sub: string) => JSON.parse((await f.conduit(["run", sub, "--run", f.runId, "--json"])).stdout);
  const line = () => `fallback: card ${f.cardId} at 'reviewer' used its fallback output after 2 failed attempts (nonzero_exit: `;
  const recorded = () => [{
    card_id: f.cardId, station: "reviewer", attempt: 0,
    cause: { code: "nonzero_exit", detail: { attempts: 2, exit_code: 1 }, message: expect.stringContaining("claude-headless") },
  }];

  test("the run completes, the next station reads the fallback, and the CLI reports it", async () => {
    start(flowYaml(COPY));
    const explain = await f.conduit(["explain", f.flowPath]);
    expect(explain.stdout).toContain("fallbacks/review.json");

    const run = await f.run();
    expect(run.exitCode).toBe(0);
    expect(f.stubLog()).toHaveLength(2);
    expect(file("review.json")).toBe(DEFAULT);
    expect(file("seen.json")).toBe(DEFAULT);

    expect((await f.runStatus()).stdout).toContain(line());
    const status = await json("status");
    expect(status).toMatchObject({ state: "terminal", outcome: "complete", cause: null, fallbacks: recorded() });
    expect((await f.journalInspect()).stdout).toMatch(/fallback: reviewer: /);
    // Both failed calls count.
    expect((await json("usage")).budget).toMatchObject({ used: 300 });
  }, TIMEOUT_MS);

  test("an agent that works on its second attempt is not replaced", async () => {
    const good = '{"summary":"fine","problems":[]}';
    start(flowYaml(COPY), [CRASH, { writeFiles: { "review.json": good } }]);
    expect((await f.run()).exitCode).toBe(0);
    expect(file("seen.json")).toBe(good);
    expect((await json("status")).fallbacks).toEqual([]);
    expect((await f.runStatus()).stdout).not.toContain("fallback:");
  }, TIMEOUT_MS);

  test("a budget the failed attempts reach stops the run, and a resume calls no agent again", async () => {
    start(flowYaml(COPY, 299));
    const run = await f.run();
    expect(run.exitCode).toBe(1);
    const status = await json("status");
    expect(status).toMatchObject({ fallbacks: [], cause: { code: "budget_exceeded", detail: { budget: "tokens", used: 300 } } });
    expect(existsSync(join(f.projectRoot, "seen.json"))).toBe(false);

    const resumed = await f.conduit(["resume", f.flowPath, "--run", f.runId]);
    expect(resumed.exitCode).toBe(0);
    expect(f.stubLog()).toHaveLength(2);
    expect(file("seen.json")).toBe(DEFAULT);
    expect((await json("status")).fallbacks).toEqual(recorded());
  }, TIMEOUT_MS);

  test("a run that stops later still names the fallback in its summary", async () => {
    start(flowYaml('command: "false"'));
    const run = await f.run();
    expect(run.exitCode).toBe(1);
    expect(run.stderr).toContain(`  ${line()}`);
  }, TIMEOUT_MS);

  test("an engine killed after the fallback resumes without a new call and records it once", async () => {
    start(flowYaml("command: bun, args: [reader.ts]"), [CRASH], {
      "reader.ts": `
import { copyFileSync, existsSync, writeFileSync } from "node:fs";
if (!existsSync("killed")) { writeFileSync("killed", ""); process.kill(process.ppid, "SIGKILL"); await Bun.sleep(20_000); }
copyFileSync("review.json", "seen.json");
`,
    });
    expect((await f.run()).exitCode).not.toBe(0);
    expect(existsSync(join(f.projectRoot, "seen.json"))).toBe(false);
    const resumed = await f.conduit(["resume", f.flowPath, "--run", f.runId]);
    expect(resumed.exitCode).toBe(0);
    expect(f.stubLog()).toHaveLength(2);
    expect(file("seen.json")).toBe(DEFAULT);
    expect(await json("status")).toMatchObject({ state: "terminal", outcome: "complete", fallbacks: recorded() });
  }, TIMEOUT_MS);
});
