// strategy-lab/tests/regime.test.mjs — ① 시장 국면 분류기 + 노출(현금 비중) 규칙
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { classifyRegimeSeries, makeRegimeLookup, regimeFitness, applyRegimePolicy, effectiveExposure, regimeSwitchComparison, MARKET_GATE, REGIMES } from '../src/regime.mjs';
import { computeMetrics } from '../src/backtest.mjs';
import { syntheticBars } from './helpers.mjs';

test('합성 3년: 상승장→하락장→고변동성 순환에서 국면이 바뀐다', () => {
  // 400봉 상승(0.15%/일) → 200봉 하락(-0.2%/일, 변동 3%) → 100봉 고변동
  const bars = syntheticBars({
    days: 700, seed: 42, vol: 0.008, drift: 0.0015,
    trendBreaks: [{ from: 420, to: 620, drift: -0.0022 }, { from: 620, to: 700, drift: -0.0005 }],
  });
  const reg = classifyRegimeSeries(bars);
  const counts = reg.summary.counts;
  assert.equal(reg.rows.length, 700);
  assert.deepEqual(Object.keys(counts), REGIMES);
  assert.ok(counts.BULL > 0, 'BULL 발생');
  assert.ok(counts.BEAR > 0, 'BEAR 발생');
  assert.ok(counts.HIGH_VOLATILITY + counts.SIDEWAYS > 0);
  assert.ok(reg.summary.labeledBars === 500);
  // 워밍업 200봉은 SIDEWAYS
  assert.equal(reg.rows[50].regime, 'SIDEWAYS');
  assert.ok(reg.summary.current && REGIMES.includes(reg.summary.current));
});

test('lookup: 기준일에 없는 날짜는 직전 벤치마크 거래일 국면', () => {
  const bars = syntheticBars({ days: 260, seed: 1, drift: 0.002 });
  const reg = classifyRegimeSeries(bars);
  const lookup = makeRegimeLookup(reg);
  const d = reg.rows[230].date;
  assert.equal(lookup(d), reg.rows[230].regime);
  assert.equal(lookup('2099-01-01'), reg.rows[reg.rows.length - 1].regime);
});

test('effectiveExposure = min(시장 게이트, 전략 적합성)', () => {
  assert.equal(MARKET_GATE.BEAR, 0);
  assert.equal(MARKET_GATE.HIGH_VOLATILITY, 0);
  assert.equal(MARKET_GATE.BULL, 100);
  assert.equal(effectiveExposure('BEAR', { status: 'SUITABLE', exposurePct: 100, trades: 20 }), 0, '하락장은 적합성과 무관하게 현금');
  assert.equal(effectiveExposure('BULL', { status: 'SUITABLE', exposurePct: 100, trades: 20 }), 100);
  assert.equal(effectiveExposure('SIDEWAYS', { status: 'NEUTRAL', exposurePct: 50, trades: 0 }), 50);
  assert.equal(effectiveExposure('BULL', { status: 'UNSUITABLE', exposurePct: 0, trades: 9 }), 0);
});

test('regimeFitness: 표본<5는 NEUTRAL 50%, 기대>0·PF≥1은 SUITABLE, 기대≤0은 UNSUITABLE', () => {
  const mk = (regime, rets) => rets.map((r, i) => ({ regime, retPct: r, retR: r / 5, exitDate: `2025-01-0${i + 1}` }));
  const trades = [...mk('BULL', [5, 6, -2, 4, 3, 7]), ...mk('BEAR', [-5, -4, -3, -2, -6, -1]), ...mk('SIDEWAYS', [2, -1]), ...mk('HIGH_VOLATILITY', [3, -2, 4, -2, 3, -1])];
  const f = regimeFitness(trades);
  assert.equal(f.BULL.status, 'SUITABLE');
  assert.equal(f.BULL.exposurePct, 100);
  assert.equal(f.BEAR.status, 'UNSUITABLE');
  assert.equal(f.BEAR.exposurePct, 0);
  assert.equal(f.SIDEWAYS.status, 'NEUTRAL');
  assert.equal(f.SIDEWAYS.exposurePct, 50);
  assert.ok(['SUITABLE', 'UNSUITABLE', 'NEUTRAL'].includes(f.HIGH_VOLATILITY.status));
});

test('applyRegimePolicy: BEAR 거래 제외, NEUTRAL 50% 축소, BULL 유지', () => {
  const trades = [
    { regime: 'BULL', retPct: 10, retR: 2, stopPct: 5, exitDate: '2025-01-01' },
    { regime: 'BEAR', retPct: -8, retR: -1.6, stopPct: 5, exitDate: '2025-01-02' },
    { regime: 'SIDEWAYS', retPct: 4, retR: 0.8, stopPct: 5, exitDate: '2025-01-03' },
  ];
  const fitness = { BULL: { status: 'SUITABLE', exposurePct: 100 }, BEAR: { status: 'SUITABLE', exposurePct: 100 }, SIDEWAYS: { status: 'NEUTRAL', exposurePct: 50 }, HIGH_VOLATILITY: { status: 'NEUTRAL', exposurePct: 50 } };
  const res = applyRegimePolicy(trades, fitness);
  assert.equal(res.excluded, 1);
  assert.equal(res.scaled, 1);
  assert.equal(res.kept, 2);
  const side = res.trades.find((t) => t.regime === 'SIDEWAYS');
  assert.equal(side.retPct, 2);
  assert.equal(side.retR, 0.4);
  assert.equal(res.trades.find((t) => t.regime === 'BULL').retPct, 10);
});

test('regimeSwitchComparison: 하락장 손실을 현금으로 회피해 기대수익·MDD 개선', () => {
  const is = [10, 8, -3, 12, 9, -2, 11, 7, 13, 6].map((r, i) => ({ regime: 'BULL', retPct: r, retR: r / 5, exitDate: `2025-03-${String(i + 1).padStart(2, '0')}`, exitIdx: i, holdDays: 2, symbol: 'A' }));
  const oos = [
    { regime: 'BULL', retPct: 6, retR: 1.2, exitDate: '2026-01-05', exitIdx: 1, holdDays: 2, symbol: 'A' },
    { regime: 'BEAR', retPct: -30, retR: -6, exitDate: '2026-01-10', exitIdx: 2, holdDays: 2, symbol: 'A' },
    { regime: 'BEAR', retPct: -25, retR: -5, exitDate: '2026-01-15', exitIdx: 3, holdDays: 2, symbol: 'A' },
    { regime: 'HIGH_VOLATILITY', retPct: -20, retR: -4, exitDate: '2026-01-20', exitIdx: 4, holdDays: 2, symbol: 'A' },
  ];
  const cmp = regimeSwitchComparison({ isTrades: is, oosTrades: oos, computeMetrics });
  assert.ok(cmp.after.expectancyR > cmp.before.expectancyR);
  assert.ok(cmp.after.mddPct >= cmp.before.mddPct);
  assert.equal(cmp.excludedTrades, 3);
  assert.equal(cmp.cashPctByRegime.BEAR, 100);
  assert.equal(cmp.cashPctByRegime.HIGH_VOLATILITY, 100);
});
