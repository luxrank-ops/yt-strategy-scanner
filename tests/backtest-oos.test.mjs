// tests/backtest-oos.test.mjs — [v22.19] toss-strategy-scanner /api/backtest mode:'oos' 엔진 테스트
//  · 5년 일봉 70/30 분할 · KR 왕복 0.41% / 2배 스트레스 0.82% · {trades, winRate, pf, pf2x, expectancyR, mdd, foldsPositive, verdict}
//  · Worker CPU/subrequest 안전 가드(종목 최대 8개·타임아웃·봉 상한) 검증
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  runOosBacktest,
  computeOosMetrics,
  classifyOosVerdict,
  simulateSingleStock,
  evaluateTradeMetrics,
  precomputeIndicatorSeries,
  OOS_GATE_RULES,
  FEE_SLIPPAGE_PCT,
} from '../workers/toss-strategy-scanner/src/backtest.js';

function makeSyntheticBars(n = 900) {
  const bars = [];
  let prev = 100;
  const start = Date.UTC(2021, 0, 1);
  for (let i = 0; i < n; i++) {
    const date = new Date(start + i * 86400000).toISOString().slice(0, 10);
    const close = Math.round((100 + 6 * Math.sin(i / 4) + 0.02 * i) * 100) / 100;
    const open = prev;
    bars.push({ date, open, high: Math.round(Math.max(open, close) * 1.012 * 100) / 100, low: Math.round(Math.min(open, close) * 0.988 * 100) / 100, close, vol: 1000 });
    prev = close;
  }
  return bars;
}

const STRATEGY = {
  name: '합성 OOS 테스트 전략', market: 'KR', maRule: 'PRICE_NEAR_MA20',
  rsiMin: 35, rsiMax: 70, volumeRatio: 0.5, stopLossPct: 5, sellTargetPct: 8.5, takeProfitPct: 16,
};

test('classifyOosVerdict: 기준 경계값(표본 8건·진입일 10일·PF 1.15·2배 PF>1.0·PF<1.0/2배≤1.0 → FAIL)', () => {
  assert.equal(classifyOosVerdict({ trades: 32, entryDays: 24, pf: 1.42, pf2x: 1.18 }).verdict, 'ADOPT');
  assert.equal(classifyOosVerdict({ trades: 8, entryDays: 10, pf: 1.15, pf2x: 1.01 }).verdict, 'ADOPT');
  assert.deepEqual(classifyOosVerdict({ trades: 7, entryDays: 30, pf: 2, pf2x: 1.5 }).reasonCodes, ['OOS_SAMPLE_TOO_SMALL']);
  assert.deepEqual(classifyOosVerdict({ trades: 30, entryDays: 9, pf: 2, pf2x: 1.5 }).reasonCodes, ['OOS_SAMPLE_TOO_SMALL']);
  assert.equal(classifyOosVerdict({ trades: 30, entryDays: 20, pf: 1.10, pf2x: 1.02 }).verdict, 'HOLD');
  assert.deepEqual(classifyOosVerdict({ trades: 30, entryDays: 20, pf: 1.10, pf2x: 1.02 }).reasonCodes, ['OOS_PF_BELOW_MIN']);
  assert.equal(classifyOosVerdict({ trades: 30, entryDays: 20, pf: 1.3, pf2x: 1.0 }).verdict, 'FAIL');
  assert.equal(classifyOosVerdict({ trades: 30, entryDays: 20, pf: 0.99, pf2x: 1.1 }).verdict, 'FAIL');
  assert.equal(classifyOosVerdict({ timedOut: true, trades: 30, entryDays: 20, pf: 2, pf2x: 1.5 }).verdict, 'HOLD');
  assert.deepEqual(classifyOosVerdict({ timedOut: true }).reasonCodes, ['OOS_TIMEOUT']);
  assert.equal(classifyOosVerdict({ failed: true }).verdict, 'HOLD');
  assert.deepEqual(classifyOosVerdict({ failed: true }).reasonCodes, ['OOS_FAILED']);
});

test('computeOosMetrics: 0.41% 비용 재조정·2배 비용 PF·기대값(R)·MDD·진입일·4창 양(+) 계산', () => {
  const trades = [
    { entryDate: '2026-01-05', exitDate: '2026-01-08', netRetPct: 10, riskPct: 5 },
    { entryDate: '2026-01-12', exitDate: '2026-01-15', netRetPct: 10, riskPct: 5 },
    { entryDate: '2026-01-19', exitDate: '2026-01-22', netRetPct: -5, riskPct: 5 },
    { entryDate: '2026-02-02', exitDate: '2026-02-05', netRetPct: 10, riskPct: 5 },
  ];
  const oosDates = ['2026-01-05', '2026-01-12', '2026-01-19', '2026-01-26', '2026-02-02', '2026-02-09', '2026-02-16', '2026-02-23'];
  const m = computeOosMetrics(trades, { costPct: 0.41, baseCostPct: FEE_SLIPPAGE_PCT, folds: 4, oosDates });
  assert.equal(m.trades, 4);
  assert.equal(m.wins, 3);
  assert.equal(m.winRate, 75);
  assert.equal(m.entryDays, 4);
  // 0.25% 반영된 netRetPct → 0.41% 기준: 승자 9.84, 패자 -5.16
  assert.equal(m.pf, 5.72);
  // 2배 비용(0.82%): 승자 9.43, 패자 -5.57
  assert.equal(m.pf2x, 5.08);
  assert.equal(m.expectancyR, 1.218);
  // 순차 복리: 1 → 1.0984 → 1.0242 → 1.125 → 1.2366 → 최종 낙폭은 패자 -5.16% 구간
  assert.equal(m.mdd, -5.16);
  assert.equal(m.foldsTotal, 4);
  assert.equal(m.foldsPositive, 2, '1창(01-05·01-12 양+)·3창(02-02 양+) = 2창 양(+), 2창(패자)·4창(거래 0) 제외');
  assert.deepEqual(m.folds.map((f) => f.positive), [true, false, true, false]);
  assert.equal(m.costPct, 0.41);
  assert.equal(m.cost2xPct, 0.82);
});

test('simulateSingleStock: 거래에 riskPct(초기 손절 거리 %)가 기록된다', () => {
  const bars = makeSyntheticBars(120);
  const series = precomputeIndicatorSeries(bars);
  const trades = simulateSingleStock({ code: 'T', name: '테스트', market: 'KR' }, bars, STRATEGY, { series });
  assert.ok(trades.length > 0);
  assert.equal(trades[0].riskPct, 5);
});

test('runOosBacktest: 5년 일봉을 공통 달력 70/30 으로 나눠 OOS 지표·판정을 반환한다', async () => {
  const bars = makeSyntheticBars(900);
  const calls = [];
  const report = await runOosBacktest({
    targets: [{ code: '000001', name: '합성종목', market: 'KR', symbol: '000001.KS' }],
    strategy: STRATEGY,
    fetchYahooChart: async (symbol, range) => { calls.push({ symbol, range }); return { bars }; },
    parseChart: (raw) => ({ bars: raw.bars }),
  });
  assert.deepEqual(calls, [{ symbol: '000001.KS', range: '5y' }]);
  assert.equal(report.ok, true);
  assert.equal(report.mode, 'oos');
  // 분할 검증: 워밍업 60주 제외 평가 구간 840 의 70% = 588(IS) / 252(OOS)
  assert.equal(report.split.totalDates, 900);
  assert.equal(report.split.warmupBars, 60);
  assert.equal(report.split.isBars, 588);
  assert.equal(report.split.oosBars, 252);
  assert.ok(report.split.isEndDate < report.split.oosStartDate, 'IS 종료일 < OOS 시작일');
  assert.equal(report.split.oosEndDate, bars[bars.length - 1].date);
  // 비용 모델
  assert.equal(report.costModel.costPct, 0.41);
  assert.equal(report.costModel.cost2xPct, 0.82);
  // 지표
  assert.ok(report.trades >= 8, `OOS 거래 ${report.trades}`);
  assert.equal(report.entryDays, report.trades, '합성 시계열은 거래마다 다른 진입일');
  assert.ok(report.winRate > 0 && report.winRate <= 100);
  assert.ok(report.pf > 0);
  assert.ok(report.pf2x <= report.pf, '2배 비용 PF 는 기본 비용 PF 보다 크지 않다');
  assert.equal(typeof report.expectancyR, 'number');
  assert.ok(report.mdd <= 0);
  assert.equal(report.folds.length, 4);
  assert.equal(report.foldsPositive, report.folds.filter((f) => f.positive).length);
  assert.equal(report.testedStocksCount, 1);
  assert.equal(report.timedOut, false);
  assert.deepEqual(report.reasonCodes, classifyOosVerdict(report).reasonCodes);
  assert.equal(report.verdict, 'ADOPT');
  // 기존 1년 백테스트 지표도 함께 검증 가능(참고용 IS)
  assert.ok(report.isMetrics.trades > 0);
  assert.equal(report.thresholds.minOosTrades, 8);
  assert.equal(report.thresholds.minOosPf, 1.15);
});

test('runOosBacktest: 조회 타임아웃 → timedOut·HOLD(실주문 차단용) 반환', async () => {
  const report = await runOosBacktest({
    targets: [{ code: '000001', name: '합성종목', market: 'KR', symbol: '000001.KS' }],
    strategy: STRATEGY,
    fetchYahooChart: async () => { throw new Error('oos_timeout'); },
    parseChart: (raw) => ({ bars: raw.bars }),
  });
  assert.equal(report.ok, true);
  assert.equal(report.timedOut, true);
  assert.equal(report.verdict, 'HOLD');
  assert.deepEqual(report.reasonCodes, ['OOS_TIMEOUT']);
  assert.equal(report.testedStocksCount, 0);
  assert.equal(report.errors.length, 1);
});

test('runOosBacktest: 봉이 부족하면 데이터 부족 HOLD, 종목은 최대 8개까지만 조회한다', async () => {
  const shortBars = makeSyntheticBars(50);
  const shortReport = await runOosBacktest({
    targets: [{ code: '000001', name: '짧은종목', market: 'KR', symbol: '000001.KS' }],
    strategy: STRATEGY,
    fetchYahooChart: async () => ({ bars: shortBars }),
    parseChart: (raw) => ({ bars: raw.bars }),
  });
  assert.equal(shortReport.verdict, 'HOLD');
  assert.equal(shortReport.reasonCodes.includes('OOS_FAILED'), true);
  assert.equal(shortReport.testedStocksCount, 0);

  const bars = makeSyntheticBars(900);
  let fetchCount = 0;
  const many = Array.from({ length: 20 }, (_, i) => ({ code: String(100000 + i), name: `종목${i}`, market: 'KR', symbol: `${100000 + i}.KS` }));
  const capped = await runOosBacktest({
    targets: many,
    strategy: STRATEGY,
    fetchYahooChart: async () => { fetchCount += 1; return { bars }; },
    parseChart: (raw) => ({ bars: raw.bars }),
  });
  assert.equal(fetchCount, OOS_GATE_RULES.maxTargets, '종목 수 안전 가드(최대 8개)');
  assert.equal(capped.testedStocksCount, 8);
  assert.ok(capped.trades >= 8);
});

test('runOosBacktest: 한 종목이 실패해도 나머지로 계속 계산한다(부분 실패 격리)', async () => {
  const bars = makeSyntheticBars(900);
  const targets = [
    { code: '000001', name: '실패종목', market: 'KR', symbol: '000001.KS' },
    { code: '000002', name: '성공종목', market: 'KR', symbol: '000002.KS' },
  ];
  const report = await runOosBacktest({
    targets,
    strategy: STRATEGY,
    fetchYahooChart: async (symbol) => {
      if (symbol === '000001.KS') throw new Error('HTTP 500');
      return { bars };
    },
    parseChart: (raw) => ({ bars: raw.bars }),
  });
  assert.equal(report.testedStocksCount, 1);
  assert.equal(report.errors.length, 1);
  assert.ok(report.trades >= 8);
  assert.ok(report.verdict === 'ADOPT' || report.verdict === 'HOLD' || report.verdict === 'FAIL');
  // 기존 evaluateTradeMetrics 가 이 응답과 무관하게 깨지지 않는다(회귀)
  assert.ok(evaluateTradeMetrics([]).metrics);
});
