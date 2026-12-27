import { afterEach, expect, test } from "bun:test";
import { createHmac } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, rmdirSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { startHarnessFlow } from "./harness/harness-flow";
import { startJourneyHarness, type Harness } from "./harness/journey-harness";

let h: Harness;
afterEach(async () => { await h?.cleanup(); });

const flow = `flow: interrupted
project_root: ./workspace
flow_version: 1
terminal_lanes: [done, scrap, hold]
stations:
  - id: first
    next: second
    worker: { kind: deterministic, role: write, command: bun, args: [first.ts] }
    wip: 1
    inputs: []
    outputs: [first.txt]
  - id: second
    next: done
    worker: { kind: deterministic, role: wait, command: bun, args: [second.ts] }
    wip: 1
    inputs: []
    outputs: []
channels:
  ingress:
    type: webhook
    route: /fault
    auth: { type: hmac, secret_env: CONDUIT_SLACK_SIGNING_SECRET }
    event_id: { from: header, name: x-delivery }
  egress:
    - { type: slack, target: "#test", uses: [alerts] }
security:
  bash: { allow: [bun], deny_shell_metachars: true }
  network_egress: deny
`;

const file = (name: string) => join(h.projectRoot, name);
const read = (name: string) => existsSync(file(name)) ? readFileSync(file(name), "utf8") : "";
const status = async (id: string) => (await h.runConduit(["run", "status", "--run", id])).stdout;
const attempts = () => h.ingressLog().filter(e => e.source === "interrupted-resume" && e.outcome === "accepted");
const alerts = () => h.listenerStderr().split("\n").filter(line => line.includes("[ingress alert]"));

async function launch(script: string, yaml = flow, childFlow?: string, listenerCgroup?: () => string) {
  h = await startJourneyHarness({ webhookFlow: yaml, ...(listenerCgroup && { listenerCgroup }), ...(childFlow && { childFlow }), redriveIntervalMs: 200 });
  writeFileSync(file("first.ts"), 'import { appendFileSync } from "node:fs"; appendFileSync("first.txt", "x");');
  writeFileSync(file("second.ts"), `
    import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
    appendFileSync("calls", "x");
    const count = readFileSync("calls", "utf8").length;
    ${script}
  `);
  const body = '{"subject":"one"}';
  const deliver = async (event: string) => {
    const res = await fetch(h.listenerBaseUrl + "/fault", {
      method: "POST", body,
      headers: {
        "content-type": "application/json", "x-delivery": event,
        "X-Hub-Signature-256": "sha256=" + createHmac("sha256", h.signingSecret).update(body).digest("hex"),
      },
    });
    return await res.json() as { outcome: string; run_id: string };
  };
  const first = await deliver("first");
  expect(first.outcome).toBe("accepted");
  return { id: first.run_id, deliver };
}

// The second invocation checks the *old* cgroup before doing any work.
// A later sweep that eventually cleans it up cannot satisfy this assertion.
const waitOnce = `
  if (count === 1) {
    writeFileSync("group", readFileSync("/proc/self/cgroup", "utf8"));
    writeFileSync("driver", String(process.ppid));
    await Bun.sleep(15000);
  } else {
    const old = readFileSync("group", "utf8").trim().split("::")[1];
    if (old && /conduit-\\d+-\\d+-[^/]+$/.test(old)) {
      const events = "/sys/fs/cgroup" + old + "/cgroup.events";
      try {
        if (readFileSync(events, "utf8").includes("populated 1")) writeFileSync("overlap", "yes");
      } catch (err) { if (err.code !== "ENOENT") throw err; }
      writeFileSync("checked-group", "yes");
    }
  }
`;

async function interrupt(both: boolean) {
  await h.waitFor(() => !!read("driver"));
  const pid = Number(read("driver"));
  await h.waitFor(() => h.spawns.runInvocations().some(r => r.pid === pid));
  if (both) await h.killListener();
  process.kill(pid, "SIGKILL");
}

// CI requires cgroups. Elsewhere use the binary's own probe to exercise
// the refusal path on hosts with process groups only.
async function supportsRecovery() {
  if (process.env.CONDUIT_REQUIRE_CGROUP_CONTAINMENT === "1") return true;
  const probe = await startJourneyHarness();
  try {
    const doctor = await probe.runConduit(["doctor"]);
    const report = doctor.stdout + doctor.stderr;
    expect(report).toContain("process-containment:");
    return /process-containment: ok .*cgroup v2/.test(report);
  } finally {
    await probe.cleanup();
  }
}

const hasCgroups = await supportsRecovery();
const recoveryTest = test.skipIf(!hasCgroups);

// CI delegates a writable cgroup to the suite. Reproduce a service restart
// inside it, without depending on a systemd user session on the runner.
for (const previous of ["replaced", "removed", "empty", "populated", "unreadable"]) {
  // Root bypasses directory permissions. CI runs as the delegated user.
  if (previous === "unreadable" && process.getuid?.() === 0) continue;
  recoveryTest(`service restart with ${previous} cgroup parent`, async () => {
    const self = readFileSync("/proc/self/cgroup", "utf8").match(/^0::(.+)$/m)![1]!;
    const root = join("/sys/fs/cgroup", self, "restart-" + crypto.randomUUID());
    const old = join(root, "listener");
    let service = old;
    mkdirSync(root);
    const empty = async (group: string) => {
      writeFileSync(join(group, "cgroup.kill"), "1");
      await h.waitFor(() => readFileSync(join(group, "cgroup.events"), "utf8").includes("populated 0"));
    };
    const remove = (group: string) => {
      for (const entry of readdirSync(group, { withFileTypes: true })) {
        if (entry.isDirectory()) remove(join(group, entry.name));
      }
      rmdirSync(group);
    };
    try {
      mkdirSync(old);
      const before = statSync(old, { bigint: true }).ino;
      const { id } = await launch(waitOnce, flow, undefined, () => service);
      await interrupt(true);
      expect(read("group")).toContain(old.slice("/sys/fs/cgroup".length) + "/conduit-");
      if (previous !== "populated") await empty(old);
      if (previous === "removed" || previous === "replaced") remove(old);
      if (previous === "unreadable") chmodSync(old, 0);
      if (previous !== "replaced") service = join(root, "replacement");
      mkdirSync(service);
      expect(statSync(service, { bigint: true }).ino).not.toBe(before);

      await h.restartListener();
      await h.waitFor(async () => alerts().length > 0 || (await status(id)).includes("outcome=complete"));
      if (previous === "populated" || previous === "unreadable") {
        expect(alerts()[0]).toContain("Cannot confirm station cleanup");
        await h.killListener();
        await h.restartListener();
        expect(alerts()).toHaveLength(1);
        expect(await status(id)).toContain("stopped trying");
        expect(read("calls")).toBe("x");
      } else {
        expect(alerts()).toEqual([]);
        expect(read("first.txt")).toBe("x");
        expect(read("calls")).toBe("xx");
        expect(read("overlap")).toBe("");
      }
      expect(attempts()).toHaveLength(1);
    } finally {
      await h?.killListener();
      if (previous === "unreadable") chmodSync(old, 0o755);
      await empty(root);
      remove(root);
    }
  }, 60_000);
}

for (const live of [true, false]) {
  recoveryTest(`driver killed with a ${live ? "live" : "dead"} pooled worker`, async () => {
    const { id } = await launch(waitOnce, flow.replace("stations:", "defaults: { concurrency: 2 }\nstations:"));
    await h.waitFor(() => !!read("driver") && h.spawns.runInvocations().length > 0);
    const worker = Number(read("driver"));
    const driver = h.spawns.runInvocations().find(r => r.args.includes(id))!.pid;
    expect(readFileSync(`/proc/${worker}/cmdline`, "utf8")).toContain("__worker");
    const group = read("group").trim().split("::")[1]!;
    expect(group).toContain(`/conduit-${worker}-`);
    await h.killListener();
    process.kill(worker, "SIGSTOP");
    try {
      process.kill(driver, "SIGKILL");
      if (!live) {
        process.kill(worker, "SIGKILL");
        await h.waitFor(() => !existsSync(`/proc/${worker}`));
      }
      await h.restartListener();
      await h.waitFor(async () => alerts().length > 0 || (await status(id)).includes("outcome=complete"));
      if (live) {
        expect(alerts()).toHaveLength(1);
        expect(await status(id)).toContain("stopped trying");
        expect(read("calls")).toBe("x");
      } else {
        expect(alerts()).toEqual([]);
        expect(read("calls")).toBe("xx");
        expect(read("overlap")).toBe("");
      }
      expect(read("first.txt")).toBe("x");
    } finally {
      if (live) {
        process.kill(worker, "SIGKILL");
        const kill = "/sys/fs/cgroup" + group + "/cgroup.kill";
        if (existsSync(kill)) writeFileSync(kill, "1");
      }
    }
  }, 60_000);
}

for (const both of [true, false]) {
  test(both ? "SIGKILL listener and run, then recover at boot" : "SIGKILL only the run, then recover on sweep", async () => {
    const { id } = await launch(waitOnce);
    await interrupt(both);
    if (both) {
      await h.waitFor(async () => (await status(id)).includes("listener will resume"));
      const validation = await h.runConduit(["listen", "--flows", "httpanchor=" + file("../http-anchor.yaml"), "--validate"]);
      expect(validation.exitCode).toBe(0);
      expect(attempts()).toHaveLength(0);
      await h.restartListener();
    }
    if (!hasCgroups) {
      await h.waitFor(() => alerts().length > 0);
      expect(alerts()[0]).toContain("Cannot confirm station cleanup for the previous driver");
      expect(await status(id)).toContain("stopped trying");
      expect(read("calls")).toBe("x");
      return;
    }
    await h.waitFor(async () => (await status(id)).includes("outcome=complete"));
    expect(read("first.txt")).toBe("x");
    expect(read("calls")).toBe("xx");
    if (process.env.CONDUIT_REQUIRE_CGROUP_CONTAINMENT) expect(read("checked-group")).toBe("yes");
    expect(read("overlap")).toBe("");
    expect(h.ingressEvent("first")).toMatchObject({ spawn_state: "spawned", spawn_attempts: 1 });
    expect(attempts()).toHaveLength(1);
    expect(alerts()).toEqual([]);
  }, 60_000);
}

recoveryTest("three interrupted resumes across restarts, one alert, then a manual reset", async () => {
  const { id } = await launch(`
    if (count === 2) {
      writeFileSync("waiting", "yes");
      while (!existsSync("continue")) await Bun.sleep(30);
    }
    if (count <= 5) process.kill(process.ppid, "SIGKILL");
  `);
  await h.waitFor(() => !!read("waiting"));
  await h.killListener();
  writeFileSync(file("continue"), "yes");
  await h.waitFor(async () => (await status(id)).includes("listener will resume"));
  await h.restartListener();
  await h.waitFor(() => alerts().length > 0);
  expect(alerts()[0]).toContain("conduit resume");
  expect(await status(id)).toContain("stopped trying");
  await h.killListener();
  await h.restartListener();
  expect(attempts().map(e => e.reason?.match(/attempt (\d+)/)?.[1])).toEqual(["1", "2", "3"]);
  expect(read("calls")).toBe("xxxx");
  expect(alerts()).toHaveLength(1);
  // The fifth invocation is manual and dies before making progress. It
  // must have reset the streak already, so the listener gets attempt 1.
  await h.runConduit(["resume", file("../http-anchor.yaml"), "--run", id]);
  await h.waitFor(async () => (await status(id)).includes("outcome=complete"));
  expect(read("calls")).toBe("xxxxxx");
  expect(attempts().at(-1)?.reason).toContain("attempt 1");
  expect(alerts()).toHaveLength(1);
}, 60_000);

recoveryTest("a pending outbox intent holds the interrupted card without a second effect", async () => {
  const { id } = await launch(waitOnce, flow.replace("id: second", "id: second\n    effectful: true"));
  await interrupt(false);
  await h.waitFor(async () => (await status(id)).includes("held (1 held card"));
  expect(read("calls")).toBe("x");
  expect(attempts()).toHaveLength(1);
}, 60_000);

test("a changed flow version needs manual rebind and alerts once", async () => {
  const { id } = await launch(waitOnce);
  await interrupt(true);
  writeFileSync(file("../http-anchor.yaml"), flow.replace("flow_version: 1", "flow_version: 2"));
  await h.restartListener();
  await h.waitFor(() => alerts().length > 0);
  expect(alerts()[0]).toContain("--run " + id);
  expect(alerts()[0]).toContain("Flow version changed");
  await h.killListener();
  await h.restartListener();
  expect(read("calls")).toBe("x");
  expect(attempts()).toHaveLength(1);
  expect(alerts()).toHaveLength(1);
}, 60_000);

const keyed = flow.replace("    route:", '    run_key: [{ json_path: "$.subject" }]\n    route:');
const keyedVersion = (version: number) => keyed.replace("flow_version: 1", "flow_version: " + version);

async function appendAfterBump(script: string) {
  const { id, deliver } = await launch(script, keyed);
  await h.waitFor(async () => (await status(id)).includes("outcome=complete"));
  await h.killListener();
  writeFileSync(file("../http-anchor.yaml"), keyedVersion(2));
  await h.restartListener();
  const second = await deliver("next");
  expect(second.run_id).toBe(id);
  await h.waitFor(() => read("calls") === "xx" || alerts().length > 0);
  expect(alerts()).toEqual([]);
  return id;
}

test("a keyed version bump lets the next event complete on the same run", async () => {
  const id = await appendAfterBump("");
  await h.waitFor(async () => (await status(id)).includes("outcome=complete"));
  expect(read("first.txt")).toBe("xx");
  expect(h.ingressEvent("next")?.spawn_state).toBe("spawned");
  expect(attempts()).toHaveLength(0);
}, 60_000);

for (const version of [2, 3]) {
  recoveryTest(`a keyed version 2 pass interrupted before restart under v${version}`, async () => {
    const id = await appendAfterBump(`
      if (count === 2) {
        writeFileSync("driver", String(process.ppid));
        await Bun.sleep(15000);
      }
    `);
    await interrupt(true);
    writeFileSync(file("../http-anchor.yaml"), keyedVersion(version));
    await h.restartListener();
    await h.waitFor(async () => alerts().length > 0 || (await status(id)).includes("outcome=complete"));
    if (version === 2) {
      expect(alerts()).toEqual([]);
      expect(read("calls")).toBe("xxx");
    } else {
      expect(alerts()[0]).toContain("Flow version changed");
      await h.killListener();
      await h.restartListener();
      expect(alerts()).toHaveLength(1);
      expect(read("calls")).toBe("xx");
    }
    expect(read("first.txt")).toBe("xx");
    expect(attempts()).toHaveLength(1);
  }, 60_000);
}

recoveryTest("a keyed run finishes its interrupted pass before taking the pending pass", async () => {
  const { id, deliver } = await launch(waitOnce, keyed);
  await h.waitFor(() => !!read("driver"));
  expect((await deliver("next")).outcome).toBe("coalesced");
  await interrupt(true);
  await h.restartListener();
  await h.waitFor(async () => read("calls") === "xxx" && (await status(id)).includes("outcome=complete"));
  expect(read("first.txt")).toBe("xx");
  expect(h.ingressEvent("next")?.spawn_state).toBe("spawned");
  expect(alerts()).toEqual([]);
}, 60_000);

recoveryTest("committing a station resets the streak before the next crash", async () => {
  const third = `  - id: third
    next: done
    worker: { kind: deterministic, role: wait, command: bun, args: [second.ts] }
    wip: 1
    inputs: []
    outputs: []
channels:`;
  const { id } = await launch(
    'if (count === 1 || count === 3) process.kill(process.ppid, "SIGKILL");',
    flow.replace("next: done", "next: third").replace("channels:", third),
  );
  await h.waitFor(async () => (await status(id)).includes("outcome=complete"));
  expect(read("calls")).toBe("xxxx");
  expect(attempts().map(e => e.reason?.match(/attempt (\d+)/)?.[1])).toEqual(["1", "1"]);
  expect(alerts()).toEqual([]);
}, 60_000);

async function interruptSubflow(fault?: "pending effect" | "version change") {
  const parentFlow = flow.replace("flow_version: 1", "flow_version: 1\nbudgets:\n  run: { wall_clock_minutes: 10, max_tokens: 500 }")
    .replace(/stations:[\s\S]*channels:/, `stations:
  - id: child
    worker: { kind: subflow, flow: ./child.yaml }
    inputs: [delivery.txt]
    outputs: [first.txt]
    next: done
channels:`);
  const childFlow = flow.replace("flow: interrupted", "flow: nested")
    .replace(/channels:[\s\S]*security:/, "security:").replace("inputs: []", "inputs: [input.txt]");
  const { id } = await launch(waitOnce, parentFlow,
    fault === "pending effect" ? childFlow.replace("id: second", "id: second\n    effectful: true") : childFlow);
  await h.waitFor(() => !!read("driver") && h.spawns.runInvocations().length >= 2);
  const parent = h.spawns.runInvocations().find(r => r.args.includes(id))!;
  const child = h.spawns.runInvocations().find(r => r.pid === Number(read("driver")))!;
  expect(child.args).toContain("--budget-tokens");
  expect(child.args[child.args.indexOf("--budget-tokens") + 1]).toBe("500");
  const childId = child.args[child.args.indexOf("--run-id") + 1]!;
  await h.killListener();
  process.kill(parent.pid, "SIGKILL");
  process.kill(Number(read("driver")), "SIGKILL");
  if (fault === "version change") {
    writeFileSync(file("../child.yaml"), childFlow.replace("flow_version: 1", "flow_version: 2"));
  }
  await h.restartListener();
  return { id, childId };
}

recoveryTest("only the parent gets an ingress resume and it recovers its interrupted child", async () => {
  const { id } = await interruptSubflow();
  await h.waitFor(async () => (await status(id)).includes("outcome=complete"));
  expect(read("first.txt")).toBe("x");
  expect(read("calls")).toBe("xx");
  expect(attempts()).toHaveLength(1);
  expect(attempts()[0]?.reason).toContain(id);
  expect(alerts()).toEqual([]);
}, 60_000);

for (const fault of ["pending effect", "version change"] as const) {
  recoveryTest(`a child with a ${fault} holds its parent and alerts once across restarts`, async () => {
    const { id, childId } = await interruptSubflow(fault);
    await h.waitFor(() => alerts().length > 0);
    expect(await status(id)).toContain("held (1 held card");
    await h.killListener();
    await h.restartListener();
    expect(await status(id)).toContain("held (1 held card");
    expect(read("calls")).toBe("x");
    expect(read("first.txt")).toBe("x");
    expect(attempts()).toHaveLength(1);
    expect(alerts()).toHaveLength(1);
    expect(alerts()[0]).toContain(id);
    if (fault === "version change") {
      const resumeParent = () => h.runConduit(["resume", file("../http-anchor.yaml"), "--run", id]);
      await resumeParent();
      expect(await status(id)).toContain("held (1 held card");
      expect((await h.runConduit(["resume", file("../child.yaml"), "--run", childId, "--rebind"])).exitCode).toBe(0);
      expect(await status(childId)).toContain("outcome=complete");
      expect((await resumeParent()).exitCode).toBe(0);
      expect(await status(id)).toContain("outcome=complete");
      expect(read("first.txt")).toBe("x");
      expect(read("calls")).toBe("xx");
    }
  }, 60_000);
}

const budgetFlow = (name: string, limit: number, readWeight: number) => `
flow: ${name}
flow_version: 1
project_root: .
budgets:
  run: { wall_clock_minutes: 2, max_tokens: ${limit} }
  per_card: { max_execution_attempts: 1 }
  token_weights: { cache_read: ${readWeight} }
terminal_lanes: [done, scrap, hold]
stations:`;

const subflow = (name: string) => `
  - id: ${name}
    worker: { kind: subflow, flow: ./${name}.yaml }
    inputs: [topic.md]
    outputs: [report.json]
    next: done`;

const harnessStation = (name: string, next: string) => `
  - id: ${name}
    worker:
      kind: harness
      harness: claude-headless
      tools: [Read, Write]
      prompt_file: ${name}.md
      prompt_version: "1"
      output_schema: { fields: [{ name: summary, type: string, required: true }] }
    inputs: [topic.md]
    outputs: [${name}.json]
    next: ${next}`;

// Each call costs 110 tokens at weight 1 and 20 at weight 0.1.
for (const [ancestor, leaf, calls] of [[1, 0.1, 1], [0.1, 1, 2]] as const) {
  recoveryTest(`a fresh grandchild keeps a recovered ancestor's cache weight of ${ancestor}`, async () => {
    const f = startHarnessFlow({
      flowYaml: budgetFlow("parent", 100, ancestor) + subflow("child"),
      files: {
        "topic.md": "topic",
        "child.yaml": budgetFlow("child", 1000, 0.1) + `
  - id: pause
    worker: { kind: deterministic, role: wait, command: bun, args: [pause.ts] }
    inputs: [topic.md]
    outputs: []
    next: leaf` + subflow("leaf") + `
security:
  bash: { allow: [bun], deny_shell_metachars: true }
  network_egress: deny
`,
        "pause.ts": `
          import { existsSync, writeFileSync } from "node:fs";
          if (!existsSync("driver")) {
            writeFileSync("driver", String(process.ppid));
            await Bun.sleep(15000);
          }
        `,
        "leaf.yaml": budgetFlow("leaf", 1000, leaf) + harnessStation("walk", "report") + harnessStation("report", "done"),
        "walk.md": "ROLE:walk",
        "report.md": "ROLE:report",
      },
      entryInput: "topic.md",
      roles: ["walk", "report"].map(name => ({
        name, promptIncludes: "ROLE:" + name,
        calls: [{ writeFiles: { [name + ".json"]: '{"summary":"ok"}' },
          usage: { input_tokens: 5, output_tokens: 5, cache_read_input_tokens: 100 } }],
      })),
    });
    try {
      const driver = join(f.projectRoot, "driver");
      const parent = Bun.spawn([process.execPath, join(import.meta.dir, "../src/cli/main.ts"),
        "run", f.flowPath, "--run-id", f.runId, "--input", join(f.projectRoot, "topic.md")],
        { cwd: f.root, env: f.env, stdout: "ignore", stderr: "pipe" });
      try {
        await f.waitFor(() => parent.exitCode !== null || (existsSync(driver) && readFileSync(driver, "utf8") !== ""));
        if (parent.exitCode !== null) throw new Error(await new Response(parent.stderr).text());
        const child = Number(readFileSync(driver, "utf8"));
        expect(child).toBeGreaterThan(1);
        // Kill the parent first so it cannot retry the interrupted child.
        parent.kill("SIGKILL");
        await parent.exited;
        process.kill(child, "SIGKILL");
      } finally {
        if (parent.exitCode === null) parent.kill("SIGKILL");
        await parent.exited;
      }
      const result = await f.conduit(["resume", f.flowPath, "--run", f.runId]);
      expect(result.exitCode).toBe(0);
      expect(f.stubLog().map(e => e.role)).toEqual(["walk", "report"].slice(0, calls));
      const status = await f.runStatus();
      expect(status.stdout).toContain(calls === 1 ? "held" : "outcome=complete");
    } finally {
      await f.cleanup();
    }
  }, 60_000);
}
