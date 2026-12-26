/**
 * `conduit backup`, `backup verify` and a restore (issue #232), through the
 * real CLI and listener.
 *
 *   1. Backups while a run writes; then the listener is killed, the backup
 *      takes the place of the databases, and the restarted listener finishes a
 *      held run when a person answers. The effectful station does not run again.
 *   2. A run that lost its driver after an effect is resumed from a backup
 *      restored into a new directory. A keyed agent session goes on there.
 *
 * BLACK-BOX: imports only the harness modules, bun:test and built-ins. The
 * database reads are for facts no command prints.
 */
import { afterEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { createHmac } from "node:crypto";
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { FakeClaudeSdkLogEntry, FakeClaudeSdkRole } from "./harness/fake-claude-sdk";
import { startHarnessFlow, type HarnessFlow, type HarnessStub } from "./harness/harness-flow";
import { startJourneyHarness, type Harness } from "./harness/journey-harness";

const TIMEOUT_MS = 120_000;
let h: Harness | undefined;
let f: HarnessFlow | undefined;
afterEach(async () => {
  await h?.cleanup();
  await f?.cleanup();
  h = f = undefined;
});

const lines = (path: string) => existsSync(path) ? readFileSync(path, "utf8").split("\n").filter(Boolean) : [];

const HELD_FLOW = `flow: backup-held
project_root: ./workspace
flow_version: 1
terminal_lanes: [done, scrap, hold]
stations:
  - { id: publish, next: select, effectful: true, worker: { kind: deterministic, role: publish, command: bun, args: [publish.ts] }, inputs: [], outputs: [post.txt] }
  - id: select
    next: finish
    inputs: [post.txt]
    check:
      kind: rank
      class: taste
      critic: { role: selector, model: m, prompt_file: ask.md }
      on_reject: publish
      rework_cap: 2
      progress_signal: findings_hash
  - { id: finish, next: done, worker: { kind: deterministic, role: finish, command: bun, args: [finish.ts] }, inputs: [], outputs: [] }
channels:
  ingress:
    type: webhook
    route: /backup
    auth: { type: hmac, secret_env: CONDUIT_SLACK_SIGNING_SECRET }
    event_id: { from: header, name: x-delivery }
  egress:
    - { type: slack, target: "#test", uses: [hitl, alerts], hold_timeout_seconds: 3600, on_timeout: scrap }
security:
  bash: { allow: [bun], deny_shell_metachars: true }
`;

const STEPS = 40;
const BUSY_FLOW = `flow: backup-busy
project_root: ./workspace
flow_version: 1
terminal_lanes: [done, scrap, hold]
stations:
${Array.from({ length: STEPS }, (_, i) =>
  `  - { id: s${i}, next: ${i === STEPS - 1 ? "done" : `s${i + 1}`}, worker: { kind: deterministic, role: work, command: "true", args: [] }, inputs: [${i === 0 ? "busy.txt" : ""}], outputs: [] }`).join("\n")}
channels: { ingress: { type: cli } }
security:
  bash: { allow: ["true"], deny_shell_metachars: true }
`;

test("a backup made during a run restores a held run, which finishes with the same figures and no second effect", async () => {
  h = await startJourneyHarness({
    webhookFlow: HELD_FLOW,
    webhookFiles: { "ask.md": "Rank the candidates.\n", "busy.yaml": BUSY_FLOW },
    redriveIntervalMs: 500,
  });
  const file = (name: string) => join(h!.projectRoot, name);
  const root = dirname(h.projectRoot);
  const vault = join(root, "vault");
  const folder = join(vault, "conduit");
  mkdirSync(vault);
  writeFileSync(file("publish.ts"), 'import { appendFileSync, writeFileSync } from "node:fs";\nappendFileSync("ledger", "published\\n"); writeFileSync("post.txt", "post");\n');
  writeFileSync(file("finish.ts"), 'require("node:fs").appendFileSync("finished", "x\\n");\n');

  const body = '{"subject":"one"}';
  const res = await fetch(h.listenerBaseUrl + "/backup", {
    method: "POST", body,
    headers: {
      "content-type": "application/json", "x-delivery": "first",
      "X-Hub-Signature-256": "sha256=" + createHmac("sha256", h.signingSecret).update(body).digest("hex"),
    },
  });
  const { run_id: runId } = await res.json() as { run_id: string };
  const status = async (id: string) => JSON.parse((await h!.runConduit(["run", "status", "--run", id, "--json"])).stdout);
  const usage = async (id: string) => JSON.parse((await h!.runConduit(["run", "usage", "--run", id, "--json"])).stdout);
  let ask = "";
  await h.waitFor(() => {
    const reason = h!.assert.explainField(`entry-${runId}`, "reason", { runId });
    ask = typeof reason === "string" && reason.startsWith("hitl::") ? reason : "";
    return ask !== "";
  }, { timeoutMs: 30_000 });
  await h.waitFor(async () => (await status(runId)).state !== "running", { timeoutMs: 30_000 });

  // ── Back up over and over while another run writes. ──
  let writing = true;
  const busy = h.runConduit(["run", join(root, "busy.yaml"), "--input-inline", "go", "--run-id", "busy"]).finally(() => { writing = false; });
  let duringTheRun = 0;
  while (writing) {
    const made = await h.runConduit(["backup", folder, "--json"]);
    expect(made.stderr).toBe("");
    expect(JSON.parse(made.stdout)).toMatchObject({ schema: "conduit.backup_result/v1", path: folder, complete: true });
    const checked = await h.runConduit(["backup", "verify", folder, "--json"]);
    expect(checked.exitCode).toBe(0);
    expect(JSON.parse(checked.stdout)).toMatchObject({ ok: true, problems: [] });

    const db = new Database(join(folder, "conduit.sqlite"), { readonly: true });
    const journal = new Database(join(folder, "conduit.journal.sqlite"), { readonly: true });
    const cards = db.query("SELECT run_id, id, lane, status FROM cards").all() as Array<{ run_id: string; id: string; lane: string; status: string }>;
    for (const card of cards) {
      // The kernel seeds a card in its first lane, and journals each move after that.
      if (card.lane === "s0") continue;
      const rows = journal.query("SELECT 1 FROM card_log WHERE run_id = ? AND card_id = ? AND kind = 'entered_lane' AND dest_lane = ?")
        .all(card.run_id, card.id, card.lane);
      expect({ card, rows: rows.length }).toEqual({ card, rows: 1 });
      if (card.run_id === "busy" && card.lane !== "done") duringTheRun += 1;
    }
    db.close();
    journal.close();
  }
  expect((await busy).exitCode).toBe(0);
  expect(duringTheRun).toBeGreaterThan(0);

  // ── The backup to restore. ──
  expect((await h.runConduit(["backup", folder])).exitCode).toBe(0);
  const before = { status: await status(runId), usage: await usage(runId), busy: await status("busy") };
  expect(readdirSync(vault)).toEqual(["conduit"]);

  // ── The documented restore, over the same paths. ──
  await h.killListener();
  const old = join(root, "before-restore");
  mkdirSync(old);
  for (const [live, copy] of [["state.sqlite", "conduit.sqlite"], ["journal.sqlite", "conduit.journal.sqlite"]] as const) {
    for (const suffix of ["", "-wal", "-shm"]) if (existsSync(join(root, live + suffix))) renameSync(join(root, live + suffix), join(old, live + suffix));
    cpSync(join(folder, copy), join(root, live));
  }
  await h.restartListener();
  expect({ status: await status(runId), usage: await usage(runId), busy: await status("busy") }).toEqual(before);

  await h.sendInteractiveResponse(ask, "candidate-1");
  await h.waitFor(async () => (await status(runId)).outcome === "complete", { timeoutMs: 45_000 });
  expect(lines(file("ledger"))).toEqual(["published"]);
  expect(lines(file("finished"))).toEqual(["x"]);

  // A changed byte and a missing file are found.
  const copy = readFileSync(join(folder, "conduit.sqlite"));
  copy[copy.length >> 1]! ^= 1;
  writeFileSync(join(folder, "conduit.sqlite"), copy);
  rmSync(join(folder, "conduit.journal.sqlite"));
  const broken = await h.runConduit(["backup", "verify", folder]);
  expect(broken.exitCode).toBe(1);
  expect(broken.stderr).toContain("conduit.sqlite: has other contents");
  expect(broken.stderr).toContain("conduit.journal.sqlite: is missing");
}, TIMEOUT_MS);

const SDK_STUB: HarnessStub = {
  adapter: "agent-sdk",
  script: join(import.meta.dir, "harness", "fake-claude-sdk.ts"),
  binName: "claude",
  scenarioVar: "FAKE_CLAUDE_SDK_SCENARIO",
  allowlist: ["ANTHROPIC_API_KEY"],
};
const SESSION_FLOW = `flow: backup-session
project_root: .
flow_version: 1
budgets:
  run: { wall_clock_minutes: 2, max_tokens: 100000 }
terminal_lanes: [done, scrap, hold]
stations:
  - id: wake
    worker:
      kind: harness
      harness: agent-sdk
      model: m
      tools: [Write]
      prompt_file: wake.md
      prompt_version: "1"
      session: { key: ["$.number"] }
      output_schema: { fields: [{ name: summary, type: string, required: true }] }
    inputs: [event.json]
    outputs: [result.json]
    next: publish
  - { id: publish, next: finish, effectful: true, worker: { kind: deterministic, role: publish, command: bun, args: [publish.ts] }, inputs: [], outputs: [] }
  - { id: finish, next: done, worker: { kind: deterministic, role: finish, command: bun, args: [finish.ts] }, inputs: [], outputs: [] }
channels: { ingress: { type: cli } }
security:
  bash: { allow: [bun], deny_shell_metachars: true }
`;

test("a backup restored into a new directory resumes an interrupted run and continues a keyed session", async () => {
  f = startHarnessFlow<FakeClaudeSdkRole>({
    flowYaml: SESSION_FLOW,
    files: {
      "wake.md": "ROLE:WAKE {{event.json}}\n",
      "publish.ts": 'require("node:fs").appendFileSync("ledger", "published\\n");\n',
      // Loses its driver the first time.
      "finish.ts": `
import { appendFileSync, existsSync } from "node:fs";
const first = !existsSync("finish.calls");
appendFileSync("finish.calls", "x\\n");
if (first) { process.kill(process.ppid, "SIGKILL"); await Bun.sleep(1_000); }
`,
    },
    entryInput: "event.json",
    stub: SDK_STUB,
    env: { ANTHROPIC_API_KEY: "sk-blackbox-unused" },
    roles: [{
      name: "wake", promptIncludes: "ROLE:WAKE",
      calls: [{ steps: [{ label: "write-output", tool: "Write", input: { file_path: "result.json", content: '{"summary":"awake"}' } }] }],
    }],
  });
  const ledger = () => lines(join(f!.projectRoot, "ledger"));
  const event = (note: string) => JSON.stringify({ number: 7, note });

  await f.conduit(["run", f.flowPath, "--input-inline", event("remember zebra"), "--run-id", "one"]);
  expect(ledger()).toEqual(["published"]);
  const folder = join(f.root, "backup");
  const made = await f.conduit(["backup", folder, "--json"]);
  expect(JSON.parse(made.stdout)).toMatchObject({ complete: true, sessions: { included: 1, skipped: [] } });
  expect(statSync(folder).mode & 0o777).toBe(0o700);
  expect((await f.conduit(["backup", "verify", folder])).exitCode).toBe(0);

  // The state volume is lost. The project root is not.
  for (const name of ["state.db", "journal.db"]) for (const suffix of ["", "-wal", "-shm"]) rmSync(join(f.root, name + suffix), { force: true });
  rmSync(join(f.root, "harness-sessions"), { recursive: true });
  const fresh = join(f.root, "restored");
  mkdirSync(fresh);
  for (const name of ["conduit.sqlite", "conduit.journal.sqlite", "harness-sessions"]) cpSync(join(folder, name), join(fresh, name), { recursive: true });
  const env = { ...f.env, CONDUIT_STATE_DB: join(fresh, "conduit.sqlite"), CONDUIT_JOURNAL_DB: join(fresh, "conduit.journal.sqlite") };
  const restored = async (...args: string[]) => {
    const proc = Bun.spawn([process.execPath, join(import.meta.dir, "..", "src", "cli", "main.ts"), ...args], { env, cwd: f!.root, stdout: "pipe", stderr: "pipe" });
    const [stdout, stderr] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
    return { stdout, stderr, exitCode: await proc.exited };
  };

  expect((await restored("resume", f.flowPath, "--run", "one")).exitCode).toBe(0);
  expect((await restored("run", "status", "--run", "one")).stdout).toContain("run one: terminal (outcome=complete)");
  // The effect was committed before the backup. Neither it nor the agent's call ran again; the lost station did.
  expect(ledger()).toEqual(["published"]);
  expect(lines(join(f.projectRoot, "finish.calls"))).toHaveLength(2);
  expect(f.stubLog<FakeClaudeSdkLogEntry>()).toHaveLength(1);

  rmSync(join(f.projectRoot, "event.json"), { force: true });
  const next = await restored("run", f.flowPath, "--input-inline", event("repeat the word"), "--run-id", "two");
  expect(next.exitCode).toBe(0);
  const [first, second] = f.stubLog<FakeClaudeSdkLogEntry>();
  expect(second!.resume).toBe(first!.sessionId);
  expect(second!.history.join("\n")).toContain("remember zebra");
  expect(ledger()).toHaveLength(2);
}, TIMEOUT_MS);
