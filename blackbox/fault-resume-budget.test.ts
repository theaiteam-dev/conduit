/**
 * Resumes the listener starts share one run budget (issue #226). A webhook run
 * finishes a station and then loses its driver to SIGKILL, over and over, which
 * keeps the interruption count at zero. Only the run budget can end it.
 *
 * The kills need delegated cgroup v2 for the listener to resume at all, as in
 * fault-interrupted-resume.test.ts, so the file is skipped without it.
 */
import { afterEach, expect, test } from "bun:test";
import { createHmac } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { startJourneyHarness, type Harness } from "./harness/journey-harness";

let h: Harness;
afterEach(async () => { await h?.cleanup(); });

const file = (name: string) => join(h.projectRoot, name);
const read = (name: string) => existsSync(file(name)) ? readFileSync(file(name), "utf8") : "";
const status = async (id: string) => (await h.runConduit(["run", "status", "--run", id])).stdout;
const statusJson = async (id: string) => JSON.parse((await h.runConduit(["run", "status", "--run", id, "--json"])).stdout);
const usage = async (id: string) => JSON.parse((await h.runConduit(["run", "usage", "--run", id, "--json"])).stdout);
const resumes = () => h.ingressLog().filter(e => e.source === "interrupted-resume" && e.outcome === "accepted");
const alerts = () => h.listenerStderr().split("\n").filter(line => line.includes("[ingress alert]"));

const flow = (budget: string, stations: string) => `flow: shared-budget
project_root: ./workspace
flow_version: 1
budgets: { run: { ${budget} } }
terminal_lanes: [done, scrap, hold]
stations:
${stations}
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
`;
const script = (id: string, next: string) => `
  - { id: ${id}, next: ${next}, worker: { kind: deterministic, role: work, command: bun, args: [${id}.ts] }, inputs: [], outputs: [] }`;
/** One model call. The fake gateway bills 2 tokens for it. */
const call = (id: string, next: string, model = "m") => `
  - id: ${id}
    next: ${next}
    worker:
      kind: transform
      model: ${model}
      prompt_file: ask.md
      prompt_version: "1"
      output_schema: { fields: [{ name: ranking, type: array, required: true }] }
    inputs: []
    outputs: [${id}.json]`;
/** Kills the driver the first time it runs. */
const killOnce = (id: string) => `
import { appendFileSync, readFileSync } from "node:fs";
appendFileSync("${id}.calls", "x");
if (readFileSync("${id}.calls", "utf8") === "x") { process.kill(process.ppid, "SIGKILL"); await Bun.sleep(20_000); }
`;

/** Names its driver and waits to lose it, the first time it runs. */
const waitOnce = `
import { existsSync, writeFileSync } from "node:fs";
if (!existsSync("driver")) { writeFileSync("driver", String(process.ppid)); await Bun.sleep(20_000); }
`;

/** The listener goes first, or it would resume the run before it dies. */
async function killBoth(): Promise<void> {
  await h.waitFor(() => read("driver") !== "", { timeoutMs: 30_000 });
  await h.killListener();
  process.kill(Number(read("driver")), "SIGKILL");
}

async function launch(yaml: string, files: Record<string, string>): Promise<string> {
  h = await startJourneyHarness({ webhookFlow: yaml, webhookFiles: { "ask.md": "Rank the candidates.\n" }, redriveIntervalMs: 200 });
  for (const [name, content] of Object.entries(files)) writeFileSync(file(name), content);
  const body = '{"subject":"one"}';
  const res = await fetch(h.listenerBaseUrl + "/fault", {
    method: "POST", body,
    headers: {
      "content-type": "application/json", "x-delivery": "first",
      "X-Hub-Signature-256": "sha256=" + createHmac("sha256", h.signingSecret).update(body).digest("hex"),
    },
  });
  const accepted = await res.json() as { outcome: string; run_id: string };
  expect(accepted.outcome).toBe("accepted");
  return accepted.run_id;
}

async function supportsRecovery(): Promise<boolean> {
  if (process.env.CONDUIT_REQUIRE_CGROUP_CONTAINMENT === "1") return true;
  const probe = await startJourneyHarness();
  try {
    const doctor = await probe.runConduit(["doctor"]);
    return /process-containment: ok .*cgroup v2/.test(doctor.stdout + doctor.stderr);
  } finally {
    await probe.cleanup();
  }
}
const recoveryTest = test.skipIf(!await supportsRecovery());

recoveryTest("a run killed after every station stops at its total token budget", async () => {
  const names = [1, 2, 3, 4, 5];
  const id = await launch(
    flow("max_tokens: 7, wall_clock_minutes: 10",
      names.map(n => call(`ask${n}`, `kill${n}`) + script(`kill${n}`, n === 5 ? "done" : `ask${n + 1}`)).join("")),
    Object.fromEntries(names.map(n => [`kill${n}.ts`, killOnce(`kill${n}`)])),
  );
  await h.waitFor(() => alerts().length > 0);

  // 2 tokens a call against 7: the fourth call crosses the budget and no fifth is bought.
  // Resumes with a new allowance each would have paid for all five.
  expect((await usage(id)).budget).toMatchObject({ used: 8, max: 7 });
  expect(read("kill3.calls")).toBe("xx");
  expect(read("ask5.json")).toBe("");
  expect((await statusJson(id)).cause).toMatchObject({ code: "budget_exceeded", detail: { budget: "tokens" } });
  // The count of interruptions in a row never got past 1, so it did not stop the run.
  expect(resumes().length).toBeGreaterThanOrEqual(2);
  expect(resumes().every(e => e.reason?.includes("attempt 1"))).toBe(true);
  expect(alerts()[0]).toContain("A manual resume grants a new token, cost and wall-clock allowance.");
  expect(await status(id)).toContain("stopped trying. A manual resume grants a new token, cost and wall-clock allowance.");

  await h.killListener();
  await h.restartListener();
  await Bun.sleep(1_000);
  expect(alerts()).toHaveLength(1);
  expect((await usage(id)).budget.used).toBe(8);

  // The new allowance pays for the fourth call again, whose answer the halt discarded, and the
  // fifth. kill4 and kill5 end this driver and an automatic one, which gets what is left of it.
  await h.runConduit(["resume", file("../http-anchor.yaml"), "--run", id]);
  await h.waitFor(async () => (await status(id)).includes("outcome=complete"));
  expect((await usage(id)).budget.used).toBe(12);
  expect(alerts()).toHaveLength(1);
}, 90_000);

recoveryTest("a run with no tokens left is refused, with one alert across a listener restart", async () => {
  const yaml = (max: number) => flow(`max_tokens: ${max}`, call("ask1", "wait") + script("wait", "ask2") + call("ask2", "done"));
  const id = await launch(yaml(5), { "wait.ts": waitOnce });
  await killBoth();
  // The first call spent 2 tokens. With 2 as the budget, nothing is left for a resume.
  writeFileSync(file("../http-anchor.yaml"), yaml(2));
  await h.restartListener();
  await h.waitFor(() => alerts().length > 0);

  expect(alerts()[0]).toContain("earlier work has spent the run token budget (2)");
  expect(alerts()[0]).toContain("conduit resume");
  expect((await statusJson(id)).cause).toMatchObject({ code: "budget_exceeded", detail: { budget: "tokens", limit: 2, used: 2 } });
  expect((await usage(id)).budget.used).toBe(2);
  await h.killListener();
  await h.restartListener();
  await Bun.sleep(1_000);
  expect(alerts()).toHaveLength(1);
  expect(resumes()).toHaveLength(1);
}, 60_000);

recoveryTest("a run that has spent its cost cap is not resumed (issue #236)", async () => {
  const id = await launch(
    flow("max_cost_usd: 1", call("ask1", "wait", "usd-0.6") + script("wait", "ask2") + call("ask2", "wait2", "usd-0.6") + script("wait2", "done")),
    { "wait.ts": waitOnce, "wait2.ts": "" },
  );
  await killBoth();
  await h.restartListener();
  await h.waitFor(() => alerts().length > 0);

  // The resume had $0.40, so its one call ended the run. A new allowance of $1 would have covered it.
  expect((await statusJson(id)).cause).toMatchObject({ code: "budget_exceeded", detail: { budget: "cost", limit: 0.4, used: 0.6 } });
  expect(await status(id)).toContain("cost: $1.20 of run max_cost_usd $1.00");
  expect(resumes()).toHaveLength(1);
  await h.killListener();
  await h.restartListener();
  await Bun.sleep(1_000);
  expect(resumes()).toHaveLength(1);
  expect((await usage(id)).totals.calls).toBe(2);
}, 60_000);

recoveryTest("wall clock: driven time is deducted, downtime is not, and nothing left means one alert", async () => {
  // 18 seconds. The first driver runs for about 8 and is killed.
  const id = await launch(
    flow("wall_clock_minutes: 0.3", script("first", "second") + script("second", "third") + script("third", "a") + script("a", "b") + script("b", "c") + script("c", "done")),
    {
      "first.ts": `await Bun.sleep(8_000);`,
      "second.ts": waitOnce,
      "third.ts": `import { appendFileSync } from "node:fs"; appendFileSync("third.calls", "x"); await Bun.sleep(14_000);`,
      // The clock is checked between ticks, so the run needs work after the long station.
      "a.ts": "", "b.ts": "", "c.ts": "",
    },
  );
  await killBoth();
  // Down for longer than the whole budget.
  await Bun.sleep(19_000);
  await h.restartListener();
  await h.waitFor(() => alerts().length > 0, { timeoutMs: 40_000 });

  // The resume ran, so downtime was not counted. It got no more than 18 - 5 saved seconds,
  // so the 14 seconds of the third station ended it. A new allowance of 18 would have covered them.
  expect(read("third.calls")).toBe("x");
  const { cause } = await statusJson(id);
  expect(cause).toMatchObject({ code: "budget_exceeded", detail: { budget: "wall_clock" } });
  expect(cause.detail.limit).toBeLessThanOrEqual(13);
  expect(cause.detail.limit).toBeGreaterThan(5);
  await h.killListener();
  await h.restartListener();
  await Bun.sleep(1_000);
  expect(alerts()).toHaveLength(1);
}, 120_000);
