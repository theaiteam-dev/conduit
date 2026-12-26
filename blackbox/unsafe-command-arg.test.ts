import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { startHarnessFlow } from "./harness/harness-flow";

const flow = (arg: string) => `
flow: unsafe-arg
project_root: .
flow_version: 1
terminal_lanes: [done, scrap, hold]
security:
  bash: { allow: [touch] }
stations:
  - id: first
    worker: { kind: deterministic, command: touch, args: [started] }
    inputs: [request.json]
    next: render
  - id: render
    worker: { kind: deterministic, command: touch, args: [rendered, "${arg}"] }
    next: done
`;

test("an unsafe argument on the second station stops the CLI before the first station runs", async () => {
  const f = startHarnessFlow({
    flowYaml: flow("a b*"),
    files: { "request.json": "{}" },
    entryInput: "request.json",
    roles: [],
  });
  try {
    const marker = join(f.projectRoot, "started");
    for (const command of ["explain", "run", "resume", "doctor", "build"]) {
      const result = command === "run" ? await f.run() : await f.conduit([command, f.flowPath]);
      expect(result.exitCode, command).not.toBe(0);
      expect(result.stderr, command).toContain("UNSAFE_COMMAND_ARG");
      expect(result.stderr, command).toContain(
        `station 'render' args[1] "a b*" contains characters a command argument may not have: ' ', '*'.`,
      );
      expect(result.stderr, command).toContain("Allowed: letters, digits and _ . / : = @ , + -");
      expect(existsSync(marker), command).toBe(false);
    }
    // Positive control: with a safe argument the same commands succeed and both stations run.
    await Bun.write(f.flowPath, flow("a_b"));
    const explained = await f.conduit(["explain", f.flowPath]);
    expect(explained.exitCode, explained.stderr).toBe(0);
    const control = await f.run();
    expect(control.exitCode, control.stderr).toBe(0);
    expect(existsSync(marker)).toBe(true);
    expect(existsSync(join(f.projectRoot, "a_b"))).toBe(true);
  } finally {
    await f.cleanup();
  }
}, 30_000);
