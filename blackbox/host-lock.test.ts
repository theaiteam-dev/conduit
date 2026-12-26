/**
 * Named host lock, `worker.host_lock` (issue #230), through the shipped binary:
 * separate `conduit run` processes with their own flows, project roots and state
 * DBs, and `/usr/bin/flock`, share one lock file.
 *
 * Every locked command proves it is alone by creating a folder that must not
 * exist yet, so an overlap fails the command and its run.
 *
 * BLACK-BOX: imports only the harness-flow module, bun:test and node built-ins.
 */
import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pidAlive, startHarnessFlow, waitFor, type HarnessFlow } from "./harness/harness-flow";

const TIMEOUT_MS = 60_000;
const ENTRY = join(import.meta.dir, "..", "src", "cli", "main.ts");

let shared: string;
let locks: string;
let flows: HarnessFlow[];
let procs: ReturnType<typeof Bun.spawn>[];
beforeEach(() => {
  shared = mkdtempSync(join(tmpdir(), "conduit-bb-host-lock-"));
  locks = join(shared, "locks");
  mkdirSync(locks);
  flows = [];
  procs = [];
});
afterEach(async () => {
  for (const proc of procs) proc.kill("SIGKILL");
  for (const name of ["one", "two"]) {
    const pid = Number(read(`${name}.pid`));
    if (pid > 0 && pidAlive(pid)) process.kill(pid, "SIGKILL");
  }
  for (const flow of flows) await flow.cleanup();
  rmSync(shared, { recursive: true, force: true });
});

const at = (name: string) => join(shared, name);
const read = (name: string) => (existsSync(at(name)) ? readFileSync(at(name), "utf8") : "");
const lockFile = () => join(locks, "heavy-render.lock");
/** Can another program take the lock now? */
const free = () => Bun.spawnSync(["flock", "-n", lockFile(), "true"]).exitCode === 0;

/**
 * A flow whose `render` holds the lock. Its command writes `<name>.pid`, then
 * runs until `<name>.release` exists in the shared folder.
 */
function makeFlow(name: string, { lock = "", worker = "", env = { CONDUIT_HOST_LOCK_DIR: locks } as Record<string, string> } = {}): HarnessFlow {
  const flow = startHarnessFlow({
    flowYaml: `
flow: ${name}
project_root: .
flow_version: 1
budgets:
  run: { wall_clock_minutes: 5, max_tokens: 1000 }
  liveness: { no_progress_minutes: 0.02 }
terminal_lanes: [done, scrap, hold]
security:
  bash: { allow: [sh] }
stations:
  - id: render
    worker: { kind: deterministic, command: sh, args: [render.sh], host_lock: { name: heavy-render${lock} }${worker} }
    inputs: [request.json]
    next: after
  - id: after
    worker: { kind: deterministic, command: sh, args: [after.sh] }
    next: done
`,
    files: {
      "request.json": "{}",
      "render.sh": `
mkdir '${at("busy")}' || exit 9
echo $$ >'${at(`${name}.pid`)}'
while [ ! -e '${at(`${name}.release`)}' ]; do sleep 0.05; done
rmdir '${at("busy")}'
`,
      "after.sh": "true\n",
    },
    entryInput: "request.json",
    roles: [],
    env,
  });
  flows.push(flow);
  return flow;
}

function start(flow: HarnessFlow, concurrency: string) {
  const proc = Bun.spawn(
    [process.execPath, ENTRY, "run", flow.flowPath, "--input", join(flow.projectRoot, "request.json"), "--run-id", flow.runId, "--concurrency", concurrency],
    { env: flow.env, cwd: flow.root, stdout: "ignore", stderr: "pipe" },
  );
  procs.push(proc);
  const stderr = new Response(proc.stderr).text();
  return { kill: () => (proc.kill("SIGKILL"), proc.exited), exited: async () => ({ code: await proc.exited, stderr: await stderr }) };
}
const release = (name: string) => writeFileSync(at(`${name}.release`), "");
const started = (name: string) => waitFor(() => read(`${name}.pid`) !== "");
const waits = (flow: HarnessFlow) =>
  waitFor(async () => (await flow.runStatus()).stdout.includes("waits for host lock 'heavy-render' at station 'render'"), { timeoutMs: 20_000 });
const status = async (flow: HarnessFlow) => JSON.parse((await flow.conduit(["run", "status", "--run", flow.runId, "--json"])).stdout);
const waited = (flow: HarnessFlow) =>
  flow.journalSpans().filter((s) => s.name === "render.host-lock").map((s) => s.attributes.waited_seconds as number);

test.each(["1", "2"])("two runs with their own state DBs never hold it together, --concurrency %s", async (concurrency) => {
  // The command of the second run takes most of its timeout, after a wait longer than that timeout.
  const one = makeFlow("one");
  const two = makeFlow("two", { worker: ", timeout_seconds: 4" });
  const first = start(one, concurrency);
  await started("one");
  const second = start(two, concurrency);
  await waits(two);
  expect(await status(two)).toMatchObject({
    state: "running", driven: true,
    host_lock_waits: [{ card_id: two.cardId, station: "render", lock: "heavy-render" }],
  });
  expect((await status(one)).host_lock_waits).toEqual([]);
  // Longer than the second station's timeout and than no_progress_minutes.
  await Bun.sleep(5_000);
  expect(read("two.pid")).toBe("");
  release("one");
  await started("two");
  await Bun.sleep(2_000);
  release("two");
  for (const run of [first, second]) {
    const { code, stderr } = await run.exited();
    expect(code, stderr).toBe(0);
  }
  expect(waited(one)).toEqual([0]);
  expect(waited(two)[0]).toBeGreaterThanOrEqual(5);
  expect((await status(two)).host_lock_waits).toEqual([]);
  expect(existsSync(lockFile())).toBe(true);
  expect(free()).toBe(true);
}, TIMEOUT_MS);

test("flock(1) on the same file excludes the station, and is excluded by it", async () => {
  const holder = Bun.spawn(["flock", lockFile(), "sh", "-c", "echo held; read -r _"], { stdin: "pipe", stdout: "pipe" });
  procs.push(holder);
  await holder.stdout.getReader().read();
  const one = makeFlow("one");
  const run = start(one, "1");
  await waits(one);
  expect(read("one.pid")).toBe("");
  holder.stdin.end();
  await started("one");
  expect(free()).toBe(false);
  release("one");
  expect((await run.exited()).code).toBe(0);
}, TIMEOUT_MS);

test.each(["1", "2"])("SIGKILL of the kernel keeps the lock until the command ends, --concurrency %s", async (concurrency) => {
  const one = makeFlow("one");
  const two = makeFlow("two");
  const first = start(one, concurrency);
  await started("one");
  const second = start(two, concurrency);
  await waits(two);
  await first.kill();
  const command = Number(read("one.pid"));
  await Bun.sleep(2_500);
  expect(pidAlive(command)).toBe(true);
  expect(free()).toBe(false);
  expect(read("two.pid")).toBe("");
  release("one");
  await started("two");
  expect(pidAlive(command)).toBe(false);
  release("two");
  const { code, stderr } = await second.exited();
  expect(code, stderr).toBe(0);
}, TIMEOUT_MS);

test.each(["1", "2"])("wait_seconds running out holds the card with no attempt spent, --concurrency %s", async (concurrency) => {
  const one = makeFlow("one");
  const two = makeFlow("two", { lock: ", wait_seconds: 2" });
  const first = start(one, concurrency);
  await started("one");
  const { code, stderr } = await start(two, concurrency).exited();
  expect(code).toBe(1);
  expect(stderr).toContain("host lock 'heavy-render'");
  expect(await status(two)).toMatchObject({
    cards: { held: 1 },
    stopped_cards: [{ station: "render", attempt: 0, cause: { code: "host_lock_timeout", detail: { lock: "heavy-render", waited_seconds: expect.any(Number) } } }],
  });
  expect(read("two.pid")).toBe("");
  release("one");
  expect((await first.exited()).code).toBe(0);
}, TIMEOUT_MS);

test("a run and a resume refuse to start without a usable folder, and doctor says so", async () => {
  for (const [env, reason] of [
    [{}, "CONDUIT_HOST_LOCK_DIR is not set"],
    [{ CONDUIT_HOST_LOCK_DIR: at("missing") }, "does not exist"],
  ] as const) {
    const flow = makeFlow("one", { env });
    for (const { exitCode, stderr } of [await flow.run(), await flow.conduit(["resume", flow.flowPath])]) {
      expect(exitCode).toBe(1);
      expect(stderr).toContain("worker.host_lock at station(s) 'render' cannot be used");
      expect(stderr).toContain(reason);
    }
    const doctor = await flow.conduit(["doctor", flow.flowPath]);
    expect(doctor.stdout + doctor.stderr).toMatch(new RegExp(`host-lock.*${reason}`));
  }
  expect(read("one.pid")).toBe("");
}, TIMEOUT_MS);

test("a symlink in place of the lock file holds the card", async () => {
  symlinkSync(at("target"), lockFile());
  const one = makeFlow("one");
  expect((await start(one, "1").exited()).code).toBe(1);
  expect((await status(one)).stopped_cards).toMatchObject([{ attempt: 0, cause: { code: "setup_failed", detail: { what: "host_lock" } } }]);
  expect(existsSync(at("target"))).toBe(false);
  expect(read("one.pid")).toBe("");
}, TIMEOUT_MS);
