/**
 * Two runs with the same child id at an effectful station (#9), through the
 * shipped binary: each publishes once, a deleted run publishes again when it is
 * started again, and a database from before the fix is upgraded without a
 * second publish.
 *
 * BLACK-BOX: imports only bun:test, bun:sqlite and node built-ins.
 */
import { Database } from "bun:sqlite";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const REPO = join(import.meta.dir, "..");
const CONDUIT_ENTRY = join(REPO, "src", "cli", "main.ts");
const KEY = "1:part-1:publish:0";

let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "conduit-blackbox-outbox-"));
  mkdirSync(join(root, "part"));
  writeFileSync(join(root, "plan.ts"), `
    await Bun.write("plan.json", JSON.stringify({ children: [{ id: "part-1", depends_on: [], owned_paths: ["part"] }] }));
  `);
  writeFileSync(join(root, "publish.ts"), `
    import { appendFileSync } from "node:fs";
    appendFileSync("ledger", "published\\n");
  `);
  writeFileSync(join(root, "flow.yaml"), `flow: two-runs
project_root: .
flow_version: 1
terminal_lanes: [done, scrap, hold]
security: { bash: { allow: [bun] } }
stations:
  - id: plan
    fan_out: 1
    child_entry: publish
    child_terminal: done
    resume_at: merge
    next: merge
    inputs: [in.json]
    outputs: [plan.json]
    worker: { kind: deterministic, command: bun, args: [plan.ts] }
  - { id: publish, effectful: true, next: done, inputs: [], outputs: [], worker: { kind: deterministic, command: bun, args: [publish.ts] } }
  - { id: merge, next: done, fan_in: { policy: all }, inputs: [], outputs: [], worker: { kind: deterministic, command: bun, args: ["--version"] } }
`);
});
afterEach(() => { rmSync(root, { recursive: true, force: true }); });

const path = (name: string) => join(root, name);
function conduit(...args: string[]) {
  const proc = Bun.spawnSync([process.execPath, CONDUIT_ENTRY, ...args], {
    cwd: root, stdout: "pipe", stderr: "pipe",
    env: {
      ...(process.env as Record<string, string>), CONDUIT_PROJECT_ROOT: root,
      CONDUIT_STATE_DB: path("conduit.sqlite"), CONDUIT_JOURNAL_DB: path("conduit.journal.sqlite"),
      CONDUIT_API_KEY: "blackbox-key", CONDUIT_BASE_URL: "http://127.0.0.1:9/v1",
    },
  });
  return { code: proc.exitCode, out: proc.stdout.toString(), err: proc.stderr.toString() };
}
/** Start a run and see it finish. */
const finish = (id: string) => expect(conduit("run", path("flow.yaml"), "--run-id", id, "--input-inline", "{}")).toMatchObject({ code: 0 });
const published = () => (existsSync(path("ledger")) ? readFileSync(path("ledger"), "utf8").split("\n").length - 1 : 0);
function inState<T>(use: (db: Database) => T): T {
  const db = new Database(path("conduit.sqlite"));
  try {
    return use(db);
  } finally {
    db.close();
  }
}
const records = () => inState((db) => db.query("SELECT run_id, idempotency_key AS key FROM outbox ORDER BY run_id").all());
const child = (id: string) => inState((db) => db.query("SELECT lane, status FROM cards WHERE run_id = ? AND id = 'part-1'").get(id));

/** The query docs/installation.md gives for effects that were skipped, on these databases. */
function skippedEffects(): string {
  const doc = readFileSync(join(REPO, "docs", "installation.md"), "utf8");
  const block = /<!-- skipped-effects-query: .*?-->\n```sh\n(.*?)\n```/s.exec(doc)![1]!;
  const proc = Bun.spawnSync(["sh", "-c", block.replaceAll("/data/", `${root}/`)], { stdout: "pipe", stderr: "pipe" });
  expect(proc.stderr.toString()).toBe("");
  return proc.stdout.toString();
}

/** What an older version left: one record under `default`, whichever runs acted. */
function rewindToV20(db: Database): void {
  db.exec(`DELETE FROM outbox WHERE run_id <> 'one'; UPDATE outbox SET run_id = 'default';
    DROP TABLE outbox_unresolved; PRAGMA user_version = 20`);
}

test("each run publishes once, a resume repeats nothing, and a deleted run can start again", () => {
  finish("one");
  expect(published()).toBe(1);
  finish("two");
  expect(published()).toBe(2);
  expect(records()).toEqual([{ run_id: "one", key: KEY }, { run_id: "two", key: KEY }]);
  expect(skippedEffects()).not.toContain(KEY);

  for (const id of ["one", "two"]) {
    inState((db) => {
      db.query("UPDATE cards SET lane = 'publish', status = 'ready' WHERE run_id = ? AND id = 'part-1'").run(id);
      db.query("UPDATE runs SET status = 'halted', outcome = 'halted' WHERE run_id = ?").run(id);
    });
    expect(conduit("resume", path("flow.yaml"), "--run", id).code).toBe(0);
    expect(child(id)).toEqual({ lane: "done", status: "complete" });
  }
  expect(published()).toBe(2);

  expect(conduit("run", "delete", "--run", "one").code).toBe(0);
  expect(records()).toEqual([{ run_id: "two", key: KEY }]);
  finish("one");
  expect(published()).toBe(3);
}, 60_000);

test("an upgrade with one record for two runs holds the unfinished one and publishes nothing", () => {
  finish("one");
  finish("two");
  inState((db) => {
    rewindToV20(db);
    db.exec("UPDATE cards SET lane = 'publish', status = 'ready' WHERE run_id = 'two' AND id = 'part-1'");
    db.exec("UPDATE runs SET status = 'halted', outcome = 'halted' WHERE run_id = 'two'");
  });
  const resumed = conduit("resume", path("flow.yaml"), "--run", "two");
  expect(resumed.err).toContain(`without saying which (key: ${KEY})`);
  expect(child("two")).toEqual({ lane: "publish", status: "held" });
  expect(published()).toBe(2);
  expect(records()).toEqual([{ run_id: "", key: KEY }]);
  expect(conduit("run", "status", "--run", "two", "--json").out).toContain(KEY);
  // A later resume does not send it either.
  conduit("resume", path("flow.yaml"), "--run", "two");
  expect(published()).toBe(2);
  expect(skippedEffects()).toMatch(/ one .* \(not known\) /);
}, 60_000);

test("the query in the docs names a run whose publish was skipped", () => {
  finish("one");
  finish("two");
  inState(rewindToV20);
  const before = skippedEffects();
  expect(before).toMatch(/ one .* default /);
  expect(before).toMatch(/ two .* default /);

  // The second run started later, so the record is the first run's for certain.
  inState((db) => db.exec("UPDATE runs SET created_at = created_at + 3600 WHERE run_id = 'two'"));
  finish("three");
  expect(records()).toEqual([{ run_id: "one", key: KEY }, { run_id: "three", key: KEY }]);
  const after = skippedEffects();
  expect(after).toMatch(/ 0 │ two .* one,three /);
  expect(after).not.toContain(" 1 │");
}, 60_000);
