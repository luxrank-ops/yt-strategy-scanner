// strategy-lab/tests/evolve.e2e.test.mjs — 자가 진화 파이프라인 오프라인 E2E(소형 픽스처)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, rmSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { runPipeline, parseArgs } from '../src/evolve.mjs';
import { FIXTURES, TEST_ROOT } from './helpers.mjs';

test('runPipeline: 3건 픽스처로 전 단계(감사→홀드아웃→WF→MC→국면→게이트→등급→페이퍼) 완주', async () => {
  const outDir = path.join(TEST_ROOT, 'out', '_e2e_test');
  rmSync(outDir, { recursive: true, force: true });
  const res = await runPipeline({
    snapshotPath: path.join(FIXTURES, 'mini-snapshot.json'),
    pricesPath: path.join(FIXTURES, 'mini-prices.json'),
    outDir, runId: 'e2e-test',
    args: { 'mc-runs': '200', 'wf-blocks': '3', quiet: true },
  });
  assert.equal(res.rows.length, 3);
  for (const f of ['grade-ledger.json', 'report.md', 'regime-policy.json', 'paper-ledgers.sample.json', 'run-meta.json']) {
    assert.ok(existsSync(path.join(outDir, f)), `${f} exists`);
  }
  const gl = JSON.parse(readFileSync(path.join(outDir, 'grade-ledger.json'), 'utf8'));
  assert.equal(gl.strategies.length, 3);
  assert.equal(gl.meta.safety.liveOrders, 0);
  assert.equal(gl.meta.safety.draftPrOnly, true);
  assert.equal(gl.summary.total, 3);
  assert.ok(gl.summary.audit.codeCounts.COLLAPSED_LOWER_BOUND >= 1);
  for (const r of gl.strategies) {
    assert.ok(r.score >= 0 && r.score <= 100);
    assert.ok(['A', 'B', 'C', 'QUARANTINE'].includes(r.grade));
    assert.ok(r.walkForward.folds.length === 3);
    assert.ok(r.monteCarlo.runs === 200);
    assert.ok(typeof r.fdrQ === 'number');
    assert.ok(['A', 'B', 'C', 'QUARANTINE'].includes(r.grade));
    assert.ok(['ADOPT', 'HOLD', 'QUARANTINE'].includes(r.status));
    assert.ok(r.walkForward.folds.every((f) => f.testEndDate <= gl.meta.split.isEndDate), 'WF는 IS 구간 내부에서만');
    assert.ok(r.holdout.afterRegimePolicy && typeof r.holdout.afterRegimePolicy.trades === 'number');
    assert.ok(['ADOPT', 'HOLD', 'KEEP_BASELINE', 'REJECT'].includes(r.verdict));
    assert.equal(r.gateChecks.some((c) => c.code === 'LOOKAHEAD_VIOLATION' && c.pass), true);
    assert.ok(r.params.upgraded && r.params.baseline);
    assert.ok(Array.isArray(r.paper.reconcile.corrections));
  }
  const report = readFileSync(path.join(outDir, 'report.md'), 'utf8');
  assert.ok(report.includes('Before vs After'));
  assert.ok(report.includes('안전선'));
  const regime = JSON.parse(readFileSync(path.join(outDir, 'regime-policy.json'), 'utf8'));
  assert.equal(Object.keys(regime.policies).length, 3);
  assert.ok(regime.meta.marketGate.BEAR === 0);
  const paper = JSON.parse(readFileSync(path.join(outDir, 'paper-ledgers.sample.json'), 'utf8'));
  assert.equal(paper.meta.schemaVersion, '1.0.0');
  // Arena 단계는 ARENA_API_KEY 없이 실행되지 않음
  assert.equal(res.runMeta.arena, null);
  rmSync(outDir, { recursive: true, force: true });
});

test('parseArgs: 플래그·값·불리언 인자', () => {
  const a = parseArgs(['--arena', '--arena-budget', '2.5', '--quiet', '--out', 'x']);
  assert.equal(a.arena, true);
  assert.equal(a['arena-budget'], '2.5');
  assert.equal(a.quiet, true);
  assert.equal(a.out, 'x');
});
