// strategy-lab/tests/python-bridges.test.mjs — QuantStats 교차검증 브리지 + Optuna 탐색 브리지
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { writeFileSync, readFileSync, rmSync, existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { FIXTURES, TEST_ROOT } from './helpers.mjs';

const PY = process.env.STRATEGY_LAB_PYTHON || 'python3';

function hasModule(mod) {
  const r = spawnSync(PY, ['-c', `import ${mod}`], { encoding: 'utf8' });
  return r.status === 0;
}

test('QuantStats 브리지: 샤프·소르티노·MDD·PF·승률 교차검증 JSON', (t) => {
  if (!hasModule('quantstats')) { t.skip(`quantstats not installed for ${PY}`); return; }
  const tmp = path.join(os.tmpdir(), `qs-in-${Date.now()}.json`);
  const out = tmp.replace('qs-in', 'qs-out');
  // 30거래 자산곡선(교대 +6/-3%)
  const dates = ['2025-01-01'], equity = [1.0], rets = [];
  let eq = 1;
  for (let i = 0; i < 40; i++) {
    const r = i % 3 === 0 ? -3 : 4.5;
    rets.push(r);
    eq *= 1 + 0.2 * (r / 100);
    dates.push(`2025-${String(Math.floor(i / 28) + 2).padStart(2, '0')}-${String((i % 28) + 1).padStart(2, '0')}`);
    equity.push(+eq.toFixed(5));
  }
  writeFileSync(tmp, JSON.stringify({ dates, equity, tradesRetPct: rets, tradesPerYear: 24, lab: { sharpe: 1.0, sortino: 1.5, mddPct: -5, profitFactor: 1.2, winRatePct: 65 } }));
  const r = spawnSync(PY, [path.join(TEST_ROOT, 'src/quantstats_bridge.py'), '--in', tmp, '--out', out], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  const res = JSON.parse(readFileSync(out, 'utf8'));
  assert.equal(res.ok, true);
  assert.equal(res.quantstats.nReturns, 40);
  assert.ok(Number.isFinite(res.quantstats.sharpe));
  assert.ok(Number.isFinite(res.quantstats.sortino));
  assert.ok(res.quantstats.maxDrawdownPct <= 0);
  assert.ok(res.quantstats.profitFactor > 1);
  assert.ok(res.quantstats.winRatePct > 50);
  assert.equal(res.quantstats.quantstatsVersion.length > 0, true);
  assert.ok(typeof res.diffs.sharpe === 'number');
  rmSync(tmp, { force: true }); rmSync(out, { force: true });
});

test('Optuna 탐색 브리지: 소형 픽스처에서 TPE 탐색이 실제로 동작(IS 전용)', (t) => {
  if (!hasModule('optuna')) { t.skip(`optuna not installed for ${PY}`); return; }
  const out = path.join(os.tmpdir(), `optuna-out-${Date.now()}.json`);
  const r = spawnSync(PY, [
    path.join(TEST_ROOT, 'src/optuna_search.py'),
    '--strategy', 'st_my1hrae9gk555', '--trials', '5', '--seed', '7',
    '--snapshot', path.join(FIXTURES, 'mini-snapshot.json'),
    '--prices', path.join(FIXTURES, 'mini-prices.json'),
    '--start', '2025-06-02', '--end', '2026-03-31', '--out', out,
  ], { encoding: 'utf8', timeout: 180000, env: { ...process.env, NODE_BIN: process.execPath } });
  assert.equal(r.status, 0, r.stderr);
  assert.ok(existsSync(out));
  const res = JSON.parse(readFileSync(out, 'utf8'));
  assert.equal(res.ok, true);
  assert.equal(res.trials, 5);
  assert.ok(Number.isFinite(res.bestValue));
  assert.ok(res.bestParams.maRule);
  assert.ok(res.bestMetrics && Number.isFinite(res.bestMetrics.trades));
  rmSync(out, { force: true });
});
