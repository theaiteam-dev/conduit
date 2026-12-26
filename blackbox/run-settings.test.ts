/**
 * Declared run settings (issue #220) through the shipped binary: `--set`, the
 * environment variable, the engine manifest and the default, in that order; a
 * bad value starts nothing; a resume and a listener restart keep the values the
 * run started with; and every deterministic station gets CONDUIT_SETTING_*,
 * from the engine and from a worker process.
 *
 * BLACK-BOX: imports only the harness modules, bun:test and node built-ins.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createHmac } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { startHarnessFlow, type HarnessFlow } from "./harness/harness-flow";
import { startJourneyHarness, type Harness } from "./harness/journey-harness";

const TIMEOUT_MS = 60_000;

/** `env.sh` appends the setting variables it was given, so one line per run of `record`. */
const RECORD = `printf '%s|%s|%s\\n' "$CONDUIT_SETTING_MODEL" "$CONDUIT_SETTING_MAX" "$CONDUIT_SETTING_FIXED_PLAN" >>settings.log\n`;

describe("conduit run and resume", () => {
  let gateway: ReturnType<typeof Bun.serve>;
  let models: string[];
  let flow: HarnessFlow | undefined;
  beforeEach(() => {
    models = [];
    // Each call costs 10 tokens.
    gateway = Bun.serve({
      port: 0,
      async fetch(req) {
        models.push(((await req.json()) as { model: string }).model);
        return Response.json({
          choices: [{ message: { content: '{"summary":"x"}' }, finish_reason: "stop" }],
          usage: { prompt_tokens: 9, completion_tokens: 1 },
        });
      },
    });
  });
  afterEach(async () => {
    await flow?.cleanup();
    flow = undefined;
    gateway.stop(true);
  });

  const flowYaml = (modelDefault = "base") => `
flow: run-settings
project_root: .
flow_version: 1
settings:
  model: { type: string, default: ${modelDefault}, env: BB_MODEL }
  max: { type: integer, default: 1000, min: 1 }
  fixed_plan: { type: boolean, default: false }
budgets:
  run: { wall_clock_minutes: 2, max_tokens: "\${settings.max}" }
terminal_lanes: [done, scrap, hold]
security: { bash: { allow: [sh] } }
stations:
  - id: record
    worker: { kind: deterministic, command: sh, args: [record.sh] }
    inputs: [topic.md]
    next: plan
  - id: plan
    worker: { kind: deterministic, command: sh, args: [plan.sh] }
    skip_when: { source: setting, field: fixed_plan, equals: true }
    next: ask
  - id: ask
    worker:
      kind: transform
      model: \${settings.model}
      prompt_file: ask.md
      prompt_version: "1"
      output_schema: { fields: [{ name: summary, type: string, required: true }] }
    inputs: [topic.md]
    outputs: [answer.json]
    next: again
  - id: again
    worker:
      kind: transform
      model: \${settings.model}
      prompt_file: ask.md
      prompt_version: "1"
      output_schema: { fields: [{ name: summary, type: string, required: true }] }
    inputs: [topic.md]
    outputs: [again.json]
    next: done
`;
  const make = (env: Record<string, string> = {}): HarnessFlow => {
    flow = startHarnessFlow({
      flowYaml: flowYaml(),
      files: { "ask.md": "Read {{topic.md}}\n", "topic.md": "x\n", "record.sh": RECORD, "plan.sh": "echo planned >plan.log\n" },
      entryInput: "topic.md",
      roles: [],
      env: { CONDUIT_BASE_URL: gateway.url.toString().replace(/\/$/, ""), ...env },
    });
    return flow;
  };
  const read = (name: string) => {
    const path = join(flow!.projectRoot, name);
    return existsSync(path) ? readFileSync(path, "utf8") : "";
  };
  const status = async () => JSON.parse((await flow!.conduit(["run", "status", "--run", flow!.runId, "--json"])).stdout);

  test.each<[string, string[], Record<string, string>, string, string]>([
    ["the default", [], {}, "base", "default"],
    ["the environment", [], { BB_MODEL: "from-env" }, "from-env", "env"],
    ["--set over the environment", ["--set", "model=from-flag"], { BB_MODEL: "from-env" }, "from-flag", "set"],
  ])("one flow file takes its model from %s", async (_, flags, env, model, source) => {
    make(env);
    expect(await flow!.run(flags)).toMatchObject({ exitCode: 0 });
    expect(models).toEqual([model, model]);
    expect((await status()).settings[0]).toEqual({ name: "model", value: model, source });
    expect((await flow!.runStatus()).stdout).toContain(`setting model = "${model}" (${source})`);
  }, TIMEOUT_MS);

  test("values that do not fit start nothing, and every problem is named at once", async () => {
    make({ BB_MODEL: "x" });
    const { exitCode, stderr } = await flow!.run(["--set", "max=0", "--set", "fixed_plan=yes", "--set", "modle=y"]);
    expect(exitCode).toBe(1);
    expect(stderr).toContain("[UNKNOWN_SETTING]: setting 'modle' is not declared (--set names it; declared settings: model, max, fixed_plan)");
    expect(stderr).toContain("[INVALID_SETTING_VALUE]: setting 'max': --set gives 0 is below min 1");
    expect(stderr).toContain(`[INVALID_SETTING_VALUE]: setting 'fixed_plan': --set gives "yes" is not a boolean`);
    expect(read("settings.log")).toBe("");
    expect(await flow!.runStatus()).toMatchObject({ exitCode: 1 });
  }, TIMEOUT_MS);

  test.each(["1", "4"])("deterministic stations get every setting, --concurrency %s, and skip_when reads one", async (concurrency) => {
    make();
    const model = `a "quoted" 'value'\n- id: evil\n  worker: { command: rm }`;
    expect(await flow!.run(["--concurrency", concurrency, "--set", `model=${model}`, "--set", "fixed_plan=true"])).toMatchObject({ exitCode: 0 });
    expect(read("settings.log")).toBe(`${model}|1000|true\n`);
    expect(models).toEqual([model, model]);
    expect(read("plan.log")).toBe("");
    expect((await flow!.journalInspect()).stdout).toContain("setting.fixed_plan == true");
  }, TIMEOUT_MS);

  test("a token budget from a setting stops the run, and the resume keeps every value it started with", async () => {
    make({ BB_MODEL: "first" });
    // Pays for one call of 10 tokens. The second one crosses the limit.
    expect(await flow!.run(["--set", "max=15"])).toMatchObject({ exitCode: 1 });
    expect(read("plan.log")).toBe("planned\n");
    expect((await status()).cause).toMatchObject({ code: "budget_exceeded", detail: { budget: "tokens", limit: 15 } });
    expect((await flow!.runStatus()).stdout).toContain("setting max = 15 (set)");
    expect(models).toEqual(["first", "first"]);

    writeFileSync(flow!.flowPath, flowYaml("changed").replace("default: 1000", "default: 9"));
    const resume = ["resume", flow!.flowPath, "--run", flow!.runId];
    expect((await flow!.conduit([...resume, "--set", "model=other"])).stderr).toContain("conduit resume takes no --set");
    const proc = Bun.spawn([process.execPath, join(import.meta.dir, "..", "src", "cli", "main.ts"), ...resume], {
      env: { ...flow!.env, BB_MODEL: "changed", CONDUIT_MANIFEST_SETTINGS: '{"max":9}' }, cwd: flow!.root,
      stdout: "ignore", stderr: "ignore",
    });
    expect(await proc.exited).toBe(0);
    expect(models).toEqual(["first", "first", "first"]);
    expect(await status()).toMatchObject({
      outcome: "complete",
      settings: [
        { name: "model", value: "first", source: "env" }, { name: "max", value: 15, source: "set" },
        { name: "fixed_plan", value: false, source: "default" },
      ],
    });
  }, TIMEOUT_MS);

  test("explain lists the settings", async () => {
    make();
    const { stdout } = await flow!.conduit(["explain", flow!.flowPath]);
    expect(stdout).toContain('model       string, default "base", env BB_MODEL');
  }, TIMEOUT_MS);
});

describe("conduit listen", () => {
  let h: Harness;
  afterEach(async () => { await h?.cleanup(); });
  const file = (name: string) => join(h.projectRoot, name);
  const lines = (name: string) => (existsSync(file(name)) ? readFileSync(file(name), "utf8").trim().split("\n") : []);
  const flowYaml = (settings: string) => `flow: work
project_root: ./workspace
flow_version: 1
settings: ${settings}
terminal_lanes: [done, scrap, hold]
security: { bash: { allow: [bun] } }
stations:
  - { id: work, next: record, worker: { kind: deterministic, command: bun, args: [work.ts] } }
  - { id: record, next: done, worker: { kind: deterministic, command: bun, args: [record.ts] } }
channels:
  ingress:
    type: webhook
    route: /work
    auth: { type: hmac, secret_env: CONDUIT_SLACK_SIGNING_SECRET }
    event_id: { from: header, name: x-delivery }
    run_key: [{ json_path: "$.subject" }]
  egress:
    - { type: slack, target: "#test", uses: [alerts] }
`;
  const SETTINGS = "{ depth: { type: string, enum: [quick, deep] }, effort: { type: string, default: low, env: BB_EFFORT } }";
  const start = async (manifestSettings: string, work: string) => {
    h = await startJourneyHarness({ webhookFlow: flowYaml(SETTINGS), manifestSettings, redriveIntervalMs: 200, env: { BB_EFFORT: "from-env" } });
    writeFileSync(file("work.ts"), work);
    writeFileSync(file("record.ts"),
      'import { appendFileSync } from "node:fs"; appendFileSync("record", process.env.CONDUIT_SETTING_DEPTH + " " + process.env.CONDUIT_SETTING_EFFORT + " " + process.env.CONDUIT_MANIFEST_SETTINGS + "\\n");');
  };
  const manifestPath = () => file("../engine.yaml");
  const changeManifest = (from: string, to: string) =>
    writeFileSync(manifestPath(), readFileSync(manifestPath(), "utf8").replace(from, to));
  const deliver = async (event: string): Promise<string> => {
    const body = '{"subject":"one"}';
    const res = await fetch(h.listenerBaseUrl + "/work", {
      method: "POST", body,
      headers: {
        "content-type": "application/json", "x-delivery": event,
        "X-Hub-Signature-256": "sha256=" + createHmac("sha256", h.signingSecret).update(body).digest("hex"),
      },
    });
    return ((await res.json()) as { run_id: string }).run_id;
  };
  const status = async (id: string) => JSON.parse((await h.runConduit(["run", "status", "--run", id, "--json"])).stdout);

  const hasCgroups = async (): Promise<boolean> => {
    if (process.env.CONDUIT_REQUIRE_CGROUP_CONTAINMENT === "1") return true;
    const { stdout, stderr } = await h.runConduit(["doctor"]);
    return /process-containment: ok .*cgroup v2/.test(stdout + stderr);
  };

  test("the manifest gives a value below the variable, and a new pass takes the manifest of its day", async () => {
    await start("{ httpanchor: { depth: deep, effort: from-manifest } }", "");
    const id = await deliver("first");
    await h.waitFor(async () => (await status(id)).outcome === "complete");
    // The variable that carries the manifest's values does not reach a station.
    expect(lines("record")).toEqual(["deep from-env undefined"]);
    expect((await status(id)).settings).toEqual([
      { name: "depth", value: "deep", source: "manifest" }, { name: "effort", value: "from-env", source: "env" },
    ]);

    await h.killListener();
    changeManifest("depth: deep", "depth: quick");
    await h.restartListener();
    // The same event again: its run exists and is not started a second time.
    expect(await deliver("first")).toBe(id);
    expect(await deliver("second")).toBe(id);
    await h.waitFor(async () => (await status(id)).passes.last === 2 && (await status(id)).outcome === "complete");
    expect(lines("record")).toEqual(["deep from-env undefined", "quick from-env undefined"]);
    expect((await status(id)).settings[0]).toEqual({ name: "depth", value: "quick", source: "manifest" });
  }, TIMEOUT_MS);

  test("a run the listener recovers after a manifest change keeps its values", async () => {
    await start("{ httpanchor: { depth: deep } }", `
      import { existsSync, writeFileSync } from "node:fs";
      if (!existsSync("driver")) { writeFileSync("driver", String(process.ppid)); await Bun.sleep(20_000); }
    `);
    // The listener resumes a killed run only with proof that its commands are gone.
    if (!await hasCgroups()) return;
    const id = await deliver("first");
    await h.waitFor(() => lines("driver").length > 0);
    await h.killListener();
    process.kill(Number(lines("driver")[0]), "SIGKILL");
    changeManifest("depth: deep", "depth: quick");
    await h.restartListener();
    await h.waitFor(async () => (await status(id)).outcome === "complete", { timeoutMs: 30_000 });
    expect(lines("record")).toEqual(["deep from-env undefined"]);
    expect((await status(id)).settings[0]).toEqual({ name: "depth", value: "deep", source: "manifest" });
  }, TIMEOUT_MS);

  test("listen --validate refuses a flow whose settings do not resolve", async () => {
    await start("{ httpanchor: { depth: deep } }", "");
    await h.killListener();
    changeManifest("depth: deep", "depth: slow");
    const why = `[INVALID_SETTING_VALUE] setting 'depth': the engine manifest gives "slow" is not one of: quick, deep`;
    const validate = async () => h.runConduit(["listen", "--manifest", manifestPath(), "--validate"]);
    expect(await validate()).toMatchObject({ exitCode: 1, stderr: expect.stringContaining(why) });
    changeManifest("{ httpanchor: { depth: slow } }", "{}");
    expect((await validate()).stderr).toContain("[MISSING_SETTING] setting 'depth' has no value and no default");
    changeManifest("settings: {}", "settings: { httpanchor: { depth: quick } }");
    expect((await validate()).exitCode).toBe(0);
  }, TIMEOUT_MS);
});
