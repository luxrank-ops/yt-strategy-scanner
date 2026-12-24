// src/indicators.js — @ixjb94/indicators-js 어댑터 + 순수 JS 안전 폴백
// 지원 지표: SMA, EMA, RSI, MACD, Bollinger Bands (%B), ATR (변동성 손절 참고치)

let cachedLib = undefined;

async function loadIndicatorsLib() {
  if (cachedLib !== undefined) return cachedLib;
  try {
    const mod = await import('@ixjb94/indicators-js');
    cachedLib = mod?.default || mod || null;
  } catch {
    cachedLib = null;
  }
  return cachedLib;
}

export function smaAt(closes, endIdx, period) {
  if (endIdx - period + 1 < 0) return null;
  let sum = 0;
  for (let i = endIdx - period + 1; i <= endIdx; i++) sum += closes[i];
  return sum / period;
}

export function emaSeries(values, period) {
  const out = new Array(values.length).fill(null);
  if (!values.length) return out;
  const k = 2 / (period + 1);
  out[0] = values[0];
  for (let i = 1; i < values.length; i++) out[i] = values[i] * k + out[i - 1] * (1 - k);
  return out;
}

export function calcRSIFallback(closes, period = 14) {
  if (closes.length < period + 1) return 50;
  let gainSum = 0, lossSum = 0;
  for (let i = 1; i <= period; i++) {
    const d = closes[i] - closes[i - 1];
    if (d >= 0) gainSum += d; else lossSum -= d;
  }
  let avgGain = gainSum / period, avgLoss = lossSum / period;
  for (let i = period + 1; i < closes.length; i++) {
    const d = closes[i] - closes[i - 1];
    const g = d > 0 ? d : 0;
    const l = d < 0 ? -d : 0;
    avgGain = (avgGain * (period - 1) + g) / period;
    avgLoss = (avgLoss * (period - 1) + l) / period;
  }
  if (avgLoss === 0) return 100;
  return 100 - 100 / (1 + avgGain / avgLoss);
}

export function calcMACDFallback(closes) {
  if (closes.length < 35) return { macd: 0, signal: 0, hist: 0, direction: '중립' };
  const ema12 = emaSeries(closes, 12);
  const ema26 = emaSeries(closes, 26);
  const macdLine = closes.map((_, i) => ema12[i] - ema26[i]);
  const signalArr = emaSeries(macdLine, 9);
  const last = closes.length - 1;
  const macdVal = macdLine[last];
  const signalVal = signalArr[last];
  const hist = macdVal - signalVal;
  const prevHist = macdLine[last - 1] - signalArr[last - 1];
  let direction = '중립';
  if (hist > 0 && macdVal > 0) direction = '상승';
  else if (hist < 0 && macdVal < 0) direction = '하락';
  else if (hist > 0 && prevHist <= 0) direction = '상승';
  else if (hist < 0 && prevHist >= 0) direction = '하락';
  return { macd: macdVal, signal: signalVal, hist, direction };
}

export function calcBollingerBands(closes, period = 20, mult = 2) {
  if (closes.length < period) return { upper: null, middle: null, lower: null, pctB: null };
  const slice = closes.slice(-period);
  const mean = slice.reduce((a, b) => a + b, 0) / period;
  const variance = slice.reduce((a, b) => a + (b - mean) ** 2, 0) / period;
  const std = Math.sqrt(variance);
  const upper = mean + mult * std;
  const lower = mean - mult * std;
  const last = closes[closes.length - 1];
  const pctB = upper - lower > 0 ? (last - lower) / (upper - lower) : 0.5;
  return { upper, middle: mean, lower, pctB };
}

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

export async function computeIndicators(bars, closesAdj) {
  const lib = await loadIndicatorsLib();
  const n = closesAdj.length;
  let engine = 'pure-js-fallback';
  let rsi = calcRSIFallback(closesAdj, 14);
  let macdInfo = calcMACDFallback(closesAdj);
  let bb = calcBollingerBands(closesAdj, 20, 2);
  let atr = calcATR(bars, 14);

  if (lib && typeof lib.Indicators === 'function') {
    try {
      const ind = new lib.Indicators();
      if (typeof ind.rsi === 'function') {
        const res = ind.rsi(closesAdj, 14);
        const last = Array.isArray(res) ? res[res.length - 1] : null;
        if (Number.isFinite(last)) { rsi = last; engine = 'ixjb94/indicators-js'; }
      }
      if (typeof ind.bbands === 'function') {
        const bbRes = ind.bbands(closesAdj, 20, 2);
        const lastIdx = Array.isArray(bbRes?.[0]) ? bbRes[0].length - 1 : -1;
        if (lastIdx >= 0 && Number.isFinite(bbRes[2]?.[lastIdx]) && Number.isFinite(bbRes[0]?.[lastIdx])) {
          const lower = bbRes[0][lastIdx], middle = bbRes[1][lastIdx], upper = bbRes[2][lastIdx];
          const pctB = upper - lower > 0 ? (closesAdj[n - 1] - lower) / (upper - lower) : 0.5;
          bb = { lower, middle, upper, pctB };
          engine = 'ixjb94/indicators-js';
        }
      }
      if (typeof ind.atr === 'function' && bars.length > 15) {
        const highs = bars.map((b) => Number(b.high));
        const lows = bars.map((b) => Number(b.low));
        const closes = bars.map((b) => Number(b.close));
        const atrRes = ind.atr(highs, lows, closes, 14);
        const lastAtr = Array.isArray(atrRes) ? atrRes[atrRes.length - 1] : null;
        if (Number.isFinite(lastAtr)) { atr = lastAtr; engine = 'ixjb94/indicators-js'; }
      }
    } catch {
      engine = 'pure-js-fallback';
    }
  }

  return {
    engine,
    rsi,
    macdInfo,
    bb,
    atr,
    ma5: smaAt(closesAdj, n - 1, 5),
    ma20: smaAt(closesAdj, n - 1, 20),
    ma60: smaAt(closesAdj, n - 1, 60),
    ma20Prev: smaAt(closesAdj, n - 2, 20),
  };
}
