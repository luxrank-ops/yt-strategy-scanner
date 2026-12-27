// strategy-lab/src/indicators.mjs — 기술적 지표 시리즈 (technicalindicators 3.1.0, MIT)
// 모든 값은 "i번째 봉 종가까지의 정보만" 사용한다(미래참조 없음):
//  - 지표 결과는 오른쪽 정렬, i 시점 값은 bars[0..i]만으로 계산된다.
//  - avgVol20은 당일 거래량을 제외한 직전 20일 평균(스캐너 precomputeIndicatorSeries와 동일 규약).
import { SMA, EMA, RSI, ATR, ADX, MACD, BollingerBands, StochasticRSI, CCI, MFI, WilliamsR, ROC } from 'technicalindicators';

/** [date,o,h,l,c,v] 배열을 객체 배열로. */
export function toBarObjects(bars) {
  return bars.map((b) => (Array.isArray(b)
    ? { date: b[0], open: +b[1], high: +b[2], low: +b[3], close: +b[4], vol: +(b[5] || 0) }
    : { date: b.date, open: +b.open, high: +b.high, low: +b.low, close: +b.close, vol: +(b.vol ?? b.volume ?? 0) }));
}

/** technicalindicators 결과(길이 n-period+1)를 길이 n 배열로 오른쪽 정렬. */
export function alignResult(result, n, pick = (v) => v) {
  const out = new Array(n).fill(null);
  if (!Array.isArray(result)) return out;
  const offset = n - result.length;
  for (let k = 0; k < result.length; k++) {
    const i = offset + k;
    if (i >= 0 && i < n) out[i] = pick(result[k]);
  }
  return out;
}

/**
 * 일봉 OHLCV에서 지표 시리즈를 1회 계산한다(종목당 1회, 백테스트·워크포워드 공용).
 * 반환: { dates, open, high, low, close, vol, sma5, sma20, sma50, sma60, sma200, ema20, rsi14, atr14, atrPct, adx14, avgVol20, macdHist, bbUpper, bbLower, vol20AnnualPct }
 */
export function buildIndicatorSeries(bars) {
  const b = toBarObjects(bars);
  const n = b.length;
  const dates = b.map((x) => x.date);
  const close = b.map((x) => x.close);
  const high = b.map((x) => x.high);
  const low = b.map((x) => x.low);
  const open = b.map((x) => x.open);
  const vol = b.map((x) => x.vol);

  const sma = (p) => alignResult(SMA.calculate({ period: p, values: close }), n);
  const sma5 = sma(5), sma20 = sma(20), sma50 = sma(50), sma60 = sma(60), sma200 = sma(200);
  const ema20 = alignResult(EMA.calculate({ period: 20, values: close }), n);
  const ema50 = alignResult(EMA.calculate({ period: 50, values: close }), n);
  const rsi14 = alignResult(RSI.calculate({ period: 14, values: close }), n);

  const atrInput = b.map((x) => ({ high: x.high, low: x.low, close: x.close }));
  const atr14 = alignResult(ATR.calculate({ period: 14, high: atrInput.map((x) => x.high), low: atrInput.map((x) => x.low), close: atrInput.map((x) => x.close) }), n);
  const atrPct = atr14.map((a, i) => (a !== null && close[i] > 0 ? (a / close[i]) * 100 : null));

  const adx14 = alignResult(ADX.calculate({ period: 14, high: atrInput.map((x) => x.high), low: atrInput.map((x) => x.low), close: atrInput.map((x) => x.close) }), n, (v) => v.adx);

  const macdRes = alignResult(MACD.calculate({ fastPeriod: 12, slowPeriod: 26, signalPeriod: 9, values: close, SimpleMAOscillator: false, SimpleMASignal: false }), n);
  const macdHist = macdRes.map((v) => (v ? v.histogram : null));
  const macdLine = macdRes.map((v) => (v ? v.MACD : null));
  const macdSignal = macdRes.map((v) => (v ? v.signal : null));
  const bb = alignResult(BollingerBands.calculate({ period: 20, stdDev: 2, values: close }), n);
  const bbUpper = bb.map((x) => (x ? x.upper : null));
  const bbLower = bb.map((x) => (x ? x.lower : null));
  // 밴드 폭(%)과 직전 252일 내 백분위(스퀴즈 판정)
  const bbWidthPct = new Array(n).fill(null);
  for (let i = 0; i < n; i++) {
    if (bbUpper[i] !== null && bbLower[i] !== null && sma20[i] !== null && sma20[i] > 0) {
      bbWidthPct[i] = ((bbUpper[i] - bbLower[i]) / sma20[i]) * 100;
    }
  }
  const bbWidthPctile252 = new Array(n).fill(null);
  for (let i = 0; i < n; i++) {
    if (bbWidthPct[i] === null) continue;
    let below = 0, total = 0;
    for (let k = Math.max(0, i - 251); k <= i; k++) {
      if (bbWidthPct[k] === null) continue;
      total++;
      if (bbWidthPct[k] <= bbWidthPct[i]) below++;
    }
    if (total >= 60) bbWidthPctile252[i] = (below / total) * 100;
  }
  // 돈치안 채널(직전 N봉 고가 최댓값/저가 최솟값, 당일 제외 → 룩어헤드 차단)
  const rollingMax = (src, N) => {
    const out = new Array(n).fill(null);
    for (let i = 0; i < n; i++) {
      if (i < N) continue;
      let m = -Infinity;
      for (let k = i - N; k < i; k++) m = Math.max(m, src[k]);
      out[i] = m;
    }
    return out;
  };
  const rollingMin = (src, N) => {
    const out = new Array(n).fill(null);
    for (let i = 0; i < n; i++) {
      if (i < N) continue;
      let m = Infinity;
      for (let k = i - N; k < i; k++) m = Math.min(m, src[k]);
      out[i] = m;
    }
    return out;
  };
  const high20Prev = rollingMax(high, 20);
  const high55Prev = rollingMax(high, 55);
  const high120Prev = rollingMax(high, 120);
  const low14 = rollingMin(low, 14);
  const high14 = rollingMax(high, 14);
  // 52주 고점(당일 포함 — 당일 종가 시점엔 당일 고가도 알 수 있음)
  const high252 = new Array(n).fill(null);
  for (let i = 0; i < n; i++) {
    let m = -Infinity;
    for (let k = Math.max(0, i - 251); k <= i; k++) m = Math.max(m, high[k]);
    if (i >= 60) high252[i] = m;
  }
  // 스토캐스틱 %K(14) — (종가 − 14일 최저) / (14일 최고 − 14일 최저) × 100
  const stochK14 = new Array(n).fill(null);
  for (let i = 0; i < n; i++) {
    if (low14[i] !== null && high14[i] !== null && high14[i] > low14[i]) {
      stochK14[i] = ((close[i] - low14[i]) / (high14[i] - low14[i])) * 100;
    }
  }
  const roc = (N) => { const out = new Array(n).fill(null); for (let i = N; i < n; i++) { if (close[i - N] > 0) out[i] = ((close[i] / close[i - N]) - 1) * 100; } return out; };
  const roc20 = roc(20), roc60 = roc(60);

  // 직전 20일 평균 거래량(당일 제외 → 룩어헤드 차단)
  const avgVol20 = new Array(n).fill(null);
  let sum = 0;
  for (let i = 0; i < n; i++) {
    if (i >= 20) avgVol20[i] = Math.max(1, sum / 20);
    sum += vol[i];
    if (i >= 20) sum -= vol[i - 20];
  }

  // 20일 실현변동성(연환산 %) — 로그수익률 표본표준편차 × sqrt(252)
  const rets = new Array(n).fill(null);
  for (let i = 1; i < n; i++) rets[i] = Math.log(close[i] / close[i - 1]);
  const vol20AnnualPct = new Array(n).fill(null);
  for (let i = 20; i < n; i++) {
    let m = 0, cnt = 0;
    for (let k = i - 19; k <= i; k++) { if (Number.isFinite(rets[k])) { m += rets[k]; cnt++; } }
    if (cnt < 10) continue;
    m /= cnt;
    let v = 0;
    for (let k = i - 19; k <= i; k++) { if (Number.isFinite(rets[k])) v += (rets[k] - m) ** 2; }
    const sd = Math.sqrt(v / (cnt - 1));
    vol20AnnualPct[i] = sd * Math.sqrt(252) * 100;
  }

  return { n, dates, open, high, low, close, vol, sma5, sma20, sma50, sma60, sma200, ema20, ema50, rsi14, atr14, atrPct, adx14, avgVol20, macdHist, macdLine, macdSignal, bbUpper, bbLower, bbWidthPct, bbWidthPctile252, high20Prev, high55Prev, high120Prev, low14, high14, high252, stochK14, roc20, roc60, vol20AnnualPct };
}

/** 보조 지표(전략 설명 검증용) — StochasticRSI/CCI/MFI/WilliamsR/ROC. 필요 시에만 호출. */
export function auxiliaryIndicators(bars) {
  const s = buildIndicatorSeries(bars);
  const n = s.n;
  const b = toBarObjects(bars);
  const srsiK = alignResult(StochasticRSI.calculate({ values: s.close, rsiPeriod: 14, stochasticPeriod: 14, kPeriod: 3, dPeriod: 3 }), n, (v) => v.k);
  const cci = alignResult(CCI.calculate({ period: 20, high: s.high, low: s.low, close: s.close }), n);
  const mfi = alignResult(MFI.calculate({ period: 14, high: s.high, low: s.low, close: s.close, volume: s.vol }), n);
  const wr = alignResult(WilliamsR.calculate({ period: 14, high: s.high, low: s.low, close: s.close }), n);
  const roc = alignResult(ROC.calculate({ period: 12, values: s.close }), n);
  return { ...s, srsiK, cci, mfi, williamsR: wr, roc, _bars: b.length };
}
