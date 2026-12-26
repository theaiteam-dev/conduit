/**
 * An answer to one rank station moves only the card that asked, and only past
 * the question it answers (#261), through the shipped binary: two questions in
 * one card are both asked, and a run leaves a held card of another run alone.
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

let root: string;
let asks: string[];
let slack: ReturnType<typeof Bun.serve>;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "conduit-blackbox-rank-"));
  mkdirSync(join(root, "part"));
  writeFileSync(path("board.json"), '["A","B"]');
  writeFileSync(path("plan.ts"), `
    await Bun.write("plan.json", JSON.stringify({ children: [{ id: "part-1", depends_on: [], owned_paths: ["part"] }] }));
  `);
  asks = [];
  slack = Bun.serve({
    port: 0, hostname: "127.0.0.1",
    async fetch(request) {
      asks.push(await request.text());
      return Response.json({ ok: true, ts: `1.${asks.length}`, channel: "C" });
    },
  });
});
afterEach(() => {
  slack.stop(true);
  rmSync(root, { recursive: true, force: true });
});

const path = (name: string) => join(root, name);

/** A child that is approved at `pick`, shipped, and perhaps approved again at `pick2`. */
function writeFlow(afterShip: "done" | "pick2", ship: string): void {
  writeFileSync(path("ship.ts"), ship);
  const rank = (id: string, next: string) => `  - id: ${id}
    next: ${next}
    inputs: [board.json]
    outputs: []
    check: { kind: rank, candidates_from: board.json, selection_out: ${id}.json, no_selection_policy: scrap }
`;
  writeFileSync(path("flow.yaml"), `flow: picks
project_root: .
flow_version: 1
terminal_lanes: [done, scrap, hold]
security: { bash: { allow: [bun] } }
channels: { egress: [{ type: slack, target: "#c", uses: [hitl] }] }
stations:
  - id: plan
    fan_out: 1
    child_entry: pick
    child_terminal: done
    resume_at: merge
    next: merge
    inputs: [in.json]
    outputs: [plan.json]
    worker: { kind: deterministic, command: bun, args: [plan.ts] }
${rank("pick", "ship")}  - { id: ship, effectful: true, next: ${afterShip}, inputs: [], outputs: [receipt], worker: { kind: deterministic, command: bun, args: [ship.ts] } }
${afterShip === "pick2" ? rank("pick2", "done") : ""}  - { id: merge, next: done, fan_in: { policy: all }, inputs: [], outputs: [], worker: { kind: deterministic, command: bun, args: ["--version"] } }
`);
}

async function conduit(...args: string[]): Promise<number> {
  const proc = Bun.spawn([process.execPath, CONDUIT_ENTRY, ...args], {
    cwd: root, stdout: "ignore", stderr: "ignore",
    env: {
      ...(process.env as Record<string, string>), CONDUIT_PROJECT_ROOT: root,
      CONDUIT_STATE_DB: path("conduit.sqlite"), CONDUIT_JOURNAL_DB: path("conduit.journal.sqlite"),
      CONDUIT_API_KEY: "blackbox-key", CONDUIT_BASE_URL: "http://127.0.0.1:9/v1",
      SLACK_BOT_TOKEN: "blackbox-token", SLACK_API_BASE_URL: `http://127.0.0.1:${slack.port}`,
    },
  });
  return proc.exited;
}
const start = (run: string) => conduit("run", path("flow.yaml"), "--run-id", run, "--input-inline", "{}");
const resume = (run: string) => conduit("resume", path("flow.yaml"), "--run", run);
const question = (run: string, station: string) => `hitl::${run}::part-1::${station}::0`;
async function answer(run: string, station: string, selection: string): Promise<void> {
  expect(await conduit("reply", "--correlation-id", question(run, station), "--selection", selection, "--run", run)).toBe(0);
}

function query<T>(file: string, use: (db: Database) => T): T {
  const db = new Database(path(file));
  try {
    return use(db);
  } finally {
    db.close();
  }
}
const child = (run: string) => query("conduit.sqlite", (db) => db.query(
  "SELECT lane, status, json_extract(stop_cause_json, '$.code') AS cause FROM cards WHERE run_id = ? AND id = 'part-1'",
).get(run));
const chosen = (station: string) =>
  existsSync(path(`${station}.json`)) ? JSON.parse(readFileSync(path(`${station}.json`), "utf8")) : null;

/** The query docs/installation.md gives for questions that were never answered, on this journal. */
function skippedQuestions(): string {
  const doc = readFileSync(join(REPO, "docs", "installation.md"), "utf8");
  const block = /<!-- skipped-questions-query: .*?-->\n```sh\n(.*?)\n```/s.exec(doc)![1]!;
  const proc = Bun.spawnSync(["sh", "-c", block.replaceAll("/data/", `${root}/`)], { stdout: "pipe", stderr: "pipe" });
  expect(proc.stderr.toString()).toBe("");
  return proc.stdout.toString();
}

test("a second rank station asks its own question, and waits for its own answer", async () => {
  writeFlow("pick2", 'await Bun.write("receipt", "shipped");');
  await start("one");
  expect(child("one")).toEqual({ lane: "pick", status: "held", cause: "awaiting_human" });
  await answer("one", "pick", "A");
  await resume("one");
  expect(child("one")).toEqual({ lane: "pick2", status: "held", cause: "awaiting_human" });
  expect(asks.length).toBe(2);
  expect(chosen("pick2")).toBeNull();

  await answer("one", "pick2", "B");
  expect(await resume("one")).toBe(0);
  expect(child("one")).toEqual({ lane: "done", status: "complete", cause: null });
  expect(chosen("pick")).toEqual({ selection: "A", correlation_id: question("one", "pick") });
  expect(chosen("pick2")).toEqual({ selection: "B", correlation_id: question("one", "pick2") });
  expect(asks.length).toBe(2);

  // What an older version left: pick2 passed with the answer to pick.
  expect(skippedQuestions()).not.toContain("part-1");
  query("conduit.journal.sqlite", (db) => db.query(
    "DELETE FROM journal WHERE name = 'hitl.selection' AND station = 'pick2'",
  ).run());
  expect(skippedQuestions()).toMatch(/one .*part-1 .*pick2 /);
}, 60_000);

test("a waiting run does not release an answered card of another run that is held for something else", async () => {
  writeFlow("done", "// leaves no receipt");
  await start("default");
  await answer("default", "pick", "A");
  await resume("default");
  const held = child("default");
  expect(held).toEqual({ lane: "ship", status: "held", cause: "output_missing" });

  await start("two");
  await resume("two");
  expect(child("two")).toEqual({ lane: "pick", status: "held", cause: "awaiting_human" });
  expect(child("default")).toEqual(held);
}, 60_000);
