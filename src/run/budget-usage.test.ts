/**
 * Issue #125: the `conduit run status` budget-tokens line.
 */
import { describe, it, expect, beforeEach, afterEach } from 'bun:test';
import { join } from 'node:path';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { openConduitDB, type ConduitDB } from '../persistence/db';
import { formatBudgetTokens, formatCostLine } from './budget-usage';
import { buildRunUsage, formatRunUsage } from './run-json';
import { saveRunSettings } from './run-settings';

let dir: string;
let db: ConduitDB;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'conduit-budget-usage-'));
  db = openConduitDB({ stateDbPath: ':memory:', journalDbPath: ':memory:' });
});

afterEach(() => {
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

function registerRun(budgets: string): void {
  const flowPath = join(dir, 'flow.yaml');
  writeFileSync(flowPath, `flow: f\nflow_version: 1\n${budgets}\nstations: []\n`);
  db.insertRun({ run_id: 'r', flow: flowPath, input_fingerprint: 'x', status: 'done' });
}

function span(
  usage: { inputTokens: number; outputTokens: number; cacheReadInputTokens?: number; cacheCreationInputTokens?: number },
  adapter = 'claude-headless',
): void {
  db.appendJournalSpan({
    runId: 'r', cardId: 'c', station: 'walk', attempt: 0, name: 'walk.harness', adapter,
    usage: { model: 'm', costUsd: 0, ...usage },
  });
}

describe('formatBudgetTokens', () => {
  it('prints the budget figure, the run max_tokens and the raw figure, weighted per adapter', () => {
    registerRun('budgets:\n  run: { max_tokens: 6000000 }');
    // claude-headless: 670,000 + 0.1 * 6,350,000 = 1,305,000.
    span({ inputTokens: 670_000, outputTokens: 0, cacheReadInputTokens: 6_350_000, cacheCreationInputTokens: 0 });
    // codex-app-server: 100,000 + 0.5 * 1,000,000 = 600,000.
    span({ inputTokens: 100_000, outputTokens: 0, cacheReadInputTokens: 1_000_000, cacheCreationInputTokens: 0 }, 'codex-app-server');

    expect(formatBudgetTokens(db, 'r')).toBe(
      'budget tokens: 1905000 of run max_tokens 6000000 (raw 8120000; cache weights per adapter)',
    );
  });

  it("names the classes the flow's token_weights sets", () => {
    registerRun('budgets:\n  token_weights: { cache_read: 0.25, cache_creation: 1.25 }');
    span({ inputTokens: 100, outputTokens: 0, cacheReadInputTokens: 1000, cacheCreationInputTokens: 100 });
    expect(formatBudgetTokens(db, 'r')).toBe('budget tokens: 475 (raw 1200; flow sets cache read x0.25, cache creation x1.25)');

    writeFileSync(join(dir, 'flow.yaml'), 'flow: f\nflow_version: 1\nbudgets:\n  token_weights: { cache_read: 0.25 }\nstations: []\n');
    // Creation falls back to claude-headless's 2: 100 + 250 + 200 = 550.
    expect(formatBudgetTokens(db, 'r')).toBe('budget tokens: 550 (raw 1200; cache weights per adapter, flow sets cache read x0.25)');
  });

  it('prints nothing when the budget figure equals the raw figure', () => {
    registerRun('budgets:\n  run: { max_tokens: 100 }');
    span({ inputTokens: 40, outputTokens: 10 });

    expect(formatBudgetTokens(db, 'r')).toBeNull();
  });

  it('prints nothing for a run with no usage', () => {
    registerRun('');
    expect(formatBudgetTokens(db, 'r')).toBeNull();
  });

  it('prints nothing for an unknown run', () => {
    expect(formatBudgetTokens(db, 'missing')).toBeNull();
  });

  it('leaves out a run max_tokens that is not a finite non-negative number', () => {
    for (const bad of ['.nan', '.inf', '-5']) {
      registerRun(`budgets:\n  run: { max_tokens: ${bad} }`);
      span({ inputTokens: 10, outputTokens: 0, cacheReadInputTokens: 100 });
      expect(formatBudgetTokens(db, 'r')).toBe('budget tokens: 20 (raw 110; cache weights per adapter)');
      db.deleteRun('r');
    }
  });

  it('prints nothing when the flow file is not valid YAML', () => {
    registerRun('');
    span({ inputTokens: 10, outputTokens: 0, cacheReadInputTokens: 100 });
    expect(formatBudgetTokens(db, 'r')).not.toBeNull();
    writeFileSync(join(dir, 'flow.yaml'), 'budgets: [unclosed\n', 'utf8');
    expect(formatBudgetTokens(db, 'r')).toBeNull();
  });

  it('prints nothing when the flow file is gone', () => {
    registerRun('');
    span({ inputTokens: 10, outputTokens: 0, cacheReadInputTokens: 100 });
    expect(formatBudgetTokens(db, 'r')).not.toBeNull();
    rmSync(join(dir, 'flow.yaml'));
    expect(formatBudgetTokens(db, 'r')).toBeNull();
  });

  it('prints nothing when the flow sets an out-of-range weight', () => {
    // A complete flow whose only fault is the weight, so null can only come
    // from the token_weights validation. Read at 5, the line would print 510.
    registerRun('budgets:\n  token_weights: { cache_read: 5 }');
    span({ inputTokens: 10, outputTokens: 0, cacheReadInputTokens: 100 });
    expect(formatBudgetTokens(db, 'r')).toBeNull();
  });

  it("weights a subflow child's spans under their own adapters, not the parent's roll-up span", () => {
    registerRun('');
    // The child's claude-headless span: 100 + 0.1 * 1,000 = 200.
    db.appendJournalSpan({
      runId: 'child-1', cardId: 'c', station: 'walk', attempt: 0, name: 'walk.harness', adapter: 'claude-headless',
      usage: { model: 'm', costUsd: 0, inputTokens: 100, outputTokens: 0, cacheReadInputTokens: 1_000, cacheCreationInputTokens: 0 },
    });
    // The parent's roll-up of it. Weighed itself (unknown adapter, 1 per
    // class) it would add 1,100; read with the child it would add 200 twice.
    db.appendJournalSpan({
      runId: 'r', cardId: 'c', station: 'call', attempt: 0, name: 'call.subflow', adapter: 'subflow:./child/flow.yaml',
      attributes: { child_run_id: 'child-1', outcome: 'success' },
      usage: { model: '', costUsd: 0, inputTokens: 100, outputTokens: 0, cacheReadInputTokens: 1_000, cacheCreationInputTokens: 0 },
    });
    expect(formatBudgetTokens(db, 'r')).toBe('budget tokens: 200 (raw 1100; cache weights per adapter)');
  });
});

it("shows the cost against the run's own cap, which can be a saved setting (issue #236)", () => {
  registerRun('settings: { usd: { type: number, default: 7 } }\nbudgets: { run: { max_cost_usd: "${settings.usd}" } }');
  expect(formatCostLine(db, 'r')).toBeNull();
  span({ inputTokens: 100, outputTokens: 0 });
  saveRunSettings(db.getStateDb(), 'r', 1, [{ name: 'usd', value: 2.5, source: 'set' }]);
  expect(formatCostLine(db, 'r')).toBe('cost: $0.00 of run max_cost_usd $2.50');
  expect(buildRunUsage(db, 'r').budget).toEqual({ used: 100, max: null, raw: 100, max_cost_usd: 2.5 });
  expect(formatRunUsage(buildRunUsage(db, 'r'))[0]).toEndWith('100 budget tokens, run max_cost_usd 2.5');
  rmSync(join(dir, 'flow.yaml'));
  expect(formatCostLine(db, 'r')).toBe('cost: $0.00');
});

it("uses the run's saved setting values, not the flow's defaults (issue #220)", () => {
  registerRun('settings: { max: { type: integer, default: 7 }, read: { type: number, default: 1 } }\n' +
    'budgets: { run: { max_tokens: "${settings.max}" }, token_weights: { cache_read: "${settings.read}" } }');
  span({ inputTokens: 100, outputTokens: 0, cacheReadInputTokens: 1000, cacheCreationInputTokens: 0 });
  saveRunSettings(db.getStateDb(), 'r', 1, [
    { name: 'max', value: 5000, source: 'set' }, { name: 'read', value: 0.25, source: 'env' },
  ]);
  expect(formatBudgetTokens(db, 'r')).toBe('budget tokens: 350 of run max_tokens 5000 (raw 1100; cache weights per adapter, flow sets cache read x0.25)');
  expect(buildRunUsage(db, 'r').budget).toEqual({ used: 350, max: 5000, raw: 1100, max_cost_usd: null });
  // The newest pass decides.
  saveRunSettings(db.getStateDb(), 'r', 2, [{ name: 'max', value: 6000, source: 'set' }]);
  expect(buildRunUsage(db, 'r').budget).toEqual({ used: 1100, max: 6000, raw: 1100, max_cost_usd: null });
});
