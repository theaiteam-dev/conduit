import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { startHarnessFlow } from "./harness/harness-flow";

const maker = `
flow: check-typo
project_root: .
flow_version: 1
terminal_lanes: [done, scrap, hold]
security:
  bash: { allow: [touch] }
stations:
  - id: make
    worker: { kind: deterministic, command: touch, args: [started] }
    inputs: [request.json]
    next: done
`;

test("a misspelled critic stops the CLI before the maker starts", async () => {
  const f = startHarnessFlow({
    flowYaml: maker + `    check:
      kind: gate
      critc: { model: reviewer, prompt_file: review.md }
      on_reject: make
`,
    files: { "request.json": "{}", "review.md": "Check the result." },
    entryInput: "request.json",
    roles: [],
  });
  try {
    // Bun 1.3.11 caches a negative exists() result on a reused BunFile.
    const marker = join(f.projectRoot, "started");
    for (const command of ["run", "resume", "explain", "doctor", "build"]) {
      const result = command === "run" ? await f.run() : await f.conduit([command, f.flowPath]);
      expect(result.exitCode, command).not.toBe(0);
      expect(result.stderr, command).toContain("UNKNOWN_KEY");
      expect(result.stderr, command).toContain("station 'make' check.critc");
      expect(result.stderr, command).toContain("Did you mean 'critic'?");
      expect(existsSync(marker)).toBe(false);
    }
    // Positive control. The same command really does leave a marker on dispatch.
    await Bun.write(f.flowPath, maker);
    const control = await f.run();
    expect(control.exitCode, control.stderr).toBe(0);
    expect(existsSync(marker)).toBe(true);
  } finally {
    await f.cleanup();
  }
}, 30_000);
