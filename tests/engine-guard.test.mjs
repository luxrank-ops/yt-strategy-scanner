// tests/engine-guard.test.mjs — v22.0 스캐너 엔진 계산수정(진입일 손절·갭 체결·IS경계·FVG 룩어헤드·매크로 시차·호가단위)
// + 고도화 엔진(engine-guard: 지표 검증·백테스트 신뢰도·전략 필터 평가) 단위 테스트
import test from 'node:test';
import assert from 'node:assert/strict';
import { simulateSingleStock, evaluateTradeMetrics } from '../workers/toss-strategy-scanner/src/backtest.js';
import { runWinRateOptimizer, computeCommonSplitIdx, COMMON_START_IDX } from '../workers/toss-strategy-scanner/src/optimizer.js';
import { roundTickPrice, computeSmcIndicators, simulateFvgModeOnPack, analyzeSingleStockFvgSmc, checkLiquiditySweep } from '../workers/toss-strategy-scanner/src/fvg-smc.js';
import { alignBenchmarkReturns } from '../workers/toss-strategy-scanner/src/macro-eod.js';
import { calcRSIFallback, calcADXFallback, calcATR, detectCandlePatterns, calcBollingerBands } from '../workers/toss-strategy-scanner/src/indicators.js';
import { evaluateQuantFilters } from '../workers/toss-strategy-scanner/src/strategy-filters.js';
import { validateIndicatorOutputs, calculateBacktestConfidence, assessRiskReward } from '../workers/toss-strategy-scanner/src/engine-guard.js';

// ── 합성 일봉/지표 시리즈 헬퍼 ───────────────────────────────────────────────
function flatBars(n = 70, price = 100) {
  const bars = [];
  for (let i = 0; i < n; i++) bars.push({ date: `2026-${String(Math.floor(i / 28) + 1).padStart(2, '0')}-${String((i % 28) + 1).padStart(2, '0')}`, open: price, high: price + 1, low: price - 1, close: price, vol: 100 });
  return bars;
}
function seriesWithFilterAt(idx, n = 70) {
  const arr = (v) => new Array(n).fill(v);
  const rsi = arr(90); rsi[idx] = 50; // idx에서만 RSI 필터 통과
  return { ma5Arr: arr(100), ma20Arr: arr(100), ma60Arr: arr(100), rsiArr: rsi, atrPctArr: arr(2.5), adxArr: arr(20), avgVol20Arr: arr(100) };
}
const baseStrategy = { maRule: 'PRICE_NEAR_MA20', rsiMin: 40, rsiMax: 60, volumeRatio: 1.0, stopLossPct: 5, sellTargetPct: 8.5, takeProfitPct: 16 };

test('backtest: 시가 진입 당일의 장중 저가가 손절가를 찌르면 진입일에 손절된다', () => {
  const bars = flatBars(70);
  bars[31] = { ...bars[31], open: 100, high: 100.5, low: 94, close: 100 }; // 진입일 저가 94 < 손절가 95
  const trades = simulateSingleStock({ code: 'T', name: '테스트', market: 'KR' }, bars, baseStrategy, { series: seriesWithFilterAt(30) });
  assert.equal(trades.length, 1);
  assert.equal(trades[0].entryDate, bars[31].date);
  assert.equal(trades[0].exitDate, bars[31].date, '진입 당일 청산');
  assert.equal(trades[0].exitReason, '손절 도달');
  assert.equal(trades[0].netRetPct, -5.25, '-5% 손절 - 0.25% 비용');
});

test('backtest: 갭하락으로 손절가를 건너뛰면 손절가가 아니라 시가에 체결된다', () => {
  const bars = flatBars(70);
  bars[31] = { ...bars[31], open: 100, high: 101, low: 99.5, close: 100 }; // 진입일 정상
  bars[32] = { ...bars[32], open: 90, high: 91, low: 89, close: 90 };     // 다음날 90 시가 갭다운
  const trades = simulateSingleStock({ code: 'T', name: '테스트', market: 'KR' }, bars, baseStrategy, { series: seriesWithFilterAt(30) });
  assert.equal(trades.length, 1);
  assert.equal(trades[0].exitDate, bars[32].date);
  assert.equal(trades[0].exitPrice, 90, '손절가 95가 아니라 시가 90 체결');
  assert.equal(trades[0].netRetPct, -10.25);
});

test('backtest: endIdx가 주어지면 진입·청산 모두 그 이전으로 제한된다(IS/OOS 경계 누수 차단)', () => {
  const bars = flatBars(70);
  for (let d = 45; d < 70; d++) bars[d] = { ...bars[d], open: 200, high: 201, low: 199, close: 200 }; // OOS 구간 가격
  const trades = simulateSingleStock({ code: 'T', name: '테스트', market: 'KR' }, bars, baseStrategy, { series: seriesWithFilterAt(30), endIdx: 45 });
  assert.equal(trades.length, 1);
  assert.equal(trades[0].entryDate, bars[31].date);
  assert.equal(trades[0].exitDate, bars[44].date, '청산이 endIdx-1(44)을 넘지 않는다');
  assert.equal(trades[0].netRetPct, -0.25, 'OOS 구간의 200원 가격을 쓰지 않는다');
  // startIdx로 시작하는 OOS에는 진입이 없어야 한다(IS 거래와 겹치지 않음)
  const oos = simulateSingleStock({ code: 'T', name: '테스트', market: 'KR' }, bars, baseStrategy, { series: seriesWithFilterAt(30), startIdx: 45 });
  assert.equal(oos.length, 0);
});

test('backtest: 진입 당일 고가가 목표가에 닿으면 분할익절 규칙이 당일에 적용된다', () => {
  const bars = flatBars(70);
  bars[31] = { ...bars[31], open: 100, high: 111, low: 99.5, close: 109 }; // 진입일 고가 +11% (1차 +10% 도달)
  const st = { ...baseStrategy, sellTargetPct: 10, takeProfitPct: 20, quantFilters: { splitBreakeven: true, closeStop: false } };
  const trades = simulateSingleStock({ code: 'T', name: '테스트', market: 'KR' }, bars, st, { series: seriesWithFilterAt(30) });
  assert.equal(trades.length, 1);
  // 50% × +10% 익절 + 잔여 50%는 본절(+0.5%) 스탑 또는 기간만료 근처 → 수익으로 마감
  assert.ok(trades[0].netRetPct > 0, `분할익절 반영 수익 ${trades[0].netRetPct}`);
});

test('FVG 백테스트: 체결일 종가를 미리 보고 진입을 취소하던 룩어헤드를 제거했다', () => {
  const bars = [];
  for (let i = 0; i < 90; i++) {
    const c = i % 2 ? 110.2 : 109.8;
    bars.push({ date: `D${String(i).padStart(3, '0')}`, open: c, high: c + 0.2, low: c - 0.2, close: c, vol: 1000 });
  }
  const set = (i, o, h, l, c, v) => { bars[i] = { date: bars[i].date, open: o, high: h, low: l, close: c, vol: v }; };
  set(64, 110.0, 110.1, 104.8, 105.0, 2000);
  set(65, 105.0, 105.1, 99.8, 100.0, 2000);
  set(68, 105.1, 105.8, 105.0, 105.5, 1000); // c1
  set(69, 105.9, 118.8, 105.7, 118.5, 5000); // c2 강한 양봉(MSS)
  set(70, 118.6, 119.5, 118.0, 119.0, 5000); // c3 → Bullish FVG 105.8~118.0
  set(71, 117.0, 117.5, 110.0, 103.0, 3000); // 체결일: 저가가 midpoint 도달, 종가는 FVG 하단 이탈
  set(72, 103.0, 104.0, 102.0, 103.0, 2000);
  const ind = computeSmcIndicators(bars);
  const res = simulateFvgModeOnPack([{ bars, ind }], 'pro_v3', 0, 1);
  assert.equal(res.totalTrades, 1, '체결일 종가 룩어헤드가 있으면 이 거래가 사라졌다');
  assert.ok(res.totalReturnPct < 0, '체결 후 종가 손절로 손실 마감');
});

test('roundTickPrice: KRX 2023 호가단위(<2,000원 1원틱)를 적용한다', () => {
  assert.equal(roundTickPrice(1503, 'KR'), 1503);
  assert.equal(roundTickPrice(1500, 'KR'), 1500);
  assert.equal(roundTickPrice(3503, 'KR'), 3505);
  assert.equal(roundTickPrice(7003, 'KR'), 7000);
  assert.equal(roundTickPrice(21030, 'KR'), 21050);
  assert.equal(roundTickPrice(100450, 'KR'), 100500);
  assert.equal(roundTickPrice(210450, 'KR'), 210500);
  assert.equal(roundTickPrice(700450, 'KR'), 700000);
  assert.equal(roundTickPrice(123.456, 'US'), 123.46);
});

test('매크로: KR 종목은 직전 미국 거래일 수익률에 대응시킨다(같은 날짜 시차 제거)', () => {
  const stock = new Map([['2026-01-02', 1.0], ['2026-01-05', 2.0], ['2026-01-06', 3.0]]);
  const bench = new Map([['2026-01-01', 10.0], ['2026-01-02', 20.0], ['2026-01-05', 30.0]]);
  const aligned = alignBenchmarkReturns(stock, bench, 'previous');
  assert.equal(aligned.get('2026-01-02'), 10.0, 'KR 1/2 종가는 미국 1/1 세션까지만 반영');
  assert.equal(aligned.get('2026-01-05'), 20.0, '주말 건너뛰고 직전 미국 거래일(1/2)');
  assert.equal(aligned.get('2026-01-06'), 30.0);
  assert.equal(alignBenchmarkReturns(stock, bench, 'same'), bench, 'US 종목은 같은 날짜 그대로');
});

test('indicators: 평탄 시세 RSI는 100이 아니라 50, ADX는 표본 부족 시 null, 도지는 망치형으로 오판하지 않는다', () => {
  assert.equal(calcRSIFallback(new Array(30).fill(100)), 50);
  assert.equal(calcRSIFallback([...new Array(20).fill(100), 101, 102, 103]), 100);
  assert.equal(calcRSIFallback([...new Array(20).fill(100), 99, 98, 97]), 0);
  assert.equal(calcRSIFallback(new Array(5).fill(100)), 50);
  assert.equal(calcADXFallback([], 14), null);
  const short = Array.from({ length: 20 }, (_, i) => ({ high: 101 + i * 0.1, low: 99 + i * 0.1, close: 100 + i * 0.1 }));
  assert.equal(calcADXFallback(short, 14), null);
  const dojiBars = [
    { open: 100, high: 101, low: 99, close: 100 },
    { open: 100, high: 100.5, low: 99.5, close: 99.6 },
    { open: 100, high: 101, low: 99, close: 100 }, // open==close 도지
  ];
  const patterns = detectCandlePatterns(dojiBars, 0.5);
  assert.equal(patterns.some((p) => p.includes('아래꼬리')), false);
  assert.ok(patterns.some((p) => p.includes('도지')));
  assert.equal(detectCandlePatterns(dojiBars.slice(0, 2), 0.5).length, 0, '3봉 미만은 패턴 없음');
  assert.equal(calcATR([{ high: 10, low: 9, close: 9.5 }], 14), null);
  assert.equal(calcBollingerBands([1, 2, 3], 20).upper, null);
});

test('engine-guard: validateIndicatorOutputs가 NaN·범위 위반을 잡아낸다', () => {
  assert.equal(validateIndicatorOutputs({ rsi: 55, atr: 1.2, adx: 22, bb: { upper: 110, lower: 90, middle: 100, pctB: 0.5 } }).ok, true);
  const bad = validateIndicatorOutputs({ rsi: NaN, atr: -1, adx: 150, bb: { upper: 90, lower: 100, middle: 95, pctB: 0.5 } });
  assert.equal(bad.ok, false);
  assert.ok(bad.issues.includes('rsi_NOT_FINITE'));
  assert.ok(bad.issues.includes('ATR_NEGATIVE'));
  assert.ok(bad.issues.includes('ADX_OUT_OF_RANGE'));
  assert.ok(bad.issues.includes('BB_BAND_INVERTED'));
  assert.equal(validateIndicatorOutputs(null).ok, false);
});

test('engine-guard: calculateBacktestConfidence는 미래참조/OOS선택 시 INVALID(상한 39), 검증정보 없으면 UNVERIFIED(상한 49)', () => {
  const perf = { totalTrades: 30, profitFactor: 1.8, totalReturnPct: 25 };
  const good = calculateBacktestConfidence(perf, { lookaheadFree: true, splitDiscipline: true, executionModel: true, costsApplied: true, oosTrades: 100, filterCoveragePct: 100, dataCompletenessPct: 100 });
  assert.equal(good.validationStatus, 'VERIFIED');
  assert.equal(good.score, 100);

  const lookahead = calculateBacktestConfidence(perf, { lookaheadFree: false, splitDiscipline: true, executionModel: true, costsApplied: true, oosTrades: 100, filterCoveragePct: 100, dataCompletenessPct: 100 });
  assert.equal(lookahead.validationStatus, 'INVALID');
  assert.ok(lookahead.score <= 39);
  assert.ok(lookahead.invalidReasons.includes('LOOKAHEAD_DETECTED'));

  const oosSelect = calculateBacktestConfidence(perf, { lookaheadFree: true, splitDiscipline: true, executionModel: true, costsApplied: true, usedOosForSelection: true, oosTrades: 100, filterCoveragePct: 100, dataCompletenessPct: 100 });
  assert.equal(oosSelect.validationStatus, 'INVALID');
  assert.ok(oosSelect.invalidReasons.includes('OOS_USED_FOR_SELECTION'));

  const unknown = calculateBacktestConfidence(perf, { costsApplied: true, oosTrades: 0 });
  assert.equal(unknown.validationStatus, 'UNVERIFIED');
  assert.ok(unknown.score <= 49);

  const small = calculateBacktestConfidence(perf, { lookaheadFree: true, splitDiscipline: true, executionModel: true, costsApplied: true, oosTrades: 29, filterCoveragePct: 100, dataCompletenessPct: 100 });
  assert.ok(small.score <= 59, 'OOS 30건 미만 상한 59');
  const mid = calculateBacktestConfidence(perf, { lookaheadFree: true, splitDiscipline: true, executionModel: true, costsApplied: true, oosTrades: 59, filterCoveragePct: 100, dataCompletenessPct: 100 });
  assert.ok(mid.score <= 74, 'OOS 60건 미만 상한 74');
  const none = calculateBacktestConfidence({ totalTrades: 0 }, { lookaheadFree: true, splitDiscipline: true, executionModel: true, costsApplied: true });
  assert.ok(none.invalidReasons.includes('NO_TRADES'));
});

test('engine-guard: assessRiskReward는 비용 반영 손익분기 승률과 1:1 경고를 반환한다', () => {
  const eq = assessRiskReward({ stopLossPct: 1, sellTargetPct: 1, takeProfitPct: 2 });
  assert.equal(eq.breakevenWinRatePct, 67.5);
  assert.equal(eq.level, 'high');
  assert.ok(eq.warnings.includes('RR_EQUAL_1TO1'));
  assert.equal(assessRiskReward({ stopLossPct: 5, sellTargetPct: 10, takeProfitPct: 20 }).level, 'ok');
  assert.equal(assessRiskReward({}).level, 'unknown');
});

// ── strategy-filters: 보관함 quantFilters 실시간 평가 ────────────────────────
function snapRaw(over = {}) {
  return {
    raw: {
      price: 100, rsi: 50, volRatio: 1.5, ma5: 101, ma20: 100, ma60: 95, ma20Prev: 99,
      hasMA: true, goldenCross: false, aboveMa5Ma20: true, adxVal: 22, atrPct: 2.5,
      lastOpen: 99, lastClose: 100, prevClose: 98.5, ...over,
    },
  };
}
const strat = { rsiMin: 40, rsiMax: 60, volumeRatio: 1.2, maRule: 'PRICE_NEAR_MA20', buyBandPct: 2 };

test('strategy-filters: RSI·거래량·이평·밴드 경계와 불일치/판정불가를 구분한다', () => {
  const ok = evaluateQuantFilters(strat, snapRaw());
  assert.equal(ok.eligible, 'match');
  assert.ok(ok.conditions.every((c) => c.status === 'PASS'));
  assert.equal(ok.coveragePct, 100);

  const rsiFail = evaluateQuantFilters(strat, snapRaw({ rsi: 39.99 }));
  assert.equal(rsiFail.eligible, 'mismatch');
  assert.ok(rsiFail.failed.includes('rsiMin') || rsiFail.failed.includes('rsiMax'));
  assert.equal(evaluateQuantFilters(strat, snapRaw({ rsi: 60 })).eligible, 'match');
  assert.equal(evaluateQuantFilters(strat, snapRaw({ rsi: 60.01 })).eligible, 'mismatch');

  const volFail = evaluateQuantFilters(strat, snapRaw({ volRatio: 1.19 }));
  assert.equal(volFail.eligible, 'mismatch');
  assert.ok(volFail.failed.includes('volumeRatio'));

  const unknown = evaluateQuantFilters(strat, snapRaw({ rsi: null }));
  assert.equal(unknown.eligible, 'unverifiable');
  assert.ok(unknown.unknown.includes('rsiMin'));

  const golden = { ...strat, maRule: 'GOLDEN_CROSS' };
  assert.equal(evaluateQuantFilters(golden, snapRaw({ goldenCross: false })).eligible, 'mismatch');
  assert.equal(evaluateQuantFilters(golden, snapRaw({ goldenCross: true, aboveMa5Ma20: false })).eligible, 'match', '당일 골든크로스가 있으면 정배열 여부와 무관하게 조건 충족');

  assert.equal(evaluateQuantFilters({}, snapRaw()).eligible, 'no_conditions');
});

test('strategy-filters: quantFilters(atrDynamic=UNSUPPORTED, regime60, minAdx)를 반영한다', () => {
  const full = { ...strat, maRule: 'MA5_ABOVE_MA20', quantFilters: { regime60: true, bullCandle: true, atrDynamic: true, minAdx: 20 } };
  const ev = evaluateQuantFilters(full, snapRaw());
  assert.equal(ev.eligible, 'match');
  assert.equal(ev.matched, false, '미지원(atrDynamic)이 있으면 완전 일치로 표시하지 않는다');
  assert.ok(ev.unsupportedCount === 1);
  const evFail = evaluateQuantFilters(full, snapRaw({ adxVal: 15 }));
  assert.ok(evFail.failed.includes('minAdx'));
  assert.equal(evFail.eligible, 'mismatch');
  const evRegime = evaluateQuantFilters(full, snapRaw({ ma60: 105 }));
  assert.ok(evRegime.failed.includes('regime60'));
});

test('optimizer(v22.0): 후보 선택은 In-Sample만 사용하고 OOS 데이터를 바꿔도 순위가 변하지 않는다', async () => {
  const strat = { name: 't', maRule: 'PRICE_NEAR_MA20', rsiMin: 40, rsiMax: 65, volumeRatio: 1.2, buyBandPct: 2, stopLossPct: 5, sellTargetPct: 8.5, takeProfitPct: 16 };
  const mkBars = (oosFactor) => {
    const bars = []; let p = 10000;
    for (let i = 0; i < 260; i++) {
      const f = i >= 169 ? oosFactor : 1;
      const drift = (i < 160 ? 1 : -1) * ((i % 40) < 28 ? 1 : -1);
      p = p + f * (drift * 40 + Math.sin(i / 3) * 25);
      const o = p - 10 * f, c = p;
      bars.push({ date: `2025-${String(i).padStart(3, '0')}`, open: o, high: Math.max(o, c) + 80 * f, low: Math.min(o, c) - 80 * f, close: c, vol: 1000000 * (i % 7 === 0 ? 2 : 1) });
    }
    return bars;
  };
  const run = async (f) => {
    const bars = mkBars(f);
    const res = await runWinRateOptimizer({ targets: [{ code: '000660', name: 'SK', market: 'KR', symbol: '000660.KS' }], strategy: strat, targetWinRate: 52, fetchYahooChart: async () => ({}), parseChart: () => ({ meta: {}, bars }) });
    return res;
  };
  const a = await run(1);
  const b = await run(-3);
  assert.equal(a.ok, true);
  assert.ok(Number.isFinite(a.baseline.metrics.winRatePct), 'baseline.metrics가 유한수(In-Sample 기준)여야 한다');
  assert.equal(a.selectionPolicy.startsWith('In-Sample'), true);
  assert.ok(a.candidates.length > 0);
  const sig = (r) => r.candidates.map((c) => `${c.title}|${c.metrics.winRatePct}|${c.metrics.totalTrades}`);
  assert.deepEqual(sig(a), sig(b), 'OOS 구간 데이터를 바꿔도 선택(순위)은 동일해야 한다');
  assert.ok(a.candidates.every((c) => c.selection.oosUsedForSelection === false && Number.isFinite(c.delta.winRatePct)), 'delta가 NaN이 아니어야 한다');
  assert.notDeepEqual(a.candidates.map((c) => c.walkForward.outOfSample.winRatePct), b.candidates.map((c) => c.walkForward.outOfSample.winRatePct), 'OOS 보고 값은 실제로 달라졌는지 확인');
});

test('evaluateTradeMetrics: 거래 0건/NaN 안전', () => {
  const empty = evaluateTradeMetrics([]);
  assert.equal(empty.metrics.totalTrades, 0);
  assert.equal(empty.metrics.winRatePct, 0);
  assert.equal(empty.metrics.profitFactor, 0);
  const one = evaluateTradeMetrics([{ exitDate: '2026-01-02', netRetPct: 5, exitReason: '최종 익절', isDowntrendEntry: false }]);
  assert.equal(one.metrics.totalTrades, 1);
  assert.equal(one.metrics.winRatePct, 100);
});

// ── v22.1 Loop 1: 신뢰도 판정 보강 ────────────────────────────────────────────
test('engine-guard(v22.1): executionModel 미검증·비유한 지표·0거래는 VERIFIED로 판정하지 않는다', () => {
  const perf = { totalTrades: 30, profitFactor: 1.8, totalReturnPct: 25 };
  const base = { lookaheadFree: true, splitDiscipline: true, executionModel: true, costsApplied: true, oosTrades: 100, filterCoveragePct: 100, dataCompletenessPct: 100 };
  const noExec = calculateBacktestConfidence(perf, { ...base, executionModel: false });
  assert.equal(noExec.validationStatus, 'UNVERIFIED');
  assert.ok(noExec.score <= 49);

  const nullMetrics = calculateBacktestConfidence({ totalTrades: 30, profitFactor: null, totalReturnPct: 25 }, base);
  assert.ok(nullMetrics.invalidReasons.includes('NON_FINITE_METRICS'), 'null 지표를 0으로 통과시키지 않는다');
  assert.equal(nullMetrics.validationStatus, 'UNVERIFIED');

  const zero = calculateBacktestConfidence({ totalTrades: 0, profitFactor: 0, totalReturnPct: 0 }, base);
  assert.equal(zero.validationStatus, 'UNVERIFIED');
  assert.ok(zero.invalidReasons.includes('NO_TRADES'));
});


// ── v22.1 Loop 2: 백테스트·최적화·FVG·지표·매크로 정합성 회귀 테스트 ──────────
test('backtest(v22.1): 비분할 모드는 1차 목표가에서 전량 청산한다(최종 목표가 사후선택 제거)', () => {
  const bars = flatBars(70);
  bars[31] = { ...bars[31], open: 100, high: 116, low: 99.5, close: 110 };
  const trades = simulateSingleStock({ code: 'T', name: '테스트', market: 'KR' }, bars, baseStrategy, { series: seriesWithFilterAt(30) });
  assert.equal(trades.length, 1);
  assert.equal(trades[0].exitReason, '1차 익절');
  assert.equal(trades[0].exitPrice, 108.5);
  assert.equal(trades[0].netRetPct, 8.25);
});

test('backtest(v22.1): 종가 손절 모드에서도 장중 익절을 먼저 반영한다', () => {
  const bars = flatBars(70);
  bars[31] = { ...bars[31], open: 100, high: 112, low: 95.5, close: 94 };
  const st = { ...baseStrategy, sellTargetPct: 5, takeProfitPct: 10, quantFilters: { splitBreakeven: true, closeStop: true } };
  const trades = simulateSingleStock({ code: 'T', name: '테스트', market: 'KR' }, bars, st, { series: seriesWithFilterAt(30) });
  assert.equal(trades.length, 1);
  assert.equal(trades[0].exitReason, '분할+최종 익절');
  assert.equal(trades[0].netRetPct, 7.25);
});

test('backtest(v22.1): 진입일 시가가 결측이면 종가 대체 없이 신호를 건너뛴다', () => {
  const bars = flatBars(70);
  bars[31] = { ...bars[31], open: NaN, high: 116, low: 94, close: 100 };
  const trades = simulateSingleStock({ code: 'T', name: '테스트', market: 'KR' }, bars, baseStrategy, { series: seriesWithFilterAt(30) });
  assert.equal(trades.length, 0);
});

test('evaluateTradeMetrics(v22.1): 동시 보유는 노출 90%로 제한하고 초과 신호는 건너뛴다', () => {
  const mk = () => ({ entryDate: '2026-01-02', exitDate: '2026-01-05', netRetPct: 10, exitReason: '1차 익절' });
  const res = evaluateTradeMetrics([mk(), mk(), mk(), mk()]);
  assert.equal(res.metrics.totalTrades, 3, '최대 3개 동시 보유');
  assert.equal(res.metrics.capacitySkippedTrades, 1);
  assert.ok(res.metrics.maxExposurePct <= 90.01, `노출 ${res.metrics.maxExposurePct}%`);
  assert.equal(res.metrics.totalReturnPct, 9, '100 + 3×30×10% = 109');
  assert.equal(res.recentTrades.filter((t) => t.capacitySkipped).length, 1);
});

test('evaluateTradeMetrics(v22.1): 소르티노·칼마·평균손익 지표를 반환한다', () => {
  const res = evaluateTradeMetrics([
    { entryDate: '2026-01-02', exitDate: '2026-01-05', netRetPct: 10, exitReason: '1차 익절' },
    { entryDate: '2026-01-06', exitDate: '2026-01-08', netRetPct: -3, exitReason: '손절 도달' },
  ]);
  const m = res.metrics;
  assert.ok(Number.isFinite(m.sortinoRatio) && m.sortinoRatio > 0);
  assert.ok(Number.isFinite(m.calmarRatio) && m.calmarRatio > 0);
  assert.equal(m.avgWinPct, 10);
  assert.equal(m.avgLossPct, 3);
  assert.equal(m.totalReturnPct, 2.1);
});

test('fvg-smc(v22.7): TTL 내 체결된 셋업은 EXPIRED가 아니라 FILLED_OPEN으로 신규 추천에서 제외된다', () => {
  const bars = [];
  for (let i = 0; i < 82; i++) bars.push({ date: `D${String(i).padStart(3, '0')}`, open: 100, high: 100.5, low: 99.5, close: 100, vol: 1000 });
  bars[67] = { ...bars[67], high: 101.5 }; // i=69에서 별도 FVG가 생기지 않도록 직전 고점을 올린다
  bars[68] = { date: 'D068', open: 100, high: 100.5, low: 99.8, close: 100.2, vol: 1000 };
  bars[69] = { date: 'D069', open: 101, high: 111, low: 100.8, close: 110, vol: 5000 };
  bars[70] = { date: 'D070', open: 110, high: 115, low: 111, close: 115, vol: 5000 };
  bars[71] = { date: 'D071', open: 112, high: 113, low: 104, close: 112, vol: 3000 }; // 리테스트(저가<=mid)
  for (let i = 72; i < 82; i++) bars[i] = { ...bars[i], open: 114, high: 115, low: 113, close: 114 };
  const sig = analyzeSingleStockFvgSmc({ code: 'T', name: '테스트', market: 'KR', symbol: 'T' }, bars);
  assert.ok(sig, 'FVG 신호 생성');
  // v22.7 상태머신: k=71에서 지정가 체결 → INVALIDATED/EXPIRED(미체결 전용)가 아니라 체결 진행 상태로 분류되어 신규 추천에서 제외
  assert.equal(sig.status, 'FILLED_OPEN');
  assert.equal(sig.fvgBox.retestWithinTtl, true);
  assert.equal(sig.fvgBox.firstRetestOffset, 1);
  assert.equal(sig.proPassed, false);
  assert.equal(sig.plan.expectedValueR, null, '고정 0.44R 상수 제거');
  assert.equal(sig.plan.maxRewardR, 1.45);
});

test('fvg-smc(v22.1): 유동성 스윕은 이전 지지선을 실제로 이탈한 뒤 회복한 경우만 인정한다', () => {
  const bars = [];
  for (let i = 0; i < 40; i++) bars.push({ date: `D${String(i).padStart(3, '0')}`, open: 100, high: 101, low: 99, close: 100 });
  bars[30] = { date: 'D030', open: 99.5, high: 99.8, low: 98.9, close: 98.2 }; // 지지선(99) 이탈 후 미회복
  assert.equal(checkLiquiditySweep(bars, 32).ok, false, '이탈만 하고 회복하지 않으면 스윕 아님');
  bars[31] = { date: 'D031', open: 99.2, high: 101, low: 98.5, close: 100.5 }; // 이탈 후 회복
  assert.equal(checkLiquiditySweep(bars, 32).ok, true);
});

test('macro-eod(v22.1): 새 미국 세션이 없는 날은 표본에서 제외하고 여러 세션은 복리 누적한다', () => {
  const stock = new Map([['2026-01-02', 1.0], ['2026-01-05', 2.0], ['2026-01-06', 3.0]]);
  const bench = new Map([['2026-01-01', 10.0], ['2026-01-02', 20.0]]);
  const aligned = alignBenchmarkReturns(stock, bench, 'previous');
  assert.equal(aligned.get('2026-01-02'), 10.0);
  assert.equal(aligned.get('2026-01-05'), 20.0);
  assert.equal(aligned.has('2026-01-06'), false, '미국 휴장일(새 세션 없음)은 제외');
  const multi = alignBenchmarkReturns(new Map([['2026-01-02', 1.0], ['2026-01-06', 1.0]]), new Map([['2026-01-03', 10.0], ['2026-01-05', 5.0]]), 'previous');
  assert.equal(multi.has('2026-01-02'), false, '이전 미국 세션이 없으면 제외');
  assert.equal(multi.get('2026-01-06'), 15.5, '두 미국 세션 복리 누적 (1.10×1.05-1)×100');
});

test('indicators(v22.1): 초기 결측치가 있어도 마지막 연속 유효 구간으로 RSI를 계산한다', () => {
  const closes = [NaN, ...Array.from({ length: 30 }, (_, i) => 100 + i)];
  const rsi = calcRSIFallback(closes);
  assert.ok(Number.isFinite(rsi), 'NaN이 아니다');
  assert.ok(rsi > 80, `상승 추세 RSI ${rsi}`);
});

test('optimizer(v22.1): 공통 분할 인덱스는 종목별 봉 수와 무관하게 같은 달력 날짜를 경계로 쓴다', () => {
  const mk = (n) => Array.from({ length: n }, (_, i) => ({ date: `2026-${String(Math.floor(i / 28) + 1).padStart(2, '0')}-${String((i % 28) + 1).padStart(2, '0')}` }));
  const a = { bars: mk(250) }, b = { bars: mk(200) }, short = { bars: mk(120) };
  const map = computeCommonSplitIdx([a, b, short]);
  const dateA = a.bars[map.get(a)]?.date, dateB = b.bars[map.get(b)]?.date;
  assert.ok(dateA && dateB);
  assert.equal(dateA, dateB, '두 종목의 IS/OOS 경계 날짜가 같다');
  assert.equal(map.get(short), short.bars.length, '분할일 이전에 끝나는 종목은 전부 In-Sample');
  assert.equal(COMMON_START_IDX, 62);
});

// ── v22.2 Loop 5: 슬롯 우선순위·당일 청산대금·매크로 첫 표본 ───────────────────
test('evaluateTradeMetrics(v22.2): 슬롯 우선순위는 미래 청산일이 아니라 입력 순서로 고정한다', () => {
  const mk = (exitDate, netRetPct) => ({ entryDate: '2026-01-02', exitDate, netRetPct, exitReason: '1차 익절' });
  const res = evaluateTradeMetrics([
    mk('2026-02-01', 1), mk('2026-01-20', 2), mk('2026-01-10', 3), mk('2026-01-05', 4),
  ]);
  assert.equal(res.metrics.totalTrades, 3);
  assert.equal(res.metrics.capacitySkippedTrades, 1);
  const skipped = res.recentTrades.find((t) => t.capacitySkipped);
  assert.equal(skipped.exitDate, '2026-01-05', '가장 늦게 청산되는 1번 거래가 아니라 입력 4번째 거래가 제외');
});

test('evaluateTradeMetrics(v22.2): 당일 청산 대금은 당일 신규 진입에 재사용하지 않는다', () => {
  const trades = [
    { entryDate: '2026-01-02', exitDate: '2026-01-03', netRetPct: 10, exitReason: '1차 익절' },
    { entryDate: '2026-01-02', exitDate: '2026-01-10', netRetPct: 10, exitReason: '1차 익절' },
    { entryDate: '2026-01-02', exitDate: '2026-01-10', netRetPct: 10, exitReason: '1차 익절' },
    { entryDate: '2026-01-03', exitDate: '2026-01-12', netRetPct: 10, exitReason: '1차 익절' },
  ];
  const res = evaluateTradeMetrics(trades);
  assert.equal(res.metrics.totalTrades, 3, '1/3 진입은 전일 보유 3종목으로 슬롯이 차 있어 제외');
  assert.equal(res.metrics.capacitySkippedTrades, 1);
  assert.ok(res.recentTrades.some((t) => t.capacitySkipped && t.entryDate === '2026-01-03'));
});

test('macro-eod(v22.2): 이력이 짧은 종목의 첫 표본은 직전 미국 세션 하루 수익률만 사용한다', () => {
  const bench = new Map([['2026-01-01', 10], ['2026-01-02', 20], ['2026-01-05', 30]]);
  const stock = new Map([['2026-01-06', 1.0], ['2026-01-07', 2.0]]);
  const aligned = alignBenchmarkReturns(stock, bench, 'previous');
  assert.equal(aligned.get('2026-01-06'), 30, '세 세션 누적(71.6%)이 아니라 직전 하루 30%');
});
