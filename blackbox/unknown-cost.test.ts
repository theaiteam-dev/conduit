/**
 * Missing cost journey (issue #235): a model call whose gateway reports no
 * cost is unknown in every total, never $0.
 *
 * A flow makes one priced call and one with no cost header, then runs a
 * subflow. The child makes one call whose cost header is not a number and runs
 * a subflow of its own, whose one call has no header. `run status`, `journal
 * inspect`, `run usage` and the halted-run summary must all say what is missing.
 * `CONDUIT_FREE_MODELS` then turns the missing figures of one model into 0.
 *
 * BLACK-BOX: imports only the harness-flow module, bun:test and node built-ins.
 */

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { join } from "node:path";
import { startHarnessFlow, type HarnessFlow } from "./harness/harness-flow";

const TIMEOUT_MS = 90_000;
const ENTRY = join(import.meta.dir, "..", "src", "cli", "main.ts");

const HEAD = (name: string) => `
flow: ${name}
project_root: .
flow_version: 1
budgets:
  run: { wall_clock_minutes: 2, max_tokens: 100000 }
  per_card: { max_execution_attempts: 1 }
  liveness: { no_progress_minutes: 1 }
terminal_lanes: [done, scrap, hold]
stations:`;

const TRANSFORM = (id: string, model: string, input: string, output: string, next: string) => `
  - id: ${id}
    worker:
      kind: transform
      model: ${model}
      prompt_file: prompts/${id}.md
      prompt_version: "1"
      output_schema: { fields: [{ name: summary, type: string, required: true }] }
    inputs: [${input}]
    outputs: [${output}]
    next: ${next}
`;

const SUBFLOW = (id: string, flow: string, input: string, output: string) => `
  - id: ${id}
    worker: { kind: subflow, flow: ./${flow} }
    inputs: [${input}]
    outputs: [${output}]
    next: done
`;

/** The cost header each model's response carries. */
const COST_HEADER: Record<string, string> = { "bb-priced": "1.24", "bb-garbled": "n/a" };

const flowFiles = (parent: string) => ({
  flowYaml: parent,
  files: {
    "child.yaml": `${HEAD("bb-cost-child")}${TRANSFORM("middle", "bb-garbled", "b.json", "c.json", "nested")}${SUBFLOW("nested", "grandchild.yaml", "c.json", "d.json")}`,
    "grandchild.yaml": `${HEAD("bb-cost-grandchild")}${TRANSFORM("last", "bb-local", "c.json", "d.json", "done")}`,
    "prompts/first.md": "Summarize {{topic.md}} as JSON.\n",
    "prompts/second.md": "Summarize {{a.json}} as JSON.\n",
    "prompts/middle.md": "Summarize {{b.json}} as JSON.\n",
    "prompts/last.md": "Summarize {{c.json}} as JSON.\n",
    "topic.md": "What is a kanban card?\n",
  },
  entryInput: "topic.md",
  roles: [],
});

const parent = (firstModel: string) =>
  `${HEAD("bb-cost")}${TRANSFORM("first", firstModel, "topic.md", "a.json", "second")}${TRANSFORM("second", "bb-local", "a.json", "b.json", "nested")}${SUBFLOW("nested", "child.yaml", "b.json", "d.json")}`;

describe("missing cost journey", () => {
  let gateway: ReturnType<typeof Bun.serve>;
  let priced: HarnessFlow;
  let unpriced: HarnessFlow;

  /** Run the CLI in `f` with extra variables. Every command must exit with `exitCode`. */
  async function conduit(f: HarnessFlow, args: string[], env: Record<string, string> = {}, exitCode = 0) {
    const proc = Bun.spawn([process.execPath, ENTRY, ...args], { env: { ...f.env, ...env }, cwd: f.root, stdout: "pipe", stderr: "pipe" });
    const [stdout, stderr] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
    expect({ args, exitCode: await proc.exited, stderr }).toEqual({ args, exitCode, stderr });
    return { stdout, stderr };
  }
  const run = (f: HarnessFlow, id: string, env?: Record<string, string>, extra: string[] = [], exitCode?: number) =>
    conduit(f, ["run", f.flowPath, "--input", join(f.projectRoot, "topic.md"), "--run-id", id, ...extra], env, exitCode);
  const costLine = async (f: HarnessFlow, id: string) =>
    (await conduit(f, ["run", "status", "--run", id])).stdout.split("\n").filter((l) => l.startsWith("cost:"));

  beforeAll(() => {
    gateway = Bun.serve({
      port: 0,
      async fetch(req) {
        const { model } = (await req.json()) as { model: string };
        const cost = COST_HEADER[model];
        return Response.json(
          {
            choices: [{ message: { content: JSON.stringify({ summary: "x" }) }, finish_reason: "stop" }],
            usage: { prompt_tokens: 100, completion_tokens: 10 },
          },
          cost === undefined ? undefined : { headers: { "x-litellm-response-cost": cost } },
        );
      },
    });
    const env = { CONDUIT_BASE_URL: gateway.url.toString().replace(/\/$/, "") };
    priced = startHarnessFlow({ ...flowFiles(parent("bb-priced")), env });
    unpriced = startHarnessFlow({ ...flowFiles(parent("bb-local")), env });
  });

  afterAll(async () => {
    await priced?.cleanup();
    await unpriced?.cleanup();
    gateway?.stop(true);
  });

  test("run status counts the calls with no cost, the child's and the grandchild's included", async () => {
    await run(priced, "some");
    expect(await costLine(priced, "some")).toEqual(["cost: $1.24 + 3 calls with no reported cost"]);

    const usage = JSON.parse((await conduit(priced, ["run", "usage", "--run", "some", "--json"])).stdout);
    expect(usage.totals).toMatchObject({ calls: 4, calls_without_cost: 3, cost_usd: 1.24 });
    expect(usage.rows.map((r: any) => [r.station, r.cost_usd, r.calls_without_cost])).toEqual([
      ["first", 1.24, 0], ["second", null, 1], ["middle", null, 1], ["last", null, 1],
    ]);

    const inspected = (await conduit(priced, ["journal", "inspect", "entry-some", "--run", "some"])).stdout;
    expect(inspected).toMatch(/first\.transform cost \$1\.24\n/);
    expect(inspected).toMatch(/second\.transform cost unknown \(1 call with no reported cost\)\n/);
    // The roll-up span holds two calls and neither reported a cost.
    expect(inspected).toMatch(/nested\.subflow cost unknown \(2 calls with no reported cost\)\n/);
  }, TIMEOUT_MS);

  test("a run in which no call reported a cost prints unknown, not $0.00", async () => {
    await run(unpriced, "none");
    expect(await costLine(unpriced, "none")).toEqual(["cost: unknown (4 calls with no reported cost)"]);
  }, TIMEOUT_MS);

  test("CONDUIT_FREE_MODELS makes a missing figure 0 for the models it names only", async () => {
    await run(unpriced, "free", { CONDUIT_FREE_MODELS: "other, bb-local" });
    expect(await costLine(unpriced, "free")).toEqual(["cost: $0.00 + 1 call with no reported cost"]);
    await run(unpriced, "all-free", { CONDUIT_FREE_MODELS: "bb-garbled,bb-local" });
    expect(await costLine(unpriced, "all-free")).toEqual(["cost: $0.00"]);
    // A reported figure wins over the list.
    await run(priced, "reported", { CONDUIT_FREE_MODELS: "bb-priced,bb-garbled,bb-local" });
    expect(await costLine(priced, "reported")).toEqual(["cost: $1.24"]);
  }, TIMEOUT_MS);

  test("the summary of a halted run says what is missing, and tokens still stop it", async () => {
    // Two calls of 110 tokens each; only the first has a cost.
    const { stderr } = await run(priced, "halts", {}, ["--budget-tokens", "150"], 1);
    expect(stderr).toContain("tokens budget exceeded");
    expect(stderr).toMatch(/did not reach done:\n(.*\n)+? {2}cost: \$1\.24 \+ 1 call with no reported cost\n/);
  }, TIMEOUT_MS);
});
