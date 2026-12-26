/**
 * Bun reads `.env` files from the folder a process starts in. When the kernel
 * is started with `--no-env-file`, a planted file must not reach a station
 * through any process the kernel starts: a pooled worker, a subflow child, a
 * run of the listener, or the resume after a reply.
 *
 * Every station here appends the planted names it can see to `seen.log`.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { startHarnessFlow, type HarnessFlow } from "./harness/harness-flow";
import { startJourneyHarness, type Harness } from "./harness/journey-harness";

const TIMEOUT_MS = 60_000;
/** `bun test` sets NODE_ENV=test, with which Bun skips `.env.local`. */
const ENV = { NODE_ENV: "development" };
const SEE = 'echo "$1 env=${BB_PLANTED:-none} local=${BB_PLANTED_LOCAL:-none} named=${BB_NAMED:-none}" >> "$2/seen.log"\n';
/** The kernel, its workers and its children start in `root`. */
const plant = (root: string) => {
  writeFileSync(join(root, ".env"), "BB_PLANTED=yes\n");
  writeFileSync(join(root, ".env.local"), "BB_PLANTED_LOCAL=yes\n");
};
const clean = (...stations: string[]) => stations.map((id) => `${id} env=none local=none named=none\n`).join("");

const HEAD = (name: string) => `flow: ${name}
project_root: .
flow_version: 1
terminal_lanes: [done, scrap, hold]
security: { bash: { allow: [sh] } }
stations:
`;
const SEES = (id: string, next: string) => `  - { id: ${id}, worker: { kind: deterministic, command: sh, args: [see.sh, ${id}, .] }, inputs: [in.json], next: ${next} }\n`;

describe("conduit run", () => {
  let f: HarnessFlow | undefined;
  afterEach(async () => { await f?.cleanup(); f = undefined; });
  const start = (bunArgs: string[]) => {
    f = startHarnessFlow({
      flowYaml: `${HEAD("env-parent")}${SEES("first", "nested")}  - { id: nested, worker: { kind: subflow, flow: ./child.yaml }, inputs: [in.json], outputs: [seen.log], next: last }\n${SEES("last", "done")}`,
      files: { "child.yaml": `${HEAD("env-child")}${SEES("child", "done")}`, "see.sh": SEE, "in.json": "{}" },
      entryInput: "in.json",
      roles: [],
      bunArgs,
      env: ENV,
    });
    plant(f.root);
    return f;
  };
  const seen = () => readFileSync(join(f!.projectRoot, "seen.log"), "utf8");

  test.each(["1", "2"])("a planted file reaches no station and no subflow child, --concurrency %s", async (concurrency) => {
    const result = await start(["--no-env-file"]).run(["--concurrency", concurrency]);
    expect(result.exitCode, result.stderr).toBe(0);
    expect(seen()).toBe(clean("first", "child", "last"));
  }, TIMEOUT_MS);

  test("a file the operator names reaches every station, and the planted ones do not", async () => {
    const named = start(["--no-env-file", "--env-file=named.env"]);
    writeFileSync(join(named.root, "named.env"), "BB_NAMED=yes\n");
    const result = await named.run(["--concurrency", "2"]);
    expect(result.exitCode, result.stderr).toBe(0);
    expect(seen()).toBe(clean("first", "child", "last").replaceAll("named=none", "named=yes"));
  }, TIMEOUT_MS);

  // Without this, the other tests could pass because Bun never read the files.
  test("a kernel started without the flag does read the planted files", async () => {
    const result = await start([]).run();
    expect(result.exitCode, result.stderr).toBe(0);
    expect(seen()).toContain("first env=yes local=yes");
  }, TIMEOUT_MS);
});

describe("conduit listen", () => {
  let h: Harness | undefined;
  afterEach(async () => { await h?.cleanup(); });

  test("a planted file reaches neither a run of the listener nor the resume after a reply", async () => {
    h = await startJourneyHarness({ bunArgs: ["--no-env-file"], env: ENV });
    const root = join(h.projectRoot, "..");
    plant(root);
    writeFileSync(join(h.projectRoot, "see.sh"), SEE);
    // A station before the question and one after it. Concurrency 2 gives each process a worker as well.
    const path = join(root, "flow.yaml");
    const yaml = readFileSync(path, "utf8");
    const station = (id: string, next: string) =>
      `  - { id: ${id}, next: ${next}, worker: { kind: deterministic, command: sh, args: [see.sh, ${id}, .] } }\n`;
    const changed = yaml
      .replace("stations:\n", `defaults: { concurrency: 2 }\nstations:\n${station("before", "process")}`)
      .replace("  - id: select\n    next: done\n", "  - id: select\n    next: after\n")
      .replace("\nchannels:\n", `\n${station("after", "done")}\nchannels:\n`)
      .replace('allow: ["cp"]', 'allow: ["cp", "sh"]');
    writeFileSync(path, changed);

    const res = await h.sendSignedEvent({
      event_id: "evt-env-files-1", type: "event_callback",
      event: { type: "message", channel: "C_HARNESS", text: "go" },
    });
    expect(res.status).toBe(200);
    await h.waitFor(() => h!.spawns.runInvocations().length >= 1, { timeoutMs: 30_000 });
    const { args } = h.spawns.runInvocations()[0]!;
    const runId = args[args.indexOf("--run-id") + 1]!;
    let question: string | undefined;
    await h.waitFor(() => {
      const reason = h!.assert.explainField(`entry-${runId}`, "reason", { runId });
      question = typeof reason === "string" && reason.startsWith("hitl::") ? reason : undefined;
      return question !== undefined;
    }, { timeoutMs: 30_000 });
    await h.sendInteractiveResponse(question!, "candidate-1");

    const seen = () => readFileSync(join(h!.projectRoot, "seen.log"), "utf8");
    await h.waitFor(() => seen().includes("after "), { timeoutMs: 30_000 });
    expect(h.spawns.resumeInvocations()).not.toEqual([]);
    expect(seen()).toBe(clean("before", "after"));
  }, 120_000);
});
