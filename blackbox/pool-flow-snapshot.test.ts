/**
 * Issue #240: with `--concurrency` above 1, pooled workers run the flow the
 * run loaded at its start. What happens to flow.yaml during the run changes
 * nothing they do.
 *
 * `first` waits for a file this test writes, so flow.yaml is changed while a
 * worker is running and before the worker for `second` starts. `second` writes
 * its argument to `out`.
 */
import { afterEach, expect, test } from "bun:test";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { startHarnessFlow, type HarnessFlow } from "./harness/harness-flow";

const flow = (value: string) => `
flow: pool-snapshot
project_root: .
flow_version: 1
terminal_lanes: [done, scrap, hold]
security:
  bash: { allow: [sh] }
stations:
  - id: first
    worker: { kind: deterministic, command: sh, args: [first.sh] }
    inputs: [request.json]
    next: second
  - id: second
    worker: { kind: deterministic, command: sh, args: [second.sh, ${value}] }
    next: done
`;

let f: HarnessFlow;
afterEach(async () => { await f?.cleanup(); });

const path = (name: string) => join(f.projectRoot, name);
const release = () => writeFileSync(path("release"), "");

function start() {
  f = startHarnessFlow({
    flowYaml: flow("old"),
    files: {
      "request.json": "{}",
      "first.sh": 'touch started\nn=0\nwhile [ ! -e release ] && [ "$n" -lt 80 ]; do n=$((n + 1)); sleep 0.1; done\n[ -e release ] || touch timed-out\n',
      "second.sh": 'printf %s "$1" > out\n',
    },
    entryInput: "request.json",
    roles: [],
  });
}

const changes: Array<[string, () => void]> = [
  ["does not parse", () => writeFileSync(f.flowPath, "stations: [\n")],
  ["is removed", () => rmSync(f.flowPath)],
  ["is a valid flow with another argument", () => writeFileSync(f.flowPath, flow("new"))],
  // Opening a FIFO with no writer blocks, so a worker that opened flow.yaml at
  // all, even to ignore the result, would never finish its card.
  ["blocks whoever opens it", () => {
    rmSync(f.flowPath);
    expect(Bun.spawnSync(["mkfifo", f.flowPath]).exitCode).toBe(0);
  }],
];

for (const [name, change] of changes) {
  test(`a pooled worker runs the flow from run start when flow.yaml ${name}`, async () => {
    start();
    const running = f.run(["--concurrency", "2"], { timeoutMs: 20_000 });
    await f.waitFor(() => existsSync(path("started")));
    change();
    release();
    const result = await running;
    // Without this, `second` could have started before the change and proved nothing.
    expect(existsSync(path("timed-out")), "`first` gave up before flow.yaml was changed").toBe(false);
    expect(result.exitCode, result.stderr).toBe(0);
    expect(readFileSync(path("out"), "utf8")).toBe("old");
    // `run status` reads flow.yaml for its budget weights, so put it back first.
    rmSync(f.flowPath, { force: true });
    writeFileSync(f.flowPath, flow("old"));
    const status = await f.runStatus();
    expect(status.stdout).toContain("outcome=complete");
  }, 40_000);
}

test("resume loads flow.yaml again, and its workers run that version", async () => {
  start();
  // The run is killed at the timeout, while `first` waits. Its worker keeps the
  // output pipes open until `first` gives up, after about 8 s.
  const killed = f.run(["--concurrency", "2"], { timeoutMs: 6_000 });
  await f.waitFor(() => existsSync(path("started")), { timeoutMs: 5_000 });
  expect((await killed).exitCode).not.toBe(0);
  expect(existsSync(path("out"))).toBe(false);

  // Resume reads flow.yaml before it drives anything, so a broken file changes no card.
  writeFileSync(f.flowPath, "stations: [\n");
  const refused = await f.conduit(["resume", f.flowPath, "--run", f.runId, "--concurrency", "2"]);
  expect(refused.exitCode).not.toBe(0);

  writeFileSync(f.flowPath, flow("new"));
  release();
  const resumed = await f.conduit(["resume", f.flowPath, "--run", f.runId, "--concurrency", "2"]);
  expect(resumed.exitCode, resumed.stderr).toBe(0);
  expect(readFileSync(path("out"), "utf8")).toBe("new");
}, 60_000);

test("a pooled worker runs a command with a very long argument list", async () => {
  start();
  release();
  const long = Array.from({ length: 1_000 }, () => "x".repeat(1_000)).join(", ");
  writeFileSync(f.flowPath, flow(`old, ${long}`));
  const result = await f.run(["--concurrency", "2"]);
  expect(result.exitCode, result.stderr).toBe(0);
  expect(readFileSync(path("out"), "utf8")).toBe("old");
}, 40_000);
