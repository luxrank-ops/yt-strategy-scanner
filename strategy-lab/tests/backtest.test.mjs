// strategy-lab/tests/backtest.test.mjs — 지표 정렬·룩어헤드 차단·체결 규칙·비용·분할익절
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildIndicatorSeries } from '../src/indicators.mjs';
import { simulateSymbol, computeMetrics, signalAt, preparePriceData } from '../src/backtest.mjs';
import { roundTripCostPct } from '../src/config.mjs';
import { lookaheadViolations } from '../src/redteam.mjs';
import { syntheticBars, makePriceJson } from './helpers.mjs';

test('지표 시리즈는 i 시점까지 정보만 사용(마지막 봉 추가해도 과거 값 불변)', () => {
  const bars = syntheticBars({ days: 120, seed: 11 });
  const a = buildIndicatorSeries(bars);
  const b = buildIndicatorSeries(bars.slice(0, 100));
  for (const key of ['sma5', 'sma20', 'rsi14', 'atrPct', 'adx14', 'avgVol20']) {
    for (let i = 0; i < 100; i++) {
      if (a[key][i] === null || b[key][i] === null) continue;
      assert.ok(Math.abs(a[key][i] - b[key][i]) < 1e-9, `${key}[${i}] changed: ${a[key][i]} vs ${b[key][i]}`);
    }
  }
  // avgVol20은 당일 거래량을 제외한다
  const i = 50;
  const prior20 = bars.slice(i - 20, i).reduce((s, x) => s + x[5], 0) / 20;
  assert.ok(Math.abs(a.avgVol20[i] - prior20) < 1e-6);
});

test('avgVol20은 당일 거래량 급증의 영향을 받지 않는다(룩어헤드 차단)', () => {
  const bars = syntheticBars({ days: 80, seed: 5 });
  const spiked = bars.map((b, i) => (i === 60 ? [b[0], b[1], b[2], b[3], b[4], b[5] * 100] : b));
  const a = buildIndicatorSeries(bars), b = buildIndicatorSeries(spiked);
  assert.ok(Math.abs(a.avgVol20[60] - b.avgVol20[60]) < 1e-9);
  assert.ok(b.avgVol20[61] > a.avgVol20[61]); // 다음날부터 반영
});

test('신호는 i봉 종가, 체결은 i+1봉 시가 — 룩어헤드 위반 0건', () => {
  const bars = syntheticBars({ days: 400, seed: 21, drift: 0.0012, vol: 0.014 });
  const ind = buildIndicatorSeries(bars);
  const p = { maRule: 'MA5_ABOVE_MA20', rsiMin: 30, rsiMax: 75, volumeRatio: 0.8, buyBandPct: 2, stopLossPct: 5, sellTargetPct: 8.5, takeProfitPct: 16, filters: { maxHoldDays: 20 } };
  const trades = simulateSymbol(ind, p, { symbol: 'TEST.KS', market: 'KR', startIdx: 30, endIdx: 390 });
  assert.ok(trades.length > 0, '합성 상승추세에서 거래가 생성되어야 함');
  for (const t of trades) {
    assert.equal(t.entryIdx, t.signalIdx + 1, '체결은 신호 다음 봉');
    assert.equal(t.entryPrice, +bars[t.entryIdx][1].toFixed(4), '체결가 = 다음 봉 시가');
    assert.ok(signalAt(ind, t.signalIdx, p), '신호 시점에 신호 조건 충족');
    assert.ok(t.exitIdx >= t.entryIdx);
  }
  assert.equal(lookaheadViolations(trades).length, 0);
});

test('신호가 i봉 종가일 때 i봉 시가로 소급 체결하지 않는다', () => {
  const bars = syntheticBars({ days: 200, seed: 3 });
  const ind = buildIndicatorSeries(bars);
  // i에서 신호가 나면 entryIdx = i+1만 가능
  const p = { maRule: 'PRICE_NEAR_MA20', rsiMin: 20, rsiMax: 80, volumeRatio: 0, buyBandPct: 5, stopLossPct: 8, sellTargetPct: 12, takeProfitPct: 20, filters: { maxHoldDays: 10 } };
  const trades = simulateSymbol(ind, p, { symbol: 'T', market: 'KR', startIdx: 25, endIdx: 190 });
  for (const t of trades) assert.ok(t.entryIdx > t.signalIdx);
});

test('같은 봉에서 손절·목표가 모두 닿으면 보수적으로 손절 먼저', () => {
  // 3봉: 신호 만들어지도록 첫 30봉 이후, 31봉째에 긴 아래꼬리 + 위꼬리
  const bars = syntheticBars({ days: 60, seed: 9, drift: 0.002, vol: 0.01 });
  // 31봉째를 손절·목표 모두 닿는 봉으로 조작
  const entryIdx = 31;
  const entry = bars[entryIdx][1];
  bars[entryIdx] = [bars[entryIdx][0], entry, entry * 1.30, entry * 0.70, entry * 1.01, 100000];
  const ind = buildIndicatorSeries(bars);
  const p = { maRule: 'PRICE_NEAR_MA20', rsiMin: 0, rsiMax: 100, volumeRatio: 0, buyBandPct: 50, stopLossPct: 5, sellTargetPct: 8, takeProfitPct: 20, filters: {} };
  // 신호가 30번째 봉에서 떠야 함 → 30봉째 지표가 조건 충족하는지 확인
  assert.ok(signalAt(ind, 30, p));
  const trades = simulateSymbol(ind, p, { symbol: 'T.KS', market: 'KR', startIdx: 30, endIdx: 35 });
  assert.equal(trades.length >= 1, true);
  const t = trades[0];
  assert.equal(t.entryIdx, 31);
  assert.equal(t.exitReason, 'STOP');
  assert.ok(t.retPct < 0);
});

test('비용 차감: net = gross − 왕복비용(KR 0.41%, US 0.23%)', () => {
  const bars = syntheticBars({ days: 200, seed: 4, drift: 0.0015, vol: 0.012 });
  const ind = buildIndicatorSeries(bars);
  const p = { maRule: 'MA5_ABOVE_MA20', rsiMin: 30, rsiMax: 80, volumeRatio: 0.5, buyBandPct: 2, stopLossPct: 4, sellTargetPct: 6, takeProfitPct: 10, filters: { maxHoldDays: 15 } };
  const kr = simulateSymbol(ind, p, { symbol: 'A.KS', market: 'KR', startIdx: 25, endIdx: 195 });
  const us = simulateSymbol(ind, p, { symbol: 'A', market: 'US', startIdx: 25, endIdx: 195 });
  assert.ok(kr.length > 0);
  for (const t of kr) assert.ok(Math.abs((t.grossRetPct - t.retPct) - roundTripCostPct('KR')) < 0.01);
  for (const t of us) assert.ok(Math.abs((t.grossRetPct - t.retPct) - roundTripCostPct('US')) < 0.01);
  assert.ok(roundTripCostPct('KR') > roundTripCostPct('US'));
});

test('1차 목표 분할익절: 50%는 sellTargetPct, 잔여는 최종목표·손절 등으로 청산', () => {
  const bars = syntheticBars({ days: 300, seed: 12, drift: 0.002, vol: 0.012 });
  const ind = buildIndicatorSeries(bars);
  const p = { maRule: 'MA5_ABOVE_MA20', rsiMin: 30, rsiMax: 90, volumeRatio: 0.5, buyBandPct: 2, stopLossPct: 3, sellTargetPct: 4, takeProfitPct: 12, filters: { maxHoldDays: 40 } };
  const trades = simulateSymbol(ind, p, { symbol: 'A.KS', market: 'KR', startIdx: 25, endIdx: 295 });
  const partial = trades.filter((t) => t.partial);
  assert.ok(partial.length > 0, '분할익절 거래가 있어야 함');
  for (const t of partial) {
    assert.ok(t.tp1Price > 0);
    assert.ok(Math.abs(t.tp1Price / t.entryPrice - 1 - 0.04) < 0.001);
  }
});

test('computeMetrics: PF·기대값·MDD·승률 정의 일관성', () => {
  const trades = [
    { retPct: 8, retR: 1.6, exitDate: '2025-01-02', exitIdx: 1, holdDays: 5, symbol: 'A' },
    { retPct: -5, retR: -1, exitDate: '2025-01-10', exitIdx: 2, holdDays: 3, symbol: 'A' },
    { retPct: -5, retR: -1, exitDate: '2025-01-20', exitIdx: 3, holdDays: 4, symbol: 'B' },
    { retPct: 10, retR: 2, exitDate: '2025-02-01', exitIdx: 4, holdDays: 6, symbol: 'B' },
  ];
  const m = computeMetrics(trades, { startDate: '2025-01-01', endDate: '2025-07-01' });
  assert.equal(m.trades, 4);
  assert.equal(m.winRatePct, 50);
  assert.equal(m.profitFactor, 1.8);
  assert.equal(m.expectancyPct, 2);
  assert.equal(m.expectancyR, 0.4);
  assert.equal(m.payoffRatio, 1.8);
  assert.ok(m.mddPct < 0);
  assert.ok(m.totalReturnPct > 0);
  const empty = computeMetrics([]);
  assert.equal(empty.trades, 0);
  assert.equal(empty.profitFactor, 0);
});

test('preparePriceData + runBacktest: 종목별 시장 필터(KR/US/ALL)', async () => {
  const { runBacktest } = await import('../src/backtest.mjs');
  const bars = syntheticBars({ days: 260, seed: 15, drift: 0.0012, vol: 0.012 });
  const pj = makePriceJson({ '005930.KS': bars, AAPL: bars, '^KS11': bars, '^GSPC': bars });
  const pd = preparePriceData(pj);
  const p = { maRule: 'MA5_ABOVE_MA20', rsiMin: 30, rsiMax: 80, volumeRatio: 0.5, buyBandPct: 2, stopLossPct: 4, sellTargetPct: 6, takeProfitPct: 10, filters: { maxHoldDays: 15 } };
  const mk = (market) => {
    const r = runBacktest({ strategy: { id: 'x', market }, params: p, priceData: pd, startIdxBySymbol: { '005930.KS': 25, AAPL: 25 }, endIdxBySymbol: { '005930.KS': 250, AAPL: 250 }, startDate: bars[25][0], endDate: bars[250][0] });
    return r;
  };
  assert.deepEqual([...new Set(mk('KR').trades.map((t) => t.symbol))], ['005930.KS']);
  assert.deepEqual([...new Set(mk('US').trades.map((t) => t.symbol))], ['AAPL']);
  assert.equal(new Set(mk('ALL').trades.map((t) => t.symbol)).size, 2);
});
