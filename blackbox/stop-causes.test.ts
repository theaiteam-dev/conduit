/**
 * Stop causes journey (issues #217 and #208): several runs all end `halted`,
 * and a program tells them apart by `cause` in `conduit run status --json`.
 *
 * The engine checks the clock after each pass over the stations, and a card can
 * go through two of them in one pass. Every flow therefore starts with a
 * two-second station and an empty one: a run given no wall-clock budget
 * halts after them, which leaves the rest for `resume`, so each ending is
 * reached through `conduit run` and through `conduit resume`.
 *
 * BLACK-BOX: imports only the harness-flow module, bun:test and node built-ins.
 */

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { startHarnessFlow, waitFor, type HarnessFlow } from "./harness/harness-flow";

const TIMEOUT_MS = 60_000;
const ENTRY = join(import.meta.dir, "..", "src", "cli", "main.ts");

const flow = (name: string, stations: string, wallClockMinutes = 5) => `
flow: ${name}
project_root: .
flow_version: 1
budgets:
  run: { wall_clock_minutes: ${wallClockMinutes}, max_tokens: 100000 }
  per_card: { max_execution_attempts: 2 }
terminal_lanes: [done, scrap, hold]
security: { bash: { allow: [sh, sleep, "false"] } }
stations:
  - id: pause
    worker: { kind: deterministic, command: sleep, args: ["2"] }
    inputs: [topic.md]
    next: settle
  - { id: settle, worker: { kind: deterministic, command: sleep, args: ["0"] }, next: work }
${stations}
`;

const work = (command: string, args: string[], extra = "") => `
  - id: work
    worker: { kind: deterministic, command: "${command}", args: ${JSON.stringify(args)}${extra} }
    next: done
`;

const FLOWS = {
  "scrap.yaml": flow("bb-stop-scrap", work("false", [])),
  "timeout.yaml": flow("bb-stop-timeout", work("sleep", ["30"], ", timeout_seconds: 1")),
  "exit137.yaml": flow("bb-stop-exit137", work("sh", ["exit137.sh"])),
  // 0.01 minutes: a run gets through two stations and halts, and so does its resume.
  "budget.yaml": flow("bb-stop-budget", `
  - { id: work, worker: { kind: deterministic, command: sleep, args: ["1"] }, next: polish }
  - { id: polish, worker: { kind: deterministic, command: sleep, args: ["0"] }, next: last }
  - { id: last, worker: { kind: deterministic, command: sleep, args: ["0"] }, next: done }
`, 0.01),
  "gateway.yaml": flow("bb-stop-gateway", `
  - id: work
    worker:
      kind: transform
      model: bb-model
      prompt_file: prompts/work.md
      prompt_version: "1"
      output_schema: { fields: [{ name: summary, type: string, required: true }] }
    inputs: [topic.md]
    outputs: [out.json]
    next: done
`),
  "killed.yaml": flow("bb-stop-killed", work("sh", ["slow.sh"])),
};

describe("stop causes journey", () => {
  let gateway: ReturnType<typeof Bun.serve>;
  let f: HarnessFlow;

  const path = (file: keyof typeof FLOWS) => join(f.projectRoot, file);
  const runArgs = (file: keyof typeof FLOWS, runId: string) =>
    ["run", path(file), "--input", join(f.projectRoot, "topic.md"), "--run-id", runId, "--json"];
  const status = async (runId: string) => JSON.parse((await f.conduit(["run", "status", "--run", runId, "--json"])).stdout);
  const statusText = async (runId: string) => (await f.conduit(["run", "status", "--run", runId])).stdout;

  /** Drive `file` to its end with one `conduit run`, or with a run that halts first and a resume. */
  async function end(file: keyof typeof FLOWS, via: string): Promise<{ runId: string; status: any }> {
    const runId = `${file.replace(".yaml", "")}-${via}`;
    if (via === "run") {
      expect((await f.conduit(runArgs(file, runId))).exitCode).toBe(1);
    } else {
      await f.conduit([...runArgs(file, runId), "--budget-wall-clock-seconds", "0"]);
      expect(await status(runId)).toMatchObject({ outcome: "halted", cause: { code: "budget_exceeded", detail: { limit: 0 } }, cards: { unfinished: 1 } });
      // A resume that drove the run exits 0 however it ended, unless the engine threw.
      expect((await f.conduit(["resume", path(file), "--run", runId, "--json"])).exitCode).toBe(file === "gateway.yaml" ? 1 : 0);
    }
    return { runId, status: await status(runId) };
  }

  beforeAll(() => {
    gateway = Bun.serve({ port: 0, fetch: () => Response.json({ error: { message: "prompt is too long" } }, { status: 400 }) });
    f = startHarnessFlow({
      flowYaml: FLOWS["scrap.yaml"],
      files: {
        ...FLOWS,
        "prompts/work.md": "Summarize {{topic.md}} as JSON.\n",
        "topic.md": "What is an andon cord?\n",
        "exit137.sh": "exit 137\n",
        "slow.sh": "touch started\nsleep 5\n",
      },
      entryInput: "topic.md",
      roles: [],
      env: { CONDUIT_BASE_URL: gateway.url.toString().replace(/\/$/, "") },
    });
  });

  afterAll(async () => {
    await f?.cleanup();
    await gateway?.stop(true);
  });

  describe.each(["run", "resume"])("through conduit %s", (via) => {
    test("a command that fails until its card is scrapped", async () => {
      const ended = await end("scrap.yaml", via);
      expect(ended.status).toMatchObject({
        state: "terminal", outcome: "halted", cause: { code: "cards_stopped", detail: { scrapped: 1, held: 0 } },
        stopped_cards: [{ station: "work", cause: { code: "nonzero_exit", detail: { exit_code: 1, attempts: 2 } } }],
      });
      const exported = JSON.parse((await f.conduit(["run", "export", "--run", ended.runId])).stdout);
      const retries = exported.spans.filter((s: any) => s.name === "deterministic.retry");
      expect(retries.map((s: any) => s.attributes.cause.code)).toEqual(["nonzero_exit"]);
      expect(exported.card_log.find((r: any) => r.kind === "terminal").cause).toEqual(ended.status.stopped_cards[0].cause);
    }, TIMEOUT_MS);

    test("a spent wall-clock budget", async () => {
      const { runId, status } = await end("budget.yaml", via);
      expect(status).toMatchObject({
        state: "halted", outcome: "halted", stopped_cards: [], cards: { unfinished: 1 },
        cause: { code: "budget_exceeded", detail: { budget: "wall_clock" } },
      });
      // The flow's 0.6 seconds, not the 0 the run before a resume was given.
      expect(status.cause.detail.limit).toBeCloseTo(0.6);
      expect(status.cause.detail.used).toBeGreaterThanOrEqual(status.cause.detail.limit);
      expect(await statusText(runId)).toContain("halted (budget_exceeded: wall_clock) with 1 unfinished card; resume with: conduit resume");
    }, TIMEOUT_MS);

    test("a gateway that answers HTTP 400", async () => {
      const { runId, status } = await end("gateway.yaml", via);
      expect(status).toMatchObject({
        state: "halted", outcome: "halted", driven: false, stopped_cards: [],
        cause: { code: "engine_error", detail: { http_status: 400 } },
      });
      expect(status.cause.message).toContain("prompt is too long");
      expect(await statusText(runId)).toContain("halted (engine_error: HTTP 400) with 1 unfinished card");
    }, TIMEOUT_MS);
  });

  test("a pooled worker's timeout and its command's own exit 137 are different causes", async () => {
    await f.conduit([...runArgs("timeout.yaml", "pool-timeout"), "--concurrency", "2"]);
    expect((await status("pool-timeout")).stopped_cards[0].cause).toMatchObject({
      code: "timeout", detail: { bound: "wall_clock", limit_seconds: 1, attempts: 2 },
    });
    await f.conduit([...runArgs("exit137.yaml", "pool-exit137"), "--concurrency", "2"]);
    expect((await status("pool-exit137")).stopped_cards[0].cause).toMatchObject({
      code: "nonzero_exit", detail: { exit_code: 137, attempts: 2 },
    });
  }, TIMEOUT_MS);

  test("a driver killed with SIGKILL reads driver_died, and null while it was alive", async () => {
    const driver = Bun.spawn([process.execPath, ENTRY, ...runArgs("killed.yaml", "killed")], {
      env: f.env, cwd: f.root, stdout: "ignore", stderr: "ignore",
    });
    try {
      await waitFor(() => existsSync(join(f.projectRoot, "started")), { timeoutMs: 30_000 });
      expect(await status("killed")).toMatchObject({ state: "running", driven: true, cause: null });
    } finally {
      driver.kill("SIGKILL");
      await driver.exited;
    }
    expect(await status("killed")).toMatchObject({ state: "halted", driven: false, cause: { code: "driver_died", detail: {} } });
  }, TIMEOUT_MS);
});
