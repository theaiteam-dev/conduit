/**
 * Flows the listener starts itself (#219), through the shipped binary: polls
 * with real scripts, a set time that was missed, `--validate`, and a signal
 * during a poll. A poll runs when the listener starts and when a run slot
 * frees, and a missed time is made by moving the saved one back, so no test
 * waits for a clock minute.
 *
 * BLACK-BOX: imports only bun:test, bun:sqlite and node built-ins.
 */
import { Database } from "bun:sqlite";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const CONDUIT_ENTRY = join(import.meta.dir, "..", "src", "cli", "main.ts");
const TIMEOUT_MS = 90_000;
const DAY = 24 * 3_600_000;

interface Listen {
  out: string;
  exited: Promise<number>;
  kill(signal: NodeJS.Signals): void;
}

let root: string;
let listeners: Listen[];

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "conduit-blackbox-schedule-"));
  mkdirSync(join(root, "work"));
  listeners = [];
});
afterEach(async () => {
  writeFileSync(file("release-all"), "");
  for (const listener of listeners) await stop(listener);
  rmSync(root, { recursive: true, force: true });
});

const file = (name: string) => join(root, "work", name);
const read = (name: string) => (existsSync(file(name)) ? readFileSync(file(name), "utf8") : "");
const lines = (name: string) => read(name).split("\n").filter(Boolean);
const statePath = () => join(root, "conduit.sqlite");

function query<T>(path: string, sql: string): T[] {
  const db = new Database(path);
  try {
    return db.query(sql).all() as T[];
  } finally {
    db.close();
  }
}
const events = () => query<{ event_id: string }>(statePath(), "SELECT event_id FROM ingress_events ORDER BY rowid").map((e) => e.event_id);
const runs = () => query<{ status: string }>(statePath(), "SELECT status FROM runs");
const outcomes = () => query<{ outcome: string }>(join(root, "journal.sqlite"), "SELECT outcome FROM ingress_log ORDER BY rowid").map((r) => r.outcome);
const polled = () => query<{ last_poll_outcome: string; last_poll_items: number; last_poll_at: number }>(
  statePath(), "SELECT * FROM ingress_schedules WHERE last_poll_at IS NOT NULL");

/** `do` writes down its input, then waits for `release-<id>` or `release-all`. */
function writeFlow(ingress: string): void {
  writeFileSync(join(root, "flow.yaml"), `flow: work
project_root: ./work
flow_version: 1
settings: { depth: { type: string, default: quick } }
defaults: { workspace: per_run }
terminal_lanes: [done, scrap, hold]
security: { bash: { allow: [bun, sh] } }
stations:
  - { id: do, next: done, inputs: [event.json], worker: { kind: deterministic, command: bun, args: ["${file("do.ts")}"] } }
channels:
  ingress:
    type: schedule
${ingress}
`);
  writeFileSync(file("do.ts"), `
    import { appendFileSync, existsSync, readFileSync } from "node:fs";
    const { body } = JSON.parse(readFileSync("event.json", "utf8"));
    appendFileSync("${file("started")}", JSON.stringify(body) + " " + process.env.CONDUIT_SETTING_DEPTH + "\\n");
    while (!existsSync("${file("release-")}" + body.id) && !existsSync("${file("release-all")}")) await Bun.sleep(20);
  `);
}
const POLL = `    cron: "@yearly"
    timezone: UTC
    poll: { command: sh, args: [poll.sh], timeout_seconds: 30 }
    event_id: { from: json_path, path: $.id }`;
const SET_TIME = `    cron: "30 7 * * *"
    timezone: America/New_York`;
const setItems = (...ids: string[]) => writeFileSync(file("items.json"), JSON.stringify(ids.map((id) => ({ id }))));

function spawnListen(manifest: string, args: string[] = []): Listen {
  const manifestPath = join(root, "engine.yaml");
  writeFileSync(manifestPath, `flows: { work: ./flow.yaml }\nglobal_alert_channel: "#ops"\n${manifest}`);
  const proc = Bun.spawn([process.execPath, CONDUIT_ENTRY, "listen", "--manifest", manifestPath, ...args], {
    env: {
      ...(process.env as Record<string, string>),
      CONDUIT_STATE_DB: statePath(),
      CONDUIT_JOURNAL_DB: join(root, "journal.sqlite"),
      CONDUIT_PROJECT_ROOT: root,
      CONDUIT_API_KEY: "blackbox-key",
      CONDUIT_BASE_URL: "http://127.0.0.1:9/v1",
      CONDUIT_REDRIVE_INTERVAL_MS: "200",
    },
    stdout: "pipe", stderr: "pipe",
  });
  const listener: Listen = { out: "", exited: proc.exited, kill: (signal) => proc.kill(signal) };
  for (const stream of [proc.stdout, proc.stderr]) {
    void (async () => {
      const decoder = new TextDecoder();
      for await (const chunk of stream) listener.out += decoder.decode(chunk, { stream: true });
    })();
  }
  listeners.push(listener);
  return listener;
}
async function waitFor(what: string, done: () => boolean): Promise<void> {
  const deadline = Date.now() + 30_000;
  while (!done()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}:\n${listeners.map((l) => l.out).join("\n---\n")}`);
    await Bun.sleep(30);
  }
}
async function start(manifest = "max_concurrent_runs: 1\n"): Promise<Listen> {
  const listener = spawnListen(manifest);
  let code: number | undefined;
  void listener.exited.then((c) => { code = c; });
  await waitFor("the listener", () => code !== undefined || listener.out.includes("no HTTP listener"));
  if (code !== undefined) throw new Error(`the listener exited with ${code}:\n${listener.out}`);
  return listener;
}
async function stop(listener: Listen): Promise<number> {
  listener.kill("SIGTERM");
  const code = await Promise.race([listener.exited, Bun.sleep(15_000).then(() => -1)]);
  if (code === -1) listener.kill("SIGKILL");
  return code;
}

test("polls: nothing for an empty list, one item per slot, and no item twice after a restart", async () => {
  writeFlow(POLL);
  writeFileSync(file("poll.sh"), "echo 'looked for work' >&2\ncat items.json\n");
  setItems();
  const manifest = "max_concurrent_runs: 1\nsettings: { work: { depth: deep } }\n";
  const first = await start(manifest);
  await waitFor("the empty poll", () => polled().length === 1);
  expect(polled()).toMatchObject([{ last_poll_outcome: "ok", last_poll_items: 0 }]);
  expect([events(), runs(), outcomes()]).toEqual([[], [], []]);
  expect(first.out).toContain(`flow 'work' polls on cron "@yearly" UTC, next `);
  expect(first.out).not.toContain("looked for work");
  expect(await stop(first)).toBe(0);

  setItems("A", "B");
  const second = await start(manifest);
  await waitFor("item A", () => lines("started").length === 1);
  await Bun.sleep(500); // Longer than two sweeps.
  expect(lines("started")).toEqual(['{"id":"A"} deep']);
  // B has no row while A holds the slot, so a changed list can still put another item first.
  expect(events()).toEqual(["schedule:work:A"]);
  writeFileSync(file("release-A"), "");
  await waitFor("item B", () => lines("started").length === 2);
  expect(events()).toEqual(["schedule:work:A", "schedule:work:B"]);
  writeFileSync(file("release-B"), "");
  await waitFor("both runs", () => runs().filter(({ status }) => status === "done").length === 2);
  await stop(second);

  const before = polled()[0]!.last_poll_at;
  await start(manifest);
  await waitFor("the poll after the restart", () => polled()[0]!.last_poll_at > before);
  await Bun.sleep(500);
  expect(lines("started")).toHaveLength(2);
  expect(events()).toHaveLength(2);
  expect(outcomes()).toEqual(["accepted", "accepted"]);
}, TIMEOUT_MS);

test("a failing poll starts nothing, and alerts once until it works again", async () => {
  writeFlow(POLL);
  writeFileSync(file("poll.sh"), `echo '[{"id":"A"}]'\necho 'no access' >&2\nexit 4\n`);
  for (let i = 1; i <= 2; i++) {
    const listener = await start();
    await waitFor(`failure ${i}`, () => outcomes().length === i);
    await stop(listener);
  }
  expect(outcomes()).toEqual(["poll_failed", "poll_failed"]);
  expect(events()).toEqual([]);
  const alerts = () => listeners.flatMap(({ out }) => out.split("\n").filter((line) => line.includes("[ingress alert]")));
  expect(alerts()).toEqual([expect.stringContaining("poll_failed: the script exited with code 4: no access")]);

  writeFileSync(file("poll.sh"), "echo '[]'\n");
  await start();
  await waitFor("the recovery", () => alerts().length === 2);
  expect(alerts()[1]).toContain("the poll works again");
}, TIMEOUT_MS);

test("a set time: nothing on the first start, one run for several missed times, none after another restart", async () => {
  writeFlow(SET_TIME);
  const first = await start("");
  expect(first.out).toMatch(/flow 'work' runs on cron "30 7 \* \* \*" America\/New_York, next \d{4}-\d\d-\d\d 07:30 -0[45]:00/);
  await waitFor("the saved time", () => query(statePath(), "SELECT * FROM ingress_schedules").length === 1);
  expect(events()).toEqual([]);
  await stop(first);

  query(statePath(), `UPDATE ingress_schedules SET last_due_at = last_due_at - ${3 * DAY} RETURNING flow_id`);
  writeFileSync(file("release-all"), "");
  const second = await start("");
  await waitFor("the missed run", () => runs().some(({ status }) => status === "done"));
  const { scheduled_for: scheduledFor } = JSON.parse(lines("started")[0]!.split(" ")[0]!) as { scheduled_for: string };
  const late = Date.now() - Date.parse(scheduledFor);
  expect(late).toBeGreaterThan(0);
  expect(late).toBeLessThan(DAY + 2 * 3_600_000);
  expect(events()).toEqual([`schedule:work:${scheduledFor}`]);
  await stop(second);

  const third = await start("");
  await Bun.sleep(500);
  await stop(third);
  expect(events()).toHaveLength(1);
  expect(lines("started")).toHaveLength(1);
}, TIMEOUT_MS);

test.each([["with a shutdown grace", "shutdown_grace_seconds: 20\n"], ["without one", ""]])(
  "SIGTERM kills a running poll script and starts nothing from it, %s", async (_, grace) => {
    writeFlow(POLL);
    writeFileSync(file("poll.sh"), `echo '[{"id":"A"}]'\necho $$ >pid\nexec sleep 60\n`);
    const listener = await start(`max_concurrent_runs: 1\n${grace}`);
    await waitFor("the script", () => read("pid") !== "");
    expect(await stop(listener)).toBe(0);
    // Reaping takes a moment, and depends on what adopts the script.
    const running = () => {
      try {
        return !/^State:\s+[ZX]/m.test(readFileSync(`/proc/${read("pid").trim()}/status`, "utf8"));
      } catch (err) {
        // ESRCH: the process went away between the open and the read.
        if (["ENOENT", "ESRCH"].includes((err as NodeJS.ErrnoException).code ?? "")) return false;
        throw err;
      }
    };
    await waitFor("the script to die", () => !running());
    expect([events(), outcomes()]).toEqual([[], []]);
  }, TIMEOUT_MS);

test("--validate prints the next three times, runs no script, and refuses a bad schedule", async () => {
  const validate = async (manifest = "max_concurrent_runs: 1\n") => {
    const listener = spawnListen(manifest, ["--validate"]);
    return { code: await listener.exited, out: listener.out };
  };
  writeFlow(SET_TIME);
  const times = await validate();
  expect(times.code).toBe(0);
  expect(times.out.match(/\d{4}-\d\d-\d\d 07:30 -0[45]:00/g)).toHaveLength(3);

  writeFlow(POLL);
  writeFileSync(file("poll.sh"), "touch polled\necho '[]'\n");
  expect((await validate()).code).toBe(0);
  expect(existsSync(file("polled"))).toBe(false);
  expect(await validate("")).toMatchObject({ code: 1, out: expect.stringContaining("needs a limit on concurrent runs") });
  writeFlow(POLL.replace("command: sh", "command: python3"));
  expect(await validate()).toMatchObject({ code: 1, out: expect.stringContaining("[INVALID_POLL]") });
}, TIMEOUT_MS);
