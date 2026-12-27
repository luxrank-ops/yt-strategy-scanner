// strategy-lab/tests/paper-trading.test.mjs — ④ 페이퍼 트레이딩 원장·시뮬레이터·괴리 진단
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  PAPER_SCHEMA_VERSION, PAPER_ASSUMPTIONS, createPaperLedger, signalFromTrade, simulatePaperFills,
  appendPaperTrades, computePeriods, reconcilePaperVsBacktest, paramsHash,
} from '../src/paper-trading.mjs';

const btTrades = Array.from({ length: 30 }, (_, i) => ({
  strategyId: 'st1', symbol: i % 3 === 0 ? 'AAPL' : '005930.KS', entryDate: `2025-0${(i % 9) + 1}-10`, exitDate: `2025-0${(i % 9) + 1}-20`,
  entryPrice: 10000, exitPrice: i % 2 === 0 ? 10850 : 9600, stopPct: 4.5, tp1Pct: 7, tp2Pct: 13.5, grossRetPct: i % 2 === 0 ? 8.5 : -4, retPct: i % 2 === 0 ? 8.09 : -4.41, retR: i % 2 === 0 ? 1.8 : -0.98, exitReason: i % 2 === 0 ? 'TP2' : 'STOP', holdDays: 8,
}));

test('원장 스키마 초기화·직렬화 가능', () => {
  const l = createPaperLedger({ strategyId: 'st1', params: { stopLossPct: 4.5 } });
  assert.equal(l.schemaVersion, PAPER_SCHEMA_VERSION);
  assert.equal(l.strategyId, 'st1');
  assert.equal(l.paramsHash, paramsHash({ stopLossPct: 4.5 }));
  assert.equal(l.paramsHash.length, 16);
  assert.deepEqual(l.trades, []);
  assert.equal(l.assumptions.fillProbability, PAPER_ASSUMPTIONS.fillProbability);
  assert.equal(JSON.parse(JSON.stringify(l)).startingEquityKrw, PAPER_ASSUMPTIONS.startingEquityKrw);
});

test('가상 체결 시뮬레이터: 실주문 없이 fills/trades 생성, 슬리피지·수수료 반영', () => {
  const signals = btTrades.map((t) => signalFromTrade(t, 'st1'));
  const sim = simulatePaperFills({ signals, seed: 123 });
  assert.equal(sim.stats.signals, 30);
  assert.equal(sim.stats.filled, sim.trades.length);
  assert.ok(sim.stats.fillRatePct > 80 && sim.stats.fillRatePct <= 100, `fillRate=${sim.stats.fillRatePct}`);
  assert.equal(sim.fills.filter((f) => f.status === 'FILLED').length, sim.trades.length * 2);
  for (const t of sim.trades) {
    assert.equal(t.mode, 'PAPER');
    assert.equal(t.status, 'CLOSED');
    assert.ok(t.slippageEntryPct >= 0.10 && t.slippageEntryPct <= 0.25);
    assert.ok(t.entryFill > 10000, '매수 체결은 계획가 이상(불리)');
    assert.ok(t.exitFill < t.exitPlanned || t.exitFill > 0);
    assert.ok(t.qty >= 1);
  }
  // 결정론
  const sim2 = simulatePaperFills({ signals, seed: 123 });
  assert.deepEqual(sim.trades, sim2.trades);
});

test('체결률은 fillProbability 설정을 따른다', () => {
  const signals = btTrades.map((t) => signalFromTrade(t, 'st1'));
  const none = simulatePaperFills({ signals, seed: 5, assumptions: { fillProbability: 0 } });
  assert.equal(none.trades.length, 0);
  assert.equal(none.stats.fillRatePct, 0);
  const all = simulatePaperFills({ signals, seed: 5, assumptions: { fillProbability: 1 } });
  assert.equal(all.trades.length, 30);
  assert.equal(all.stats.fillRatePct, 100);
});

test('원장 누적 + 기간별 손익 집계', () => {
  const sim = simulatePaperFills({ signals: btTrades.map((t) => signalFromTrade(t, 'st1')), seed: 9 });
  let ledger = createPaperLedger({ strategyId: 'st1' });
  ledger = appendPaperTrades(ledger, { trades: sim.trades, fills: sim.fills });
  assert.equal(ledger.trades.length, sim.trades.length);
  assert.equal(ledger.fills.length, sim.fills.length);
  assert.ok(ledger.periods.length > 0);
  for (const p of ledger.periods) {
    assert.ok(typeof p.period === 'string' && p.period.length === 7);
    assert.ok(Number.isFinite(p.netPct));
  }
  assert.equal(computePeriods(ledger.trades).length, ledger.periods.length);
  // 불변 복사(원본 유지)
  const l2 = appendPaperTrades(ledger, { trades: [], fills: [] });
  assert.notEqual(l2, ledger);
});

test('괴리 진단: 슬리피지 과소 가정 시 SLIPPAGE_UNDERESTIMATED + 교정 제안', () => {
  const signals = btTrades.map((t) => signalFromTrade(t, 'st1'));
  const sim = simulatePaperFills({ signals, seed: 3, assumptions: { slippageJitterMaxPct: 0.5, fillProbability: 1 } });
  const r = reconcilePaperVsBacktest({ paperTrades: sim.trades, backtestTrades: btTrades, fillStats: sim.stats, assumptions: { slippagePctPerSide: 0.05 } });
  assert.ok(r.gaps.slippageGapPct > 0.05);
  assert.ok(r.diagnoses.includes('SLIPPAGE_UNDERESTIMATED'));
  const corr = r.corrections.find((c) => c.target === 'assumptions.slippagePctPerSide');
  assert.ok(corr && corr.to > 0.05);
});

test('괴리 진단: 기대 괴리·승률 괴리·체결률 저하 → 교정 제안(다운그레이드/격리 포함)', () => {
  const bt = btTrades;
  // 페이퍼는 전부 크게 손실 → 기대 괴리
  const paperBad = bt.slice(0, 10).map((t, i) => ({ ...t, retPct: -6, retR: -1.3, slippageEntryPct: 0.1, slippageExitPct: 0.1, exitDate: t.exitDate }));
  const r = reconcilePaperVsBacktest({ paperTrades: paperBad, backtestTrades: bt, fillStats: { fillRatePct: 88 }, periods: [{ period: '2025-01', netPct: -1 }, { period: '2025-02', netPct: -2 }, { period: '2025-03', netPct: -0.5 }] });
  assert.ok(r.diagnoses.includes('EXPECTANCY_DIVERGENCE'));
  assert.ok(r.diagnoses.includes('FILL_RATE_LOW'));
  assert.ok(r.corrections.some((c) => c.action === 'DOWNGRADE_OR_QUARANTINE'));
  assert.ok(r.corrections.some((c) => c.action === 'QUARANTINE'));
  assert.equal(r.consecutiveUnderperform.consecutive, 3);
});

test('괴리 정상(IN_LINE): 가정과 같은 슬리피지·비슷한 성과', () => {
  const signals = btTrades.map((t) => signalFromTrade(t, 'st1'));
  const sim = simulatePaperFills({ signals, seed: 11, assumptions: { slippageJitterMaxPct: 0.02, fillProbability: 1 } });
  const r = reconcilePaperVsBacktest({ paperTrades: sim.trades, backtestTrades: btTrades, fillStats: sim.stats });
  assert.equal(r.diagnoses.includes('IN_LINE'), true, JSON.stringify(r.diagnoses));
  assert.ok(Math.abs(r.gaps.expectancyGapR) < 0.1);
});
