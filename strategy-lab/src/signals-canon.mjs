// strategy-lab/src/signals-canon.mjs — 정통 퀀트 원형 12개 신호·청산 엔진 (signals-v2.mjs와 분리/호환)
// - 목적: 유튜브 매매법 복제가 아닌 "문헌·논문에 출처가 있는 검증된 정통 퀀트 원형"을
//         기존 강화 게이트(v1.1)에 그대로 붙여 동일 조건(37종목×5년 일봉·동일 비용·WF+홀드아웃+MC+FDR)으로 실측하기 위한 모듈.
// - 기존 백테스트 엔진(backtest.mjs)과의 계약:
//     * signalAt(ind, i, p)  : p.signalType 이 'CANON_' 로 시작하면 evalCanonSignal 로 위임(진입 가능 여부 bool).
//     * simulateSymbol(...)  : p.signalType 이 'CANON_' 이면 simulateCanonSymbol 로 위임(정통 규칙 전용 체결·청산).
//     * 신호 판정은 i번 봉 종가까지의 정보만 사용한다(룩어헤드 차단). 체결은 원칙적으로 i+1번 봉 시가.
//       단, 래리 윌리엄스 변동성 돌파(CQ02)는 "당일 시가 + k×전일레인지"에 걸린 장중 매수스톱을 일봉으로 근사한다
//       (트리거는 전일 종가 시점에 이미 계산 가능 → entryIdx = i+1 ≥ signalIdx+1, 룩어헤드 아님).
//     * 같은 봉에서 손절·청산신호가 함께 있으면 손절을 먼저(보수적) 처리한다.
//     * 비용은 기존 config.COST_MODEL 과 동일(왕복 KR 0.41% / US 0.23%, 슬리피지 2배 스트레스는 loop-eval.stressTrades).
//     * 청산은 신호가 난 j봉 종가 → 체결은 j+1봉 시가(보수적). CQ02만 진입 당일 종가 청산(원 규칙: 당일 청산).
//     * R 정규화: stopLossPct 대신 전략별 위험단위(risk unit) — 규칙에 손절이 있으면 그 손절폭, 없으면 신호일 ATR14% — 로 retR을 계산한다.
// - 출처·원래 규칙·일봉 프록시 한계는 candidates/quant-canon-12.json 에 함께 기록한다.
import { RSI, ATR, SMA } from 'technicalindicators';
import { alignResult } from './indicators.mjs';
import { roundTripCostPct } from './config.mjs';

export const CANON_TYPES = Object.freeze([
  'CANON_DUAL_MOMENTUM',        // CQ01 Gary Antonacci Dual Momentum (GEM 스타일)
  'CANON_VOLATILITY_BREAKOUT',  // CQ02 Larry Williams Volatility Breakout
  'CANON_RSI2',                 // CQ03 Connors RSI-2 Mean Reversion
  'CANON_TURTLE',               // CQ04 Turtle System 2 (Donchian 55 + 2N stop + 20일 저점 청산)
  'CANON_FABER_TIMING',         // CQ05 Meb Faber 10-Month / 200-Day Timing
  'CANON_TSMOM',                // CQ06 Time-Series Momentum (Moskowitz-Ooi-Pedersen 2012)
  'CANON_IBS',                  // CQ07 Internal Bar Strength Reversion (Pagonidis 2013 변형)
  'CANON_SQUEEZE_TTM',          // CQ08 Bollinger-Keltner Squeeze Breakout (TTM Squeeze, John Carter)
  'CANON_MINERVINI',            // CQ09 Minervini Trend Template + Pivot Breakout
  'CANON_DOUBLE7',              // CQ10 Connors & Alvarez Double-7s
  'CANON_ADX_PULLBACK',         // CQ11 ADX Trend Pullback to EMA20 (Linda Raschke Holy Grail)
  'CANON_REGIME_ENSEMBLE',      // CQ12 Regime-Adaptive Ensemble (추세 돌파 + 평균회귀)
]);

export const CANON_DEFAULTS = Object.freeze({
  CANON_DUAL_MOMENTUM: { cashHurdlePct: 3, rankTopPct: 10, lookbackDays: 252 },
  CANON_VOLATILITY_BREAKOUT: { k: 0.5, stopRangeMult: 0.5 },
  CANON_RSI2: { rsi2Max: 10, exitSma: 5 },
  CANON_TURTLE: { breakoutDays: 55, exitLowDays: 20, stopAtrMult: 2 },
  CANON_FABER_TIMING: { smaDays: 200 },
  CANON_TSMOM: { lookbackDays: 252, minRocPct: 0 },
  CANON_IBS: { ibsBuyBelow: 0.2, ibsSellAbove: 0.8 },
  CANON_SQUEEZE_TTM: { kcMult: 1.5, stopAtrMult: 2, exitDownBars: 2 },
  CANON_MINERVINI: { pivotDays: 20, stopPct: 8, rsRankMinPct: 70, maxFromHighPct: 25, minAboveLowPct: 30 },
  CANON_DOUBLE7: { lookbackDays: 7 },
  CANON_ADX_PULLBACK: { adxMin: 30, exitHighDays: 20 },
  CANON_REGIME_ENSEMBLE: {
    trendBreakoutDays: 55, trendExitLowDays: 20, trendStopAtrMult: 2,
    mrRsi2Max: 10, mrIbsBelow: 0.2, mrExitSma: 5, mrIbsSell: 0.8,
  },
});

const up = (v) => String(v ?? '').trim().toUpperCase();
export function isCanonType(t) { return up(t).startsWith('CANON_'); }
const num = (v, def) => { const n = Number(v); return Number.isFinite(n) ? n : def; };
const clamp = (x, lo, hi) => Math.max(lo, Math.min(hi, x));

/** 후보 파라미터 정규화 — 화이트리스트 밖 필드는 버리고 숫자는 안전 범위로 클램프 */
export function normalizeCanonParams(input = {}) {
  const issues = [];
  const p = { ...input };
  const type = up(p.signalType || p.family);
  const out = { signalType: type, breakevenMode: 'realizedPayoff', canon: true };
  if (!CANON_TYPES.includes(type)) { issues.push(`unknown canon signalType ${type}`); out.signalType = 'CANON_RSI2'; }
  const t = out.signalType;
  const d = CANON_DEFAULTS[t];
  const spec = {
    CANON_DUAL_MOMENTUM: { cashHurdlePct: [0, 10], rankTopPct: [1, 50], lookbackDays: [120, 252] },
    CANON_VOLATILITY_BREAKOUT: { k: [0.1, 2.0], stopRangeMult: [0.1, 2.0] },
    CANON_RSI2: { rsi2Max: [2, 30], exitSma: [2, 20] },
    CANON_TURTLE: { breakoutDays: [10, 120], exitLowDays: [5, 55], stopAtrMult: [1, 4] },
    CANON_FABER_TIMING: { smaDays: [100, 250] },
    CANON_TSMOM: { lookbackDays: [60, 252], minRocPct: [-20, 30] },
    CANON_IBS: { ibsBuyBelow: [0.05, 0.45], ibsSellAbove: [0.55, 0.95] },
    CANON_SQUEEZE_TTM: { kcMult: [1.0, 2.5], stopAtrMult: [1, 4], exitDownBars: [1, 4] },
    CANON_MINERVINI: { pivotDays: [5, 60], stopPct: [3, 12], rsRankMinPct: [40, 95], maxFromHighPct: [10, 35], minAboveLowPct: [10, 60] },
    CANON_DOUBLE7: { lookbackDays: [3, 14] },
    CANON_ADX_PULLBACK: { adxMin: [15, 50], exitHighDays: [5, 60] },
    CANON_REGIME_ENSEMBLE: {
      trendBreakoutDays: [10, 120], trendExitLowDays: [5, 55], trendStopAtrMult: [1, 4],
      mrRsi2Max: [2, 30], mrIbsBelow: [0.05, 0.45], mrExitSma: [2, 20], mrIbsSell: [0.55, 0.95],
    },
  }[t];
  for (const [k, [lo, hi]] of Object.entries(spec)) {
    const raw = Number.isFinite(Number(p[k])) ? Number(p[k]) : d[k];
    const v = clamp(raw, lo, hi);
    if (v !== raw) issues.push(`${k} clamped ${raw} → ${v}`);
    out[k] = v;
  }
  return { params: out, issues };
}

// ───────────────────────── 지표 확장(종목별 1회 계산, WeakMap 캐시) ─────────────────────────
const EXTRAS = new WeakMap();

function rollingMinPrev(src, N) {
  const n = src.length, out = new Array(n).fill(null);
  for (let i = 0; i < n; i++) {
    if (i < N) continue;
    let m = Infinity;
    for (let k = i - N; k < i; k++) if (src[k] < m) m = src[k];
    out[i] = m;
  }
  return out;
}
function rollingMaxPrev(src, N) {
  const n = src.length, out = new Array(n).fill(null);
  for (let i = 0; i < n; i++) {
    if (i < N) continue;
    let m = -Infinity;
    for (let k = i - N; k < i; k++) if (src[k] > m) m = src[k];
    out[i] = m;
  }
  return out;
}
function rollingMinIncl(src, N, minBars = 60) {
  const n = src.length, out = new Array(n).fill(null);
  for (let i = 0; i < n; i++) {
    if (i < minBars) continue;
    let m = Infinity;
    for (let k = Math.max(0, i - N + 1); k <= i; k++) if (src[k] < m) m = src[k];
    out[i] = m;
  }
  return out;
}
function rocSeries(close, N) {
  const n = close.length, out = new Array(n).fill(null);
  for (let i = N; i < n; i++) if (close[i - N] > 0) out[i] = ((close[i] / close[i - N]) - 1) * 100;
  return out;
}

/** 종목 지표 시리즈에 정통 규칙용 보조 지표를 붙인다(캐시). 룩어헤드 없음: 모든 값은 i봉 종가까지의 정보. */
export function ensureCanonExtras(ind) {
  if (!ind || typeof ind !== 'object') return null;
  let ex = EXTRAS.get(ind);
  if (ex) return ex;
  const n = ind.n;
  const close = ind.close, high = ind.high, low = ind.low;
  const rsi2 = alignResult(RSI.calculate({ period: 2, values: close }), n);
  const sma150 = alignResult(SMA.calculate({ period: 150, values: close }), n);
  const atr20 = alignResult(ATR.calculate({ period: 20, high, low, close }), n);

  // TTM Squeeze: Bollinger(20,2) ⊂ Keltner(SMA20 ± 1.5×ATR20) → squeeze ON
  const kcUpper = new Array(n).fill(null), kcLower = new Array(n).fill(null), squeezeOn = new Array(n).fill(null);
  for (let i = 0; i < n; i++) {
    if (ind.sma20[i] !== null && atr20[i] !== null) {
      kcUpper[i] = ind.sma20[i] + 1.5 * atr20[i];
      kcLower[i] = ind.sma20[i] - 1.5 * atr20[i];
      if (ind.bbUpper[i] !== null && ind.bbLower[i] !== null) {
        squeezeOn[i] = ind.bbUpper[i] < kcUpper[i] && ind.bbLower[i] > kcLower[i];
      }
    }
  }
  // TTM 모멘텀 히스토그램(StockCharts 정의 근사): delta = close − (Donchian중심20 + SMA20)/2 → 20봉 선형회귀 적합값
  const dMid = new Array(n).fill(null), delta = new Array(n).fill(null), ttmMomentum = new Array(n).fill(null);
  for (let i = 0; i < n; i++) {
    if (i < 19) continue;
    let hi = -Infinity, lo = Infinity;
    for (let k = i - 19; k <= i; k++) { if (high[k] > hi) hi = high[k]; if (low[k] < lo) lo = low[k]; }
    dMid[i] = (hi + lo) / 2;
    if (ind.sma20[i] !== null) delta[i] = close[i] - ((dMid[i] + ind.sma20[i]) / 2);
  }
  for (let i = 19; i < n; i++) {
    let ok = true;
    for (let k = i - 19; k <= i; k++) if (delta[k] === null) { ok = false; break; }
    if (!ok) continue;
    let sx = 0, sy = 0;
    for (let x = 0; x < 20; x++) { sx += x; sy += delta[i - 19 + x]; }
    const xb = sx / 20, yb = sy / 20;
    let sxy = 0, sxx = 0;
    for (let x = 0; x < 20; x++) { const dx = x - xb; sxy += dx * (delta[i - 19 + x] - yb); sxx += dx * dx; }
    const slope = sxx > 0 ? sxy / sxx : 0;
    ttmMomentum[i] = yb + slope * (19 - xb); // 회귀선의 마지막 봉(i) 적합값
  }

  // IBS = (close − low) / (high − low)
  const ibs = new Array(n).fill(null);
  for (let i = 0; i < n; i++) if (high[i] > low[i]) ibs[i] = (close[i] - low[i]) / (high[i] - low[i]);

  const low10Prev = rollingMinPrev(low, 10);
  const low20Prev = rollingMinPrev(low, 20);
  const low252 = rollingMinIncl(low, 252, 60);
  const roc126 = rocSeries(close, 126);
  const roc252 = rocSeries(close, 252);

  ex = {
    rsi2, sma150, atr20, kcUpper, kcLower, squeezeOn, dMid, ttmMomentum, ibs,
    low10Prev, low20Prev, low252, roc126, roc252,
    roc252RankPct: new Array(n).fill(null), roc126RankPct: new Array(n).fill(null),
    benchRiskOn: new Array(n).fill(null),
    calMonthEnd: null, // attachCanonFeatures 가 거래소 벤치마크 달력 기준으로 채운다
    attached: false,
  };
  EXTRAS.set(ind, ex);
  return ex;
}

const monthOf = (d) => String(d).slice(0, 7);
/** i봉이 그 달의 마지막 거래일인가 — 거래소 벤치마크 달력(attachCanonFeatures 가 부착) 우선, 없으면 가격 일자 변경 규칙. 가격 정보 아님(달력). */
export function isMonthEnd(ind, i) {
  const ex = EXTRAS.get(ind);
  if (ex && Array.isArray(ex.calMonthEnd)) return ex.calMonthEnd[i] === true;
  return i + 1 < ind.n && monthOf(ind.dates[i]) !== monthOf(ind.dates[i + 1]);
}

function lookupBench(bm, date) {
  const dates = bm.dates;
  let lo = 0, hi = dates.length - 1, ans = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (dates[mid] <= date) { ans = mid; lo = mid + 1; } else hi = mid - 1;
  }
  return ans >= 0 ? bm.flags[ans] : null;
}

/**
 * 정통 전략에 필요한 교차 단면·벤치마크 국면 특징을 priceData 전체에 붙인다(평가 전 1회 호출).
 *  - 교차 단면: 전 유니버스(37종목) 12개월 수익률(ROC252)·6개월(ROC126) 백분위 순위 — GEM 상대모멘텀·Minervini RS 대리.
 *  - 벤치마크 국면: KR ^KS11 / US ^GSPC 종가 > SMA200 여부(위험선호=true) — CQ12 국면 적응 앙상블.
 * 멱등(idempotent): 여러 번 호출해도 결과 동일.
 */
export function attachCanonFeatures(priceData) {
  const series = priceData?.series || {};
  const all = Object.values(series);
  const universe = all.filter((s) => !String(s.symbol || s.name || '').startsWith('^') && s.market !== 'BENCH');
  for (const s of all) ensureCanonExtras(s.ind);

  // 1) 벤치마크 국면(SMA200 상회 여부)
  const bench = {};
  for (const [key, sym] of [['KR', '^KS11'], ['US', '^GSPC']]) {
    const b = series[sym];
    if (!b || !b.ind) continue;
    const dates = b.ind.dates;
    const flags = dates.map((_, i) => (b.ind.sma200[i] !== null ? b.ind.close[i] > b.ind.sma200[i] : null));
    bench[key] = { dates, flags };
  }
  for (const s of all) {
    const mkt = s.market === 'US' ? 'US' : 'KR';
    const bm = bench[mkt];
    const ex = ensureCanonExtras(s.ind);
    ex.benchRiskOn = new Array(s.ind.n).fill(null);
    if (bm) for (let i = 0; i < s.ind.n; i++) ex.benchRiskOn[i] = lookupBench(bm, s.ind.dates[i]);
    // 거래소 달력 기준 월말: 벤치마크 거래일 중 다음 거래일의 월이 바뀌는 날 집합
    if (bm) {
      const bd = bm.dates;
      const monthEndSet = new Set();
      for (let k = 0; k < bd.length; k++) {
        if (k + 1 < bd.length && monthOf(bd[k]) !== monthOf(bd[k + 1])) monthEndSet.add(bd[k]);
      }
      ex.calMonthEnd = s.ind.dates.map((d) => monthEndSet.has(d));
    }
  }

  // 2) 교차 단면 모멘텀 순위(전 유니버스 통합, 기준일 이하 마지막 봉 기준)
  if (universe.length) {
    const dates = [...new Set(universe.flatMap((s) => s.ind.dates))].sort();
    const U = universe.length;
    const ptr = new Array(U).fill(-1);
    const exU = universe.map((s) => ensureCanonExtras(s.ind));
    const rank252 = universe.map((s) => new Array(s.ind.n).fill(null));
    const rank126 = universe.map((s) => new Array(s.ind.n).fill(null));
    for (const d of dates) {
      for (let k = 0; k < U; k++) {
        const ind = universe[k].ind;
        while (ptr[k] + 1 < ind.n && ind.dates[ptr[k] + 1] <= d) ptr[k]++;
      }
      const v252 = [], v126 = [];
      for (let k = 0; k < U; k++) {
        const p = ptr[k]; if (p < 0) continue;
        const a = exU[k].roc252[p], b = exU[k].roc126[p];
        if (a !== null && a !== undefined) v252.push(a);
        if (b !== null && b !== undefined) v126.push(b);
      }
      v252.sort((a, b) => a - b); v126.sort((a, b) => a - b);
      for (let k = 0; k < U; k++) {
        const p = ptr[k]; if (p < 0) continue;
        const a = exU[k].roc252[p];
        if (a !== null && a !== undefined && v252.length >= 3) {
          let c = 0; for (const v of v252) { if (v <= a) c++; else break; }
          rank252[k][p] = +((c / v252.length) * 100).toFixed(2);
        }
        const b = exU[k].roc126[p];
        if (b !== null && b !== undefined && v126.length >= 3) {
          let c = 0; for (const v of v126) { if (v <= b) c++; else break; }
          rank126[k][p] = +((c / v126.length) * 100).toFixed(2);
        }
      }
    }
    for (let k = 0; k < U; k++) {
      exU[k].roc252RankPct = rank252[k];
      exU[k].roc126RankPct = rank126[k];
      exU[k].attached = true;
    }
  }
  return { universe: universe.length, hasKRBench: Boolean(bench.KR), hasUSBench: Boolean(bench.US) };
}

// ───────────────────────── 진입 판정 ─────────────────────────
/** Minervini 추세 템플릿(8조건, IBD RS등급은 교차 단면 12개월 수익률 순위 ≥70으로 대리) */
export function minerviniTemplate(ind, i, p = {}) {
  const ex = ensureCanonExtras(ind);
  const c = ind.close[i];
  const s50 = ind.sma50[i], s150 = ex.sma150[i], s200 = ind.sma200[i];
  if (!(c > 0) || s50 === null || s150 === null || s200 === null || i < 21) return false;
  const s200Prev = ind.sma200[i - 21];
  if (s200Prev === null) return false;
  // 1·2. 종가 > 150일선·200일선 & 150일선 > 200일선
  if (!(c > s150 && c > s200 && s150 > s200)) return false;
  // 3. 200일선이 최소 1개월(21거래일) 상승
  if (!(s200 > s200Prev)) return false;
  // 4·5. 50일선 > 150일선·200일선 & 종가 > 50일선
  if (!(s50 > s150 && s50 > s200 && c > s50)) return false;
  // 6·7. 52주 저점 대비 ≥ +30%, 52주 고점 대비 −25% 이내
  const lo = ex.low252[i], hi = ind.high252[i];
  const minAbove = num(p.minAboveLowPct, 30), maxBelow = num(p.maxFromHighPct, 25);
  if (lo === null || hi === null) return false;
  if (!(c >= lo * (1 + minAbove / 100))) return false;
  if (!(c >= hi * (1 - maxBelow / 100))) return false;
  // 8. 상대강도(RS) 등급 ≥ 70 → 교차 단면 12개월 수익률 백분위 ≥ 70으로 대리
  const rs = ex.roc252RankPct?.[i];
  if (rs === null || rs === undefined || rs < num(p.rsRankMinPct, 70)) return false;
  return true;
}

/**
 * 정통 원형 진입 판정 — i봉 종가까지의 정보만 사용.
 * 반환: null(신호 없음) 또는 진입 계획 { mode:'next_open'|'intraday_stop', leg, stop:{mode, ...}, riskUnit:'stop'|'atr1' }
 */
export function evalCanonEntry(ind, i, p) {
  if (!ind || i < 1 || i >= ind.n || !p) return null;
  const type = up(p.signalType);
  if (!type.startsWith('CANON_')) return null;
  const ex = ensureCanonExtras(ind);
  const c = ind.close[i];
  if (!(c > 0)) return null;

  switch (type) {
    case 'CANON_DUAL_MOMENTUM': { // CQ01
      if (!isMonthEnd(ind, i)) return null;
      const roc = ex.roc252[i];
      if (roc === null) return null;
      if (!(roc > num(p.cashHurdlePct, 3))) return null;
      const rank = ex.roc252RankPct?.[i];
      if (rank === null || rank === undefined) return null;
      if (!(rank >= 100 - num(p.rankTopPct, 10))) return null;
      return { mode: 'next_open', leg: 'dual_momentum', stop: { mode: 'none' }, riskUnit: 'atr21' };
    }
    case 'CANON_VOLATILITY_BREAKOUT': { // CQ02 — 장중 매수스톱(open + k×전일레인지). Williams 1999 표본 테스트(Table 4.3)는 무손절.
      const range = ind.high[i] - ind.low[i];
      if (!(range > 0)) return null;
      return {
        mode: 'intraday_stop', leg: 'vol_breakout', k: num(p.k, 0.5),
        stop: { mode: 'none' }, riskUnit: 'range', rangeMult: num(p.stopRangeMult, 0.5),
      };
    }
    case 'CANON_RSI2': { // CQ03
      const rsi2 = ex.rsi2[i], s200 = ind.sma200[i];
      if (rsi2 === null || s200 === null) return null;
      if (!(c > s200 && rsi2 < num(p.rsi2Max, 10))) return null;
      return { mode: 'next_open', leg: 'rsi2', stop: { mode: 'none' }, riskUnit: 'atr1' };
    }
    case 'CANON_TURTLE': { // CQ04 — System 2: 55일 돌파 + 2N 손절 + 20일 저점 청산
      const days = Math.round(num(p.breakoutDays, 55));
      const hiPrev = days <= 20 ? ind.high20Prev[i] : days <= 55 ? ind.high55Prev[i] : ind.high120Prev[i];
      const atr = ex.atr20[i];
      if (hiPrev === null || atr === null) return null;
      if (!(c > hiPrev)) return null;
      return { mode: 'next_open', leg: 'turtle_55', stop: { mode: 'atr_points', atrVal: atr, mult: num(p.stopAtrMult, 2) }, riskUnit: 'stop' };
    }
    case 'CANON_FABER_TIMING': { // CQ05 — 월말 종가 > 200일선(10개월 SMA 대응)
      if (!isMonthEnd(ind, i)) return null;
      const s200 = ind.sma200[i];
      if (s200 === null || !(c > s200)) return null;
      return { mode: 'next_open', leg: 'faber', stop: { mode: 'none' }, riskUnit: 'atr21' };
    }
    case 'CANON_TSMOM': { // CQ06 — 월말 12개월 수익률 부호
      if (!isMonthEnd(ind, i)) return null;
      const roc = ex.roc252[i];
      if (roc === null || !(roc > num(p.minRocPct, 0))) return null;
      return { mode: 'next_open', leg: 'tsmom', stop: { mode: 'none' }, riskUnit: 'atr21' };
    }
    case 'CANON_IBS': { // CQ07
      const ibs = ex.ibs[i];
      if (ibs === null || !(ibs < num(p.ibsBuyBelow, 0.2))) return null;
      return { mode: 'next_open', leg: 'ibs', stop: { mode: 'none' }, riskUnit: 'atr1' };
    }
    case 'CANON_SQUEEZE_TTM': { // CQ08 — 전일 스퀴즈 ON → 당일 해제(첫 그린 도트) + 모멘텀 >0 & 상승
      if (i < 2) return null;
      const onPrev = ex.squeezeOn[i - 1], onNow = ex.squeezeOn[i];
      const m = ex.ttmMomentum[i], mPrev = ex.ttmMomentum[i - 1];
      const atr = ind.atr14[i];
      if (onPrev !== true || onNow !== false || m === null || mPrev === null || atr === null) return null;
      if (!(m > 0 && m > mPrev)) return null;
      return { mode: 'next_open', leg: 'squeeze', stop: { mode: 'atr_points', atrVal: atr, mult: num(p.stopAtrMult, 2) }, riskUnit: 'stop' };
    }
    case 'CANON_MINERVINI': { // CQ09 — 추세 템플릿 + 20일 피벗 돌파
      const pd = Math.round(num(p.pivotDays, 20));
      const pivotHi = pd <= 20 ? ind.high20Prev[i] : pd <= 55 ? ind.high55Prev[i] : ind.high120Prev[i];
      if (pivotHi === null || !(c > pivotHi)) return null;
      if (!minerviniTemplate(ind, i, p)) return null;
      return { mode: 'next_open', leg: 'minervini', stop: { mode: 'pct', pct: num(p.stopPct, 8) }, riskUnit: 'stop' };
    }
    case 'CANON_DOUBLE7': { // CQ10 — 200일선 위 + 7일 종가 신저가
      const s200 = ind.sma200[i];
      const N = Math.round(num(p.lookbackDays, 7));
      if (s200 === null || !(c > s200) || i < N - 1) return null;
      let mn = Infinity;
      for (let k = i - N + 1; k <= i; k++) if (ind.close[k] < mn) mn = ind.close[k];
      if (!(c <= mn)) return null;
      return { mode: 'next_open', leg: 'double7', stop: { mode: 'none' }, riskUnit: 'atr1' };
    }
    case 'CANON_ADX_PULLBACK': { // CQ11 — ADX>30 + 200일선 위 + EMA20 눌림 후 종가 회복
      const adx = ind.adx14[i];
      const e20 = ind.ema20[i], s200 = ind.sma200[i];
      if (adx === null || e20 === null || s200 === null) return null;
      if (!(adx > num(p.adxMin, 30) && c > s200)) return null;
      const touched = ind.low[i] <= e20 && c >= e20;
      if (!touched) return null;
      if (!(ind.low[i] > 0 && ind.low[i] < c)) return null;
      return { mode: 'next_open', leg: 'adx_pullback', stop: { mode: 'signal_low' }, riskUnit: 'stop' };
    }
    case 'CANON_REGIME_ENSEMBLE': { // CQ12
      const riskOn = ex.benchRiskOn?.[i];
      if (riskOn === null || riskOn === undefined) return null;
      if (riskOn === true) {
        // 위험선호(벤치마크 > SMA200): 추세 돌파 다리 — 55일 돌파 + 6개월 모멘텀>0 + 종목 200일선 위
        const s200 = ind.sma200[i], roc6 = ex.roc126[i], hi55 = ind.high55Prev[i], atr = ind.atr14[i];
        if (s200 === null || roc6 === null || hi55 === null || atr === null) return null;
        if (!(c > s200 && roc6 > 0 && c > hi55)) return null;
        return { mode: 'next_open', leg: 'trend', stop: { mode: 'atr_points', atrVal: atr, mult: num(p.trendStopAtrMult, 2) }, riskUnit: 'stop' };
      }
      // 위험회피(벤치마크 ≤ SMA200): 평균회귀 다리 — 200일선 위 종목의 단기 과매도(RSI2·IBS)
      const s200 = ind.sma200[i], rsi2 = ex.rsi2[i], ibs = ex.ibs[i];
      if (s200 === null || !(c > s200)) return null;
      const oversold = (rsi2 !== null && rsi2 < num(p.mrRsi2Max, 10)) || (ibs !== null && ibs < num(p.mrIbsBelow, 0.2));
      if (!oversold) return null;
      return { mode: 'next_open', leg: 'mr', stop: { mode: 'none' }, riskUnit: 'atr1' };
    }
    default:
      return null;
  }
}

export function evalCanonSignal(ind, i, p) { return Boolean(evalCanonEntry(ind, i, p)); }

// ───────────────────────── 청산 판정 ─────────────────────────
/**
 * 청산 판정 — j봉 종가까지의 정보만 사용. 반환: null 또는 { when:'next_open'|'close', reason }.
 * state = { signalIdx, entryIdx, entryPrice, stopPrice, leg }
 */
export function evalCanonExit(ind, j, state, p) {
  if (!ind || j < 0 || j >= ind.n || !p) return null;
  const type = up(p.signalType);
  const ex = ensureCanonExtras(ind);
  const c = ind.close[j];
  switch (type) {
    case 'CANON_DUAL_MOMENTUM': {
      if (!isMonthEnd(ind, j)) return null;
      const roc = ex.roc252[j];
      const rank = ex.roc252RankPct?.[j];
      const absOk = roc !== null && roc > num(p.cashHurdlePct, 3);
      const relOk = rank !== null && rank !== undefined && rank >= 100 - num(p.rankTopPct, 10);
      return (absOk && relOk) ? null : { when: 'next_open', reason: 'GEM_REBALANCE_EXIT' };
    }
    case 'CANON_VOLATILITY_BREAKOUT': {
      // 원 규칙: 진입 당일 종가 청산(일봉 프록시). 진입일 이후에는 청산 신호 없음(손절만).
      if (j === state.entryIdx) return { when: 'close', reason: 'SAME_DAY_CLOSE' };
      return null;
    }
    case 'CANON_RSI2': {
      if (ind.sma5[j] === null) return null;
      return c > ind.sma5[j] ? { when: 'next_open', reason: 'RSI2_EXIT_SMA5' } : null;
    }
    case 'CANON_TURTLE': {
      const d = Math.round(num(p.exitLowDays, 20));
      const lo = d <= 10 ? ex.low10Prev[j] : ex.low20Prev[j];
      if (lo === null) return null;
      return c < lo ? { when: 'next_open', reason: 'TURTLE_LOW_EXIT' } : null;
    }
    case 'CANON_FABER_TIMING': {
      if (!isMonthEnd(ind, j)) return null;
      const s = perSma(ind, j, Math.round(num(p.smaDays, 200)));
      if (s === null) return null;
      return c < s ? { when: 'next_open', reason: 'FABER_BELOW_SMA' } : null;
    }
    case 'CANON_TSMOM': {
      if (!isMonthEnd(ind, j)) return null;
      const roc = ex.roc252[j];
      if (roc === null) return null;
      return roc > num(p.minRocPct, 0) ? null : { when: 'next_open', reason: 'TSMOM_SIGN_FLIP' };
    }
    case 'CANON_IBS': {
      const ibs = ex.ibs[j];
      if (ibs === null) return null;
      return ibs > num(p.ibsSellAbove, 0.8) ? { when: 'next_open', reason: 'IBS_OVERBOUGHT' } : null;
    }
    case 'CANON_SQUEEZE_TTM': {
      if (j < state.entryIdx + 2) return null;
      const need = Math.round(num(p.exitDownBars, 2));
      let down = 0;
      for (let k = j - need + 1; k <= j; k++) {
        const a = ex.ttmMomentum[k], b = ex.ttmMomentum[k - 1];
        if (a !== null && b !== null && a < b) down++;
      }
      return down === need ? { when: 'next_open', reason: 'SQUEEZE_MOMENTUM_DOWN' } : null;
    }
    case 'CANON_MINERVINI': {
      if (ind.sma50[j] === null) return null;
      return c < ind.sma50[j] ? { when: 'next_open', reason: 'MINERVINI_BELOW_SMA50' } : null;
    }
    case 'CANON_DOUBLE7': {
      const N = Math.round(num(p.lookbackDays, 7));
      if (j < N - 1) return null;
      let mx = -Infinity;
      for (let k = j - N + 1; k <= j; k++) if (ind.close[k] > mx) mx = ind.close[k];
      return c >= mx ? { when: 'next_open', reason: 'DOUBLE7_HIGH_EXIT' } : null;
    }
    case 'CANON_ADX_PULLBACK': {
      const d = Math.round(num(p.exitHighDays, 20));
      const hi = d <= 20 ? ind.high20Prev[j] : d <= 55 ? ind.high55Prev[j] : ind.high120Prev[j];
      if (hi === null) return null;
      return c > hi ? { when: 'next_open', reason: 'ADX_NEW_HIGH_EXIT' } : null;
    }
    case 'CANON_REGIME_ENSEMBLE': {
      if (state.leg === 'trend') {
        const d = Math.round(num(p.trendExitLowDays, 20));
        const lo = d <= 10 ? ex.low10Prev[j] : ex.low20Prev[j];
        if (lo === null) return null;
        return c < lo ? { when: 'next_open', reason: 'ENS_TREND_LOW_EXIT' } : null;
      }
      if (state.leg === 'mr') {
        const smaN = Math.round(num(p.mrExitSma, 5));
        const s = perSma(ind, j, smaN);
        const ibs = ex.ibs[j];
        const exitBySma = s !== null && c > s;
        const exitByIbs = ibs !== null && ibs > num(p.mrIbsSell, 0.8);
        return (exitBySma || exitByIbs) ? { when: 'next_open', reason: 'ENS_MR_EXIT' } : null;
      }
      return null;
    }
    default:
      return null;
  }
}

// sma5(기존 지표) 외의 기간 SMA는 즉석 계산(작은 창) — 룩어헤드 없음(j봉 종가까지의 종가만)
function perSma(ind, j, period) {
  const N = Math.max(2, Math.round(period));
  if (j + 1 < N) return null;
  if (N === 5 && ind.sma5) return ind.sma5[j];
  if (N === 20 && ind.sma20) return ind.sma20[j];
  if (N === 50 && ind.sma50) return ind.sma50[j];
  if (N === 200 && ind.sma200) return ind.sma200[j];
  let s = 0;
  for (let k = j - N + 1; k <= j; k++) s += ind.close[k];
  return s / N;
}

// ───────────────────────── 정통 규칙 전용 시뮬레이터 ─────────────────────────
const W_NONE = 0;

/**
 * 단일 종목 구간 시뮬레이션(정통 규칙 전용).
 * 기존 simulateSymbol 과 같은 계약(반환 trade 배열 필드 동일)이되,
 *  - 진입: next_open(신호 i봉 종가 → i+1 시가) 또는 intraday_stop(변동성 돌파: i+1 시가 + k×i봉 레인지)
 *  - 손절: 장중(보수적, 갭 시가는 시가) / 신호 청산: j봉 종가 판정 → j+1 시가(또는 당일 종가)
 *  - 부분익절(tp1/tp2) 없음 — 정통 규칙은 전량 청산
 *  - retR = (순수익률) / 위험단위(%) — 위험단위: 규칙 손절폭(stop) · 신호일 ATR14%(atr1) ·
 *           월간 보유 전략은 1개월 변동성 근사 ATR14%×√21(atr21) · 변동성 돌파는 0.5×전일레인지(range)
 */
export function simulateCanonSymbol(ind, p, opts = {}) {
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
    const sig = evalCanonEntry(ind, i, p);
    if (!sig) { i++; continue; }

    // 1) 진입 체결
    let entryIdx, entryPrice;
    const prevRange = ind.high[i] - ind.low[i];
    if (sig.mode === 'intraday_stop') {
      const d = i + 1;
      if (d > endIdx) break;
      if (!(prevRange > 0)) { i++; continue; }
      const trigger = ind.open[d] + num(sig.k, 0.5) * prevRange;
      if (!(ind.open[d] > 0) || !(ind.high[d] >= trigger)) { i++; continue; } // 미체결 → 신호 소멸(원 규칙: 당일 주문 취소)
      entryIdx = d;
      entryPrice = Math.max(ind.open[d], trigger); // 시가가 트리거 위로 갭 → 시가 체결
      if (entryPrice > ind.high[d]) { i++; continue; }
    } else {
      entryIdx = i + 1;
      if (entryIdx > endIdx) break;
      entryPrice = ind.open[entryIdx];
      if (!(entryPrice > 0)) { i++; continue; }
    }

    // 2) 초기 손절가·위험단위
    const sm = sig.stop || { mode: 'none' };
    let stopPrice = null;
    if (sm.mode === 'pct') stopPrice = entryPrice * (1 - num(sm.pct, 8) / 100);
    else if (sm.mode === 'signal_low') stopPrice = ind.low[i];
    else if (sm.mode === 'atr_points') {
      if (sm.atrVal !== null && sm.atrVal > 0) stopPrice = entryPrice - num(sm.mult, 2) * sm.atrVal;
    } else if (sm.mode === 'intraday_range_mult') {
      stopPrice = entryPrice - num(sm.mult, 0.5) * prevRange;
    }
    if (stopPrice !== null && !(stopPrice > 0 && stopPrice < entryPrice)) stopPrice = null;
    // 진입 시가가 이미 초기 손절가 아래/같으면 셋업 무효(갭으로 손절 훼손) → 거래하지 않음
    if (sm.mode !== 'none' && stopPrice === null) { i++; continue; }
    if (stopPrice !== null && entryPrice <= stopPrice) { i++; continue; }

    let riskUnitPct = null;
    if (sig.riskUnit === 'stop' && stopPrice !== null) riskUnitPct = ((entryPrice - stopPrice) / entryPrice) * 100;
    else if (sig.riskUnit === 'atr21') { const a = ind.atrPct[i]; riskUnitPct = a !== null && a > 0 ? a * Math.sqrt(21) : null; }
    else if (sig.riskUnit === 'range') { riskUnitPct = prevRange > 0 ? (num(sig.rangeMult, 0.5) * prevRange / entryPrice) * 100 : null; }
    else {
      const a = ind.atrPct[i];
      riskUnitPct = a !== null && a > 0 ? a : (stopPrice !== null ? ((entryPrice - stopPrice) / entryPrice) * 100 : 2.0);
    }
    if (!(riskUnitPct > 0)) riskUnitPct = 2.0;
    riskUnitPct = Math.max(0.25, riskUnitPct);

    // 3) 보유 구간 시뮬레이션
    const state = { signalIdx: i, entryIdx, entryPrice, stopPrice, leg: sig.leg || null };
    let exitIdx = null, exitPrice = null, exitReason = null;
    for (let j = entryIdx; j <= endIdx; j++) {
      const o = ind.open[j], l = ind.low[j], c = ind.close[j];
      // (a) 손절 — 보수적으로 최우선. 진입일은 시가 진입이므로 장중 저가 터치 시 손절, 이후 갭은 시가.
      if (stopPrice !== null) {
        if (j > entryIdx && o <= stopPrice) { exitIdx = j; exitPrice = o; exitReason = 'STOP_GAP'; break; }
        if (l <= stopPrice) { exitIdx = j; exitPrice = stopPrice; exitReason = 'STOP'; break; }
      }
      // (b) 규칙 청산 신호
      const ex = evalCanonExit(ind, j, state, p);
      if (ex) {
        if (ex.when === 'close') { exitIdx = j; exitPrice = c; exitReason = ex.reason; break; }
        if (j < endIdx) { exitIdx = j + 1; exitPrice = ind.open[j + 1]; exitReason = ex.reason; break; }
      }
    }
    if (exitIdx === null || !(exitPrice > 0)) { exitIdx = endIdx; exitPrice = ind.close[endIdx]; exitReason = 'END_OF_WINDOW'; }

    const grossRetPct = ((exitPrice / entryPrice) - 1) * 100;
    const netRetPct = grossRetPct - costPct;
    const entryDate = ind.dates[entryIdx], exitDate = ind.dates[exitIdx];
    trades.push({
      symbol, strategyId: p.id || null,
      signalIdx: i, entryIdx, exitIdx,
      signalDate: ind.dates[i], entryDate, exitDate,
      entryPrice: +entryPrice.toFixed(4), exitPrice: +exitPrice.toFixed(4),
      tp1Price: null, tp1Date: null,
      stopPct: +riskUnitPct.toFixed(2), stopPrice: stopPrice !== null ? +stopPrice.toFixed(4) : null,
      tp1Pct: null, tp2Pct: null,
      grossRetPct: +grossRetPct.toFixed(3), retPct: +netRetPct.toFixed(3),
      retR: +(netRetPct / riskUnitPct).toFixed(3),
      holdDays: exitIdx - entryIdx,
      exitReason,
      regime: regimeByDate ? (regimeByDate.get(entryDate) || null) : null,
      partial: false,
      canonLeg: sig.leg || null,
    });
    i = exitIdx + 1; // 청산 다음 봉부터 재진입 탐색(중복 보유 금지)
  }
  void W_NONE;
  return trades;
}

/** 정통 후보 1건의 거래열 지문(중복 식별용 — loop-eval.tradeStreamSignature 와 같은 형식) */
export function canonTradeStreamSignature(trades) {
  return (trades || []).map((t) => `${t.symbol}|${t.entryDate}|${t.exitDate}|${t.retPct}`).join(';');
}
