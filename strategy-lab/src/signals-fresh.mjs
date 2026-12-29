// strategy-lab/src/signals-fresh.mjs — 신규 가설(FRESH_*) 5종 신호·청산 엔진 (2026-12-29)
// - 목적: 기존 1,819 테스트(단기 기술적 지표·MTF·정통 원형 12개)와 "경제적 메커니즘이 다른" 일봉/주봉
//   가설을 기존 강화 게이트(v1.1)에 그대로 붙여 동일 조건(37종목×5년 일봉·동일 비용·WF+홀드아웃+MC+FDR)으로 실측.
// - 설계 출처: Arena 설계 호출은 HTTP 402(크레딧 소진)로 불가 → RULES §2 에 따라 내부 설계(문헌 출처는 후보 JSON 에 기록).
// - 기존 엔진(backtest.mjs) 계약은 signals-canon.mjs 와 동일:
//     * p.signalType 이 'FRESH_' 로 시작하면 signalAt → evalFreshSignal, simulateSymbol → simulateFreshSymbol 로 위임.
//     * 신호 판정은 i봉 종가까지의 정보만 사용(룩어헤드 차단). 체결은 원칙적으로 i+1봉 시가.
//     * 손절 없음(정통 규칙과 동일: 전량 청산, 부분익절 없음). 청산 신호 j봉 종가 판정 → j+1 시가.
//     * 비용은 config.COST_MODEL 과 동일(왕복 KR 0.41% / US 0.23%).
// - 5개 후보:
//     FRESH_LOWVOL_TREND       — 저변동성 이상 × 추세 (월간 리밸런스)
//     FRESH_RESIDUAL_MOMENTUM  — 잔차 모멘텀 (시장 베타 조정 12-1 모멘텀, 월간)
//     FRESH_TOM_SEASONALITY    — 턴오브먼스 계절성 (월말 진입·월초 3일 보유)
//     FRESH_CS_RS_WEEKLY       — 횡단면 위험조정 상대강도 (주간 리밸런스)
//     FRESH_DEFENSIVE_REGIME   — 변동성 관리 방어적 국면 전환 모멘텀 (월간)
import { roundTripCostPct } from './config.mjs';
import { ensureCanonExtras, attachCanonFeatures, isMonthEnd } from './signals-canon.mjs';

export const FRESH_TYPES = Object.freeze([
  'FRESH_LOWVOL_TREND',
  'FRESH_RESIDUAL_MOMENTUM',
  'FRESH_TOM_SEASONALITY',
  'FRESH_CS_RS_WEEKLY',
  'FRESH_DEFENSIVE_REGIME',
]);

export const FRESH_DEFAULTS = Object.freeze({
  FRESH_LOWVOL_TREND: { volWindow: 20, volRankMaxPct: 30, exitVolRankPct: 50, trendSma: 200 },
  FRESH_RESIDUAL_MOMENTUM: { lookbackDays: 252, skipDays: 21, rankMinPct: 80, exitRankPct: 50, trendSma: 200 },
  FRESH_TOM_SEASONALITY: { entryDayBeforeMonthEnd: 1, holdFirstDays: 3, trendSma: 200 },
  FRESH_CS_RS_WEEKLY: { lookbackDays: 126, volWindow: 20, rankMinPct: 90, exitRankPct: 50, trendSma: 200 },
  FRESH_DEFENSIVE_REGIME: { benchVolPctMax: 80, trendSma: 200, rocDays: 126, minRocPct: 0 },
});

const up = (v) => String(v ?? '').trim().toUpperCase();
export function isFreshType(t) { return up(t).startsWith('FRESH_'); }
const num = (v, def) => { const n = Number(v); return Number.isFinite(n) ? n : def; };
const clamp = (x, lo, hi) => Math.max(lo, Math.min(hi, x));

/** 후보 파라미터 정규화 — 화이트리스트 밖 필드는 버리고 숫자는 안전 범위로 클램프 */
export function normalizeFreshParams(input = {}) {
  const issues = [];
  const p = { ...input };
  const type = up(p.signalType || p.family);
  const out = { signalType: type, breakevenMode: 'realizedPayoff', fresh: true };
  if (!FRESH_TYPES.includes(type)) { issues.push(`unknown fresh signalType ${type}`); out.signalType = 'FRESH_LOWVOL_TREND'; }
  const t = out.signalType;
  const d = FRESH_DEFAULTS[t];
  const spec = {
    FRESH_LOWVOL_TREND: { volWindow: [10, 60], volRankMaxPct: [5, 60], exitVolRankPct: [30, 90], trendSma: [100, 250] },
    FRESH_RESIDUAL_MOMENTUM: { lookbackDays: [126, 252], skipDays: [5, 42], rankMinPct: [50, 95], exitRankPct: [20, 70], trendSma: [100, 250] },
    FRESH_TOM_SEASONALITY: { entryDayBeforeMonthEnd: [0, 3], holdFirstDays: [1, 6], trendSma: [100, 250] },
    FRESH_CS_RS_WEEKLY: { lookbackDays: [42, 252], volWindow: [10, 60], rankMinPct: [60, 95], exitRankPct: [20, 70], trendSma: [100, 250] },
    FRESH_DEFENSIVE_REGIME: { benchVolPctMax: [50, 95], trendSma: [100, 250], rocDays: [63, 252], minRocPct: [-10, 30] },
  }[t];
  for (const [k, [lo, hi]] of Object.entries(spec)) {
    const raw = Number.isFinite(Number(p[k])) ? Number(p[k]) : d[k];
    const v = clamp(raw, lo, hi);
    if (v !== raw) issues.push(`${k} clamped ${raw} → ${v}`);
    out[k] = v;
  }
  return { params: out, issues };
}

// ───────────────────────── 신규 지표(종목별 1회 계산, WeakMap 캐시) ─────────────────────────
const FRESH_EXTRAS = new WeakMap();

function weekKey(dateStr) {
  const [y, m, d] = String(dateStr).slice(0, 10).split('-').map(Number);
  const days = Math.floor((Date.UTC(y, m - 1, d) - Date.UTC(1970, 0, 5)) / 86400000);
  return Math.floor(days / 7);
}
function benchIndexLE(dates, date) {
  let lo = 0, hi = dates.length - 1, ans = -1;
  while (lo <= hi) { const mid = (lo + hi) >> 1; if (dates[mid] <= date) { ans = mid; lo = mid + 1; } else hi = mid - 1; }
  return ans;
}
function smaOf(ind, j, period) {
  const N = Math.max(2, Math.round(period));
  if (j + 1 < N) return null;
  if (N === 200 && ind.sma200) return ind.sma200[j];
  if (N === 50 && ind.sma50) return ind.sma50[j];
  if (N === 20 && ind.sma20) return ind.sma20[j];
  let s = 0; for (let k = j - N + 1; k <= j; k++) s += ind.close[k];
  return s / N;
}

/** 종목별 신규 특징(캐시). attachFreshFeatures 가 교차단면 순위·벤치마크 지표를 채운다. */
export function ensureFreshExtras(ind) {
  if (!ind || typeof ind !== 'object') return null;
  let fx = FRESH_EXTRAS.get(ind);
  if (fx) return fx;
  fx = {
    vol20: ind.vol20AnnualPct ? ind.vol20AnnualPct.slice() : new Array(ind.n).fill(null),
    vol20RankPct: new Array(ind.n).fill(null),
    rsRankPct: new Array(ind.n).fill(null),
    resMom: new Array(ind.n).fill(null),
    resMomRankPct: new Array(ind.n).fill(null),
    calTradingDayOfMonth: new Array(ind.n).fill(null),
    calTradingDaysInMonth: new Array(ind.n).fill(null),
    calWeekEnd: new Array(ind.n).fill(null),
    benchVolPct: new Array(ind.n).fill(null),
    attached: false,
  };
  FRESH_EXTRAS.set(ind, fx);
  return fx;
}

/** 잔차 모멘텀(Blitz-Huij-Martens 2011 일봉 프록시): 형성창 [i−L+1 .. i−skip] 의 시장베타·잔차수익률로
 *  정보비율(평균 잔차 / 잔차 표준편차)을 계산한다. 모든 데이터는 i봉 종가까지(룩어헤드 0). */
function computeResidualMomentum(ind, fx, benchClose, benchDates, lookback, skipDays) {
  const n = ind.n;
  const rY = new Array(n).fill(null), rX = new Array(n).fill(null);
  const bIdx = new Array(n).fill(-1);
  for (let t = 0; t < n; t++) bIdx[t] = benchIndexLE(benchDates, ind.dates[t]);
  for (let t = 1; t < n; t++) {
    if (ind.close[t - 1] > 0) rY[t] = ind.close[t] / ind.close[t - 1] - 1;
    const b0 = bIdx[t - 1], b1 = bIdx[t];
    if (b0 >= 0 && b1 >= 0 && b1 !== b0 && benchClose[b0] > 0) rX[t] = benchClose[b1] / benchClose[b0] - 1;
  }
  const L = Math.max(20, Math.round(lookback) - Math.round(skipDays));
  const skip = Math.max(1, Math.round(skipDays));
  for (let i = L + skip; i < n; i++) {
    const a = i - skip - L + 1, b = i - skip;
    let ok = true, sx = 0, sy = 0, cnt = 0;
    for (let t = a; t <= b; t++) {
      if (rX[t] === null || rY[t] === null) { ok = false; break; }
      sx += rX[t]; sy += rY[t]; cnt++;
    }
    if (!ok || cnt < L * 0.8) continue;
    const mx = sx / cnt, my = sy / cnt;
    let cov = 0, varx = 0;
    for (let t = a; t <= b; t++) { const dx = rX[t] - mx; cov += dx * (rY[t] - my); varx += dx * dx; }
    if (!(varx > 0)) continue;
    const beta = cov / varx;
    let sumE = 0; const es = new Array(cnt); let k = 0;
    for (let t = a; t <= b; t++) { const e = rY[t] - beta * rX[t]; es[k++] = e; sumE += e; }
    const meanE = sumE / cnt;
    let v = 0; for (let q = 0; q < cnt; q++) v += (es[q] - meanE) ** 2;
    const sd = Math.sqrt(v / (cnt - 1));
    if (sd > 0) fx.resMom[i] = +(meanE / sd).toFixed(5);
  }
}

/**
 * 신규 전략 특징을 priceData 전체에 붙인다(평가 전 1회).
 *  - attachCanonFeatures 를 먼저 호출(멱등) → roc126·roc252RankPct·calMonthEnd·benchRiskOn 사용.
 *  - 거래소(벤치마크) 달력 기준: 월내 거래일 순번·월내 거래일 수·주말(마지막 거래일)·벤치마크 20일 변동성 백분위.
 *  - 교차단면 백분위: 20일 실현변동성(저변동성), ROC126/변동성(위험조정 상대강도), 잔차 모멘텀.
 */
export function attachFreshFeatures(priceData) {
  attachCanonFeatures(priceData);
  const series = priceData.series || {};
  const universe = (priceData.universe || []).map((sym) => series[sym]).filter((s) => s && !String(s.symbol).startsWith('^'));
  const all = Object.values(series);
  for (const s of all) ensureFreshExtras(s.ind);

  // 1) 거래소 벤치마크 달력·변동성 백분위
  const benchMeta = {};
  for (const [mkt, sym] of [['KR', '^KS11'], ['US', '^GSPC']]) {
    const b = series[sym];
    if (!b || !b.ind) continue;
    const ind = b.ind, dates = ind.dates, n = ind.n;
    const monthCounts = {}, seen = {}, dayOfMonth = {}, daysInMonth = {}, weekEndSet = new Set();
    for (let k = 0; k < n; k++) { const m = dates[k].slice(0, 7); monthCounts[m] = (monthCounts[m] || 0) + 1; }
    for (let k = 0; k < n; k++) {
      const d = dates[k], m = d.slice(0, 7);
      seen[m] = (seen[m] || 0) + 1;
      dayOfMonth[d] = seen[m]; daysInMonth[d] = monthCounts[m];
      if (k + 1 >= n || weekKey(d) !== weekKey(dates[k + 1])) weekEndSet.add(d);
    }
    const volPctByDate = new Map();
    for (let k = 200; k < n; k++) {
      const v20 = ind.vol20AnnualPct[k];
      if (v20 === null) continue;
      const hist = [];
      for (let t = Math.max(0, k - 251); t <= k; t++) if (ind.vol20AnnualPct[t] !== null) hist.push(ind.vol20AnnualPct[t]);
      if (hist.length >= 60) volPctByDate.set(dates[k], (hist.filter((x) => x <= v20).length / hist.length) * 100);
    }
    benchMeta[mkt] = { dates, dayOfMonth, daysInMonth, weekEndSet, volPctByDate, close: ind.close };
  }

  for (const s of all) {
    const mkt = s.market === 'US' ? 'US' : 'KR';
    const bm = benchMeta[mkt];
    if (!bm) continue;
    const ind = s.ind, fx = ensureFreshExtras(ind);
    for (let i = 0; i < ind.n; i++) {
      const bi = benchIndexLE(bm.dates, ind.dates[i]);
      if (bi < 0) continue;
      const bd = bm.dates[bi];
      fx.calTradingDayOfMonth[i] = bm.dayOfMonth[bd] ?? null;
      fx.calTradingDaysInMonth[i] = bm.daysInMonth[bd] ?? null;
      fx.calWeekEnd[i] = (bd === ind.dates[i]) && bm.weekEndSet.has(bd);
      fx.benchVolPct[i] = bm.volPctByDate.has(bd) ? bm.volPctByDate.get(bd) : null;
    }
  }

  // 2) 잔차 모멘텀(종목별)
  for (const s of all) {
    if (String(s.symbol).startsWith('^')) continue;
    const mkt = s.market === 'US' ? 'US' : 'KR';
    const bm = benchMeta[mkt];
    if (!bm) continue;
    const fx = ensureFreshExtras(s.ind);
    // 후보 파라미터와 무관하게 문헌 기본값(252/21)으로 한 번 계산 — 파라미터는 월간 후보의 고정 기본값.
    computeResidualMomentum(s.ind, fx, bm.close, bm.dates, 252, 21);
  }

  // 3) 교차단면 백분위(기준일 이하 마지막 봉 값, 미래정보 없음)
  if (universe.length) {
    const dates = [...new Set(universe.flatMap((s) => s.ind.dates))].sort();
    const U = universe.length;
    const ptr = new Array(U).fill(-1);
    const fxs = universe.map((s) => ensureFreshExtras(s.ind));
    const rankVol = universe.map((s) => new Array(s.ind.n).fill(null));
    const rankRs = universe.map((s) => new Array(s.ind.n).fill(null));
    const rankRes = universe.map((s) => new Array(s.ind.n).fill(null));
    for (const d of dates) {
      for (let k = 0; k < U; k++) {
        const ind = universe[k].ind;
        while (ptr[k] + 1 < ind.n && ind.dates[ptr[k] + 1] <= d) ptr[k]++;
      }
      const vVol = [], vRs = [], vRes = [];
      for (let k = 0; k < U; k++) {
        const p = ptr[k]; if (p < 0) continue;
        const ex = ensureCanonExtras(universe[k].ind);
        const v = fxs[k].vol20[p];
        if (v !== null && v !== undefined && v > 0) vVol.push(v);
        const roc126 = ex.roc126[p];
        if (roc126 !== null && roc126 !== undefined && v !== null && v !== undefined && v > 0) vRs.push(roc126 / v);
        const rm = fxs[k].resMom[p];
        if (rm !== null && rm !== undefined) vRes.push(rm);
      }
      vVol.sort((a, b) => a - b); vRs.sort((a, b) => a - b); vRes.sort((a, b) => a - b);
      const pctRank = (arr, val) => { let c = 0; for (const x of arr) { if (x <= val) c++; else break; } return (c / arr.length) * 100; };
      for (let k = 0; k < U; k++) {
        const p = ptr[k]; if (p < 0) continue;
        const ex = ensureCanonExtras(universe[k].ind);
        const v = fxs[k].vol20[p];
        if (v !== null && v !== undefined && v > 0 && vVol.length >= 3) rankVol[k][p] = +pctRank(vVol, v).toFixed(2);
        const roc126 = ex.roc126[p];
        if (roc126 !== null && roc126 !== undefined && v !== null && v !== undefined && v > 0 && vRs.length >= 3) rankRs[k][p] = +pctRank(vRs, roc126 / v).toFixed(2);
        const rm = fxs[k].resMom[p];
        if (rm !== null && rm !== undefined && vRes.length >= 3) rankRes[k][p] = +pctRank(vRes, rm).toFixed(2);
      }
    }
    for (let k = 0; k < U; k++) {
      fxs[k].vol20RankPct = rankVol[k];
      fxs[k].rsRankPct = rankRs[k];
      fxs[k].resMomRankPct = rankRes[k];
      fxs[k].attached = true;
    }
  }
  return { universe: universe.length, freshTypes: FRESH_TYPES.length };
}

// ───────────────────────── 진입 판정 ─────────────────────────
export function evalFreshEntry(ind, i, p) {
  if (!ind || i < 1 || i >= ind.n || !p) return null;
  const type = up(p.signalType);
  if (!type.startsWith('FRESH_')) return null;
  const c = ind.close[i];
  if (!(c > 0)) return null;
  const fx = ensureFreshExtras(ind);
  const ex = ensureCanonExtras(ind);
  switch (type) {
    case 'FRESH_LOWVOL_TREND': { // FR-01: 월말, 종가>SMA200 & 20일 실현변동성 교차단면 하위 volRankMaxPct%
      if (!isMonthEnd(ind, i)) return null;
      const s = smaOf(ind, i, num(p.trendSma, 200));
      const vr = fx.vol20RankPct[i];
      if (s === null || vr === null || vr === undefined) return null;
      if (!(c > s && vr <= num(p.volRankMaxPct, 30))) return null;
      return { mode: 'next_open', leg: 'lowvol', stop: { mode: 'none' }, riskUnit: 'atr21' };
    }
    case 'FRESH_RESIDUAL_MOMENTUM': { // FR-02: 월말, 종가>SMA200 & 잔차 모멘텀 교차단면 상위 rankMinPct%
      if (!isMonthEnd(ind, i)) return null;
      const s = smaOf(ind, i, num(p.trendSma, 200));
      const rm = fx.resMomRankPct[i];
      if (s === null || rm === null || rm === undefined) return null;
      if (!(c > s && rm >= num(p.rankMinPct, 80))) return null;
      return { mode: 'next_open', leg: 'resmom', stop: { mode: 'none' }, riskUnit: 'atr21' };
    }
    case 'FRESH_TOM_SEASONALITY': { // FR-03: 월말 전 entryDayBeforeMonthEnd 번째 거래일 종가, 종가>SMA200
      const day = fx.calTradingDayOfMonth[i], dim = fx.calTradingDaysInMonth[i];
      if (day === null || dim === null) return null;
      const before = Math.round(num(p.entryDayBeforeMonthEnd, 1));
      if (day !== dim - before) return null;
      const s = smaOf(ind, i, num(p.trendSma, 200));
      if (s === null || !(c > s)) return null;
      return { mode: 'next_open', leg: 'tom', stop: { mode: 'none' }, riskUnit: 'atr1' };
    }
    case 'FRESH_CS_RS_WEEKLY': { // FR-04: 주말 종가, 종가>SMA200 & 위험조정 상대강도 교차단면 상위 rankMinPct%
      if (fx.calWeekEnd[i] !== true) return null;
      const s = smaOf(ind, i, num(p.trendSma, 200));
      const rk = fx.rsRankPct[i];
      if (s === null || rk === null || rk === undefined) return null;
      if (!(c > s && rk >= num(p.rankMinPct, 90))) return null;
      return { mode: 'next_open', leg: 'cs_rs', stop: { mode: 'none' }, riskUnit: 'atr21' };
    }
    case 'FRESH_DEFENSIVE_REGIME': { // FR-05: 월말, 벤치마크 위험선호(>SMA200) & 변동성 백분위 ≤ benchVolPctMax & 종목 추세·모멘텀
      if (!isMonthEnd(ind, i)) return null;
      const riskOn = ex.benchRiskOn?.[i];
      const vp = fx.benchVolPct[i];
      const s = smaOf(ind, i, num(p.trendSma, 200));
      const roc = ex.roc126[i];
      if (riskOn !== true || vp === null || vp === undefined || s === null || roc === null) return null;
      if (!(vp <= num(p.benchVolPctMax, 80) && c > s && roc > num(p.minRocPct, 0))) return null;
      return { mode: 'next_open', leg: 'def_regime', stop: { mode: 'none' }, riskUnit: 'atr21' };
    }
    default:
      return null;
  }
}

export function evalFreshSignal(ind, i, p) { return Boolean(evalFreshEntry(ind, i, p)); }

// ───────────────────────── 청산 판정 ─────────────────────────
export function evalFreshExit(ind, j, state, p) {
  if (!ind || j < 0 || j >= ind.n || !p) return null;
  const type = up(p.signalType);
  const fx = ensureFreshExtras(ind);
  const ex = ensureCanonExtras(ind);
  const c = ind.close[j];
  switch (type) {
    case 'FRESH_LOWVOL_TREND': {
      if (!isMonthEnd(ind, j)) return null;
      const s = smaOf(ind, j, num(p.trendSma, 200));
      const vr = fx.vol20RankPct[j];
      const ok = s !== null && vr !== null && vr !== undefined && c > s && vr <= num(p.exitVolRankPct, 50);
      return ok ? null : { when: 'next_open', reason: 'LOWVOL_REBALANCE_EXIT' };
    }
    case 'FRESH_RESIDUAL_MOMENTUM': {
      if (!isMonthEnd(ind, j)) return null;
      const s = smaOf(ind, j, num(p.trendSma, 200));
      const rm = fx.resMomRankPct[j];
      const ok = s !== null && rm !== null && rm !== undefined && c > s && rm >= num(p.exitRankPct, 50);
      return ok ? null : { when: 'next_open', reason: 'RESMOM_REBALANCE_EXIT' };
    }
    case 'FRESH_TOM_SEASONALITY': {
      const day = fx.calTradingDayOfMonth[j];
      if (day === null || j <= state.entryIdx) return null;
      const h = Math.round(num(p.holdFirstDays, 3));
      return day === h ? { when: 'next_open', reason: 'TOM_WINDOW_EXIT' } : null;
    }
    case 'FRESH_CS_RS_WEEKLY': {
      if (fx.calWeekEnd[j] !== true) return null;
      const s = smaOf(ind, j, num(p.trendSma, 200));
      const rk = fx.rsRankPct[j];
      const ok = s !== null && rk !== null && rk !== undefined && c > s && rk >= num(p.exitRankPct, 50);
      return ok ? null : { when: 'next_open', reason: 'CS_RS_REBALANCE_EXIT' };
    }
    case 'FRESH_DEFENSIVE_REGIME': {
      if (!isMonthEnd(ind, j)) return null;
      const riskOn = ex.benchRiskOn?.[j];
      const vp = fx.benchVolPct[j];
      const s = smaOf(ind, j, num(p.trendSma, 200));
      const roc = ex.roc126[j];
      const ok = riskOn === true && vp !== null && vp !== undefined && vp <= num(p.benchVolPctMax, 80) && s !== null && c > s && roc !== null && roc > num(p.minRocPct, 0);
      return ok ? null : { when: 'next_open', reason: 'DEF_REGIME_EXIT' };
    }
    default:
      return null;
  }
}

// ───────────────────────── 신규 규칙 전용 시뮬레이터 ─────────────────────────
/** 단일 종목 구간 시뮬레이션(FRESH_* 전용). signals-canon 의 simulateCanonSymbol 과 같은 계약.
 *  - 진입: next_open(신호 i봉 종가 → i+1 시가). 손절 없음. 청산 신호 j봉 종가 → j+1 시가. 부분익절 없음.
 *  - retR = 순수익률 / 위험단위(%) — atr1: 신호일 ATR14%, atr21: ATR14%×√21.
 */
export function simulateFreshSymbol(ind, p, opts = {}) {
  const trades = [];
  const startIdx = Math.max(1, Number.isFinite(opts.startIdx) ? opts.startIdx : 1);
  const endIdx = Math.min(ind.n - 1, Number.isFinite(opts.endIdx) ? opts.endIdx : ind.n - 1);
  if (endIdx - startIdx < 5) return trades;
  const market = opts.market || 'KR';
  const costPct = Number.isFinite(opts.costPct) ? opts.costPct : roundTripCostPct(market, opts.slippageMultiplier || 1);
  const symbol = opts.symbol || '';
  const regimeByDate = opts.regimeByDate || null;

  let i = startIdx;
  while (i < endIdx) {
    const sig = evalFreshEntry(ind, i, p);
    if (!sig) { i++; continue; }
    const entryIdx = i + 1;
    if (entryIdx > endIdx) break;
    const entryPrice = ind.open[entryIdx];
    if (!(entryPrice > 0)) { i++; continue; }

    let riskUnitPct = null;
    if (sig.riskUnit === 'atr21') { const a = ind.atrPct[i]; riskUnitPct = a !== null && a > 0 ? a * Math.sqrt(21) : null; }
    else { const a = ind.atrPct[i]; riskUnitPct = a !== null && a > 0 ? a : 2.0; }
    if (!(riskUnitPct > 0)) riskUnitPct = 2.0;
    riskUnitPct = Math.max(0.25, riskUnitPct);

    const state = { signalIdx: i, entryIdx, entryPrice, stopPrice: null, leg: sig.leg || null };
    let exitIdx = null, exitPrice = null, exitReason = null;
    for (let j = entryIdx; j <= endIdx; j++) {
      const ex = evalFreshExit(ind, j, state, p);
      if (ex) {
        if (ex.when === 'close') { exitIdx = j; exitPrice = ind.close[j]; exitReason = ex.reason; break; }
        if (j < endIdx) { exitIdx = j + 1; exitPrice = ind.open[j + 1]; exitReason = ex.reason; break; }
      }
    }
    if (exitIdx === null || !(exitPrice > 0)) { exitIdx = endIdx; exitPrice = ind.close[endIdx]; exitReason = 'END_OF_WINDOW'; }

    const grossRetPct = ((exitPrice / entryPrice) - 1) * 100;
    const netRetPct = grossRetPct - costPct;
    const entryDate = ind.dates[entryIdx], exitDate = ind.dates[exitIdx];
    trades.push({
      symbol, strategyId: p.id || null,
      signalIdx: i, entryIdx, exitIdx, entryDate, exitDate,
      entryPrice: +entryPrice.toFixed(4), exitPrice: +exitPrice.toFixed(4),
      tp1Price: null, tp1Date: null,
      stopPct: +riskUnitPct.toFixed(2), stopPrice: null,
      tp1Pct: null, tp2Pct: null,
      grossRetPct: +grossRetPct.toFixed(3), retPct: +netRetPct.toFixed(3),
      retR: +(netRetPct / riskUnitPct).toFixed(3),
      holdDays: exitIdx - entryIdx,
      exitReason,
      regime: regimeByDate ? (regimeByDate.get(entryDate) || null) : null,
      partial: false,
      freshLeg: sig.leg || null,
    });
    i = exitIdx + 1;
  }
  return trades;
}

/** 신규 후보 1건의 거래열 지문(중복 식별용 — loop-eval.tradeStreamSignature 와 같은 형식) */
export function freshTradeStreamSignature(trades) {
  return (trades || []).map((t) => `${t.symbol}|${t.entryDate}|${t.exitDate}|${t.retPct}`).join(';');
}
