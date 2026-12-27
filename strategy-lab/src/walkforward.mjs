// strategy-lab/src/walkforward.mjs — ② 워크포워드(70/30) 분리 검증
// - 공통 달력(벤치마크 거래일) 기준으로 In-Sample 70% / Out-of-Sample 30% 분할.
// - 워밍업 200봉(SMA200·국면 판정) 이후부터 평가한다.
// - 파라미터 선택은 IS만 사용하고, OOS 구간을 folds개 블록으로 나눠 폴드별 일관성을 본다.
import { makeRegimeLookup } from './regime.mjs';
import { runBacktest, computeMetrics, DEFAULT_FILTERS } from './backtest.mjs';

export function computeSplit(benchmarkInd, { isRatio = 0.7, warmupBars = 200 } = {}) {
  const dates = benchmarkInd.dates;
  const n = dates.length;
  const start = Math.min(warmupBars, Math.max(0, n - 60));
  const aw = Math.max(0, n - start);                 // 평가 가능 거래일 수
  const isCount = Math.floor(aw * isRatio);
  const splitIdx = start + isCount;                  // OOS 첫 인덱스
  const splitDate = dates[Math.min(splitIdx, n - 1)];
  return {
    isStartDate: dates[start], isEndDate: dates[Math.max(start, splitIdx - 1)],
    splitDate, oosStartDate: splitDate, oosEndDate: dates[n - 1],
    isBars: isCount, oosBars: Math.max(0, n - splitIdx), isRatio, warmupBars, benchmarkIndex: { start, splitIdx, n },
  };
}

/** 종목 시리즈에서 [startDate, endDate] 인덱스 창(마지막 봉은 endDate 이하) */
export function windowIdx(ind, startDate, endDate) {
  let s = -1, e = -1;
  for (let i = 0; i < ind.n; i++) {
    if (s < 0 && ind.dates[i] >= startDate) s = i;
    if (ind.dates[i] <= endDate) e = i;
  }
  if (s < 0) s = ind.n - 1;
  if (e < s) e = s;
  return { startIdx: s, endIdx: e };
}

/** 전 종목 공통 인덱스 창 맵 */
export function buildWindows(priceData, startDate, endDate, symbols) {
  const startIdxBySymbol = {}, endIdxBySymbol = {};
  for (const sym of symbols) {
    const w = windowIdx(priceData.series[sym].ind, startDate, endDate);
    startIdxBySymbol[sym] = w.startIdx; endIdxBySymbol[sym] = w.endIdx;
  }
  return { startIdxBySymbol, endIdxBySymbol };
}

/** 종목별 국면 조회 맵(날짜→국면) 생성 */
export function buildRegimeMaps(priceData, regimeByBenchmark) {
  // regimeByBenchmark: {'KR': regimeSeries, 'US': regimeSeries}
  const maps = {};
  for (const [sym, s] of Object.entries(priceData.series)) {
    const rs = s.market === 'US' ? regimeByBenchmark.US : regimeByBenchmark.KR;
    const lookup = makeRegimeLookup(rs);
    const m = new Map();
    for (const d of s.ind.dates) m.set(d, lookup(d));
    maps[sym] = m;
  }
  return maps;
}

/** 구간 백테스트(내부 공용) */
export function backtestWindow({ strategy, params, priceData, startDate, endDate, regimeBySymbol, slippageMultiplier = 1, symbols }) {
  const targets = symbols || priceData.universe;
  const { startIdxBySymbol, endIdxBySymbol } = buildWindows(priceData, startDate, endDate, targets);
  // 종목별 창이 비어 있으면 제외
  const usable = targets.filter((s) => endIdxBySymbol[s] - startIdxBySymbol[s] >= 5);
  return runBacktest({ strategy, params, priceData, startIdxBySymbol, endIdxBySymbol, startDate, endDate, regimeBySymbol, slippageMultiplier, symbols: usable });
}

/** OOS 구간을 folds 블록으로 나눠 폴드별 검증(선택된 파라미터를 미래 블록에 적용) */
export function walkForward({ strategy, params, priceData, benchmarkInd, regimeBySymbol, isRatio = 0.7, folds = 3 }) {
  const split = computeSplit(benchmarkInd, { isRatio });
  const oosDates = benchmarkInd.dates.filter((d) => d >= split.oosStartDate);
  const per = Math.max(1, Math.floor(oosDates.length / folds));
  const blocks = [];
  for (let k = 0; k < folds; k++) {
    const s = oosDates[k * per];
    const e = k === folds - 1 ? oosDates[oosDates.length - 1] : oosDates[(k + 1) * per - 1];
    if (!s || !e) continue;
    const r = backtestWindow({ strategy, params, priceData, startDate: s, endDate: e, regimeBySymbol });
    blocks.push({
      fold: k + 1, startDate: s, endDate: e,
      trades: r.metrics.trades, expectancyR: r.metrics.expectancyR, expectancyPct: r.metrics.expectancyPct,
      profitFactor: r.metrics.profitFactor, winRatePct: r.metrics.winRatePct, totalReturnPct: r.metrics.totalReturnPct,
      mddPct: r.metrics.mddPct, positive: r.metrics.trades > 0 && r.metrics.expectancyR > 0,
      tradeList: r.trades,
    });
  }
  const withTrades = blocks.filter((b) => b.trades > 0);
  const positiveFolds = withTrades.filter((b) => b.positive).length;
  const summary = {
    folds: blocks.length,
    foldsWithTrades: withTrades.length,
    positiveFolds,
    positiveFoldRate: withTrades.length ? +(positiveFolds / withTrades.length).toFixed(2) : 0,
    meanExpectancyR: withTrades.length ? +(withTrades.reduce((a, b) => a + b.expectancyR, 0) / withTrades.length).toFixed(3) : 0,
    worstExpectancyR: withTrades.length ? Math.min(...withTrades.map((b) => b.expectancyR)) : 0,
    totalTrades: withTrades.reduce((a, b) => a + b.trades, 0),
    allTrades: withTrades.flatMap((b) => b.tradeList),
  };
  return { split, blocks, summary };
}

/** 워크포워드 요약 지표(폴드 거래 합산 지표) */
export function foldAggregateMetrics(summary, opts = {}) {
  return computeMetrics(summary.allTrades, opts);
}

/**
 * 확장 윈도우(expanding) 워크포워드 — 전체 평가 구간을 blocks+1로 나눠,
 * 각 블록 k=1..blocks은 "그 이전 데이터만"으로 업그레이드 파라미터를 다시 고른 뒤(IS) 다음 블록(미래)에서 검증한다.
 * 검증 블록은 상승장·하락장·고변동성을 모두 포함하므로 폴드 일관성이 의미 있다.
 * @param {object} args {strategy, priceData, benchmarkInd, regimeBySymbol, blocks, warmupBars, searchFn}
 *   searchFn({trainStartDate, trainEndDate}) → {bestParams, bestIsMetrics, candidatesEvaluated}
 */
export function expandingWalkForward({ strategy, priceData, benchmarkInd, regimeBySymbol, blocks = 3, warmupBars = 200, endDate = null, searchFn }) {
  const dates = benchmarkInd.dates;
  const start = Math.min(warmupBars, Math.max(0, dates.length - 60));
  // endDate를 주면 그 날짜 이하로만 평가한다(예: 최종 홀드아웃 OOS 이전, IS 구간 내부만 → 홀드아웃 오염 방지)
  const evalDates = (endDate ? dates.slice(start).filter((d) => d <= endDate) : dates.slice(start));
  const per = Math.floor(evalDates.length / (blocks + 1));
  const folds = [];
  for (let k = 1; k <= blocks; k++) {
    const testStartDate = evalDates[k * per];
    const testEndDate = k === blocks ? evalDates[evalDates.length - 1] : evalDates[(k + 1) * per - 1];
    const trainStartDate = evalDates[0];
    const trainEndDate = evalDates[k * per - 1];
    if (!testStartDate || !testEndDate || testEndDate < testStartDate) continue;
    const search = searchFn({ trainStartDate, trainEndDate });
    const test = backtestWindow({ strategy, params: search.bestParams, priceData, startDate: testStartDate, endDate: testEndDate, regimeBySymbol });
    folds.push({
      fold: k, trainStartDate, trainEndDate, testStartDate, testEndDate,
      params: search.bestParams, trainExpectancyR: search.bestIsMetrics?.expectancyR ?? null,
      trainTrades: search.bestIsTrades || [],
      trades: test.trades, metrics: test.metrics,
      positive: test.metrics.trades > 0 && test.metrics.expectancyR > 0,
    });
  }
  const allTrades = folds.flatMap((f) => f.trades).sort((a, b) => String(a.entryDate).localeCompare(String(b.entryDate)));
  const withTrades = folds.filter((f) => f.metrics.trades > 0);
  const positiveFolds = folds.filter((f) => f.positive).length;
  const pooled = computeMetrics(allTrades, { startDate: folds[0]?.testStartDate, endDate: folds[folds.length - 1]?.testEndDate });
  return {
    folds: folds.map(({ trades, trainTrades, ...rest }) => ({ ...rest, trainTrades })),
    allTrades,
    pooled,
    summary: {
      folds: folds.length,
      foldsWithTrades: withTrades.length,
      positiveFolds,
      positiveFoldRate: folds.length ? +(positiveFolds / folds.length).toFixed(2) : 0,
      meanExpectancyR: withTrades.length ? +(withTrades.reduce((a, f) => a + f.metrics.expectancyR, 0) / withTrades.length).toFixed(3) : 0,
      worstExpectancyR: withTrades.length ? Math.min(...withTrades.map((f) => f.metrics.expectancyR)) : 0,
      totalTrades: allTrades.length,
      testStartDate: folds[0]?.testStartDate || null,
      testEndDate: folds[folds.length - 1]?.testEndDate || null,
    },
  };
}

export { DEFAULT_FILTERS };
