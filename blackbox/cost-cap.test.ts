/**
 * Cost cap journey (issue #236): `budgets.run.max_cost_usd` halts a run on what
 * its model calls reported, through the real CLI and a fake gateway that prices
 * each call.
 *
 * BLACK-BOX: imports only the harness-flow module, bun:test and node built-ins.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { startHarnessFlow, type HarnessFlow } from "./harness/harness-flow";

const TIMEOUT_MS = 90_000;
const ENTRY = join(import.meta.dir, "..", "src", "cli", "main.ts");
const WARNING = "warning: a model call reported no cost, so budgets.run.max_cost_usd may be missing some spend";

const head = (name: string, budget: string, extra = "") => `
flow: ${name}
project_root: .
flow_version: 1
${extra}
budgets:
  run: { wall_clock_minutes: 2, max_tokens: 100000${budget} }
  per_card: { max_execution_attempts: 1 }
  liveness: { no_progress_minutes: 1 }
terminal_lanes: [done, scrap, hold]
stations:`;
const transform = (id: string, model: string, next: string, rest = "") => `
  - id: ${id}
    worker:
      kind: transform
      model: ${model}
      prompt_file: prompts/ask.md
      prompt_version: "1"
      output_schema: { fields: [{ name: summary, type: string, required: true }] }
    inputs: [topic.md]
    outputs: [${id}.json]
    next: ${next}${rest}`;
const subflow = (id: string, output: string, next: string) => `
  - { id: ${id}, worker: { kind: subflow, flow: ./child.yaml }, inputs: [topic.md], outputs: [${output}], next: ${next} }`;
const codex = `
  - id: build
    worker:
      kind: harness
      harness: codex-exec
      model: "\${settings.agent}"
      tools: [Read]
      prompt_file: prompts/ask.md
      prompt_version: "1"
      output_schema: { fields: [{ name: summary, type: string, required: true }] }
    inputs: [topic.md]
    outputs: [build.json]
    next: done`;

describe("cost cap journey", () => {
  let gateway: ReturnType<typeof Bun.serve>;
  let f: HarnessFlow;
  let calls: string[];

  async function conduit(args: string[], env: Record<string, string> = {}) {
    const proc = Bun.spawn([process.execPath, ENTRY, ...args], { env: { ...f.env, ...env }, cwd: f.root, stdout: "pipe", stderr: "pipe" });
    const [stdout, stderr] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
    return { stdout, stderr, exitCode: await proc.exited };
  }
  const setFlow = (yaml: string) => writeFileSync(f.flowPath, yaml);
  const run = (id: string, extra: string[] = [], env?: Record<string, string>) =>
    conduit(["run", f.flowPath, "--input", join(f.projectRoot, "topic.md"), "--run-id", id, ...extra], env);
  const costLine = async (id: string) =>
    (await conduit(["run", "status", "--run", id])).stdout.split("\n").filter((l) => l.startsWith("cost:"));
  const cause = async (id: string) => JSON.parse((await conduit(["run", "status", "--run", id, "--json"])).stdout).cause;

  beforeAll(() => {
    // A model named `usd-<x>` costs x dollars a call. Any other reports none.
    gateway = Bun.serve({
      port: 0,
      async fetch(req) {
        const { model } = (await req.json()) as { model: string };
        calls.push(model);
        const cost = model.startsWith("usd-") ? model.slice(4) : undefined;
        return Response.json(
          {
            choices: [{ message: { content: '{"summary":"x","verdict":"pass","findings":[]}' }, finish_reason: "stop" }],
            usage: { prompt_tokens: 100, completion_tokens: 10 },
          },
          cost === undefined ? undefined : { headers: { "x-litellm-response-cost": cost } },
        );
      },
    });
    f = startHarnessFlow({
      flowYaml: `${head("bb-cost-cap", ", max_cost_usd: 1")}${transform("one", "usd-0.6", "done")}\n`,
      files: {
        "child.yaml": `${head("bb-cost-child", "")}${transform("inner", "usd-0.7", "inner2")}${transform("inner2", "usd-0.7", "done")}\n`,
        "prompts/ask.md": "Summarize {{topic.md}} as JSON.\n",
        "topic.md": "What is a kanban card?\n",
      },
      entryInput: "topic.md",
      roles: [],
      env: { CONDUIT_BASE_URL: gateway.url.toString().replace(/\/$/, "") },
    });
  });
  beforeEach(() => { calls = []; });
  afterAll(async () => {
    await f?.cleanup();
    gateway?.stop(true);
  });

  test("the call that passes the cap finishes, and nothing starts after it", async () => {
    setFlow(`${head("bb-cost-cap", ", max_cost_usd: 1")}${transform("one", "usd-0.6", "two")}${transform("two", "usd-0.6", "three")}${transform("three", "usd-0.6", "done")}\n`);
    const { exitCode, stderr } = await run("halts");
    expect(exitCode).toBe(1);
    expect(stderr).toContain("andon: run halted — cost budget exceeded ($1.20 spent, limit $1.00)");
    expect(calls).toHaveLength(2);
    expect(await cause("halts")).toMatchObject({ code: "budget_exceeded", detail: { budget: "cost", limit: 1, used: 1.2 } });
    expect(await costLine("halts")).toEqual(["cost: $1.20 of run max_cost_usd $1.00"]);
    expect(stderr).toContain("  cost: $1.20 of run max_cost_usd $1.00\n");
    const usage = JSON.parse((await conduit(["run", "usage", "--run", "halts", "--json"])).stdout);
    expect(usage).toMatchObject({ budget: { max_cost_usd: 1 }, totals: { cost_usd: 1.2 } });
  }, TIMEOUT_MS);

  test("a gate critic's call counts", async () => {
    const check = `
    check: { kind: gate, on_reject: one, rework_cap: 1, critic: { role: critic, model: usd-0.9, prompt_file: prompts/ask.md, prompt_version: "1" } }`;
    setFlow(`${head("bb-cost-cap", ", max_cost_usd: 1")}${transform("one", "usd-0.6", "two", check)}${transform("two", "usd-0.6", "done")}\n`);
    expect((await run("critic")).stderr).toContain("($1.50 spent, limit $1.00)");
    expect(calls).toEqual(["usd-0.6", "usd-0.9"]);
  }, TIMEOUT_MS);

  test("a subflow child gets what is left of the cap, and what it spends counts", async () => {
    setFlow(`${head("bb-cost-cap", ", max_cost_usd: 1")}${transform("one", "usd-0.6", "nested")}${subflow("nested", "inner2.json", "after")}${transform("after", "usd-0.6", "done")}\n`);
    const { exitCode, stderr } = await run("child");
    expect(exitCode).toBe(1);
    // The child had $0.40, so its first call ended it. The parent then halted on the sum.
    const childId = /child run '([^']+)'/.exec(stderr)![1]!;
    expect(await cause(childId)).toMatchObject({ detail: { budget: "cost", limit: 0.4, used: 0.7 } });
    expect(stderr).toContain("($1.30 spent, limit $1.00)");
    expect(calls).toEqual(["usd-0.6", "usd-0.7"]);
    expect(await cause("child")).toMatchObject({ code: "budget_exceeded", detail: { budget: "cost", limit: 1 } });
  }, TIMEOUT_MS);

  test("a second pass keeps what the first one spent", async () => {
    setFlow(`${head("bb-cost-cap", ", max_cost_usd: 1")}${transform("one", "usd-0.6", "done")}\n`);
    expect((await run("passes")).exitCode).toBe(0);
    const second = await run("passes", ["--append-pass"]);
    expect(second.stderr).toContain("($0.6000 spent, limit $0.4000)");
    expect((await run("passes", ["--append-pass"])).exitCode).not.toBe(0);
    expect(calls).toHaveLength(2);
    // Its passes share the cap, so a manual resume adds nothing.
    const resumed = await conduit(["resume", f.flowPath, "--run", "passes"]);
    expect(resumed.stderr).toContain("earlier work has spent the run cost budget ($1.20 spent, limit $1.00)");
    expect(calls).toHaveLength(2);
  }, TIMEOUT_MS);

  test("a manual resume of a run with one pass gets the cap again", async () => {
    setFlow(`${head("bb-cost-cap", ", max_cost_usd: 1")}${["a", "b", "c", "d"].map((id, i, all) => transform(id, "usd-0.6", all[i + 1] ?? "done")).join("")}\n`);
    expect((await run("manual")).exitCode).toBe(1);
    expect(calls).toHaveLength(2);
    // The halt discarded the second answer, so the resume pays for it again, and then for the third.
    const resumed = await conduit(["resume", f.flowPath, "--run", "manual"]);
    expect(await cause("manual")).toMatchObject({ code: "budget_exceeded", detail: { budget: "cost", limit: 1, used: 1.2 } });
    expect(resumed.stderr).toContain("cost budget exceeded ($1.20 spent, limit $1.00)");
    expect(calls).toHaveLength(4);
  }, TIMEOUT_MS);

  test("calls with no reported cost do not stop the run, and are warned about once", async () => {
    setFlow(`${head("bb-cost-cap", ", max_cost_usd: 1")}${transform("one", "local", "two")}${transform("two", "local", "done")}\n`);
    const { exitCode, stderr } = await run("unknown");
    expect(exitCode).toBe(0);
    expect(stderr.split(WARNING)).toHaveLength(2);
    expect(await costLine("unknown")).toEqual(["cost: unknown of run max_cost_usd $1.00 (2 calls with no reported cost)"]);
  }, TIMEOUT_MS);

  test("a setting can hold the cap, and run status shows the run's own", async () => {
    setFlow(`${head("bb-cost-cap", ', max_cost_usd: "${settings.usd}"', "settings: { usd: { type: number, default: 5 } }")}${transform("one", "usd-0.6", "two")}${transform("two", "usd-0.6", "done")}\n`);
    expect((await run("setting", ["--set", "usd=0.5"])).stderr).toContain("($0.6000 spent, limit $0.5000)");
    expect(await costLine("setting")).toEqual(["cost: $0.6000 of run max_cost_usd $0.5000"]);
  }, TIMEOUT_MS);

  test("a Codex station is refused before anything starts, unless its model is free", async () => {
    setFlow(`${head("bb-cost-cap", ", max_cost_usd: 1", "settings: { agent: { type: string, default: paid } }")}${codex}\n`);
    const env = { CONDUIT_HARNESS_ADAPTERS: "codex-exec", CONDUIT_HARNESS_CODEX_EXEC_ENV: "PATH", CONDUIT_FREE_MODELS: "local" };
    const refused = await run("codex", [], env);
    expect(refused.exitCode).not.toBe(0);
    expect(refused.stderr).toContain("[COST_CAP_WITHOUT_COST]: Station 'build' worker uses adapter 'codex-exec'");
    expect(refused.stderr).toContain("Use budgets.run.max_tokens");
    const explain = async () => (await conduit(["explain", f.flowPath], env)).exitCode;
    expect(await explain()).toBe(0);
    setFlow(readFileSync(f.flowPath, "utf8").replace('"${settings.agent}"', "paid"));
    expect(await explain()).not.toBe(0);
    setFlow(readFileSync(f.flowPath, "utf8").replace("model: paid", "model: local"));
    expect(await explain()).toBe(0);
  }, TIMEOUT_MS);
});
