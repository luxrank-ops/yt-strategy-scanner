// strategy-lab/src/regime.mjs — ① 시장 국면(Regime) 자동 스위치
// 국면 4분류(벤치마크 일봉, 당일 종가까지 정보만):
//   HIGH_VOLATILITY(고변동성): 20일 실현변동성의 직전 252일 내 백분위 ≥ 80%
//   BEAR(하락장): 종가 < SMA200 또는 SMA50 < SMA200 또는 60일 수익률 ≤ -8%
//   BULL(상승장): 종가 > SMA200 & SMA50 > SMA200 & 60일 수익률 > +2%
//   SIDEWAYS(횡보장): 그 외(워밍업 200봉 미만 포함)
// 전략별 국면 적합성은 "In-Sample 거래"로만 판정하고(누수 차단) Out-of-Sample에 적용한다:
//   SUITABLE(기대수익>0 & PF≥1 & 표본≥5) → 100% 투입
//   NEUTRAL(표본 부족 또는 애매)          → 50% 투입(현금 50%)
//   UNSUITABLE(기대수익≤0)               → 0% 투입(현금 100%, 휴식)
import { buildIndicatorSeries } from './indicators.mjs';

export const REGIMES = ['BULL', 'SIDEWAYS', 'BEAR', 'HIGH_VOLATILITY'];
export const REGIME_KO = { BULL: '상승장', SIDEWAYS: '횡보장', BEAR: '하락장', HIGH_VOLATILITY: '고변동성' };
// 시장 게이트(롱온리 일봉 전략 기본값): 위험 국면(하락장·고변동성)은 신규 진입 중단(현금 100%),
// 횡보장은 75%, 상승장은 100%. 단, IS 거래에서 그 국면이 SUITABLE(표본≥10·기대수익>0·PF≥1)로 입증된 전략은 100% 허용.
export const MARKET_GATE = Object.freeze({ BULL: 100, SIDEWAYS: 75, BEAR: 0, HIGH_VOLATILITY: 0 });

export function effectiveExposure(regime, fitnessEntry) {
  const gate = MARKET_GATE[regime] ?? 50;
  const fit = fitnessEntry ? fitnessEntry.exposurePct : 50;
  return Math.min(gate, fit);
}

function percentileRank(values, x) {
  if (!values.length) return 0.5;
  let below = 0;
  for (const v of values) if (v <= x) below++;
  return below / values.length;
}

/** 벤치마크 일봉([date,o,h,l,c,v]) → 날짜별 국면 */
export function classifyRegimeSeries(benchmarkBars) {
  const ind = buildIndicatorSeries(benchmarkBars);
  const n = ind.n;
  const byDate = new Map();
  const rows = [];
  const counts = Object.fromEntries(REGIMES.map((r) => [r, 0]));
  for (let i = 0; i < n; i++) {
    let regime = 'SIDEWAYS';
    let volPct = null, ret60 = null;
    if (i >= 200 && ind.sma200[i] !== null && ind.sma50[i] !== null) {
      const c = ind.close[i];
      const v20 = ind.vol20AnnualPct[i];
      const hist = [];
      for (let k = Math.max(0, i - 251); k <= i; k++) { if (ind.vol20AnnualPct[k] !== null) hist.push(ind.vol20AnnualPct[k]); }
      volPct = v20 !== null ? percentileRank(hist, v20) : null;
      ret60 = i >= 60 ? (c / ind.close[i - 60] - 1) : null;
      const highVol = volPct !== null && volPct >= 0.80;
      const bear = c < ind.sma200[i] || ind.sma50[i] < ind.sma200[i] || (ret60 !== null && ret60 <= -0.08);
      const bull = c > ind.sma200[i] && ind.sma50[i] > ind.sma200[i] && ret60 !== null && ret60 > 0.02;
      regime = highVol ? 'HIGH_VOLATILITY' : bear ? 'BEAR' : bull ? 'BULL' : 'SIDEWAYS';
    }
    byDate.set(ind.dates[i], regime);
    counts[regime]++;
    rows.push({ date: ind.dates[i], regime, close: ind.close[i], sma50: ind.sma50[i], sma200: ind.sma200[i], vol20Pct: ind.vol20AnnualPct[i], volPct, ret60 });
  }
  const last = rows[rows.length - 1] || null;
  const labeled = n - Math.min(n, 200);
  return {
    byDate, rows, dates: ind.dates,
    summary: {
      bars: n,
      labeledBars: Math.max(0, labeled),
      counts,
      share: Object.fromEntries(REGIMES.map((r) => [r, n ? +(counts[r] / n * 100).toFixed(1) : 0])),
      current: last ? last.regime : null,
      currentDate: last ? last.date : null,
      currentDetail: last ? { close: last.close, sma50: last.sma50, sma200: last.sma200, vol20Pct: last.vol20Pct, volPct: last.volPct, ret60: last.ret60 } : null,
      rule: 'VOL_PCT≥80%→HIGH_VOLATILITY / 종가<SMA200·SMA50<SMA200·60일수익≤-8%→BEAR / 종가>SMA200·SMA50>SMA200·60일수익>+2%→BULL / 그 외 SIDEWAYS',
    },
  };
}

/** 국면 지도(정렬된 날짜 목록)로 특정 날짜의 국면 조회 — 그 날짜 이전 마지막 벤치마크 거래일 사용 */
export function makeRegimeLookup(regimeSeries) {
  const rows = regimeSeries.rows;
  const dates = rows.map((r) => r.date);
  const byDate = regimeSeries.byDate;
  return (date) => {
    if (byDate.has(date)) return byDate.get(date);
    // 이진 탐색: date 이하 마지막 벤치마크 날짜
    let lo = 0, hi = dates.length - 1, ans = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (dates[mid] <= date) { ans = mid; lo = mid + 1; } else hi = mid - 1;
    }
    return ans >= 0 ? rows[ans].regime : 'SIDEWAYS';
  };
}

/** 전략 국면 적합성(거래 목록 → 국면별 성과·등급) — 반드시 IS 거래로만 호출할 것 */
export function regimeFitness(trades, { minTrades = 5 } = {}) {
  const out = {};
  for (const r of REGIMES) {
    const ts = trades.filter((t) => t.regime === r);
    const n = ts.length;
    if (!n) { out[r] = { trades: 0, status: 'NEUTRAL', exposurePct: 50, reason: '표본 없음' }; continue; }
    const wins = ts.filter((t) => t.retPct > 0);
    const sumWin = wins.reduce((a, t) => a + t.retPct, 0);
    const sumLoss = ts.filter((t) => t.retPct <= 0).reduce((a, t) => a + t.retPct, 0);
    const expR = ts.reduce((a, t) => a + (t.retR || 0), 0) / n;
    const pf = sumLoss < 0 ? sumWin / Math.abs(sumLoss) : (sumWin > 0 ? 99 : 0);
    let status = 'NEUTRAL', exposurePct = 50, reason = '';
    if (n < minTrades) { status = 'NEUTRAL'; exposurePct = 50; reason = `표본 부족(${n}<${minTrades})`; }
    else if (expR > 0 && pf >= 1.0) { status = 'SUITABLE'; exposurePct = 100; reason = '기대수익>0 & PF≥1'; }
    else { status = 'UNSUITABLE'; exposurePct = 0; reason = '기대수익≤0 → 휴식(현금)'; }
    out[r] = {
      trades: n, winRatePct: +((wins.length / n) * 100).toFixed(1), expectancyR: +expR.toFixed(3),
      expectancyPct: +(ts.reduce((a, t) => a + t.retPct, 0) / n).toFixed(3), profitFactor: +Math.min(99, pf).toFixed(2),
      status, exposurePct, reason,
    };
  }
  return out;
}

/** 국면 정책을 거래 목록에 적용(시장 게이트 × 전략 적합성 → 0% 제외, 50% 등가중 축소) */
export function applyRegimePolicy(trades, fitness) {
  const adjusted = [];
  let excluded = 0, scaled = 0;
  for (const t of trades) {
    const reg = t.regime || 'SIDEWAYS';
    const exposure = effectiveExposure(reg, fitness[reg]);
    if (exposure <= 0) { excluded++; continue; }
    if (exposure < 100) {
      const k = exposure / 100;
      adjusted.push({ ...t, retPct: +(t.retPct * k).toFixed(3), retR: +((t.retR || 0) * k).toFixed(3), regimeScaled: k });
      scaled++;
    } else adjusted.push(t);
  }
  return { trades: adjusted, excluded, scaled, kept: adjusted.length };
}

/** 국면 스위치 전후 비교(IS 적합성 → OOS 적용) */
export function regimeSwitchComparison({ isTrades, oosTrades, computeMetrics }) {
  const fitness = regimeFitness(isTrades);
  const applied = applyRegimePolicy(oosTrades, fitness);
  const before = computeMetrics(oosTrades);
  const after = computeMetrics(applied.trades);
  const exposureByRegime = Object.fromEntries(REGIMES.map((r) => [r, effectiveExposure(r, fitness[r])]));
  return {
    fitness,
    exposureByRegime,
    cashPctByRegime: Object.fromEntries(REGIMES.map((r) => [r, 100 - exposureByRegime[r]])),
    excludedTrades: applied.excluded,
    scaledTrades: applied.scaled,
    before: { trades: before.trades, expectancyR: before.expectancyR, expectancyPct: before.expectancyPct, profitFactor: before.profitFactor, winRatePct: before.winRatePct, totalReturnPct: before.totalReturnPct, mddPct: before.mddPct },
    after: { trades: after.trades, expectancyR: after.expectancyR, expectancyPct: after.expectancyPct, profitFactor: after.profitFactor, winRatePct: after.winRatePct, totalReturnPct: after.totalReturnPct, mddPct: after.mddPct },
    deltaExpectancyR: +(after.expectancyR - before.expectancyR).toFixed(3),
    deltaMddPct: +(after.mddPct - before.mddPct).toFixed(2),
  };
}
