// strategy-lab/src/backtest.mjs — 이벤트 드리븐 일봉 백테스트 엔진 (룩어헤드 차단)
// 규약:
//  - 신호는 i번 봉 종가까지의 지표(series[i])로만 판정하고, 체결은 i+1번 봉 시가(open[i+1])에 한다.
//  - 손절/목표가 같은 봉 안에 함께 닿으면 보수적으로 손절을 먼저 체결한다.
//  - 갭 시가가 손절/목표를 넘으면 시가로 체결한다(갭 손절은 더 불리, 갭 상승 목표는 시가).
//  - 비용: config.COST_MODEL (수수료 0.015%/측, 거래세 0.18% 매도(KR), 슬리피지 0.10%/측) → 왕복 차감.
//  - 1차 목표(sellTargetPct)에서 50% 분할익절, 잔여 50%는 최종 목표(takeProfitPct)·손절·트레일·최대보유·기간종료로 청산.
import { buildIndicatorSeries } from './indicators.mjs';
import { roundTripCostPct } from './config.mjs';
import { mulberry32 } from './montecarlo.mjs';
import { evalSignalFamily } from './signals-v2.mjs';
import { isCanonType, evalCanonSignal, simulateCanonSymbol } from './signals-canon.mjs';

/** 가격 캐시 JSON → 종목별 지표 시리즈 준비(지표는 전체 기간으로 1회 계산 → 구간 창은 인덱스로 자른다) */
export function preparePriceData(priceJson, { symbols } = {}) {
  const out = { meta: priceJson.meta, benchmarks: priceJson.benchmarks || [], universe: [], series: {} };
  for (const [symbol, item] of Object.entries(priceJson.series || {})) {
    if (symbols && !symbols.includes(symbol)) continue;
    const ind = buildIndicatorSeries(item.bars);
    out.series[symbol] = { symbol, name: item.name || symbol, market: item.market || (symbol.startsWith('^') ? 'BENCH' : 'KR'), ind };
    if (!symbol.startsWith('^')) out.universe.push(symbol);
  }
  return out;
}

export const DEFAULT_FILTERS = Object.freeze({
  regime60: false, bullCandle: false, minAdx: 0, atrDynamic: false,
  atrStopMult: 2.3, atrTp1Mult: 1.6, atrTp2Mult: 3.8,
  splitBreakeven: false, trailPct: 0, closeStop: false, maxHoldDays: 20,
});

/** 신호 판정 — i 시점까지의 정보만 사용 */
export function signalAt(ind, i, p) {
  if (i < 1 || i >= ind.n) return false;
  // 정통 퀀트 원형(2026-12-27): CANON_* 은 정통 규칙 전용 모듈로 위임(신호는 i봉 종가까지의 정보만)
  if (p && isCanonType(p.signalType)) return evalCanonSignal(ind, i, p);
  // 확장 시그널 엔진(진화 루프 후보): signalType 이 있으면 화이트리스트 DSL로 위임
  if (p && p.signalType && String(p.signalType).toUpperCase() !== 'MA_RSI') {
    return evalSignalFamily(ind, i, p);
  }
  const c = ind.close[i], o = ind.open[i], prevC = ind.close[i - 1];
  const ma5 = ind.sma5[i], ma20 = ind.sma20[i], ma60 = ind.sma60[i];
  const rsi = ind.rsi14[i];
  const vol = ind.vol[i];
  const avgVol = ind.avgVol20[i];
  if (!(c > 0) || ma5 === null || ma20 === null || rsi === null || avgVol === null) return false;
  const maRule = String(p.maRule || 'PRICE_NEAR_MA20').toUpperCase();
  const band = Math.max(0.2, Number(p.buyBandPct) || 2);
  let maPass;
  if (maRule === 'GOLDEN_CROSS') {
    const p5 = ind.sma5[i - 1], p20 = ind.sma20[i - 1];
    maPass = p5 !== null && p20 !== null && p5 <= p20 && ma5 > ma20;
  } else if (maRule === 'MA5_ABOVE_MA20') {
    maPass = ma5 > ma20 && c >= ma5 * 0.99;
  } else {
    const dist = ((c - ma20) / ma20) * 100;
    maPass = Math.abs(dist) <= band && c >= ma20 * (1 - band / 100);
  }
  if (!maPass) return false;
  if (rsi < Number(p.rsiMin) || rsi > Number(p.rsiMax)) return false;
  const volRatio = vol / avgVol;
  if (volRatio < (Number(p.volumeRatio) || 0)) return false;

  const qf = { ...DEFAULT_FILTERS, ...(p.filters || {}) };
  if (qf.regime60) {
    const ma20Prev5 = i >= 5 ? ind.sma20[i - 5] : null;
    if (!(ma60 !== null && c > ma60 && ma20Prev5 !== null && ma20 > ma20Prev5)) return false;
  }
  if (qf.bullCandle && !(c > o && c >= prevC)) return false;
  if (qf.minAdx > 0 && !(ind.adx14[i] !== null && ind.adx14[i] >= qf.minAdx)) return false;
  return true;
}

const W = 0.5;

/**
 * 단일 종목 구간 시뮬레이션.
 * @param {object} ind buildIndicatorSeries 결과(전체 기간)
 * @param {object} p   파라미터 {maRule,rsiMin,rsiMax,volumeRatio,buyBandPct,stopLossPct,sellTargetPct,takeProfitPct,filters}
 * @param {object} opts {symbol, market:'KR'|'US', startIdx, endIdx, regimeByDate, slippageMultiplier=1, costPct}
 */
export function simulateSymbol(ind, p, opts = {}) {
  // 정통 퀀트 원형(2026-12-27): 전용 체결·청산 규칙(장중 매수스톱·신호 청산 등)으로 위임
  if (p && isCanonType(p.signalType)) return simulateCanonSymbol(ind, p, opts);
  const trades = [];
  const startIdx = Math.max(1, Number.isFinite(opts.startIdx) ? opts.startIdx : 1);
  const endIdx = Math.min(ind.n - 1, Number.isFinite(opts.endIdx) ? opts.endIdx : ind.n - 1);
  if (endIdx - startIdx < 5) return trades;
  const market = opts.market || 'KR';
  const costPct = Number.isFinite(opts.costPct) ? opts.costPct : roundTripCostPct(market, opts.slippageMultiplier || 1);
  const qf = { ...DEFAULT_FILTERS, ...(p.filters || {}) };
  const slPct = Math.max(0.5, Number(p.stopLossPct) || 4.5);
  const tp1Pct = Math.max(0.5, Number(p.sellTargetPct) || slPct * 2);
  const tp2Pct = Math.max(tp1Pct, Number(p.takeProfitPct) || tp1Pct * 2);
  const maxHold = Math.max(2, Math.round(qf.maxHoldDays || 20));
  const regimeByDate = opts.regimeByDate || null;
  const symbol = opts.symbol || '';

  let i = startIdx;
  while (i < endIdx) {
    if (!signalAt(ind, i, p)) { i++; continue; }
    const entryIdx = i + 1;
    if (entryIdx > endIdx) break;
    const entryPrice = ind.open[entryIdx];
    if (!(entryPrice > 0)) { i++; continue; }

    // ATR 동적 손절·목표(atrDynamic) — 신호 시점 ATR%만 사용
    let sl = slPct, t1 = tp1Pct, t2 = tp2Pct;
    if (qf.atrDynamic && ind.atrPct[i] !== null) {
      const atr = ind.atrPct[i];
      sl = Math.min(20, Math.max(1, atr * qf.atrStopMult));
      t1 = Math.max(sl, atr * qf.atrTp1Mult);
      t2 = Math.max(t1, atr * qf.atrTp2Mult);
    }
    const stopLevel = entryPrice * (1 - sl / 100);
    let curStop = stopLevel;
    const tp1Level = entryPrice * (1 + t1 / 100);
    const tp2Level = entryPrice * (1 + t2 / 100);
    let tp1Done = false, tp1Price = null, tp1Idx = null;
    let exitPrice = null, exitIdx = null, exitReason = null;
    let peak = entryPrice;

    for (let j = entryIdx; j <= endIdx; j++) {
      const o = ind.open[j], h = ind.high[j], l = ind.low[j], c = ind.close[j];
      // 1) 시가 갭
      if (o <= curStop) { exitPrice = o; exitIdx = j; exitReason = tp1Done ? 'STOP_GAP' : 'STOP_GAP'; break; }
      if (o >= tp2Level) { exitPrice = o; exitIdx = j; exitReason = 'TP2_GAP'; break; }
      if (!tp1Done && o >= tp1Level) {
        tp1Done = true; tp1Price = o; tp1Idx = j;
        if (qf.splitBreakeven) curStop = Math.max(curStop, entryPrice);
      }
      if (tp1Done) {
        // 2) 잔여분: 장중 손절(보수적 우선) → 최종 목표
        if (l <= curStop) { exitPrice = curStop; exitIdx = j; exitReason = 'STOP_AFTER_TP1'; break; }
        if (h >= tp2Level) { exitPrice = tp2Level; exitIdx = j; exitReason = 'TP2'; break; }
      } else {
        // 2) 장중 손절 먼저(보수적) → 1차 목표 → 같은 봉 최종 목표
        if (l <= curStop) { exitPrice = curStop; exitIdx = j; exitReason = 'STOP'; break; }
        if (h >= tp1Level) {
          tp1Done = true; tp1Price = tp1Level; tp1Idx = j;
          if (qf.splitBreakeven) curStop = Math.max(curStop, entryPrice);
          if (h >= tp2Level) { exitPrice = tp2Level; exitIdx = j; exitReason = 'TP2'; break; }
        }
      }
      peak = Math.max(peak, h);
      // 3) 트레일링(종가 기준)
      if (qf.trailPct > 0 && c <= peak * (1 - qf.trailPct / 100)) { exitPrice = c; exitIdx = j; exitReason = 'TRAIL'; break; }
      // 4) 종가 손절
      if (qf.closeStop && c <= curStop) { exitPrice = c; exitIdx = j; exitReason = 'CLOSE_STOP'; break; }
      // 5) 최대 보유일
      if (j - entryIdx >= maxHold) { exitPrice = c; exitIdx = j; exitReason = 'MAX_HOLD'; break; }
    }
    if (exitIdx === null) { exitIdx = endIdx; exitPrice = ind.close[endIdx]; exitReason = 'END_OF_WINDOW'; }

    const r1 = tp1Done ? ((tp1Price / entryPrice) - 1) * 100 : null;
    const r2 = ((exitPrice / entryPrice) - 1) * 100;
    const grossRetPct = tp1Done ? W * r1 + (1 - W) * r2 : r2;
    const netRetPct = grossRetPct - costPct;
    const entryDate = ind.dates[entryIdx], exitDate = ind.dates[exitIdx];
    trades.push({
      symbol, strategyId: p.id || null,
      signalIdx: i, entryIdx, exitIdx,
      signalDate: ind.dates[i], entryDate, exitDate,
      entryPrice: +entryPrice.toFixed(4), exitPrice: +exitPrice.toFixed(4),
      tp1Price: tp1Done ? +tp1Price.toFixed(4) : null, tp1Date: tp1Done ? ind.dates[tp1Idx] : null,
      stopPct: +sl.toFixed(2), tp1Pct: +t1.toFixed(2), tp2Pct: +t2.toFixed(2),
      grossRetPct: +grossRetPct.toFixed(3), retPct: +netRetPct.toFixed(3),
      retR: +(netRetPct / sl).toFixed(3),
      holdDays: exitIdx - entryIdx,
      exitReason,
      regime: regimeByDate ? (regimeByDate.get(entryDate) || null) : null,
      partial: tp1Done,
    });
    i = exitIdx + 1; // 청산 다음 봉부터 재진입 탐색(중복 보유 금지)
  }
  return trades;
}

// ───────────────────────── 신호일 군집 부트스트랩 CI (2026-12-31 TD9 고도화 이식) ─────────────────────────
// 같은 날 발생한 신호는 서로 상관돼 있다(패닉일 군집). 거래를 iid로 재표본하면 불확실성을
// 과소평가하므로, 거래가 아니라 **신호일(signalDate) 전체**를 재표본하는 군집 부트스트랩으로
// 기대값(거래당 순손익률 평균)의 95% 구간을 낸다. 첨부 `TD9 백테스트 세부 코드` backtest.py `metrics` 이식.
//  - 군집 키: signalDate(없으면 entryDate 폴백 — 구 거래 객체·인트라데이 호환)
//  - 신호일이 10일 이하이면 CI 미산출(null), signalDays 는 항상 기록
//  - 기존 필드는 그대로 두고 clusterBootCiLow / clusterBootCiHigh / signalDays / clusterBootPLe0 만 추가(무파괴)
export const CLUSTER_BOOT_DEFAULTS = Object.freeze({ runs: 1000, seed: 20261231, minSignalDays: 11 });

function _sortedQuantile(sorted, q) {
  if (!sorted.length) return null;
  const pos = (sorted.length - 1) * q;
  const lo = Math.floor(pos), hi = Math.ceil(pos);
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (pos - lo);
}

/**
 * 신호일 군집 부트스트랩: signalDate 군집을 통째로 복원추출(1,000회)해 평균 retPct 의 95% CI 계산.
 * @param {Array} trades 거래 목록(retPct, signalDate|entryDate)
 * @param {object} opts {runs=1000, seed=20261231, minSignalDays=11}
 */
export function signalDateClusterBootstrap(trades, opts = {}) {
  const cfg = { ...CLUSTER_BOOT_DEFAULTS, ...opts };
  const list = (Array.isArray(trades) ? trades : []).filter((t) => t && Number.isFinite(Number(t.retPct)));
  const groups = new Map();
  for (const t of list) {
    const rawKey = t.signalDate || t.entryDate || t.signalIdx || '';
    const key = String(rawKey).slice(0, 10);
    if (!key) continue;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(Number(t.retPct));
  }
  const clusters = [...groups.values()];
  const signalDays = clusters.length;
  const out = {
    clusterBootCiLow: null, clusterBootCiHigh: null, signalDays,
    clusterBootPLe0: null, clusterBootValid: false,
    clusterBootRuns: cfg.runs, clusterBootSeed: cfg.seed,
  };
  if (!list.length || signalDays < cfg.minSignalDays) return out;
  const rand = mulberry32(cfg.seed >>> 0);
  const means = new Array(cfg.runs);
  for (let r = 0; r < cfg.runs; r++) {
    let sum = 0, cnt = 0;
    for (let c = 0; c < signalDays; c++) {
      const cl = clusters[Math.floor(rand() * signalDays)];
      for (let k = 0; k < cl.length; k++) { sum += cl[k]; cnt++; }
    }
    means[r] = cnt > 0 ? sum / cnt : 0;
  }
  means.sort((a, b) => a - b);
  out.clusterBootCiLow = +_sortedQuantile(means, 0.025).toFixed(3);
  out.clusterBootCiHigh = +_sortedQuantile(means, 0.975).toFixed(3);
  out.clusterBootPLe0 = +(means.filter((m) => m <= 0).length / cfg.runs).toFixed(4);
  out.clusterBootValid = true;
  return out;
}

/** 통계 지표(거래 목록 기준). equity: 청산 순서대로 등가중(positionWeight) 복리 근사. */
export function computeMetrics(trades, opts = {}) {
  const list = Array.isArray(trades) ? trades.slice() : [];
  const w = Number.isFinite(opts.positionWeight) ? opts.positionWeight : 0.2;
  const startDate = opts.startDate || null, endDate = opts.endDate || null;
  const days = startDate && endDate ? Math.max(1, (new Date(endDate) - new Date(startDate)) / 86400000) : null;
  const years = days ? days / 365.25 : null;
  if (!list.length) {
    return {
      trades: 0, wins: 0, winRatePct: 0, avgWinPct: 0, avgLossPct: 0, payoffRatio: 0, profitFactor: 0,
      expectancyPct: 0, expectancyR: 0, totalReturnPct: 0, mddPct: 0, sharpe: 0, sortino: 0, calmar: 0,
      cagrPct: 0, avgHoldDays: 0, profitConcentrationPct: 0, maxSymbolSharePct: 0, exitReasons: {},
      years, equityCurve: [{ date: startDate, equity: 1 }],
      clusterBootCiLow: null, clusterBootCiHigh: null, signalDays: 0, clusterBootPLe0: null,
    };
  }
  const byExit = list.slice().sort((a, b) => String(a.exitDate).localeCompare(String(b.exitDate)) || a.exitIdx - b.exitIdx);
  let equity = 1, peak = 1, mdd = 0;
  const curve = [{ date: startDate, equity: 1 }];
  for (const t of byExit) {
    equity *= 1 + w * (t.retPct / 100);
    peak = Math.max(peak, equity);
    mdd = Math.min(mdd, equity / peak - 1);
    curve.push({ date: t.exitDate, equity: +equity.toFixed(4) });
  }
  const rets = list.map((t) => t.retPct);
  const n = rets.length;
  const wins = rets.filter((r) => r > 0);
  const losses = rets.filter((r) => r <= 0);
  const sumWin = wins.reduce((a, b) => a + b, 0);
  const sumLoss = losses.reduce((a, b) => a + b, 0);
  const mean = rets.reduce((a, b) => a + b, 0) / n;
  const sd = n > 1 ? Math.sqrt(rets.reduce((a, b) => a + (b - mean) ** 2, 0) / (n - 1)) : 0;
  const ds = losses.length ? Math.sqrt(losses.reduce((a, b) => a + b * b, 0) / losses.length) : 0;
  const avgHold = list.reduce((a, t) => a + (t.holdDays || 0), 0) / n;
  const tradesPerYear = years ? n / years : null;
  const sharpe = sd > 0 && tradesPerYear ? (mean / sd) * Math.sqrt(tradesPerYear) : 0;
  const sortino = ds > 0 && tradesPerYear ? (mean / ds) * Math.sqrt(tradesPerYear) : 0;
  const totalReturnPct = (equity - 1) * 100;
  const cagr = years ? ((equity ** (1 / years)) - 1) * 100 : 0;
  const calmar = mdd < 0 ? cagr / Math.abs(mdd * 100) : 0;
  // 2026-12-27 수정: wins는 숫자 배열(retPct) — t.retPct 참조 버그로 수익집중도가 항상 0%로 나오던 문제
  const grossProfit = wins.reduce((a, v) => a + Math.max(0, v), 0);
  const topProfit = wins.length ? Math.max(...wins) : 0;
  const symbolCounts = {};
  for (const t of list) symbolCounts[t.symbol] = (symbolCounts[t.symbol] || 0) + 1;
  const maxSymbolShare = Math.max(...Object.values(symbolCounts)) / n;
  const exitReasons = {};
  for (const t of list) exitReasons[t.exitReason] = (exitReasons[t.exitReason] || 0) + 1;
  // 신호일 군집 부트스트랩 CI (opts.clusterBoot === false 로 끌 수 있음 · 기존 필드 무파괴)
  const clusterBoot = opts.clusterBoot === false
    ? { clusterBootCiLow: null, clusterBootCiHigh: null, clusterBootPLe0: null, signalDays: new Set(list.map((t) => String(t.signalDate || t.entryDate || t.signalIdx || '').slice(0, 10))).size }
    : signalDateClusterBootstrap(list, {
      ...(Number.isFinite(opts.clusterBootRuns) ? { runs: opts.clusterBootRuns } : {}),
      ...(Number.isFinite(opts.clusterBootSeed) ? { seed: opts.clusterBootSeed } : {}),
    });

  return {
    trades: n,
    wins: wins.length,
    winRatePct: +((wins.length / n) * 100).toFixed(1),
    avgWinPct: wins.length ? +(sumWin / wins.length).toFixed(2) : 0,
    avgLossPct: losses.length ? +(sumLoss / losses.length).toFixed(2) : 0,
    payoffRatio: losses.length && wins.length ? +((sumWin / wins.length) / Math.abs(sumLoss / losses.length)).toFixed(2) : null,
    profitFactor: sumLoss < 0 ? +(sumWin / Math.abs(sumLoss)).toFixed(2) : null, // 무손실 표본은 PF 미정의(null)
    expectancyPct: +mean.toFixed(3),
    expectancyR: +(list.reduce((a, t) => a + (t.retR || 0), 0) / n).toFixed(3),
    totalReturnPct: +totalReturnPct.toFixed(2),
    mddPct: +(mdd * 100).toFixed(2),
    sharpe: +sharpe.toFixed(2),
    sortino: +sortino.toFixed(2),
    calmar: +calmar.toFixed(2),
    cagrPct: +cagr.toFixed(2),
    avgHoldDays: +avgHold.toFixed(1),
    profitConcentrationPct: grossProfit > 0 ? +((topProfit / grossProfit) * 100).toFixed(1) : 0,
    maxSymbolSharePct: +(maxSymbolShare * 100).toFixed(1),
    exitReasons,
    exposureWeight: w,
    years: years ? +years.toFixed(2) : null,
    equityCurve: curve,
    clusterBootCiLow: clusterBoot.clusterBootCiLow,
    clusterBootCiHigh: clusterBoot.clusterBootCiHigh,
    signalDays: clusterBoot.signalDays,
    clusterBootPLe0: clusterBoot.clusterBootPLe0,
  };
}

/** 종목 묶음(strategy.market 필터) 백테스트 */
export function runBacktest({ strategy, params, priceData, startIdxBySymbol, endIdxBySymbol, startDate, endDate, regimeBySymbol, slippageMultiplier = 1, symbols }) {
  const market = String(strategy.market || 'ALL').toUpperCase();
  const all = symbols || priceData.universe;
  const targets = all.filter((sym) => {
    const s = priceData.series[sym];
    if (!s) return false;
    if (market === 'KR') return s.market === 'KR';
    if (market === 'US') return s.market === 'US';
    return true;
  });
  const allTrades = [];
  for (const sym of targets) {
    const s = priceData.series[sym];
    const trades = simulateSymbol(s.ind, { ...params, id: strategy.id }, {
      symbol: sym, market: s.market,
      startIdx: startIdxBySymbol[sym], endIdx: endIdxBySymbol[sym],
      regimeByDate: regimeBySymbol ? regimeBySymbol[sym] : null,
      slippageMultiplier,
    });
    allTrades.push(...trades);
  }
  allTrades.sort((a, b) => String(a.entryDate).localeCompare(String(b.entryDate)));
  const metrics = computeMetrics(allTrades, { startDate, endDate });
  return { trades: allTrades, metrics, symbols: targets };
}
