/**
 * Issue #244: the host takes the kernel's cgroup away during a run. The next
 * station cannot run its command in a cgroup of its own, so it must not run it
 * at all. The card is held at that station with the reason, and no attempt is
 * spent.
 *
 * `first` makes the kernel's cgroup read-only, so no station can create one
 * after it. The kernel runs in a scope of its own, so nothing else is affected.
 *
 * BLACK-BOX: imports only the harness-flow module, bun:test, bun:sqlite and node built-ins.
 */
import { afterEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { chmodSync, existsSync, mkdirSync, readFileSync, rmdirSync } from "node:fs";
import { join } from "node:path";
import { startHarnessFlow, type HarnessFlow } from "./harness/harness-flow";

const TIMEOUT_MS = 40_000;
const ENTRY = join(import.meta.dir, "..", "src", "cli", "main.ts");

const flow = (effectful: boolean) => `
flow: cgroup-lost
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
    effectful: ${effectful}
    worker: { kind: deterministic, command: sh, args: [second.sh] }
    next: done
`;

/** A cgroup of this test's own, below the one the suite runs in, or null where it cannot make one. */
function makeCgroup(): string | null {
  try {
    const own = "/sys/fs/cgroup" + /^0::(.*)$/m.exec(readFileSync("/proc/self/cgroup", "utf8"))![1];
    const dir = join(own, `bb-cgroup-lost-${process.pid}-${Date.now()}`);
    mkdirSync(dir);
    if (existsSync(join(dir, "cgroup.kill"))) return dir;
    rmdirSync(dir);
    return null;
  } catch {
    return null;
  }
}

const probe = makeCgroup();
if (probe !== null) rmdirSync(probe);
// Root ignores the read-only mode, so the loss cannot be staged.
const canRun = process.getuid?.() !== 0 && (probe !== null || process.env.CONDUIT_REQUIRE_CGROUP_CONTAINMENT === "1");

let f: HarnessFlow;
let cgroup: string | null = null;
afterEach(async () => {
  await f?.cleanup();
  if (cgroup === null) return;
  chmodSync(cgroup, 0o755);
  for (let n = 0; n < 100 && existsSync(cgroup); n++) {
    try { rmdirSync(cgroup); } catch { await Bun.sleep(20); }
  }
  cgroup = null;
});

test.skipIf(!canRun).each([
  ["pooled worker, --concurrency 2", "2", false],
  ["in the kernel, --concurrency 1", "1", false],
  ["effectful, in the kernel", "2", true],
])("a station that cannot get a cgroup holds its card: %s", async (_name, concurrency, effectful) => {
  cgroup = makeCgroup();
  expect(cgroup, "cannot create a cgroup below the suite's own").not.toBeNull();
  f = startHarnessFlow({
    flowYaml: flow(effectful),
    files: {
      "request.json": "{}",
      // Its own cgroup is `<kernel's cgroup>/conduit-...`, whoever started it.
      "first.sh": 'own=/sys/fs/cgroup$(sed -n "s/^0:://p" /proc/self/cgroup)\nchmod a-w "$(dirname "$own")"\n',
      "second.sh": "touch ran\n",
    },
    entryInput: "request.json",
    roles: [],
  });
  const driver = Bun.spawn(
    ["sh", "-c", 'echo $$ > "$0/cgroup.procs" && exec "$@"', cgroup!, process.execPath, ENTRY, "run", f.flowPath,
      "--input", join(f.projectRoot, "request.json"), "--run-id", f.runId, "--concurrency", concurrency],
    { env: f.env, cwd: f.root, stdout: "ignore", stderr: "pipe" },
  );
  const stderr = await new Response(driver.stderr).text();
  expect(await driver.exited, stderr).toBe(1);
  expect(stderr).not.toContain("fatal:");
  expect(existsSync(join(f.projectRoot, "ran"))).toBe(false);

  const status = JSON.parse((await f.conduit(["run", "status", "--run", f.runId, "--json"])).stdout);
  expect(status).toMatchObject({
    cause: { code: "cards_stopped", detail: { scrapped: 0, held: 1 } },
    stopped_cards: [{ station: "second", attempt: 0, cause: { code: "setup_failed", detail: { what: "containment" } } }],
  });
  const { message } = status.stopped_cards[0].cause;
  expect(message).toContain("'second' could not run the command");
  expect(message).toContain(cgroup!);
  expect(message).toContain("EACCES");

  // The side effect never happened, so no intent may say that it might have.
  const db = new Database(f.env.CONDUIT_STATE_DB!, { readonly: true });
  try {
    expect(db.query("SELECT COUNT(*) AS n FROM outbox").get()).toEqual({ n: 0 });
  } finally {
    db.close();
  }
}, TIMEOUT_MS);
