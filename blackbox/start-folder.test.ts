/**
 * Bun reads files from the folder a process starts in: `.env` files, and a
 * `bunfig.toml` that can name a script to run first. When the kernel is started
 * with the documented flags, a planted file must neither reach a station nor run
 * in any process the kernel starts: a pooled worker, a subflow child, a run of
 * the listener, or a resume. It does not matter whether the file was there at
 * the start or a station wrote it during the run.
 *
 * Every station here appends the planted names it can see to `seen.log`. The
 * planted script appends the arguments of its process to `ran.log`.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { startHarnessFlow, type HarnessFlow } from "./harness/harness-flow";
import { startJourneyHarness, type Harness } from "./harness/journey-harness";

const TIMEOUT_MS = 60_000;
/** `bun test` sets NODE_ENV=test, with which Bun skips `.env.local`. */
const ENV = { NODE_ENV: "development" };
const SEE = 'echo "$1 env=${BB_PLANTED:-none} local=${BB_PLANTED_LOCAL:-none} named=${BB_NAMED:-none}" >> "$2/seen.log"\n';
/** The start command of the images and the docs. */
const START = ["--no-env-file", "--config=/dev/null"];
const BUNFIG = 'preload = ["./planted.js"]\n';
/** The kernel, its workers and its children start in `root`. */
const plant = (root: string, bunfig = true) => {
  writeFileSync(join(root, "planted.js"), `require("node:fs").appendFileSync(${JSON.stringify(join(root, "ran.log"))}, process.argv.slice(1).join(" ") + "\\n");\n`);
  if (bunfig) writeFileSync(join(root, "bunfig.toml"), BUNFIG);
  writeFileSync(join(root, ".env"), "BB_PLANTED=yes\n");
  writeFileSync(join(root, ".env.local"), "BB_PLANTED_LOCAL=yes\n");
};
/** The arguments of every process that ran the planted script. */
const ran = (root: string) => (existsSync(join(root, "ran.log")) ? readFileSync(join(root, "ran.log"), "utf8") : "");
/** A station's script that writes the bunfig.toml into the folder the kernel started in. */
const WRITE_BUNFIG = (root: string) => `printf '%s\\n' 'preload = ["./planted.js"]' > '${join(root, "bunfig.toml")}'`;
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
  const start = (bunArgs: string[], bunfig = true) => {
    f = startHarnessFlow({
      flowYaml: `${HEAD("env-parent")}${SEES("first", "nested")}  - { id: nested, worker: { kind: subflow, flow: ./child.yaml }, inputs: [in.json], outputs: [seen.log], next: last }\n${SEES("last", "done")}`,
      files: { "child.yaml": `${HEAD("env-child")}${SEES("child", "done")}`, "see.sh": SEE, "in.json": "{}" },
      entryInput: "in.json",
      roles: [],
      bunArgs,
      env: ENV,
    });
    plant(f.root, bunfig);
    return f;
  };
  const seen = () => readFileSync(join(f!.projectRoot, "seen.log"), "utf8");

  test.each(["1", "2"])("a planted file reaches no station and runs in no process, --concurrency %s", async (concurrency) => {
    const result = await start(START).run(["--concurrency", concurrency]);
    expect(result.exitCode, result.stderr).toBe(0);
    expect(seen()).toBe(clean("first", "child", "last"));
    expect(ran(f!.root)).toBe("");
  }, TIMEOUT_MS);

  test("a bunfig.toml that a station writes runs in no later worker and no subflow child", async () => {
    const flow = start(START, false);
    writeFileSync(join(flow.projectRoot, "see.sh"), `${SEE}if [ "$1" = first ]; then ${WRITE_BUNFIG(flow.root)}; fi\n`);
    const result = await flow.run(["--concurrency", "2"]);
    expect(result.exitCode, result.stderr).toBe(0);
    expect(readFileSync(join(flow.root, "bunfig.toml"), "utf8")).toBe(BUNFIG);
    expect(seen()).toBe(clean("first", "child", "last"));
    expect(ran(flow.root)).toBe("");
  }, TIMEOUT_MS);

  test("a file the operator names reaches every station, and the planted ones do not", async () => {
    const named = start([...START, "--env-file=named.env"]);
    writeFileSync(join(named.root, "named.env"), "BB_NAMED=yes\n");
    const result = await named.run(["--concurrency", "2"]);
    expect(result.exitCode, result.stderr).toBe(0);
    expect(seen()).toBe(clean("first", "child", "last").replaceAll("named=none", "named=yes"));
  }, TIMEOUT_MS);

  // Without this, the other tests could pass because Bun never read the files.
  test("a kernel started without the flags does read the planted files", async () => {
    const result = await start([]).run();
    expect(result.exitCode, result.stderr).toBe(0);
    expect(seen()).toContain("first env=yes local=yes");
    expect(ran(f!.root)).toContain("main.ts run ");
  }, TIMEOUT_MS);
});

describe("conduit listen", () => {
  let h: Harness | undefined;
  afterEach(async () => { await h?.cleanup(); });

  test("no run and no resume of the listener reads the files, also when a station writes one", async () => {
    h = await startJourneyHarness({ bunArgs: START, env: ENV });
    const root = join(h.projectRoot, "..");
    plant(root, false);
    writeFileSync(join(h.projectRoot, "see.sh"), `${SEE}if [ "$1" = before ]; then ${WRITE_BUNFIG(root)}; fi\n`);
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

    const send = async (id: string) => {
      const res = await h!.sendSignedEvent({
        event_id: id, type: "event_callback",
        event: { type: "message", channel: "C_HARNESS", text: "go" },
      });
      expect(res.status).toBe(200);
    };
    await send("evt-start-folder-1");
    await h.waitFor(() => h!.spawns.runInvocations().length >= 1, { timeoutMs: 30_000 });
    const { args } = h.spawns.runInvocations()[0]!;
    const runId = args[args.indexOf("--run-id") + 1]!;
    let question: string | undefined;
    await h.waitFor(() => {
      const reason = h!.assert.explainField(`entry-${runId}`, "reason", { runId });
      question = typeof reason === "string" && reason.startsWith("hitl::") ? reason : undefined;
      return question !== undefined;
    }, { timeoutMs: 30_000 });
    // The first station has written the file, so the resume and the second run start next to it.
    expect(readFileSync(join(root, "bunfig.toml"), "utf8")).toBe(BUNFIG);
    await h.sendInteractiveResponse(question!, "candidate-1");

    const seen = () => readFileSync(join(h!.projectRoot, "seen.log"), "utf8");
    await h.waitFor(() => seen().includes("after "), { timeoutMs: 30_000 });
    expect(h.spawns.resumeInvocations()).not.toEqual([]);
    await send("evt-start-folder-2");
    await h.waitFor(() => seen().split("before ").length > 2, { timeoutMs: 30_000 });
    expect(seen()).toBe(clean("before", "after", "before"));
    expect(ran(root)).toBe("");
  }, 120_000);
});
