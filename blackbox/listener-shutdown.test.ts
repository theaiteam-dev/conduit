/**
 * Listener shutdown with `shutdown_grace_seconds` (#223), through the shipped
 * binary: a real `conduit listen --manifest`, real signals, real runs.
 *
 * A run left at the end of the wait is ended and recovered by the next start,
 * which needs proof that its commands are gone. Those cases need cgroup
 * containment and are skipped without it, except in CI, which requires it.
 */
import { afterEach, expect, test } from "bun:test";
import { createHmac } from "node:crypto";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { startJourneyHarness, type Harness } from "./harness/journey-harness";

let h: Harness;
let scratch: string | undefined;
afterEach(async () => {
  await h?.cleanup();
  if (scratch) rmSync(scratch, { recursive: true, force: true });
  scratch = undefined;
});

const TIMEOUT_MS = 90_000;
const edges = `channels:
  ingress:
    type: webhook
    route: /work
    auth: { type: hmac, secret_env: CONDUIT_SLACK_SIGNING_SECRET }
    event_id: { from: header, name: x-delivery }
  egress:
    - { type: slack, target: "#test", uses: [alerts] }
`;
const security = `security:
  bash: { allow: [bun], deny_shell_metachars: true }
  network_egress: deny
`;
const station = (id: string, next: string) => `  - id: ${id}
    next: ${next}
    worker: { kind: deterministic, role: write, command: bun, args: [${id}.ts] }
    wip: 1
    inputs: []
    outputs: []
`;
const head = (name: string) => `flow: ${name}
project_root: ./workspace
flow_version: 1
terminal_lanes: [done, scrap, hold]
stations:
`;
const flow = head("work") + station("slow", "last") + station("last", "done") + edges + security;

const file = (name: string) => join(h.projectRoot, name);
const read = (name: string) => (existsSync(file(name)) ? readFileSync(file(name), "utf8") : "");
const lines = (name: string) => read(name).split("\n").filter(Boolean);
const status = async (id: string) => (await h.runConduit(["run", "status", "--run", id])).stdout;
const complete = (id: string) => h.waitFor(async () => (await status(id)).includes("outcome=complete"), { timeoutMs: 45_000 });
function alive(pid: number): boolean {
  try {
    return !/^State:\s+[ZX]/m.test(readFileSync(`/proc/${pid}/status`, "utf8"));
  } catch {
    return false; // It has exited.
  }
}
const alerts = () => h.listenerStderr().split("\n").filter((line) => line.includes("[ingress alert]"));

/** `slow` records its pid and its kernel's, then runs until `release` exists. */
async function start(shutdownGraceSeconds: number | undefined, over: Partial<Parameters<typeof startJourneyHarness>[0]> = {}) {
  h = await startJourneyHarness({ webhookFlow: flow, shutdownGraceSeconds, redriveIntervalMs: 200, ...over });
  writeFileSync(file("slow.ts"), `
    import { appendFileSync, existsSync } from "node:fs";
    appendFileSync("slow", process.pid + " " + process.ppid + "\\n");
    while (!existsSync("release")) await Bun.sleep(30);
  `);
  writeFileSync(file("last.ts"), 'import { appendFileSync } from "node:fs"; appendFileSync("last", "x\\n");');
}
const release = () => writeFileSync(file("release"), "");

async function deliver(event: string) {
  const body = "{}";
  const res = await fetch(h.listenerBaseUrl + "/work", {
    method: "POST", body,
    headers: {
      "content-type": "application/json", "x-delivery": event,
      "X-Hub-Signature-256": "sha256=" + createHmac("sha256", h.signingSecret).update(body).digest("hex"),
    },
  });
  return { status: res.status, ...(await res.json() as { outcome: string; run_id: string }) };
}
/** Deliver an event and wait until its run is inside `slow`. */
async function working(event = "first") {
  const { run_id } = await deliver(event);
  await h.waitFor(() => lines("slow").length > 0);
  const [command, kernel] = lines("slow")[0]!.split(" ").map(Number) as [number, number];
  return { id: run_id, command, kernel };
}
const waiting = () => h.waitFor(() => h.listenerStderr().includes("conduit listen: waiting up to"));
async function exits(withinMs: number): Promise<number> {
  const from = performance.now();
  const code = await Promise.race([h.listenerExited(), Bun.sleep(withinMs).then(() => -1)]);
  if (code === -1) throw new Error(`the listener was still up after ${withinMs}ms:\n${h.listenerStderr()}`);
  expect(performance.now() - from).toBeLessThan(withinMs);
  return code;
}

const hasCgroups = await (async () => {
  if (process.env.CONDUIT_REQUIRE_CGROUP_CONTAINMENT === "1") return true;
  const probe = await startJourneyHarness();
  try {
    const { stdout, stderr } = await probe.runConduit(["doctor"]);
    return /process-containment: ok .*cgroup v2/.test(stdout + stderr);
  } finally {
    await probe.cleanup();
  }
})();
const recoveryTest = test.skipIf(!hasCgroups);

test("SIGTERM waits for the run, accepts an event meanwhile, and the next start runs it", async () => {
  await start(60);
  const { id, kernel } = await working();
  h.signalListener("SIGTERM");
  await waiting();
  expect(h.listenerStderr()).toContain(`run ${id} (flow httpanchor, station slow)`);

  const second = await deliver("second");
  expect(second).toMatchObject({ status: 202, outcome: "queued" });
  // Several sweep intervals: nothing starts it.
  await Bun.sleep(1_000);
  expect(h.ingressEvent("second")).toEqual({ spawn_state: "accepted", spawn_attempts: 0 });
  expect(lines("slow")).toHaveLength(1);
  expect(h.listenerExitCode()).toBeNull();
  expect(alive(kernel)).toBe(true);

  release();
  expect(await exits(15_000)).toBe(0);
  expect(await status(id)).toContain("outcome=complete");
  // Its freed slot did not start the second event either.
  expect(h.ingressEvent("second")).toEqual({ spawn_state: "accepted", spawn_attempts: 0 });
  expect(lines("last")).toHaveLength(1);

  await h.restartListener();
  await complete(second.run_id);
  expect(lines("slow")).toHaveLength(2);
  expect(lines("last")).toHaveLength(2);
  expect(alerts()).toEqual([]);
}, TIMEOUT_MS);

test("a Ctrl-C in the listener's terminal does not reach the run", async () => {
  await start(60);
  const { id } = await working();
  h.signalListener("SIGINT", "group");
  await waiting();
  release();
  expect(await exits(15_000)).toBe(0);
  expect(await status(id)).toContain("outcome=complete");
  expect(lines("slow")).toHaveLength(1);
}, TIMEOUT_MS);

test("a second signal exits at once and ends the run", async () => {
  await start(60);
  const { command, kernel } = await working();
  h.signalListener("SIGTERM");
  await waiting();
  h.signalListener("SIGTERM");
  expect(await exits(3_000)).toBe(0);
  await h.waitFor(() => !alive(kernel) && !alive(command), { timeoutMs: 5_000 });
}, TIMEOUT_MS);

test("a closed terminal ends the listener and its run together", async () => {
  await start(60);
  const { command, kernel } = await working();
  h.signalListener("SIGHUP");
  expect(await exits(3_000)).toBe(129);
  await h.waitFor(() => !alive(kernel) && !alive(command), { timeoutMs: 5_000 });
}, TIMEOUT_MS);

test("with no live run the listener exits at once", async () => {
  await start(60);
  h.signalListener("SIGTERM");
  expect(await exits(3_000)).toBe(0);
  expect(h.listenerStderr()).not.toContain("waiting up to");
}, TIMEOUT_MS);

test("it does not wait for or end a run that an earlier listener left behind", async () => {
  await start(60);
  const { id, kernel, command } = await working();
  await h.killListener();
  await h.restartListener();
  h.signalListener("SIGTERM");
  expect(await exits(3_000)).toBe(0);
  expect(h.listenerStderr()).not.toContain("waiting up to");
  expect(alive(kernel) && alive(command)).toBe(true);
  release();
  await complete(id);
  expect(lines("slow")).toHaveLength(1);
}, TIMEOUT_MS);

test.each([undefined, 0])("with the setting at %p the listener exits at once and leaves the run alone, as before", async (grace) => {
  await start(grace);
  const { id, kernel } = await working();
  h.signalListener("SIGTERM");
  expect(await exits(3_000)).toBe(0);
  expect(alive(kernel)).toBe(true);
  release();
  await complete(id);
}, TIMEOUT_MS);

recoveryTest("when time runs out it lists the run, ends its subflow child too, and the next start resumes it", async () => {
  await start(2, {
    webhookFlow: head("parent") + `  - id: nested
    worker: { kind: subflow, flow: ./child.yaml }
    inputs: [delivery.txt]
    outputs: [out.txt]
    next: done
` + edges + security,
    childFlow: head("child") + (station("slow", "last") + station("last", "done")).replace("inputs: []", "inputs: [input.txt]") + security,
  });
  writeFileSync(file("last.ts"), 'import { appendFileSync } from "node:fs"; appendFileSync("last", "x\\n"); appendFileSync("out.txt", "x");');
  const { id, command, kernel } = await working();
  h.signalListener("SIGTERM");
  expect(await exits(12_000)).toBe(0);
  const log = h.listenerStderr();
  expect(log).toContain("shutdown_grace_seconds (2) is over");
  expect(log.slice(log.indexOf("is over"))).toContain(`run ${id} (flow httpanchor, station nested)`);
  // `kernel` drives the child run: the grandchild of the listener.
  expect([alive(kernel), alive(command)]).toEqual([false, false]);
  expect(await status(id)).toContain("listener will resume");

  release();
  await h.restartListener();
  await complete(id);
  expect(lines("slow")).toHaveLength(2);
  expect(lines("last")).toHaveLength(1);
  expect(alerts()).toEqual([]);
}, TIMEOUT_MS);

recoveryTest("a signal to every process, as KillMode=control-group sends, ends the wait and the run is resumed", async () => {
  await start(60);
  const { id } = await working();
  h.signalListener("SIGTERM", "tree");
  expect(await exits(5_000)).toBe(0);
  release();
  await h.restartListener();
  await complete(id);
  expect(lines("last")).toHaveLength(1);
}, TIMEOUT_MS);

test("a run that does not react to SIGTERM is logged, and still ends with its command", async () => {
  await start(1);
  const { id, kernel, command } = await working();
  process.kill(kernel, "SIGSTOP");
  try {
    h.signalListener("SIGTERM");
    expect(await exits(15_000)).toBe(0);
    expect(h.listenerStderr()).toContain(`run ${id} (flow httpanchor) has not exited 5s after SIGTERM`);
    expect(alive(command)).toBe(true);
  } finally {
    process.kill(kernel, "SIGCONT");
  }
  await h.waitFor(() => !alive(kernel) && !alive(command));
}, TIMEOUT_MS);

recoveryTest("it does not wait for a run behind a rate limit, which resumes after the restart", async () => {
  scratch = mkdtempSync(join(tmpdir(), "conduit-bb-limit-"));
  const agent = join(scratch, "claude");
  const resetsAt = Math.floor(Date.now() / 1000) + 20; // The listener must exit before this.
  const limited = [
    { type: "rate_limit_event", rate_limit_info: { status: "rejected", resetsAt, rateLimitType: "five_hour", utilization: 1 } },
    { type: "result", subtype: "success", is_error: true, api_error_status: 429, terminal_reason: "api_error", result: "limit", usage: { input_tokens: 1, output_tokens: 1 }, total_cost_usd: 0 },
  ];
  const answered = { type: "result", subtype: "success", is_error: false, result: "ok", usage: { input_tokens: 1, output_tokens: 1 }, total_cost_usd: 0 };
  writeFileSync(agent, `#!/bin/sh
echo x >>'${scratch}/calls'
if [ "$(wc -l <'${scratch}/calls')" = 1 ]; then
${limited.map((line) => `  echo '${JSON.stringify(line)}'`).join("\n")}
  exit 1
fi
echo '{"ok":"yes"}' >result.json
echo '${JSON.stringify(answered)}'
`);
  chmodSync(agent, 0o755);
  // Read when the flow loads, so it must exist before the listener boots. The workspace is a sibling directory.
  writeFileSync(join(scratch, "ask.md"), "Answer.\n");
  await start(60, {
    env: {
      CONDUIT_HARNESS_ADAPTERS: "claude-headless",
      CONDUIT_HARNESS_CLAUDE_HEADLESS_COMMAND: agent,
      CONDUIT_HARNESS_CLAUDE_HEADLESS_ENV: "PATH",
    },
    webhookFlow: head("limited") + `  - id: ask
    next: done
    worker:
      kind: harness
      harness: claude-headless
      tools: [Read, Write]
      prompt_file: ../${basename(scratch)}/ask.md
      prompt_version: "1"
      output_schema: { fields: [{ name: ok, type: string, required: true }] }
    inputs: []
    outputs: [result.json]
` + edges + security,
  });
  const { run_id: id } = await deliver("first");
  // The run is alive, waiting for the limit to pass.
  await h.waitFor(async () => (await h.runConduit(["journal", "inspect", `entry-${id}`, "--run", id])).stdout.includes("rate_limited"));
  const run = h.spawns.runInvocations()[0]!.pid;
  expect(alive(run)).toBe(true);
  h.signalListener("SIGTERM");
  expect(await exits(8_000)).toBe(0);
  expect(h.listenerStderr()).toContain(`not waiting for run ${id}`);
  expect(alive(run)).toBe(false);
  expect(Date.now() / 1000).toBeLessThan(resetsAt);

  await h.restartListener();
  await complete(id);
  expect(Date.now() / 1000).toBeGreaterThanOrEqual(resetsAt - 2);
  expect(readFileSync(join(scratch, "calls"), "utf8")).toBe("x\nx\n");
  expect(alerts()).toEqual([]);
}, TIMEOUT_MS);

recoveryTest("it does not wait for a run that waits for a host lock, which resumes after the restart (#230)", async () => {
  scratch = mkdtempSync(join(tmpdir(), "conduit-bb-lock-"));
  const holder = Bun.spawn(["flock", join(scratch, "gpu.lock"), "sh", "-c", "echo held; read -r _"], { stdin: "pipe", stdout: "pipe" });
  try {
    await holder.stdout.getReader().read();
    await start(60, {
      env: { CONDUIT_HOST_LOCK_DIR: scratch },
      webhookFlow: flow.replace("args: [slow.ts]", "args: [slow.ts], host_lock: { name: gpu }"),
    });
    const { run_id: id } = await deliver("first");
    await h.waitFor(async () => (await status(id)).includes("waits for host lock 'gpu' at station 'slow'"));
    const run = h.spawns.runInvocations()[0]!.pid;
    h.signalListener("SIGTERM");
    expect(await exits(8_000)).toBe(0);
    expect(h.listenerStderr()).toContain(`not waiting for run ${id}`);
    expect(alive(run)).toBe(false);

    await h.restartListener();
    holder.stdin.end();
    release();
    await complete(id);
    expect(lines("slow")).toHaveLength(1);
    expect(alerts()).toEqual([]);
  } finally {
    holder.kill();
  }
}, TIMEOUT_MS);

test("a human reply during the wait is saved, and the next start resumes its run", async () => {
  await start(60);
  await h.sendSignedEvent({
    event_id: "evt-ask", type: "event_callback",
    event: { type: "message", channel: "C_HARNESS", text: "kick off the studio journey" },
  });
  await h.waitFor(() => h.spawns.runInvocations().length === 1);
  const args = h.spawns.runInvocations()[0]!.args;
  const asked = args[args.indexOf("--run-id") + 1]!;
  let correlation = "";
  await h.waitFor(() => {
    correlation = String(h.assert.explainField(`entry-${asked}`, "reason", { runId: asked }));
    return correlation.startsWith("hitl::");
  });
  await h.waitFor(async () => (await status(asked)).includes("held"));
  await h.waitFor(() => !alive(h.spawns.runInvocations()[0]!.pid));

  // The run that stopped to ask exited with code 1, which is alerted a moment later.
  await h.waitFor(() => alerts().length > 0);
  const before = alerts().length;

  const { id } = await working();
  h.signalListener("SIGTERM");
  await waiting();
  await h.sendInteractiveResponse(correlation, "candidate-1");
  await h.waitFor(() => h.ingressLog().some((entry) => entry.source === "slack-interactive" && entry.outcome === "accepted"));
  await Bun.sleep(1_000);
  expect(h.spawns.resumeInvocations()).toEqual([]);
  release();
  expect(await exits(15_000)).toBe(0);
  expect(await status(id)).toContain("outcome=complete");

  await h.restartListener();
  await complete(asked);
  expect(h.slack.completeUploadCount()).toBe(1);
  expect(alerts()).toHaveLength(before);
}, TIMEOUT_MS);
