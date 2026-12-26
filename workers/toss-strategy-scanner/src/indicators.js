// ==========================================
// src/indicators.js — 정밀 기술적 지표 통합 엔진 (v6.0)
// GitHub 검증 오픈소스 어댑터 + 순수 JS 무중단 안전 폴백:
// 1. bennycode/trading-signals (ADX, CCI, Stochastic, RSI, BB, ATR 정밀 계산)
// 2. ixjb94/indicators-js (초고속 SMA/RSI/BB/ATR 계산)
// 3. 내장 정밀 계산: MA5/20/60/120, MACD, VWAP(20), OBV 추세, 지지/저항선, 캔들 패턴 자동 감지
// ==========================================

let cachedIndicatorsLib = undefined;
let cachedTradingSignals = undefined;

async function loadIndicatorsLib() {
  if (cachedIndicatorsLib !== undefined) return cachedIndicatorsLib;
  try {
    const mod = await import('@ixjb94/indicators-js');
    cachedIndicatorsLib = mod?.default || mod || null;
  } catch {
    cachedIndicatorsLib = null;
  }
  return cachedIndicatorsLib;
}

async function loadTradingSignalsLib() {
  if (cachedTradingSignals !== undefined) return cachedTradingSignals;
  try {
    const mod = await import('trading-signals');
    cachedTradingSignals = mod || null;
  } catch {
    cachedTradingSignals = null;
  }
  return cachedTradingSignals;
}

/** 단순이동평균(SMA) 특정 인덱스 값 계산 */
export function smaAt(closes, endIdx, period) {
  if (endIdx - period + 1 < 0) return null;
  let sum = 0;
  for (let i = endIdx - period + 1; i <= endIdx; i++) sum += closes[i];
  return sum / period;
}

/** 지수이동평균(EMA) 전체 시계열 계산 */
export function emaSeries(values, period) {
  const out = new Array(values.length).fill(null);
  if (!values.length) return out;
  const k = 2 / (period + 1);
  out[0] = values[0];
  for (let i = 1; i < values.length; i++) out[i] = values[i] * k + out[i - 1] * (1 - k);
  return out;
}

/** RSI(14) 순수 JS 폴백 계산 */
export function calcRSIFallback(closes, period = 14) {
  if (!Array.isArray(closes) || closes.length < period + 1) return 50;
  if (!Number.isFinite(closes[closes.length - 1])) return 50;
  // [v22.1] 마지막 연속 유효 구간만 사용한다(초기 구간 NaN이 평활 평균을 오염시켜 RSI 전체를 NaN으로 만들던 문제).
  let vStart = closes.length - 1;
  while (vStart > 0 && Number.isFinite(closes[vStart - 1])) vStart--;
  const series = vStart > 0 ? closes.slice(vStart) : closes;
  if (series.length < period + 1) return 50;
  let gainSum = 0, lossSum = 0;
  for (let i = 1; i <= period; i++) {
    const d = series[i] - series[i - 1];
    if (d >= 0) gainSum += d; else lossSum -= d;
  }
  let avgGain = gainSum / period, avgLoss = lossSum / period;
  for (let i = period + 1; i < series.length; i++) {
    const d = series[i] - series[i - 1];
    const g = d > 0 ? d : 0;
    const l = d < 0 ? -d : 0;
    avgGain = (avgGain * (period - 1) + g) / period;
    avgLoss = (avgLoss * (period - 1) + l) / period;
  }
  // [v22.0] 평탄한 시계열(상승·하락 모두 0)은 과매수 100이 아니라 중립 50이 맞다.
  if (avgGain === 0 && avgLoss === 0) return 50;
  if (avgLoss === 0) return 100;
  if (avgGain === 0) return 0;
  return 100 - 100 / (1 + avgGain / avgLoss);
}

/** MACD(12, 26, 9) 계산 및 히스토그램 반전 감지 */
export function calcMACDFallback(closes) {
  if (closes.length < 35) return { macd: 0, signal: 0, hist: 0, prevHist: 0, direction: '중립', turningUp: false };
  const ema12 = emaSeries(closes, 12);
  const ema26 = emaSeries(closes, 26);
  const macdLine = closes.map((_, i) => ema12[i] - ema26[i]);
  const signalArr = emaSeries(macdLine, 9);
  const last = closes.length - 1;
  const macdVal = macdLine[last];
  const signalVal = signalArr[last];
  const hist = macdVal - signalVal;
  const prevHist = macdLine[last - 1] - signalArr[last - 1];
  const prev2Hist = last >= 2 ? (macdLine[last - 2] - signalArr[last - 2]) : prevHist;
  let direction = '중립';
  if (hist > 0 && macdVal > 0) direction = '상승';
  else if (hist < 0 && macdVal < 0) direction = '하락';
  else if (hist > 0 && prevHist <= 0) direction = '상승';
  else if (hist < 0 && prevHist >= 0) direction = '하락';
  const turningUp = hist > prevHist && prevHist <= prev2Hist;
  return { macd: macdVal, signal: signalVal, hist, prevHist, direction, turningUp };
}

/** 볼린저밴드(20, 2) 계산 */
export function calcBollingerBands(closes, period = 20, mult = 2) {
  if (closes.length < period) return { upper: null, middle: null, lower: null, pctB: null, bandwidthPct: null };
  const slice = closes.slice(-period);
  const mean = slice.reduce((a, b) => a + b, 0) / period;
  const variance = slice.reduce((a, b) => a + (b - mean) ** 2, 0) / period;
  const std = Math.sqrt(variance);
  const upper = mean + mult * std;
  const lower = mean - mult * std;
  const last = closes[closes.length - 1];
  const pctB = upper - lower > 0 ? (last - lower) / (upper - lower) : 0.5;
  const bandwidthPct = mean > 0 ? ((upper - lower) / mean) * 100 : null;
  return { upper, middle: mean, lower, pctB, bandwidthPct };
}

/** ATR(14) 변동성 계산 */
export function calcATR(bars, period = 14) {
  if (!Array.isArray(bars) || bars.length < period + 1) return null;
  const trs = [];
  for (let i = 1; i < bars.length; i++) {
    const h = Number(bars[i].high);
    const l = Number(bars[i].low);
    const pc = Number(bars[i - 1].close);
    if (!Number.isFinite(h) || !Number.isFinite(l) || !Number.isFinite(pc)) continue;
    trs.push(Math.max(h - l, Math.abs(h - pc), Math.abs(l - pc)));
  }
  if (trs.length < period) return null;
  let atr = trs.slice(0, period).reduce((a, b) => a + b, 0) / period;
  for (let i = period; i < trs.length; i++) {
    atr = (atr * (period - 1) + trs[i]) / period;
  }
  return atr;
}

/** ADX(14) 추세 강도 순수 JS 계산 (20+ 추세장, 25+ 강한 추세) */
export function calcADXFallback(bars, period = 14) {
  if (!Array.isArray(bars) || bars.length < period * 2 + 2) return null;
  const trs = [], plusDMs = [], minusDMs = [];
  for (let i = 1; i < bars.length; i++) {
    const h = Number(bars[i].high), l = Number(bars[i].low);
    const ph = Number(bars[i - 1].high), pl = Number(bars[i - 1].low), pc = Number(bars[i - 1].close);
    const upMove = h - ph;
    const downMove = pl - l;
    plusDMs.push(upMove > downMove && upMove > 0 ? upMove : 0);
    minusDMs.push(downMove > upMove && downMove > 0 ? downMove : 0);
    trs.push(Math.max(h - l, Math.abs(h - pc), Math.abs(l - pc)));
  }
  let smTR = trs.slice(0, period).reduce((a, b) => a + b, 0);
  let smPlus = plusDMs.slice(0, period).reduce((a, b) => a + b, 0);
  let smMinus = minusDMs.slice(0, period).reduce((a, b) => a + b, 0);
  const dxs = [];
  for (let i = period; i < trs.length; i++) {
    smTR = smTR - smTR / period + trs[i];
    smPlus = smPlus - smPlus / period + plusDMs[i];
    smMinus = smMinus - smMinus / period + minusDMs[i];
    if (smTR > 0) {
      const pdi = (smPlus / smTR) * 100;
      const mdi = (smMinus / smTR) * 100;
      const denom = pdi + mdi;
      dxs.push(denom > 0 ? (Math.abs(pdi - mdi) / denom) * 100 : 0);
    }
  }
  if (dxs.length < period) return null; // [v22.0] DX 표본이 모자라면 ADX로 오표기하지 않고 null
  let adx = dxs.slice(0, period).reduce((a, b) => a + b, 0) / period;
  for (let i = period; i < dxs.length; i++) {
    adx = (adx * (period - 1) + dxs[i]) / period;
  }
  return adx;
}

/** CCI(20) 상품채널지수 계산 */
export function calcCCIFallback(bars, period = 20) {
  if (!Array.isArray(bars) || bars.length < period) return null;
  const slice = bars.slice(-period);
  const tps = slice.map((b) => (Number(b.high) + Number(b.low) + Number(b.close)) / 3);
  const sma = tps.reduce((a, b) => a + b, 0) / period;
  const meanDev = tps.reduce((a, b) => a + Math.abs(b - sma), 0) / period;
  if (meanDev === 0) return 0;
  return (tps[tps.length - 1] - sma) / (0.015 * meanDev);
}

/** 스토캐스틱(14, 3) 계산 */
export function calcStochasticFallback(bars, kPeriod = 14, dPeriod = 3) {
  if (!Array.isArray(bars) || bars.length < kPeriod + dPeriod) return { k: null, d: null };
  const ks = [];
  for (let end = bars.length - dPeriod; end < bars.length; end++) {
    const win = bars.slice(end - kPeriod + 1, end + 1);
    const highest = Math.max(...win.map((b) => Number(b.high)));
    const lowest = Math.min(...win.map((b) => Number(b.low)));
    const lastClose = Number(win[win.length - 1].close);
    ks.push(highest > lowest ? ((lastClose - lowest) / (highest - lowest)) * 100 : 50);
  }
  const k = ks[ks.length - 1];
  const d = ks.reduce((a, b) => a + b, 0) / ks.length;
  return { k, d };
}

/** 20일 거래량 가중 평균가(VWAP) 계산 */
export function calcVWAP(bars, period = 20) {
  if (!Array.isArray(bars) || bars.length < 5) return null;
  const slice = bars.slice(-period);
  let pvSum = 0, vSum = 0;
  for (const b of slice) {
    const tp = (Number(b.high) + Number(b.low) + Number(b.close)) / 3;
    const vol = Math.max(0, Number(b.vol) || 0);
    pvSum += tp * vol;
    vSum += vol;
  }
  return vSum > 0 ? pvSum / vSum : null;
}

/** OBV 20일 수급 추세 계산 */
export function calcOBVTrend(bars) {
  if (!Array.isArray(bars) || bars.length < 22) return '중립';
  let obv = 0;
  const series = [0];
  for (let i = 1; i < bars.length; i++) {
    const c = Number(bars[i].close), pc = Number(bars[i - 1].close), v = Number(bars[i].vol) || 0;
    if (c > pc) obv += v;
    else if (c < pc) obv -= v;
    series.push(obv);
  }
  const recent = series[series.length - 1];
  const prev10 = series[series.length - 11];
  if (recent > prev10) return '매집 우위';
  if (recent < prev10) return '분산 우위';
  return '중립';
}

/** 최근 캔들스틱 패턴 자동 감지 */
export function detectCandlePatterns(bars, volRatio = 1) {
  const patterns = [];
  if (!Array.isArray(bars) || bars.length < 3) return patterns;
  const cur = bars[bars.length - 1];
  const prev = bars[bars.length - 2];
  const body = Math.abs(cur.close - cur.open);
  const range = Math.max(0.0001, cur.high - cur.low);
  const upperWick = cur.high - Math.max(cur.open, cur.close);
  const lowerWick = Math.min(cur.open, cur.close) - cur.low;
  const isBull = cur.close > cur.open;
  const prevBull = prev.close > prev.open;
  const bodyPct = cur.open > 0 ? ((cur.close - cur.open) / cur.open) * 100 : 0;

  // 1. 상승 장악형 (Bullish Engulfing)
  if (!prevBull && isBull && cur.open <= prev.close && cur.close >= prev.open && body > Math.abs(prev.close - prev.open) * 0.9) {
    patterns.push('상승 장악형(강한 매수 전환)');
  }
  // 2. 하락 장악형 (Bearish Engulfing)
  if (prevBull && !isBull && cur.open >= prev.close && cur.close <= prev.open && body > Math.abs(prev.close - prev.open) * 0.9) {
    patterns.push('하락 장악형(단기 매도 압력)');
  }
  // 3. 망치형 / 아래꼬리 지지 (v22.0: 몸통 0인 도지가 망치형으로 오판되지 않도록 body>0 조건 추가)
  if (body > 0 && lowerWick >= body * 1.8 && upperWick <= range * 0.25) {
    patterns.push('아래꼬리 지지(저가 매수 유입)');
  }
  // 4. 윗꼬리 매물 저항
  if (body > 0 && upperWick >= body * 1.8 && lowerWick <= range * 0.25) {
    patterns.push('윗꼬리 저항(고점 차익 매물)');
  }
  // 5. 거래량 동반 장대양봉 돌파
  if (isBull && bodyPct >= 3.5 && volRatio >= 1.5) {
    patterns.push('거래량 동반 장대양봉 돌파');
  }
  // 6. 도지 캔들
  if (body / range <= 0.12) {
    patterns.push('도지 캔들(추세 변곡 탐색)');
  }
  if (!patterns.length) {
    patterns.push(isBull ? '일반 양봉 마감' : (cur.close < cur.open ? '일반 음봉 마감' : '보합 마감'));
  }
  return patterns;
}

/** 통합 정밀 기술적 지표 산출 (스캔 + 단건 정밀 분석 공용) */
export async function computeIndicators(bars, closesAdj) {
  const [indLib, tsLib] = await Promise.all([loadIndicatorsLib(), loadTradingSignalsLib()]);
  const n = closesAdj.length;
  const engines = [];

  let rsi = calcRSIFallback(closesAdj, 14);
  let macdInfo = calcMACDFallback(closesAdj);
  let bb = calcBollingerBands(closesAdj, 20, 2);
  let atr = calcATR(bars, 14);
  let adx = calcADXFallback(bars, 14);
  let cci = calcCCIFallback(bars, 20);
  let stoch = calcStochasticFallback(bars, 14, 3);
  const vwap20 = calcVWAP(bars, 20);
  const obvTrend = calcOBVTrend(bars);

  // 1) bennycode/trading-signals 정밀 어댑터 (ADX, CCI, RSI, ATR)
  if (tsLib) {
    try {
      if (typeof tsLib.ADX === 'function') {
        const adxInd = new tsLib.ADX(14);
        for (const b of bars) adxInd.add({ high: b.high, low: b.low, close: b.close });
        if (adxInd.isStable) {
          const v = Number(adxInd.getResult());
          if (Number.isFinite(v)) { adx = v; engines.push('bennycode/trading-signals'); }
        }
      }
      if (typeof tsLib.CCI === 'function') {
        const cciInd = new tsLib.CCI(20);
        for (const b of bars) cciInd.add({ high: b.high, low: b.low, close: b.close });
        if (cciInd.isStable) {
          const v = Number(cciInd.getResult());
          if (Number.isFinite(v)) { cci = v; }
        }
      }
      if (typeof tsLib.StochasticOscillator === 'function') {
        const stoInd = new tsLib.StochasticOscillator(14, 3, 3);
        for (const b of bars) stoInd.add({ high: b.high, low: b.low, close: b.close });
        if (stoInd.isStable) {
          const r = stoInd.getResult();
          if (r && Number.isFinite(Number(r.stochK)) && Number.isFinite(Number(r.stochD))) {
            stoch = { k: Number(r.stochK), d: Number(r.stochD) };
          }
        }
      }
    } catch {
      // 안전 폴백 유지
    }
  }

  // 2) ixjb94/indicators-js 초고속 어댑터 (RSI, Bollinger Bands, ATR)
  if (indLib && typeof indLib.Indicators === 'function') {
    try {
      const ind = new indLib.Indicators();
      if (typeof ind.rsi === 'function') {
        const res = ind.rsi(closesAdj, 14);
        const last = Array.isArray(res) ? res[res.length - 1] : null;
        if (Number.isFinite(last)) { rsi = last; engines.push('ixjb94/indicators-js'); }
      }
      if (typeof ind.bbands === 'function') {
        const bbRes = ind.bbands(closesAdj, 20, 2);
        const lastIdx = Array.isArray(bbRes?.[0]) ? bbRes[0].length - 1 : -1;
        if (lastIdx >= 0 && Number.isFinite(bbRes[2]?.[lastIdx]) && Number.isFinite(bbRes[0]?.[lastIdx])) {
          const lower = bbRes[0][lastIdx], middle = bbRes[1][lastIdx], upper = bbRes[2][lastIdx];
          const pctB = upper - lower > 0 ? (closesAdj[n - 1] - lower) / (upper - lower) : 0.5;
          const bandwidthPct = middle > 0 ? ((upper - lower) / middle) * 100 : null;
          bb = { lower, middle, upper, pctB, bandwidthPct };
        }
      }
      if (typeof ind.atr === 'function' && bars.length > 15) {
        const highs = bars.map((b) => Number(b.high));
        const lows = bars.map((b) => Number(b.low));
        const closes = bars.map((b) => Number(b.close));
        const atrRes = ind.atr(highs, lows, closes, 14);
        const lastAtr = Array.isArray(atrRes) ? atrRes[atrRes.length - 1] : null;
        if (Number.isFinite(lastAtr)) { atr = lastAtr; }
      }
    } catch {
      // 안전 폴백 유지
    }
  }

  const engine = engines.length ? [...new Set(engines)].join(' + ') : 'pure-js-fallback';

  // 최근 20봉 / 60봉 지지선·저항선
  const win20 = bars.slice(-20);
  const win60 = bars.slice(-60);
  const support20 = win20.length ? Math.min(...win20.map((b) => Number(b.low))) : null;
  const resistance20 = win20.length ? Math.max(...win20.map((b) => Number(b.high))) : null;
  const high60 = win60.length ? Math.max(...win60.map((b) => Number(b.high))) : null;
  const low60 = win60.length ? Math.min(...win60.map((b) => Number(b.low))) : null;

  return {
    engine,
    rsi,
    macdInfo,
    bb,
    atr,
    adx,
    cci,
    stoch,
    vwap20,
    obvTrend,
    support20,
    resistance20,
    high60,
    low60,
    ma5: smaAt(closesAdj, n - 1, 5),
    ma20: smaAt(closesAdj, n - 1, 20),
    ma60: smaAt(closesAdj, n - 1, 60),
    ma120: smaAt(closesAdj, n - 1, 120),
    ma20Prev: smaAt(closesAdj, n - 2, 20),
  };
}
