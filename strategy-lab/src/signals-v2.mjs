// strategy-lab/src/signals-v2.mjs — 진화 루프용 확장 시그널 엔진(구조적으로 다른 전략 가설 실행)
// 기존 엔진(backtest.signalAt)은 maRule 3종 × RSI 밴드 × 거래량 조합만 지원해
// 120개 전략 중 104개가 같은 거래열로 붕괴(중복)됐다.
// 여기서는 Arena 상위모델이 설계한 서로 다른 구조(추세눌림·MACD교차·밴드평균회귀·돌파·RSI반전·스퀴즈돌파·52주모멘텀·앙상블)를
// 안전한 화이트리스트 DSL로 실행한다. 모든 지표는 i번 봉 종가까지의 정보만 사용한다(룩어헤드 차단).
//
// 사용: params.signalType 이 있으면 backtest.signalAt 이 이 모듈로 위임한다.

export const SIGNAL_TYPES = [
  'MA_RSI', 'TREND_PULLBACK', 'MACD_CROSS', 'BB_REVERSION', 'DONCHIAN_BREAKOUT',
  'RSI_REVERSAL', 'SQUEEZE_BREAKOUT', 'MOMENTUM_52W', 'ENSEMBLE',
];
export const TREND_FILTERS = ['NONE', 'SMA200', 'SMA50_200', 'EMA50', 'SMA20_50'];
export const MACD_MODES = ['CROSS_ZERO', 'TURN_UP', 'ABOVE_ZERO'];
export const REF_MA = ['SMA20', 'EMA20', 'SMA50'];

const up = (v) => String(v ?? '').trim().toUpperCase();
const num = (v, def) => {
  const n = Number(String(v ?? '').replace(/[%\s]/g, ''));
  return Number.isFinite(n) ? n : def;
};
const clamp = (x, lo, hi) => Math.max(lo, Math.min(hi, x));
const bool = (v) => v === true || v === 'true' || v === 1 || v === '1';

function trendOk(ind, i, trendFilter) {
  const c = ind.close[i];
  switch (up(trendFilter || 'NONE')) {
    case 'SMA200': return ind.sma200[i] !== null && c > ind.sma200[i];
    case 'SMA50_200': return ind.sma200[i] !== null && ind.sma50[i] !== null && c > ind.sma200[i] && ind.sma50[i] > ind.sma200[i];
    case 'EMA50': return ind.ema50[i] !== null && c > ind.ema50[i];
    case 'SMA20_50': return ind.sma20[i] !== null && ind.sma50[i] !== null && ind.sma20[i] > ind.sma50[i] && c > ind.sma50[i];
    default: return true;
  }
}

function breakoutLevel(ind, i, days) {
  const d = Math.max(5, Math.round(num(days, 20)));
  if (d <= 20) return ind.high20Prev[i];
  if (d <= 55) return ind.high55Prev[i];
  return ind.high120Prev[i];
}

/** 단일 패밀리(또는 앙상블) 신호 판정 — i 시점까지의 정보만 사용 */
export function evalSignalFamily(ind, i, p) {
  if (i < 1 || i >= ind.n || !p) return false;
  const c = ind.close[i], o = ind.open[i], prevC = ind.close[i - 1];
  const rsi = ind.rsi14[i], rsiPrev = ind.rsi14[i - 1];
  const avgVol = ind.avgVol20[i], vol = ind.vol[i];
  if (!(c > 0) || avgVol === null || rsi === null) return false;

  const type = up(p.signalType || 'MA_RSI');
  if (type === 'ENSEMBLE') {
    const ens = p.ensemble || {};
    const members = Array.isArray(ens.members) ? ens.members : [];
    if (!members.length) return false;
    const combine = up(ens.combine || 'AND');
    const results = members.map((m) => {
      const mp = { ...(m.params || m), signalType: up(m.family || m.signalType), ensemble: undefined };
      if (mp.signalType === 'ENSEMBLE') return false;
      return evalSignalFamily(ind, i, mp);
    });
    return combine === 'OR' ? results.some(Boolean) : results.every(Boolean);
  }

  // 공통 필터
  if (!trendOk(ind, i, p.trendFilter || 'NONE')) return false;
  const rsiMin = num(p.rsiMin, 0), rsiMax = num(p.rsiMax, 100);
  if (!(rsi >= rsiMin && rsi <= rsiMax)) return false;
  const vr = num(p.volumeRatio, 0);
  if (vr > 0 && vol / avgVol < vr) return false;
  if (num(p.adxMin, 0) > 0 && !(ind.adx14[i] !== null && ind.adx14[i] >= num(p.adxMin, 0))) return false;
  if (bool(p.bullCandle) && !(c > o && c >= prevC)) return false;
  if (bool(p.requireEma20Above) && !(ind.ema20[i] !== null && c > ind.ema20[i])) return false;
  if (num(p.stochMax, 0) > 0 && !(ind.stochK14[i] !== null && ind.stochK14[i] <= num(p.stochMax, 0))) return false;

  switch (type) {
    case 'MA_RSI': return true;
    case 'TREND_PULLBACK': {
      const refMa = up(p.refMa || 'SMA20');
      const ref = refMa === 'EMA20' ? ind.ema20[i] : refMa === 'SMA50' ? ind.sma50[i] : ind.sma20[i];
      if (ref === null || !(ref > 0)) return false;
      const band = Math.max(0.2, num(p.buyBandPct, 2));
      return Math.abs(((c - ref) / ref) * 100) <= band;
    }
    case 'MACD_CROSS': {
      const h = ind.macdHist[i], hp = ind.macdHist[i - 1];
      if (h === null || hp === null) return false;
      const mode = up(p.macdMode || 'CROSS_ZERO');
      if (mode === 'ABOVE_ZERO') return h > 0;
      if (mode === 'TURN_UP') { const h2 = ind.macdHist[i - 2]; return h2 !== null && h > hp && hp <= h2; }
      return hp <= 0 && h > 0;
    }
    case 'BB_REVERSION': {
      const lo = ind.bbLower[i];
      if (lo === null) return false;
      const touch = num(p.bbTouchPct, 0);
      const touched = ind.low[i] <= lo * (1 + touch / 100) || c <= lo * (1 + touch / 100);
      if (!touched) return false;
      if (p.bbReclaim === false) return c < lo;
      return c >= lo;
    }
    case 'DONCHIAN_BREAKOUT': {
      const lvl = breakoutLevel(ind, i, p.breakoutDays);
      if (lvl === null) return false;
      const pct = num(p.breakoutPct, 0);
      return c > lvl * (1 + pct / 100);
    }
    case 'RSI_REVERSAL': {
      if (rsiPrev === null) return false;
      const thr = num(p.rsiMin, 30) > 0 ? num(p.rsiMin, 30) : 30;
      return rsiPrev <= thr && rsi > thr;
    }
    case 'SQUEEZE_BREAKOUT': {
      const pctile = ind.bbWidthPctile252[i];
      if (pctile === null) return false;
      if (!(pctile <= num(p.squeezePctile, 20))) return false;
      const lvl = breakoutLevel(ind, i, p.breakoutDays || 20);
      return lvl !== null && c > lvl;
    }
    case 'MOMENTUM_52W': {
      const hi = ind.high252[i];
      if (hi === null) return false;
      if (!(c >= hi * (1 - num(p.nearHighPct, 5) / 100))) return false;
      const md = Math.round(num(p.momentumDays, 60));
      const mom = md <= 20 ? ind.roc20[i] : ind.roc60[i];
      return mom !== null && mom >= num(p.momentumMinPct, 0);
    }
    default: return false;
  }
}

/** 후보 파라미터 정규화 — 모델이 낸 JSON을 안전한 범위로 다듬는다(실행 불가 값은 기본값/교정) */
export function normalizeParams(input = {}) {
  const p = { ...input };
  const issues = [];
  const out = {};
  out.signalType = up(p.signalType || p.family || 'TREND_PULLBACK');
  if (!SIGNAL_TYPES.includes(out.signalType)) { issues.push(`unknown signalType ${out.signalType} → TREND_PULLBACK`); out.signalType = 'TREND_PULLBACK'; }
  out.trendFilter = up(p.trendFilter || 'NONE');
  if (!TREND_FILTERS.includes(out.trendFilter)) out.trendFilter = 'NONE';
  out.rsiMin = clamp(Math.round(num(p.rsiMin, 40)), 0, 90);
  out.rsiMax = clamp(Math.round(num(p.rsiMax, 65)), 10, 100);
  if (out.rsiMax - out.rsiMin < 15 || out.rsiMin >= out.rsiMax) {
    issues.push('rsi band invalid → 40/65');
    out.rsiMin = 40; out.rsiMax = 65;
  }
  out.volumeRatio = clamp(num(p.volumeRatio, 0), 0, 4);
  out.refMa = REF_MA.includes(up(p.refMa)) ? up(p.refMa) : 'SMA20';
  out.buyBandPct = clamp(num(p.buyBandPct, 2), 0.2, 10);
  out.breakoutDays = Math.round(clamp(num(p.breakoutDays, 20), 5, 120));
  out.breakoutPct = clamp(num(p.breakoutPct, 0), 0, 5);
  out.momentumDays = Math.round(clamp(num(p.momentumDays, 60), 10, 120));
  out.momentumMinPct = clamp(num(p.momentumMinPct, 0), -20, 50);
  out.nearHighPct = clamp(num(p.nearHighPct, 5), 0, 20);
  out.squeezePctile = clamp(num(p.squeezePctile, 20), 2, 60);
  out.bbTouchPct = clamp(num(p.bbTouchPct, 0), 0, 5);
  out.bbReclaim = p.bbReclaim === undefined ? true : bool(p.bbReclaim);
  out.macdMode = MACD_MODES.includes(up(p.macdMode)) ? up(p.macdMode) : 'CROSS_ZERO';
  out.stochMax = clamp(num(p.stochMax, 0), 0, 60);
  out.adxMin = clamp(num(p.adxMin, 0), 0, 50);
  out.bullCandle = bool(p.bullCandle);
  out.requireEma20Above = bool(p.requireEma20Above);
  // 손익비 구조: 손절 2~12%, 1차 목표 ≥ 손절×1.25, 최종 목표 ≥ 1차×1.25
  out.stopLossPct = clamp(num(p.stopLossPct, 5), 1.5, 15);
  let tp1 = num(p.sellTargetPct, +(out.stopLossPct * 1.7).toFixed(1));
  if (tp1 < out.stopLossPct * 1.25) { issues.push('sellTargetPct < 1.25×stop → 교정'); tp1 = +(out.stopLossPct * 1.5).toFixed(1); }
  out.sellTargetPct = clamp(tp1, 1, 60);
  let tp2 = num(p.takeProfitPct, +(out.sellTargetPct * 1.6).toFixed(1));
  if (tp2 < out.sellTargetPct * 1.25) { issues.push('takeProfitPct < 1.25×tp1 → 교정'); tp2 = +(out.sellTargetPct * 1.5).toFixed(1); }
  out.takeProfitPct = clamp(tp2, 1, 120);
  const f = p.filters && typeof p.filters === 'object' ? p.filters : {};
  out.filters = {
    maxHoldDays: Math.round(clamp(num(f.maxHoldDays ?? p.maxHoldDays, 20), 3, 60)),
    splitBreakeven: bool(f.splitBreakeven ?? p.splitBreakeven),
    trailPct: clamp(num(f.trailPct ?? p.trailPct, 0), 0, 25),
    closeStop: bool(f.closeStop ?? p.closeStop),
    atrDynamic: bool(f.atrDynamic ?? p.atrDynamic),
    atrStopMult: clamp(num(f.atrStopMult ?? p.atrStopMult, 2.3), 1.2, 5),
    atrTp1Mult: clamp(num(f.atrTp1Mult ?? p.atrTp1Mult, 1.6), 0.8, 4),
    atrTp2Mult: clamp(num(f.atrTp2Mult ?? p.atrTp2Mult, 3.8), 1.5, 8),
  };
  if (out.filters.atrTp2Mult < out.filters.atrTp1Mult) out.filters.atrTp2Mult = out.filters.atrTp1Mult + 0.8;
  // 앙상블
  if (out.signalType === 'ENSEMBLE' || p.ensemble) {
    const ens = p.ensemble || {};
    const members = (Array.isArray(ens.members) ? ens.members : []).slice(0, 4).map((m) => {
      const rawMember = (m && m.params && typeof m.params === 'object') ? m.params : (m || {});
      const memberType = up(m.family || rawMember.signalType || m.signalType);
      const { params: mp } = normalizeParams({ ...rawMember, signalType: memberType, stopLossPct: out.stopLossPct, sellTargetPct: out.sellTargetPct, takeProfitPct: out.takeProfitPct });
      return { family: mp.signalType, params: stripExit(mp) };
    }).filter((m) => m.family !== 'ENSEMBLE');
    out.ensemble = { combine: up(ens.combine || 'AND') === 'OR' ? 'OR' : 'AND', members };
    if (!members.length) { issues.push('ENSEMBLE members 비어 있음 → TREND_PULLBACK'); out.signalType = 'TREND_PULLBACK'; }
  }
  return { params: out, issues };
}

function stripExit(p) {
  const { stopLossPct, sellTargetPct, takeProfitPct, filters, ensemble, ...rest } = p;
  return rest;
}

export function candidateSignature(cand) {
  const { params } = cand;
  const core = {
    m: cand.market, t: params.signalType, tf: params.trendFilter,
    r: [params.rsiMin, params.rsiMax], v: params.volumeRatio, b: params.buyBandPct, rm: params.refMa,
    bd: params.breakoutDays, bp: params.breakoutPct, md: params.momentumDays, mm: params.momentumMinPct,
    nh: params.nearHighPct, sq: params.squeezePctile, bt: params.bbTouchPct, br: params.bbReclaim, mc: params.macdMode,
    st: params.stochMax, ax: params.adxMin, bc: params.bullCandle, e20: params.requireEma20Above,
    sl: params.stopLossPct, t1: params.sellTargetPct, t2: params.takeProfitPct, f: params.filters,
    e: params.ensemble || null,
  };
  return JSON.stringify(core);
}
