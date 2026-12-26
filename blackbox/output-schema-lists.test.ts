/**
 * output_schema list journey (issue #228): a model answers with two names where
 * the station declares `min_items: 3`.
 *
 *   - With one attempt, the card is scrapped and both `conduit run` and
 *     `conduit journal inspect` name the field and the count. Once on a
 *     transform station and once on a harness station.
 *   - With two attempts, the corrected second answer reaches done.
 *   - A list or null in a field declared `type: object` reaches done, with one
 *     warning on stderr per station and field (deprecated until the next major).
 *   - `conduit explain` and `conduit run` refuse a rule that does not fit its
 *     type, naming the station and field, before any model call.
 *
 * BLACK-BOX: imports only the harness-flow module + bun:test.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { startHarnessFlow, type HarnessFlow } from "./harness/harness-flow";

const TIMEOUT_MS = 60_000;
const PROBLEM = 'Field "names" has 2 items, needs at least 3';
const NAMES = "{ name: names, type: array, required: true, items: string, min_items: 3, unique: true }";
const TOO_FEW = JSON.stringify({ names: ["Ada", "Bo"] });
const ENOUGH = JSON.stringify({ names: ["Ada", "Bo", "Cy"] });

const OBJECTS = "{ name: names, type: object, required: true }, { name: note, type: object }";
const LIST_AND_NULL = JSON.stringify({ names: ["Ada", "Bo"], note: null });
/** The field and the value of each `type: object` warning for station 'name'. */
const objectWarnings = (stderr: string) =>
  [...stderr.matchAll(/^warning: station 'name' output_schema field '(\w+)' is declared type: object, and the answer has (a list|null)\./gm)]
    .map(([, field, got]) => `${field} ${got}`);

const HARNESS_WORKER = "kind: harness, harness: claude-headless, tools: [Read, Write]";
const flowYaml = (worker: string, attempts: number, field = NAMES) => `
flow: bb-output-schema-lists
project_root: .
flow_version: 1
budgets:
  run: { wall_clock_minutes: 2, max_tokens: 100000 }
  per_card: { max_execution_attempts: ${attempts} }
  liveness: { no_progress_minutes: 1 }
terminal_lanes: [done, scrap, hold]
stations:
  - id: name
    worker: { ${worker}, model: claude-bb-model, prompt_file: maker.md, prompt_version: "1", output_schema: { fields: [${field}] } }
    inputs: [topic.md]
    outputs: [names.json]
    next: done
`;

let f: HarnessFlow | undefined;
let gateway: ReturnType<typeof Bun.serve> | undefined;
let calls = 0;

/** A workspace whose model gives `answers` in order, over the gateway or the fake CLI. */
function start(yaml: string, answers: string[]): HarnessFlow {
  calls = 0;
  gateway = Bun.serve({
    port: 0,
    fetch: () =>
      Response.json({
        choices: [{ message: { content: answers[Math.min(calls++, answers.length - 1)] }, finish_reason: "stop" }],
        usage: { prompt_tokens: 3, completion_tokens: 2 },
      }),
  });
  f = startHarnessFlow({
    flowYaml: yaml,
    files: { "maker.md": "ROLE:MAKER Name the things in {{topic.md}}.\n", "topic.md": "Three names.\n" },
    entryInput: "topic.md",
    roles: [
      { name: "maker", promptIncludes: "ROLE:MAKER", calls: answers.map((a) => ({ writeFiles: { "names.json": a } })) },
    ],
    env: { CONDUIT_BASE_URL: gateway.url.toString().replace(/\/$/, "") },
  });
  return f;
}

afterEach(async () => {
  await f?.cleanup();
  await gateway?.stop(true);
  f = gateway = undefined;
});

describe("output_schema lists (#228)", () => {
  for (const [kind, worker, prefix] of [
    ["transform", "kind: transform", "model-incompatible: "],
    ["harness", HARNESS_WORKER, "harness-output-invalid: station 'name': "],
  ] as const) {
    test(`a ${kind} station whose answer has too few items fails, naming the field`, async () => {
      const flow = start(flowYaml(worker, 1), [TOO_FEW]);
      const run = await flow.run();
      expect(run.exitCode, run.stderr).not.toBe(0);
      expect(run.stdout + run.stderr).toContain(prefix + PROBLEM);
      const inspect = await flow.journalInspect();
      expect(inspect.stdout).toContain(prefix + PROBLEM);
      expect(inspect.stdout).toContain("entered_lane: name → scrap");
    }, TIMEOUT_MS);

    test(`a ${kind} station whose object fields hold a list and null passes, with a warning for each`, async () => {
      const flow = start(flowYaml(worker, 1, OBJECTS), [LIST_AND_NULL]);
      const run = await flow.run();
      expect(run.exitCode, run.stderr).toBe(0);
      expect(await Bun.file(`${flow.projectRoot}/names.json`).json()).toEqual(JSON.parse(LIST_AND_NULL));
      expect(objectWarnings(run.stderr)).toEqual(["names a list", "note null"]);
      expect(run.stderr).toContain("Declare a list as type: array");
      expect(run.stdout).not.toContain("declared type: object");
    }, TIMEOUT_MS);

    test(`a ${kind} station retries and accepts the corrected answer`, async () => {
      const flow = start(flowYaml(worker, 2), [TOO_FEW, ENOUGH]);
      const run = await flow.run();
      expect(run.exitCode, run.stderr).toBe(0);
      expect(await Bun.file(`${flow.projectRoot}/names.json`).json()).toEqual(JSON.parse(ENOUGH));
      if (kind === "transform") expect(calls).toBe(2);
      else expect(flow.stubLog()).toHaveLength(2);
    }, TIMEOUT_MS);
  }

  test("a station that answers again after a rejection does not repeat the warnings", async () => {
    const yaml = flowYaml("kind: transform", 1, OBJECTS).replace("    next: done\n",
      `    next: done
    check: { critic: { model: critic, prompt_file: maker.md, prompt_version: "1" }, on_reject: name, rework_cap: 2 }
`);
    const flow = start(yaml, [LIST_AND_NULL, '{"verdict":"reject","findings":["again"]}', LIST_AND_NULL, '{"verdict":"pass","findings":[]}']);
    const run = await flow.run();
    expect(run.exitCode, run.stderr).toBe(0);
    expect(calls).toBe(4);
    expect(objectWarnings(run.stderr)).toEqual(["names a list", "note null"]);
  }, TIMEOUT_MS);

  test("explain and run refuse a bad output_schema before any model call", async () => {
    const flow = start(
      flowYaml("kind: transform", 1, "{ name: names, type: array, min_items: 4, max_items: 3 }, { name: note, type: strng }"),
      [ENOUGH],
    );
    for (const result of [await flow.conduit(["explain", flow.flowPath]), await flow.run()]) {
      expect(result.exitCode).not.toBe(0);
      expect(result.stderr).toContain("INVALID_OUTPUT_SCHEMA");
      expect(result.stderr).toContain("station 'name' output_schema field 'names' min_items 4 is above max_items 3");
      expect(result.stderr).toContain(`field 'note' has unknown type "strng"`);
    }
    expect(calls).toBe(0);
  }, TIMEOUT_MS);
});
