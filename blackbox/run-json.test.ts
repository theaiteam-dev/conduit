/**
 * JSON run objects journey (issue #216): a program drives the shipped `conduit`
 * and reads the run only through stdout.
 *
 * The flow has a deterministic station (pooled out of process at concurrency
 * 2), a transform station whose gateway reports a cache split and a cost, and a
 * subflow station whose child makes one call with neither. A preload makes every
 * pooled worker print to its stdout, which must not reach the caller's.
 *
 * `run --json` is parsed at concurrency 1 and 2, compared with `run status
 * --json`, then halted on a token budget and resumed. `run usage` counts the
 * subflow's call once. `run export` holds the run, an object longer than a
 * pipe's buffer arrives whole, and the read commands leave the database files unchanged.
 *
 * BLACK-BOX: imports only the harness-flow module, bun:test and node built-ins.
 */

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startHarnessFlow, type CliResult, type HarnessFlow } from "./harness/harness-flow";

const TIMEOUT_MS = 90_000;
const ENTRY = join(import.meta.dir, "..", "src", "cli", "main.ts");
const WORKER_NOISE = "a pooled worker printed this";

const HEAD = (name: string) => `
flow: ${name}
project_root: .
flow_version: 1
budgets:
  run: { wall_clock_minutes: 2, max_tokens: 100000 }
  per_card: { max_execution_attempts: 1 }
  liveness: { no_progress_minutes: 1 }
terminal_lanes: [done, scrap, hold]
`;

const TRANSFORM = (id: string, model: string, input: string, output: string, next: string) => `
  - id: ${id}
    worker:
      kind: transform
      model: ${model}
      prompt_file: prompts/${id}.md
      prompt_version: "1"
      output_schema:
        fields:
          - { name: summary, type: string, required: true }
    inputs: [${input}]
    outputs: [${output}]
    next: ${next}
`;

const PARENT = `${HEAD("bb-run-json")}
stations:
  - id: announce
    worker: { kind: deterministic, command: echo, args: [the-station-printed-this] }
    wip: 1
    inputs: [topic.md]
    next: draft
${TRANSFORM("draft", "bb-cached", "topic.md", "draft.json", "nested")}
  - id: nested
    worker: { kind: subflow, flow: ./child.yaml }
    inputs: [draft.json]
    outputs: [final.json]
    next: done
security:
  bash: { allow: [echo] }
`;

const CHILD = `${HEAD("bb-run-json-child")}
stations:
${TRANSFORM("finish", "bb-plain", "draft.json", "final.json", "done")}
`;

function startGateway(): { url: string; stop(): void } {
  const server = Bun.serve({
    port: 0,
    async fetch(req) {
      const { model } = (await req.json()) as { model?: string };
      const choices = [{ message: { content: JSON.stringify({ summary: "x" }) }, finish_reason: "stop" }];
      if (model === "bb-cached") {
        return Response.json(
          { choices, usage: { prompt_tokens: 1000, completion_tokens: 20, prompt_tokens_details: { cached_tokens: 600 } } },
          { headers: { "x-litellm-response-cost": "0.25" } },
        );
      }
      return Response.json({ choices, usage: { prompt_tokens: 500, completion_tokens: 5 } });
    },
  });
  return { url: server.url.toString().replace(/\/$/, ""), stop: () => server.stop(true) };
}

/** All of stdout is one JSON object and a newline. */
function onlyObject(result: CliResult): any {
  expect(result.stdout.endsWith("\n")).toBe(true);
  expect(result.stdout.trimEnd()).not.toContain("\n");
  const value = JSON.parse(result.stdout);
  expect(typeof value).toBe("object");
  return value;
}

describe("JSON run objects journey", () => {
  let gateway: ReturnType<typeof startGateway>;
  let preloadDir: string;
  let f: HarnessFlow;

  const run = (runId: string, ...extra: string[]) =>
    f.conduit(["run", f.flowPath, "--input", join(f.projectRoot, "topic.md"), "--run-id", runId, "--json", ...extra]);
  const read = (sub: string, runId: string, ...extra: string[]) => f.conduit(["run", sub, "--run", runId, "--json", ...extra]);

  beforeAll(() => {
    gateway = startGateway();
    preloadDir = mkdtempSync(join(tmpdir(), "bb-run-json-"));
    const preload = join(preloadDir, "noisy-worker.ts");
    writeFileSync(preload, `if (process.argv.includes("__worker")) console.log(${JSON.stringify(WORKER_NOISE)});\n`);
    f = startHarnessFlow({
      flowYaml: PARENT,
      files: {
        "child.yaml": CHILD,
        "prompts/draft.md": "Summarize {{topic.md}} as JSON.\n",
        "prompts/finish.md": "Finish {{draft.json}} as JSON.\n",
        "topic.md": "What is a kanban card?\n",
      },
      entryInput: "topic.md",
      roles: [],
      env: { CONDUIT_BASE_URL: gateway.url, BUN_OPTIONS: `--preload ${preload}` },
    });
  });

  afterAll(async () => {
    await f?.cleanup();
    gateway?.stop();
    if (preloadDir) rmSync(preloadDir, { recursive: true, force: true });
  });

  test.each([1, 2])("run --json at concurrency %d prints one object, the same one run status --json prints", async (k) => {
    const result = await run(`k${k}`, "--concurrency", String(k));
    expect(result.exitCode).toBe(0);
    const status = onlyObject(result);
    expect(status).toMatchObject({
      schema: "conduit.run-status/v1", run_id: `k${k}`, state: "terminal", outcome: "complete", driven: false,
      cards: { total: 1, done: 1 }, stopped_cards: [], passes: { last: 1, can_append: true }, ingress: null,
    });
    // The probes are on stderr, and so is what the pooled worker printed.
    expect(result.stderr).toContain("process-containment");
    expect(result.stderr.includes(WORKER_NOISE)).toBe(k === 2);
    expect(onlyObject(await read("status", `k${k}`))).toEqual(status);
  }, TIMEOUT_MS);

  test("a budget halt exits 1 with its status, and resume --json exits 0 and says it completed", async () => {
    const halted = await run("halts", "--budget-tokens", "100");
    expect(halted.exitCode).toBe(1);
    expect(onlyObject(halted)).toMatchObject({
      state: "halted", outcome: "halted", driven: false, cards: { total: 1, unfinished: 1 },
      passes: { can_append: false, blocked_by: "unfinished" },
    });
    const resumed = await f.conduit(["resume", f.flowPath, "--run", "halts", "--json", "--concurrency", "2"]);
    expect(resumed.exitCode).toBe(0);
    expect(onlyObject(resumed)).toMatchObject({ run_id: "halts", state: "terminal", outcome: "complete" });
  }, TIMEOUT_MS);

  test("run usage counts the subflow's call once, under the child's run id", async () => {
    await run("usage");
    const usage = onlyObject(await read("usage", "usage"));
    expect(usage.rows).toHaveLength(2);
    expect(usage.rows[0]).toMatchObject({
      run_id: "usage", station: "draft", span: "transform", model: "bb-cached", calls: 1, calls_without_cost: 0,
      input_tokens_total: 1000, uncached_input_tokens: 400, cache_read_input_tokens: 600, cache_creation_input_tokens: null,
      output_tokens: 20, cost_usd: 0.25,
    });
    expect(usage.rows[1]).toMatchObject({
      station: "finish", span: "transform", model: "bb-plain", calls: 1, calls_without_cost: 1, calls_without_cache_split: 1,
      input_tokens_total: 500, uncached_input_tokens: null, output_tokens: 5, cost_usd: null,
    });
    expect(usage.rows[1].run_id).not.toBe("usage");
    expect(usage.totals).toMatchObject({ calls: 2, input_tokens_total: 1500, output_tokens: 25, cost_usd: 0.25 });
    expect(usage.budget).toEqual({ used: 1525, max: 100000, raw: 1525, max_cost_usd: null });

    const text = await f.conduit(["run", "usage", "--run", "usage"]);
    expect(text.exitCode).toBe(0);
    expect(text.stdout).toContain("run usage: 2 call(s), 1525 raw tokens, 1525 budget tokens of run max_tokens 100000");
  }, TIMEOUT_MS);

  test("run export holds the whole run, and a long object survives a slow pipe", async () => {
    await run("export");
    const exported = onlyObject(await f.conduit(["run", "export", "--run", "export", "--harness-events"]));
    expect(exported).toMatchObject({ schema: "conduit.run-export/v1", run_id: "export", harness_events: [] });
    expect(exported.status).toEqual(onlyObject(await read("status", "export")));
    expect(exported.cards).toHaveLength(1);
    expect(exported.card_log.map((r: any) => r.dest_lane).filter(Boolean)).toEqual(["draft", "nested", "done"]);
    const child = exported.spans.find((s: any) => s.span === "subflow").child_run_id;
    expect(onlyObject(await read("status", child))).toMatchObject({ outcome: "complete" });

    // A pipe holds 64 KiB, so a longer object is still being written when the command is done. The error
    // for a bad run id quotes the id, which makes an object of any length without a long run.
    const badId = `${"y".repeat(100_000)}!`;
    const proc = Bun.spawn(["sh", "-c", `"$0" "$1" run status --json --run "$2" | (sleep 1; cat)`, process.execPath, ENTRY, badId], {
      env: f.env, cwd: f.root, stdout: "pipe", stderr: "pipe",
    });
    const out = await new Response(proc.stdout).text();
    await proc.exited;
    expect(out.length).toBeGreaterThan(100_000);
    expect(JSON.parse(out)).toMatchObject({ schema: "conduit.error/v1", code: "invalid_run_id" });

    // A write that fails must not look like success. Linux's /dev/full refuses every write.
    if (existsSync("/dev/full")) {
      const full = Bun.spawn(["sh", "-c", `"$0" "$1" run export --run export > /dev/full`, process.execPath, ENTRY], {
        env: f.env, cwd: f.root, stdout: "ignore", stderr: "pipe",
      });
      expect(await new Response(full.stderr).text()).toContain("cannot write to stdout");
      expect(await full.exited).toBe(1);
    }
  }, TIMEOUT_MS);

  test("the read commands change neither database file and need no engine configuration", async () => {
    await run("read-only");
    const files = ["state.db", "journal.db"].map((name) => join(f.root, name));
    const before = files.map((path) => readFileSync(path).toString("base64"));
    const bare = { ...f.env, CONDUIT_HARNESS_ADAPTERS: "no-such-adapter", CONDUIT_API_KEY: "", CONDUIT_BASE_URL: "" };
    for (const sub of ["status", "usage", "export"]) {
      const proc = Bun.spawn([process.execPath, ENTRY, "run", sub, "--run", "read-only", "--json"], {
        env: bare, cwd: f.root, stdout: "pipe", stderr: "pipe",
      });
      const [stdout, stderr] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
      expect({ sub, exitCode: await proc.exited, stderr }).toEqual({ sub, exitCode: 0, stderr: "" });
      expect(JSON.parse(stdout).run_id).toBe("read-only");
    }
    expect(files.map((path) => readFileSync(path).toString("base64"))).toEqual(before);
  }, TIMEOUT_MS);

  test("failures are JSON on stdout with a nonzero exit", async () => {
    const empty = mkdtempSync(join(tmpdir(), "bb-run-json-empty-"));
    try {
      const missing = Bun.spawn([process.execPath, ENTRY, "run", "status", "--run", "x", "--json"], {
        env: { ...f.env, CONDUIT_STATE_DB: join(empty, "s.db"), CONDUIT_JOURNAL_DB: join(empty, "j.db") },
        stdout: "pipe", stderr: "pipe",
      });
      expect(JSON.parse(await new Response(missing.stdout).text())).toMatchObject({ schema: "conduit.error/v1", code: "database_not_found" });
      expect(await missing.exited).toBe(1);
      expect(readdirSync(empty)).toEqual([]);
    } finally {
      rmSync(empty, { recursive: true, force: true });
    }

    const badHarness = Bun.spawn([process.execPath, ENTRY, "run", f.flowPath, "--json"], {
      env: { ...f.env, CONDUIT_HARNESS_ADAPTERS: "no-such-adapter" }, cwd: f.root, stdout: "pipe", stderr: "pipe",
    });
    expect(JSON.parse(await new Response(badHarness.stdout).text())).toMatchObject({ code: "engine_error" });
    expect(await badHarness.exited).toBe(1);

    const noFlow = await f.conduit(["run", join(f.root, "absent.yaml"), "--json"]);
    expect(noFlow.exitCode).toBe(1);
    expect(onlyObject(noFlow)).toMatchObject({ code: "invalid_flow" });

    const unscoped = await f.conduit(["resume", f.flowPath, "--json"]);
    expect(unscoped.exitCode).toBe(1);
    expect(onlyObject(unscoped)).toMatchObject({ code: "usage" });
  }, TIMEOUT_MS);
});
