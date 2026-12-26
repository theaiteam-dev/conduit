#!/usr/bin/env bun
/**
 * Mutation check for the harness usage FOLD SITES.
 *
 * WHY THIS EXISTS
 * ---------------
 * Issue #26's bug was not a missing feature. The code invoked a billed harness
 * critic, received a `HarnessResult` carrying real token and cost figures, and
 * then dropped it on the floor — while every surrounding test stayed green,
 * because nothing asserted that the number reached a budget. A fold site is
 * exactly the kind of line that can be deleted without breaking a type, a
 * schema, or any test that reads a journal row: the row is still written, the
 * verdict is still correct, and only `tokensSpent` is quietly wrong.
 *
 * That is not hypothetical. While building #26 an early version of this suite
 * passed with `foldHarnessUsage(thrownUsage.tokens)` deleted, because the
 * assertion read the JOURNAL row (still written by the untouched line below
 * the fold) rather than the run's accumulator. The test named the right
 * behaviour and proved a different one.
 *
 * So the guarantee this script enforces is narrow and mechanical:
 *
 *     for each fold site: delete it, and some named test MUST fail.
 *
 * A fold site that survives deletion is unprotected, whatever its tests claim.
 *
 * WHAT IT IS NOT
 * --------------
 * Not a general mutation-testing run (no operator zoo, no mutation score, no
 * whole-file coverage). The manifest is hand-written and deliberately small:
 * five lines that move money into a budget, the four that do so for the cost
 * cap (issue #236), plus the one line that decides
 * the figure a Claude harness fold receives (issue #108), the term that
 * counts a transform call's cache reads (issue #156), and the two lines that
 * weight a harness call's cache reads and keep its unaccounted remainder,
 * plus the line that journals that remainder, the per-adapter weight lookup,
 * the flow override and the critic's own adapter (issue #125). A broad mutation run over this
 * codebase would take a long time and produce mostly equivalent mutants, which
 * is how a check earns a permanent skip. This one runs in seconds and every
 * failure is actionable.
 *
 * Nor is it a substitute for reading the tests. It proves a test is LOAD-
 * BEARING; it says nothing about whether it asserts the right thing.
 *
 * USAGE
 * -----
 *   bun scripts/mutation-check.ts              # all mutants, guard tests only
 *   bun scripts/mutation-check.ts --list       # print the manifest, run nothing
 *   bun scripts/mutation-check.ts --only gate-critic-fold [--only ...]
 *   bun scripts/mutation-check.ts --full       # run the whole src/ suite per mutant
 *   bun scripts/mutation-check.ts --json       # machine-readable result
 *
 * EXIT CODES
 * ----------
 *   0  every mutant was killed by its guards
 *   1  a mutant SURVIVED (an unprotected fold site), or the manifest is stale
 *
 * A STALE MANIFEST IS A FAILURE, NOT A SKIP. If a `find` string no longer
 * occurs exactly once, the fold site moved or was renamed and this script can
 * no longer see it. Silently skipping it would reproduce the exact failure
 * mode the script exists to catch, so it exits 1 and says which entry to fix.
 *
 * ISOLATION
 * ---------
 * The working tree is never edited. Each parallel process gets a temporary
 * copy of src/ (every other top-level entry is a symlink to the real one),
 * applies one mutant at a time there and puts the original bytes back before
 * the next. The copies are removed at the end, and an interrupted run leaves
 * nothing worse than a temp directory behind. CONDUIT_TEST_JOBS sets the
 * number of processes; the default is the number of CPUs, at least 4 and at
 * most 8.
 */
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { availableParallelism, tmpdir } from 'node:os';
import { join, resolve, sep } from 'node:path';

/** One fold site, and the tests that claim to protect it. */
interface Mutant {
  /** Stable id for --only and for CI logs. */
  id: string;
  /** Source file containing the fold site. */
  file: string;
  /**
   * The exact source text to delete. MUST occur exactly once in `file` — see
   * the stale-manifest note above.
   */
  find: string;
  /** What replaces it. A comment, so line-based tooling still sees a line. */
  replace: string;
  /**
   * Test files that must contain at least one failure once `find` is gone.
   * Discovered empirically (mutate, run the whole suite, record what broke),
   * not guessed — keep them that way when adding an entry.
   */
  guards: string[];
  /** What is silently wrong if this fold is missing. Shown on survival. */
  why: string;
}

const MUTANTS: Mutant[] = [
  {
    id: 'gate-critic-fold',
    file: 'src/controller/executor.ts',
    find: 'foldHarnessUsage(usage, adapterName);',
    replace: '/* MUTATION-CHECK: gate-critic fold deleted */',
    guards: ['src/controller/executor-harness-gate.test.ts', 'src/controller/executor-harness-gate-hold.test.ts'],
    why:
      "a harness gate critic's spend never reaches the run/wave budget — issue " +
      "#26's original bug. The verdict and the journal row stay correct, so " +
      'only the budget is wrong, and only on runs that use an agentic critic.',
  },
  {
    id: 'park-throw-fold',
    file: 'src/controller/executor.ts',
    find: 'foldHarnessUsage(parkedUsage, harnessAdapter.name);',
    replace: '/* MUTATION-CHECK: rate-limit-park fold deleted */',
    guards: ['src/controller/executor-harness-journal.test.ts'],
    why:
      'a rate-limited invocation that was already billed before the provider ' +
      'refused is written off. Parks consume no execution attempt, so an ' +
      'unbounded amount of real spend can accumulate invisibly.',
  },
  {
    id: 'maker-throw-fold',
    file: 'src/controller/executor.ts',
    find: 'foldHarnessUsage(thrownUsage, harnessAdapter.name);',
    replace: '/* MUTATION-CHECK: maker-throw fold deleted */',
    guards: ['src/controller/executor-harness-journal.test.ts', 'src/controller/executor-harness-gate-hold.test.ts'],
    why:
      'a maker invocation that threw AFTER being billed (a timeout, most ' +
      'often) costs real money and counts as zero. This is the mutant that ' +
      'survived an early version of the #26 suite.',
  },
  {
    id: 'maker-success-fold',
    file: 'src/controller/executor.ts',
    find: 'foldHarnessUsage(reported, harnessAdapter.name);',
    replace: '/* MUTATION-CHECK: maker-success fold deleted */',
    guards: [
      'src/controller/executor-harness-journal.test.ts',
      'src/controller/executor-harness.test.ts',
      'src/controller/executor-harness-liveness.test.ts',
      // Issue #30: the same fold under an overlap batch, where it must also
      // credit the right card (the wave budget scraps only the costly subtree).
      'src/controller/executor-harness-overlap.test.ts',
    ],
    why:
      'the ordinary successful harness maker call — the single largest line ' +
      'item in any agentic run — does not count against the budget at all.',
  },
  {
    id: 'subflow-fold',
    file: 'src/controller/executor.ts',
    find: 'for (const part of subflowFoldParts(result, flow.budgets?.token_weights)) foldHarnessUsage(part.usage, part.adapter, true);',
    replace: '/* MUTATION-CHECK: subflow fold deleted */',
    guards: ['src/controller/executor-subflow.test.ts'],
    why:
      "a child subflow's entire rolled-up spend is invisible to the parent " +
      'run, so a parent budget bounds only the work it does directly (FR-18).',
  },
  {
    id: 'transform-cost-fold',
    file: 'src/controller/executor.ts',
    find: 'foldCost(result.costUsd);',
    replace: '/* MUTATION-CHECK: transform cost fold deleted */',
    guards: ['src/controller/executor-cost-cap.test.ts'],
    why: 'budgets.run.max_cost_usd never counts a transform station or a transform critic.',
  },
  {
    // Every harness fold above goes through this line, so it is the one place
    // a harness call's dollars can be lost while its tokens still count.
    id: 'harness-cost-fold',
    file: 'src/controller/executor.ts',
    find: 'if (!subflow) foldCost(usage.cost);',
    replace: '/* MUTATION-CHECK: harness cost fold deleted */',
    guards: ['src/controller/executor-cost-cap.test.ts', 'src/controller/executor-harness-overlap.test.ts'],
    why: 'budgets.run.max_cost_usd never counts a harness maker, critic, billed failure or billed park.',
  },
  {
    id: 'subflow-cost-fold',
    file: 'src/controller/executor.ts',
    find: 'budget.foldCost(Math.max(0, (result.costUsd ?? 0) - (result.deductedCostUsd ?? 0)), result.callsWithoutCost ?? 0);',
    replace: '/* MUTATION-CHECK: subflow cost fold deleted */',
    guards: ['src/controller/executor-cost-cap.test.ts'],
    why: "a child subflow's cost never reaches its parent's max_cost_usd.",
  },
  {
    // The same line as subflow-cost-fold: that mutant drops the child's cost,
    // this one counts the part a resume already deducted a second time.
    id: 'subflow-cost-deduction',
    file: 'src/controller/executor.ts',
    find: '(result.costUsd ?? 0) - (result.deductedCostUsd ?? 0)',
    replace: '(result.costUsd ?? 0) /* MUTATION-CHECK: deduction deleted */',
    guards: ['src/controller/executor-cost-cap.test.ts'],
    why: 'a resumed parent counts what its interrupted child spent before the resume twice.',
  },
  {
    // Not a fold site: the line that decides the figure every Claude harness
    // fold receives. Without it the count falls back to the last result's
    // `usage`, which breaks no type and no journal row (issue #108).
    id: 'claude-model-usage-sum',
    file: 'src/worker/harness-events-claude.ts',
    find: 'if (usable) return sum;',
    replace: '/* MUTATION-CHECK: modelUsage sum deleted */',
    guards: [
      'src/controller/executor-harness-claude-usage.test.ts',
      'src/worker/harness-adapter-claude.test.ts',
      'src/worker/harness-events-claude.test.ts',
    ],
    why:
      'a Claude harness call that ran a background subagent, or billed the ' +
      'side-task model, reaches the run and wave budgets at the last result ' +
      "message's `usage`, which can be a quarter of the session's tokens.",
  },
  {
    // Not a fold site: the line that turns a resumed keyed session's result
    // (the CLI's running totals, every earlier invocation included) into what
    // this call added, before the usage event and buildKnownUsage read it
    // (issue #180). Without it nothing breaks a type or a journal row.
    id: 'agent-sdk-resumed-session-difference',
    file: 'src/worker/harness-adapter-agent-sdk.ts',
    find: 'm = billing.baseline !== undefined ? billSinceBaseline(m, billing.baseline) : billing.own.bill(m);',
    replace: '/* MUTATION-CHECK: resumed-session difference deleted */',
    guards: [
      'src/controller/executor-harness-session.test.ts',
      'src/worker/harness-adapter-agent-sdk-session-billing.test.ts',
    ],
    why:
      'every resumed call of a keyed agent-sdk session is billed the whole ' +
      "session again, so the run and wave budgets over-count by the session's " +
      'age and trip on spend that was already counted.',
  },
  {
    // Not a fold site: the term trackingAdapter adds to tokensSpent for a
    // transform call's cache reads. With a cache split, `inputTokens` is
    // uncached input, so dropping the term breaks no type and no journal row
    // (the span still records the column) and only the budget comes out low
    // (issues #156 and #125).
    id: 'transform-cache-read-sum',
    file: 'src/control/token-weights.ts',
    find: 'return response.inputTokens + response.outputTokens + weights.cacheRead * cacheRead;',
    replace: 'return response.inputTokens + response.outputTokens; /* MUTATION-CHECK: cache term deleted */',
    guards: ['src/controller/executor-transform-cache.test.ts', 'src/control/token-weights.test.ts'],
    why:
      'a transform call against a provider that reports cache reads reaches ' +
      'the run and wave budgets without them, which on a cached prompt is ' +
      'most of its input.',
  },
  {
    // Not a fold site: the weight every harness and subflow fold applies to
    // cache reads (issue #125). Counting them at 1 breaks no type and no
    // journal row; the andon trips about ten times early on a cache-heavy run.
    id: 'harness-cache-read-weight',
    file: 'src/control/token-weights.ts',
    find: 'const cacheRead = weights.cacheRead * cacheReadInputTokens;',
    replace: 'const cacheRead = cacheReadInputTokens; /* MUTATION-CHECK: cache_read weight deleted */',
    guards: ['src/controller/executor-cache-budget.test.ts', 'src/control/token-weights.test.ts'],
    why:
      'harness cache reads count at full weight whatever budgets.token_weights ' +
      'says, so a multi-turn agent run halts on the tokens andon long before ' +
      'its spend reaches the limit (issue #125).',
  },
  {
    // Not a fold site: the part of a harness total its breakdown does not
    // account for, which both foldHarnessUsage and harnessJournalUsage add.
    // Without it a partial breakdown lowers the count below what the adapter
    // reported, in memory and in every journal-derived budget (issue #125).
    id: 'usage-unaccounted-remainder',
    file: 'src/control/token-weights.ts',
    find: 'return Math.max(0, tokens - classes);',
    replace: 'return 0; /* MUTATION-CHECK: remainder deleted */',
    guards: ['src/controller/executor-cache-budget.test.ts', 'src/control/token-weights.test.ts'],
    why:
      'a harness call whose breakdown covers only part of its reported total ' +
      'counts only that part, in the run and wave budgets and in the remaining ' +
      'budget of a later pass or resume, so missing data makes the budget ' +
      'count less than the call spent.',
  },
  {
    // Not a fold site: the line that journals a harness call's unaccounted
    // remainder in `input_tokens`. Without it the in-memory budget is right
    // but the journal holds less, so a later pass's or a resume's remaining
    // budget, read from the journal, comes out high (issue #125).
    id: 'journal-unaccounted-remainder',
    file: 'src/controller/executor.ts',
    find: 'inputTokens: breakdown.inputTokens + unaccountedTokens(reported.tokens, breakdown),',
    replace: 'inputTokens: breakdown.inputTokens, /* MUTATION-CHECK: journaled remainder deleted */',
    guards: ['src/controller/executor-cache-budget.test.ts'],
    why:
      'a harness call whose breakdown under-covers its total is journaled ' +
      'without the remainder, so --append-pass and resume of a run with ' +
      'passes grant budget the run already spent.',
  },
  {
    // Not a fold site: the lookup that gives each call the weights of the
    // adapter that billed it (issue #125). Without it every call gets one set
    // of weights, which breaks no type and no journal row; a mixed flow's
    // Claude and codex calls are then counted alike.
    id: 'per-adapter-weight-lookup',
    file: 'src/control/token-weights.ts',
    find: 'const defaults = adapterCacheWeights(adapterName);',
    replace: 'const defaults = adapterCacheWeights(null); /* MUTATION-CHECK: per-adapter lookup deleted */',
    guards: [
      'src/controller/executor-cache-budget.test.ts',
      'src/controller/executor-subflow.test.ts',
      'src/control/token-weights.test.ts',
      'src/run/run-passes.test.ts',
    ],
    why:
      "every call is weighted as if from one adapter, so a Claude harness call's " +
      'cache reads count at full weight and the andon trips about ten times early.',
  },
  {
    // Not a fold site: a flow's budgets.token_weights overriding the adapter
    // default (issue #125). Without it the flow's setting is read, validated
    // and then ignored.
    id: 'flow-weight-override',
    file: 'src/control/token-weights.ts',
    find: 'cacheRead: override?.cache_read ?? defaults.cacheRead,',
    replace: 'cacheRead: defaults.cacheRead, /* MUTATION-CHECK: flow override deleted */',
    guards: [
      'src/controller/executor-cache-budget.test.ts',
      'src/controller/executor-subflow.test.ts',
      'src/control/token-weights.test.ts',
      'src/run/run-passes.test.ts',
    ],
    why:
      "a flow that sets cache_read (for example 1, to restore the raw count) " +
      'gets the adapter default instead, so its budget is looser than it declared.',
  },
  {
    // Not a fold site: the gate critic's fold names the critic's adapter, not
    // the maker's (issue #125). Folding with the maker's adapter breaks no
    // type and no journal row.
    // The same line as gate-critic-fold, on purpose: there is one critic fold
    // site. That mutant deletes the fold; this one keeps it and weights it for
    // the maker's adapter. Each find string must occur exactly once (checked
    // below), so both always land on that one site.
    id: 'critic-own-adapter',
    file: 'src/controller/executor.ts',
    find: 'foldHarnessUsage(usage, adapterName);',
    replace: "foldHarnessUsage(usage, 'claude-headless'); /* MUTATION-CHECK: critic weighted as the maker */",
    guards: ['src/controller/executor-cache-budget.test.ts'],
    why:
      "a critic on a different adapter than its maker is weighted with the " +
      "maker's cache discount, so a codex critic behind a Claude maker counts at 0.1.",
  },
];

// ---------------------------------------------------------------------------

interface Args {
  list: boolean;
  full: boolean;
  json: boolean;
  only: Set<string>;
}

function parseArgs(argv: string[]): Args {
  const args: Args = { list: false, full: false, json: false, only: new Set() };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--list') args.list = true;
    else if (a === '--full') args.full = true;
    else if (a === '--json') args.json = true;
    else if (a === '--only') {
      const v = argv[++i];
      if (v === undefined) fatal('--only requires a mutant id');
      args.only.add(v);
    } else fatal(`unknown flag '${a}' (see the header for usage)`);
  }
  const ids = new Set(MUTANTS.map((m) => m.id));
  for (const id of args.only) {
    if (!ids.has(id)) fatal(`--only '${id}' is not a mutant id. Known: ${[...ids].join(', ')}`);
  }
  return args;
}

function fatal(msg: string): never {
  console.error(`mutation-check: ${msg}`);
  process.exit(1);
}

/** Run a test command in `cwd`, returning only whether it failed. Output is captured. */
async function runTests(cwd: string, paths: string[]): Promise<{ failed: boolean; output: string }> {
  const proc = Bun.spawn([process.execPath, 'test', ...paths], {
    cwd,
    stdin: 'ignore',
    stdout: 'pipe',
    stderr: 'pipe',
    env: { ...process.env, FORCE_COLOR: '0' },
  });
  const [stdout, stderr] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { failed: proc.exitCode !== 0, output: `${stdout}${stderr}` };
}

/** A tree to mutate: its own copy of src/, and symlinks to everything else at the top level of `root`. */
function makeTree(root: string, dir: string): string {
  mkdirSync(dir);
  for (const entry of readdirSync(root)) {
    if (entry === 'src') cpSync(join(root, entry), join(dir, entry), { recursive: true });
    else if (entry !== '.git') symlinkSync(join(root, entry), join(dir, entry));
  }
  return dir;
}

function jobCount(): number {
  const raw = process.env.CONDUIT_TEST_JOBS;
  if (raw === undefined || raw === '') return Math.min(8, Math.max(4, availableParallelism()));
  const jobs = Number(raw);
  if (!Number.isInteger(jobs) || jobs < 1) fatal(`CONDUIT_TEST_JOBS must be a positive integer, got '${raw}'`);
  return jobs;
}

/** Test names bun reported as failing, for a readable kill report. */
function failingTestNames(output: string): string[] {
  const names: string[] = [];
  for (const line of output.split('\n')) {
    const m = /^\(fail\)\s+(.*?)(?:\s+\[[\d.]+m?s\])?$/.exec(line.trim());
    if (m?.[1] !== undefined) names.push(m[1]);
  }
  return names;
}

interface Result {
  id: string;
  killed: boolean;
  guards: string[];
  killedBy: string[];
  /**
   * The mutated run exited non-zero but reported no `(fail)` line — the
   * mutation BROKE the run (a parse error, a crash) instead of failing an
   * assertion. Counting that as a kill would be a false negative: it would
   * report the fold site protected on the strength of a run that never got
   * far enough to check it.
   */
  broke: boolean;
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const selected = args.only.size > 0 ? MUTANTS.filter((m) => args.only.has(m.id)) : MUTANTS;

  if (args.list) {
    for (const m of selected) {
      console.log(`${m.id}\n  site:   ${m.file} -> ${m.find}\n  guards: ${m.guards.join(', ')}\n  risk:   ${m.why}\n`);
    }
    return;
  }

  // Every manifest entry is checked before anything runs.
  const originals = new Map<string, string>();
  for (const m of selected) {
    if (!resolve(m.file).startsWith(resolve('src') + sep)) {
      fatal(`manifest entry '${m.id}' names ${m.file}, which is not under src/. Only src/ is copied, so mutating it would edit the checkout.`);
    }
    const original = originals.get(m.file) ?? readFileSync(m.file, 'utf-8');
    originals.set(m.file, original);
    const occurrences = original.split(m.find).length - 1;
    if (occurrences !== 1) {
      fatal(
        `manifest entry '${m.id}' is STALE: its find string occurs ${occurrences} times in ${m.file} ` +
          `(expected exactly 1). The fold site moved or was renamed — update MUTANTS in this file. ` +
          `Skipping it would reproduce the bug this script exists to catch.`,
      );
    }
    for (const g of m.guards) {
      if (!existsSync(g)) {
        fatal(`mutant '${m.id}' names a guard that does not exist: ${g}. A missing path makes 'bun test' fail for the wrong reason, which would report this fold site protected when nothing checks it.`);
      }
    }
  }

  // A mutant that "fails the guards" proves nothing if the guards fail clean,
  // so the unmutated sources run first in the queue, over the union of every
  // guard. Mutants start beside that run to save its time; once it fails, no
  // further mutant starts and none is reported.
  const allGuards = [...new Set(selected.flatMap((m) => m.guards))];
  const queue: Array<Mutant | 'baseline'> = ['baseline', ...selected];
  const runs = new Map<Mutant | 'baseline', { failed: boolean; output: string }>();
  const treesDir = realpathSync(mkdtempSync(join(tmpdir(), 'conduit-mutation-')));
  try {
    // Every lane settles before the trees are removed below, so a lane that
    // throws cannot take the tree away from one that is still running.
    const lanes = await Promise.allSettled(
      Array.from({ length: Math.min(jobCount(), queue.length) }, async (_, lane) => {
        const tree = makeTree(resolve('.'), join(treesDir, String(lane)));
        for (let next = queue.shift(); next !== undefined; next = queue.shift()) {
          if (next === 'baseline') {
            const run = await runTests(tree, args.full ? ['src/'] : allGuards);
            runs.set(next, run);
            if (run.failed) queue.length = 0;
            continue;
          }
          const target = join(tree, next.file);
          const original = originals.get(next.file)!;
          writeFileSync(target, original.replace(next.find, () => next.replace));
          runs.set(next, await runTests(tree, args.full ? ['src/'] : next.guards));
          writeFileSync(target, original);
        }
      }),
    );
    const failed = lanes.find((lane) => lane.status === 'rejected');
    if (failed !== undefined) throw failed.reason;
  } finally {
    rmSync(treesDir, { recursive: true, force: true });
  }

  const baseline = runs.get('baseline')!;
  if (baseline.failed) {
    console.error(baseline.output.split('\n').slice(-25).join('\n'));
    fatal('the guard tests FAIL on unmutated sources. Fix them first; until they pass, "fails when mutated" means nothing.');
  }

  const results: Result[] = [];
  for (const m of selected) {
    const run = runs.get(m)!;
    const killedBy = run.failed ? failingTestNames(run.output) : [];
    const broke = run.failed && killedBy.length === 0;
    results.push({ id: m.id, killed: run.failed && !broke, guards: m.guards, killedBy, broke });

    if (!args.json) {
      if (broke) {
        console.log(`  BROKE     ${m.id}  (non-zero exit, but no test reported a failure)`);
        console.log(`    The mutation stopped the run rather than failing an assertion, so this`);
        console.log(`    proves nothing about the fold site. Make the replacement a valid statement.`);
        console.log(run.output.split('\n').slice(-15).join('\n'));
      } else if (run.failed) {
        const shown = killedBy.slice(0, 2).map((n) => `\n    ${n}`).join('');
        console.log(`  KILLED    ${m.id}  (${killedBy.length} failing)${shown}`);
      } else {
        console.log(`  SURVIVED  ${m.id}`);
        console.log(`    deleted: ${m.file} -> ${m.find}`);
        console.log(`    guards:  ${m.guards.join(', ')} — all still pass with the fold gone`);
        console.log(`    risk:    ${m.why}`);
      }
    }
  }

  const broke = results.filter((r) => r.broke);
  const survived = results.filter((r) => !r.killed && !r.broke);
  if (args.json) {
    console.log(JSON.stringify({ mutants: results, survived: survived.length, broke: broke.length }, null, 2));
  } else {
    if (survived.length > 0) {
      console.log(`\n${survived.length}/${results.length} fold site(s) UNPROTECTED: ${survived.map((r) => r.id).join(', ')}`);
      console.log('Add an assertion that reads the run/wave ACCUMULATOR (tokensSpent), not a journal row —');
      console.log('the journal row is written by a different line and survives the fold being deleted.');
    }
    if (broke.length > 0) {
      console.log(`\n${broke.length}/${results.length} mutant(s) BROKE the run instead of failing a test: ${broke.map((r) => r.id).join(', ')}`);
      console.log('Fix the manifest entry — an inconclusive mutant is not a passing one.');
    }
    if (survived.length === 0 && broke.length === 0) {
      console.log(`\nAll ${results.length} fold sites are protected: deleting any one fails a named test.`);
    }
  }
  process.exit(survived.length > 0 || broke.length > 0 ? 1 : 0);
}

await main();
