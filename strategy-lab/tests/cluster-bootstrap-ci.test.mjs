// strategy-lab/tests/cluster-bootstrap-ci.test.mjs — 신호일 군집 부트스트랩 CI (2026-12-31)
//  · computeMetrics 가 clusterBootCiLow / clusterBootCiHigh / signalDays 를 추가(기존 필드 무파괴)
//  · 같은 날 신호 군집이 있으면 군집 CI가 iid CI보다 넓다(첨부 backtest.py 이식)
//  · 거래의 signalDate = 신호 봉 날짜(simulateSymbol)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildIndicatorSeries } from '../src/indicators.mjs';
import { simulateSymbol, computeMetrics, signalDateClusterBootstrap } from '../src/backtest.mjs';
import { mulberry32 } from '../src/montecarlo.mjs';
import { syntheticBars } from './helpers.mjs';

function iidCi(rets, runs = 1000, seed = 20261231) {
  const rand = mulberry32(seed);
  const n = rets.length;
  const means = [];
  for (let r = 0; r < runs; r++) {
    let s = 0;
    for (let k = 0; k < n; k++) s += rets[Math.floor(rand() * n)];
    means.push(s / n);
  }
  means.sort((a, b) => a - b);
  const q = (p) => { const pos = (means.length - 1) * p; const lo = Math.floor(pos), hi = Math.ceil(pos); return means[lo] + (means[hi] - means[lo]) * (pos - lo); };
  return [q(0.025), q(0.975)];
}

function mkTrade(signalDate, retPct, i) {
  return { symbol: 'A.KS', signalDate, entryDate: signalDate, exitDate: signalDate, exitIdx: i, signalIdx: i, entryIdx: i + 1, retPct, retR: 0, holdDays: 1, exitReason: 'X' };
}

test('computeMetrics: clusterBootCiLow/High·signalDays 추가 — 기존 필드 무파괴·결정론적', () => {
  const trades = [];
  let idx = 0;
  for (let d = 1; d <= 12; d++) {
    const date = `2025-01-${String(d).padStart(2, '0')}`;
    trades.push(mkTrade(date, d % 3 === 0 ? 4.5 : -1.5, idx++));
    if (d % 4 === 0) trades.push(mkTrade(date, -2.0, idx++)); // 같은 날 2건
  }
  const m = computeMetrics(trades);
  assert.equal(m.signalDays, 12);
  assert.equal(typeof m.clusterBootCiLow, 'number');
  assert.equal(typeof m.clusterBootCiHigh, 'number');
  assert.ok(m.clusterBootCiLow <= m.expectancyPct && m.expectancyPct <= m.clusterBootCiHigh);
  // 기존 필드 그대로
  assert.equal(m.trades, trades.length);
  assert.equal(typeof m.profitFactor, 'number');
  assert.equal(typeof m.mddPct, 'number');
  // 같은 시드 → 같은 값
  const m2 = computeMetrics(trades);
  assert.deepEqual([m.clusterBootCiLow, m.clusterBootCiHigh], [m2.clusterBootCiLow, m2.clusterBootCiHigh]);
  assert.equal(m2.clusterBootPLe0, m.clusterBootPLe0);
});

test('신호일이 10일 이하면 CI는 null이고 signalDays만 기록(빈 거래는 signalDays 0)', () => {
  const few = Array.from({ length: 10 }, (_, i) => mkTrade(`2025-02-${String(i + 1).padStart(2, '0')}`, i % 2 ? 2 : -1, i));
  const m = computeMetrics(few);
  assert.equal(m.signalDays, 10);
  assert.equal(m.clusterBootCiLow, null);
  assert.equal(m.clusterBootCiHigh, null);
  const empty = computeMetrics([]);
  assert.equal(empty.signalDays, 0);
  assert.equal(empty.clusterBootCiLow, null);
  assert.equal(empty.clusterBootCiHigh, null);
});

test('같은 날 군집(5건 동시 신호)이 있으면 군집 CI가 iid CI보다 넓다', () => {
  // 11개 신호일: 두 날은 5건씩 같은 방향(+10 / −10)으로 완전 상관, 나머지 9일은 0.01 1건씩
  const trades = [];
  let idx = 0;
  for (let k = 0; k < 5; k++) trades.push(mkTrade('2025-03-03', 10, idx++));
  for (let k = 0; k < 5; k++) trades.push(mkTrade('2025-03-04', -10, idx++));
  for (let d = 5; d <= 13; d++) trades.push(mkTrade(`2025-03-${String(d).padStart(2, '0')}`, 0.01, idx++));
  const rets = trades.map((t) => t.retPct);
  const [iidLo, iidHi] = iidCi(rets);
  const boot = signalDateClusterBootstrap(trades);
  assert.equal(boot.signalDays, 11);
  const clusterWidth = boot.clusterBootCiHigh - boot.clusterBootCiLow;
  const iidWidth = iidHi - iidLo;
  assert.ok(clusterWidth > iidWidth, `cluster width ${clusterWidth} should exceed iid width ${iidWidth}`);
  assert.equal(boot.clusterBootValid, true);
});

test('signalDate가 없으면 entryDate로 폴백하고, trades에 signalDate가 신호 봉 날짜로 기록된다', () => {
  const fallback = Array.from({ length: 12 }, (_, i) => {
    const t = mkTrade('', i % 2 ? 3 : -1, i);
    delete t.signalDate;
    t.entryDate = `2025-04-${String(i + 1).padStart(2, '0')}`;
    return t;
  });
  assert.equal(signalDateClusterBootstrap(fallback).signalDays, 12);

  const bars = syntheticBars({ days: 320, seed: 21, drift: 0.0012, vol: 0.014 });
  const ind = buildIndicatorSeries(bars);
  const p = { maRule: 'MA5_ABOVE_MA20', rsiMin: 30, rsiMax: 75, volumeRatio: 0.8, buyBandPct: 2, stopLossPct: 5, sellTargetPct: 8.5, takeProfitPct: 16, filters: { maxHoldDays: 20 } };
  const trades = simulateSymbol(ind, p, { symbol: 'TEST.KS', market: 'KR', startIdx: 30, endIdx: 310 });
  assert.ok(trades.length > 0);
  for (const t of trades) assert.equal(t.signalDate, ind.dates[t.signalIdx]);
});
