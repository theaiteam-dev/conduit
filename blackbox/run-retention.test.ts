/**
 * Retention for run folders (#222), through the shipped binary: real runs, a
 * cleanup by hand and one by the listener, and what every other command says
 * about a run whose files are gone.
 *
 * BLACK-BOX: imports only bun:test, bun:sqlite and node built-ins.
 */
import { Database } from "bun:sqlite";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { cpSync, existsSync, lstatSync, lutimesSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const CONDUIT_ENTRY = join(import.meta.dir, "..", "src", "cli", "main.ts");
const TIMEOUT_MS = 90_000;

let root: string;
const children: Bun.Subprocess[] = [];

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "conduit-blackbox-retention-"));
  mkdirSync(join(root, "work"));
  mkdirSync(join(root, "outside"));
  writeFileSync(join(root, "outside", "precious.txt"), "precious");
});
afterEach(async () => {
  for (const child of children.splice(0)) {
    child.kill("SIGKILL");
    await child.exited;
  }
  rmSync(root, { recursive: true, force: true });
});

const env = () => ({
  ...(process.env as Record<string, string>),
  CONDUIT_STATE_DB: join(root, "state.sqlite"),
  CONDUIT_JOURNAL_DB: join(root, "journal.sqlite"),
  CONDUIT_PROJECT_ROOT: root,
  CONDUIT_API_KEY: "blackbox-key",
  CONDUIT_BASE_URL: "http://127.0.0.1:9/v1",
  CONDUIT_REDRIVE_INTERVAL_MS: "200",
});
const flowPath = () => join(root, "flow.yaml");
const folder = (id: string) => join(root, "work", ".conduit", "runs", id);
/** readdir looks through links, so what it finds behind one is left out. */
const files = (id: string) => (!existsSync(folder(id)) ? null
  : readdirSync(folder(id), { recursive: true }).map(String).filter((f) => !f.startsWith("checkout/link/")).sort());

function conduit(...args: string[]) {
  const proc = Bun.spawnSync([process.execPath, CONDUIT_ENTRY, ...args], { cwd: root, env: env(), stdout: "pipe", stderr: "pipe" });
  return { code: proc.exitCode, out: proc.stdout.toString(), err: proc.stderr.toString() };
}
const json = (...args: string[]) => JSON.parse(conduit(...args, "--json").out);

/** `make` writes a checkout and a report. It fails when the input says so. */
function writeFlow(retention: string): void {
  writeFileSync(flowPath(), `flow: work
project_root: ./work
flow_version: 1
defaults: { workspace: per_run }
budgets: { per_card: { max_execution_attempts: 1 } }
terminal_lanes: [done, scrap, hold]
security: { bash: { allow: [bun] } }
stations:
  - { id: make, next: done, inputs: [in.json], worker: { kind: deterministic, command: bun, args: ["${join(root, "make.ts")}"] } }
channels:
  ingress:
    type: schedule
    cron: "@yearly"
    timezone: UTC
${retention}
`);
  writeFileSync(join(root, "make.ts"), `
    import { mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
    mkdirSync("checkout/src", { recursive: true });
    writeFileSync("checkout/src/big.bin", "x".repeat(3_000_000));
    writeFileSync("report.md", "a report");
    try { symlinkSync("${join(root, "outside")}", "checkout/link"); } catch {}
    if (JSON.parse(readFileSync("in.json", "utf8")).fail) process.exit(3);
  `);
}
const start = (id: string, input: object = {}) => conduit("run", flowPath(), "--run-id", id, "--input-inline", JSON.stringify(input));

/** Make every run look `days` older than it is. */
function age(days: number): void {
  const seconds = days * 86_400;
  const state = new Database(join(root, "state.sqlite"));
  state.exec(`UPDATE runs SET created_at = created_at - ${seconds}, last_active_at = last_active_at - ${seconds}, lease_acquired_at = lease_acquired_at - ${seconds}`);
  state.close();
  const journal = new Database(join(root, "journal.sqlite"));
  journal.exec(`UPDATE journal SET created_at = created_at - ${seconds}`);
  journal.close();
  const runs = folder(".");
  for (const entry of ["", ...readdirSync(runs, { recursive: true }).map(String).filter((f) => !f.includes("checkout/link/"))]) {
    const { mtimeMs } = lstatSync(join(runs, entry));
    lutimesSync(join(runs, entry), mtimeMs / 1000 - seconds, mtimeMs / 1000 - seconds);
  }
}

test("prune by hand: files go, history stays, a resume is refused, and a flow without the block loses nothing", () => {
  writeFlow("");
  expect(start("good").code).toBe(0);
  start("bad", { fail: true });
  age(30);
  expect(start("recent").code).toBe(0);
  const all = ["checkout", "checkout/link", "checkout/src", "checkout/src/big.bin", "in.json", "report.md"];
  expect(conduit("runs", "prune", flowPath())).toMatchObject({ code: 1, err: expect.stringContaining("no retention block") });
  expect([files("good"), files("bad"), files("recent")]).toEqual([all, all, all]);

  writeFlow('retention: { completed_days: 14, failed_days: 14, keep: ["**/*.md"] }');
  const before = { status: json("run", "status", "--run", "bad"), usage: json("run", "usage", "--run", "bad"), good: json("run", "export", "--run", "good") };

  const dry = json("runs", "prune", flowPath(), "--dry-run");
  expect(dry).toMatchObject({ schema: "conduit.runs-prune/v1", dry_run: true, kept: [{ run_id: "recent", reason: "within_limit" }] });
  expect(files("good")).toEqual(all);

  const pruned = json("runs", "prune", flowPath());
  expect(pruned.removed.map((r: { run_id: string; kind: string }) => [r.run_id, r.kind]).sort()).toEqual([["bad", "failed"], ["good", "completed"]]);
  expect(pruned.freed_bytes).toBeGreaterThan(6_000_000);
  expect(pruned.freed_bytes).toBe(dry.freed_bytes);
  expect([files("good"), files("bad"), files("recent")]).toEqual([["report.md"], ["report.md"], all]);
  expect(readFileSync(join(root, "outside", "precious.txt"), "utf8")).toBe("precious");

  const status = json("run", "status", "--run", "bad");
  expect(status.files_removed_at).toMatch(/^\d{4}-/);
  expect(status.files_removal_started_at).toMatch(/^\d{4}-/);
  expect({ ...status, files_removal_started_at: null, files_removed_at: null, passes: null }).toEqual({ ...before.status, passes: null });
  expect(json("run", "usage", "--run", "bad")).toEqual(before.usage);
  expect(json("run", "export", "--run", "good").spans).toEqual(before.good.spans);
  expect(conduit("run", "status", "--run", "good").out).toContain("files: removed ");

  expect(conduit("resume", flowPath(), "--run", "bad")).toMatchObject({ code: 1, err: expect.stringContaining("retention rules") });
  // A cleaned run takes a new pass, which has to make its checkout again.
  expect(conduit("run", flowPath(), "--run-id", "good", "--input-inline", "{}", "--append-pass").code).toBe(0);
  expect(files("good")).toEqual(all);
  expect(json("run", "status", "--run", "good")).toMatchObject({ files_removal_started_at: null, files_removed_at: null, passes: { last: 2 } });
}, TIMEOUT_MS);

test("confirm decides per run, and a run folder that is a link is never followed", () => {
  writeFlow('retention: { completed_days: 1, confirm: { command: bun, args: [../../../ask.ts] } }');
  for (const id of ["delivered", "undelivered", "linked"]) start(id);
  age(2);
  rmSync(folder("linked"), { recursive: true });
  symlinkSync(join(root, "outside"), folder("linked"));
  writeFileSync(join(root, "work", "ask.ts"), `
    const { run_id, outcome } = await Bun.stdin.json();
    process.exit(run_id === "delivered" && outcome === "completed" ? 0 : 10);
  `);
  const { removed, kept } = json("runs", "prune", flowPath());
  expect(removed).toMatchObject([{ run_id: "delivered", folder_removed: true }]);
  expect(Object.fromEntries(kept.map((k: { run_id: string; reason: string }) => [k.run_id, k.reason]))).toEqual({
    undelivered: "confirm_not_yet", linked: "folder_refused",
  });
  expect([files("delivered"), files("undelivered")?.length]).toEqual([null, 6]);
  expect(readFileSync(join(root, "outside", "precious.txt"), "utf8")).toBe("precious");
}, TIMEOUT_MS);

test("a database restored from a backup deletes no newer files, and does not resume a run whose folder is gone", () => {
  writeFlow("retention: { completed_days: 14, failed_days: 14 }");
  expect(start("again").code).toBe(0);
  start("bad", { fail: true });
  age(30);
  const backup = join(root, "backup");
  expect(conduit("backup", backup).code).toBe(0);
  expect(json("runs", "prune", flowPath()).removed).toHaveLength(2);
  expect(conduit("run", flowPath(), "--run-id", "again", "--input-inline", "{}", "--append-pass").code).toBe(0);
  const all = files("again");

  expect(conduit("backup", "verify", backup).code).toBe(0);
  for (const [name, copy] of [["state", "conduit"], ["journal", "conduit.journal"]]) {
    for (const suffix of ["", "-wal", "-shm"]) rmSync(join(root, `${name}.sqlite${suffix}`), { force: true });
    cpSync(join(backup, `${copy}.sqlite`), join(root, `${name}.sqlite`));
  }
  expect(json("runs", "prune", flowPath())).toMatchObject({ removed: [], kept: [{ run_id: "again", reason: "within_limit", past_limit: false }] });
  expect(files("again")).toEqual(all);
  expect(conduit("resume", flowPath(), "--run", "bad")).toMatchObject({ code: 1, err: expect.stringContaining("does not exist") });
  expect(conduit("resume", flowPath()).err).toContain('skipping run "bad"');
  expect(json("run", "status", "--run", "bad").cards).toMatchObject({ total: 1, unfinished: 0 });
  expect(files("bad")).toBeNull();
}, TIMEOUT_MS);

async function listen() {
  writeFileSync(join(root, "engine.yaml"), `flows: { work: ./flow.yaml }\nglobal_alert_channel: "#ops"\nmax_concurrent_runs: 1\n`);
  const proc = Bun.spawn([process.execPath, CONDUIT_ENTRY, "listen", "--manifest", join(root, "engine.yaml")], {
    cwd: root, env: env(), stdout: "pipe", stderr: "pipe",
  });
  children.push(proc);
  const listener = { out: "", proc };
  for (const stream of [proc.stdout, proc.stderr]) {
    void (async () => {
      const decoder = new TextDecoder();
      for await (const chunk of stream) listener.out += decoder.decode(chunk, { stream: true });
    })();
  }
  return listener;
}
async function until(what: string, listener: { out: string }, done: () => boolean): Promise<void> {
  const deadline = Date.now() + 40_000;
  while (!done()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}:\n${listener.out}`);
    await Bun.sleep(30);
  }
}

test("the listener cleans once a day, alerts when the folders stay over the size limit, and does not repeat it after a restart", async () => {
  writeFlow("retention: { max_size_gb: 0.004 }");
  start("bad", { fail: true });
  start("bad2", { fail: true });
  expect(start("good").code).toBe(0);
  const first = await listen();
  await until("the cleanup and its alert", first, () => files("good") === null && first.out.includes("retention: run folders still use"));
  // Failed runs never go early, so what is left is still over the limit.
  expect([files("bad")?.length, files("bad2")?.length]).toEqual([6, 6]);
  expect(first.out).toMatch(/retention: run folders still use .* First kept run: 'bad' \(within_limit/);
  await Bun.sleep(700); // Several sweeps.
  expect(first.out.split("retention: run folders still use").length - 1).toBe(1);
  first.proc.kill("SIGTERM");
  expect(await first.proc.exited).toBe(0);

  start("good2");
  const second = await listen();
  await until("the listener", second, () => second.out.includes("no HTTP listener"));
  await Bun.sleep(1000);
  expect(files("good2")).toHaveLength(6);
  expect(second.out).not.toContain("max_size_gb");
  second.proc.kill("SIGTERM");
  expect(await second.proc.exited).toBe(0);
}, TIMEOUT_MS);
