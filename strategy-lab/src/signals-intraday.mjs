// strategy-lab/src/signals-intraday.mjs — 분봉(5m·15m·1m) + 일봉(국면) 지표 컨텍스트와 단타 신호 7종
// 규약(전부 룩어헤드 차단):
//  - 신호는 i번 봉이 "완성(종가 확정)"된 시점의 정보(i 포함 과거만)로만 판정한다.
//  - 상위 시간봉(15m)은 그 봉의 종료시각(t+900초) ≤ 현재 5m 봉 종료시각(t+300초)인 "이미 완성된 봉"만 쓴다.
//  - 일봉 필터(MTF-3)는 당일 봉이 아니라 "직전 완성 일봉"(date < 오늘)만 쓴다.
//  - 체결은 항상 신호 봉의 다음 봉 시가(backtest-intraday.mjs simulateIntraday).
//  - VWAP은 세션(당일) 누적, EMA는 연속 시리즈 기준. 모든 지표는 i 시점까지의 값만 사용.
//
// Yahoo 무료 API는 3분봉을 제공하지 않는다(interval=3m → HTTP 400). MTF-1은 브리프대로 15m+5m로 구현한다.

export const TF_SECONDS = Object.freeze({ '1m': 60, '5m': 300, '15m': 900, '1d': 86400 });
export const SESSION_OPEN_HM = Object.freeze({ KR: '09:00', US: '09:30' });

const fmtCache = new Map();
export function localParts(unixSec, timeZone) {
  let f = fmtCache.get(timeZone);
  if (!f) {
    f = new Intl.DateTimeFormat('en-GB', { timeZone, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' });
    fmtCache.set(timeZone, f);
  }
  const parts = Object.fromEntries(f.formatToParts(new Date(unixSec * 1000)).map((p) => [p.type, p.value]));
  return { date: `${parts.year}-${parts.month}-${parts.day}`, hm: `${parts.hour}:${parts.minute}` };
}

// ---------- 수학 유틸 ----------
export function emaSeries(values, period) {
  const n = values.length;
  const out = new Array(n).fill(null);
  if (n < period) return out;
  let sum = 0;
  for (let i = 0; i < period; i++) sum += values[i];
  let prev = sum / period;
  out[period - 1] = prev;
  const k = 2 / (period + 1);
  for (let i = period; i < n; i++) {
    prev = values[i] * k + prev * (1 - k);
    out[i] = prev;
  }
  return out;
}

export function smaSeries(values, period) {
  const n = values.length;
  const out = new Array(n).fill(null);
  let sum = 0;
  for (let i = 0; i < n; i++) {
    sum += values[i];
    if (i >= period) sum -= values[i - period];
    if (i >= period - 1) out[i] = sum / period;
  }
  return out;
}

function bollingerSeries(closes, period = 20, mult = 2) {
  const n = closes.length;
  const mid = smaSeries(closes, period);
  const upper = new Array(n).fill(null), lower = new Array(n).fill(null), widthPct = new Array(n).fill(null);
  for (let i = period - 1; i < n; i++) {
    let s = 0;
    const m = mid[i];
    for (let k = i - period + 1; k <= i; k++) s += (closes[k] - m) ** 2;
    const sd = Math.sqrt(s / period);
    upper[i] = m + mult * sd;
    lower[i] = m - mult * sd;
    widthPct[i] = m > 0 ? ((upper[i] - lower[i]) / m) * 100 : null;
  }
  return { mid, upper, lower, widthPct };
}

/** i 시점 밴드폭의 직전 lookback봉 내 백분위(0~1) — i 포함 과거만 */
export function rollingPercentile(values, lookback) {
  const n = values.length;
  const out = new Array(n).fill(null);
  for (let i = 0; i < n; i++) {
    if (values[i] === null || values[i] === undefined) continue;
    let cnt = 0, le = 0;
    for (let k = Math.max(0, i - lookback + 1); k <= i; k++) {
      const v = values[k];
      if (v === null || v === undefined) continue;
      cnt++;
      if (v <= values[i]) le++;
    }
    if (cnt >= Math.min(30, lookback)) out[i] = le / cnt;
  }
  return out;
}

export function wilderATR(high, low, close, period = 14) {
  const n = close.length;
  const out = new Array(n).fill(null);
  const tr = new Array(n).fill(0);
  for (let i = 1; i < n; i++) tr[i] = Math.max(high[i] - low[i], Math.abs(high[i] - close[i - 1]), Math.abs(low[i] - close[i - 1]));
  if (n <= period) return out;
  let atr = 0;
  for (let i = 1; i <= period; i++) atr += tr[i];
  atr /= period;
  out[period] = atr;
  for (let i = period + 1; i < n; i++) { atr = (atr * (period - 1) + tr[i]) / period; out[i] = atr; }
  return out;
}

/** i 시점 직전 lookback봉 평균(현재 봉 제외) */
export function prevRollingAvg(values, lookback) {
  const n = values.length;
  const out = new Array(n).fill(null);
  let sum = 0, cnt = 0;
  for (let i = 0; i < n; i++) {
    if (cnt === lookback) out[i] = sum / lookback;
    else if (i >= lookback) out[i] = sum / lookback;
    sum += values[i]; cnt++;
    if (i >= lookback) sum -= values[i - lookback];
  }
  return out;
}

// ---------- 컨텍스트 ----------
/**
 * 분봉 캐시 문서(+symbol)에서 지표 컨텍스트를 만든다.
 * @param {object} doc intraday-5m/15m/1m JSON
 * @param {string} symbol
 * @returns {object} ctx
 */
export function buildContext(doc, symbol) {
  const s = doc.series[symbol];
  if (!s) throw new Error(`series 없음: ${symbol}`);
  const bars = s.bars;
  const n = bars.length;
  const tz = s.tz || (s.market === 'KR' ? 'Asia/Seoul' : 'America/New_York');
  const ts = new Array(n), o = new Array(n), h = new Array(n), l = new Array(n), c = new Array(n), v = new Array(n);
  const date = new Array(n), hm = new Array(n);
  const dayIdx = new Array(n), barInDay = new Array(n), dayLen = new Array(n), dayLast = new Array(n), dayStart = new Array(n);
  const days = [];
  let cur = null;
  for (let i = 0; i < n; i++) {
    const b = bars[i];
    ts[i] = b[0]; o[i] = b[1]; h[i] = b[2]; l[i] = b[3]; c[i] = b[4]; v[i] = b[5];
    const lp = localParts(b[0], tz);
    date[i] = lp.date; hm[i] = lp.hm;
    if (!cur || cur.date !== lp.date) {
      cur = { date: lp.date, start: i, end: i, len: 0, complete: false };
      days.push(cur);
    }
    cur.end = i; cur.len = i - cur.start + 1;
    dayIdx[i] = days.length - 1;
    barInDay[i] = i - cur.start;
    dayStart[i] = cur.start;
  }
  for (const d of days) {
    for (let i = d.start; i <= d.end; i++) { dayLen[i] = d.len; dayLast[i] = d.end; }
    d.complete = hm[d.start] === (SESSION_OPEN_HM[s.market] || SESSION_OPEN_HM.US);
  }
  const dayComplete = new Array(n);
  for (let i = 0; i < n; i++) dayComplete[i] = days[dayIdx[i]].complete;

  // EMA·SMA·BB·ATR (연속 시리즈)
  const ema9 = emaSeries(c, 9), ema21 = emaSeries(c, 21), ema50 = emaSeries(c, 50);
  const sma20 = smaSeries(c, 20);
  const bb = bollingerSeries(c, 20, 2);
  const bbWidthPctile = rollingPercentile(bb.widthPct, 120);
  const atr14 = wilderATR(h, l, c, 14);
  const atrPct = atr14.map((a, i) => (a !== null && c[i] > 0 ? (a / c[i]) * 100 : null));
  const avgVol20 = prevRollingAvg(v, 20);

  // 세션 VWAP (당일 누적, typical price = (h+l+c)/3)
  const vwap = new Array(n).fill(null);
  const dayHigh = new Array(n), dayLow = new Array(n), dayOpen = new Array(n);
  for (const d of days) {
    let cumPV = 0, cumV = 0;
    let hi = -Infinity, lo = Infinity;
    for (let i = d.start; i <= d.end; i++) {
      const tp = (h[i] + l[i] + c[i]) / 3;
      cumPV += tp * v[i]; cumV += v[i];
      vwap[i] = cumV > 0 ? cumPV / cumV : null;
      hi = Math.max(hi, h[i]); lo = Math.min(lo, l[i]);
      dayHigh[i] = hi; dayLow[i] = lo; dayOpen[i] = o[d.start];
    }
  }

  return {
    symbol, name: s.name || symbol, market: s.market, tz, n,
    ts, o, h, l, c, v, date, hm,
    dayIdx, barInDay, dayLen, dayLast, dayStart, dayComplete, days,
    arr: { ema9, ema21, ema50, sma20, bbMid: bb.mid, bbUpper: bb.upper, bbLower: bb.lower, bbWidthPct: bb.widthPct, bbWidthPctile, atr14, atrPct, avgVol20, vwap, dayHigh, dayLow, dayOpen },
  };
}

/**
 * 5m 컨텍스트의 각 봉 i에 대해 "그 봉 종료시각에 이미 완성된 15m 봉 인덱스"를 정렬한다.
 * 조건: ts15[k] + 900 <= ts5[i] + 300  (15m 봉의 종료시각 ≤ 5m 봉의 종료시각)
 * → 같은 시각에 함께 마감된 15m 봉까지는 사용 가능하지만, 아직 진행 중인 15m 봉은 절대 쓰지 않는다.
 */
export function alignHtf(htfCtx, ctx5m, htfSec = 900, baseSec = 300) {
  const n = ctx5m.n;
  const out = new Array(n).fill(-1);
  let k = -1;
  for (let i = 0; i < n; i++) {
    const close5 = ctx5m.ts[i] + baseSec;
    while (k + 1 < htfCtx.n && htfCtx.ts[k + 1] + htfSec <= close5) k++;
    // 날짜가 다르면(전일 15m 봉) 무효 → 당일 것만 유효하게 표시
    if (k >= 0 && htfCtx.date[k] === ctx5m.date[i]) out[i] = k; else out[i] = -1;
  }
  return out;
}

/** 일봉 컨텍스트: date 라벨 + SMA20/50/200 + 20일 수익률 */
export function buildDailyContext(dailyDoc, symbol, market) {
  const s = dailyDoc.series[symbol];
  if (!s) throw new Error(`daily series 없음: ${symbol}`);
  const tz = market === 'KR' ? 'Asia/Seoul' : 'America/New_York';
  const dates = [], o = [], h = [], l = [], c = [], v = [];
  for (const b of s.bars) {
    dates.push(localParts(b[0], tz).date);
    o.push(b[1]); h.push(b[2]); l.push(b[3]); c.push(b[4]); v.push(b[5]);
  }
  // daily bars는 거래소 현지 날짜 기준이라 중복·역순 정리
  const order = dates.map((d, i) => [d, i]).sort((a, b) => a[0].localeCompare(b[0]));
  const ud = [], uo = [], uh = [], ul = [], uc = [], uv = [];
  let lastD = null;
  for (const [d, i] of order) {
    if (d === lastD) { // 중복 날짜 → 마지막 값
      uo[uo.length - 1] = o[i]; uh[uh.length - 1] = h[i]; ul[ul.length - 1] = l[i]; uc[uc.length - 1] = c[i]; uv[uv.length - 1] = v[i];
      continue;
    }
    ud.push(d); uo.push(o[i]); uh.push(h[i]); ul.push(l[i]); uc.push(c[i]); uv.push(v[i]); lastD = d;
  }
  const sma20 = smaSeries(uc, 20), sma50 = smaSeries(uc, 50), sma200 = smaSeries(uc, 200);
  return { symbol, market, dates: ud, open: uo, high: uh, low: ul, close: uc, vol: uv, sma20, sma50, sma200 };
}

/**
 * 당일(date) 시점에 "직전 완성 일봉"(label < date)의 추세 상태를 반환.
 * trendMode: 'SMA50_200' (종가>SMA50 & SMA50>SMA200) | 'SMA200' (종가>SMA200) | 'SMA20_50' (종가>SMA20>SMA50) | 'NONE'
 */
export function dailyTrendAt(dailyCtx, date, trendMode = 'SMA50_200', minRet20Pct = null) {
  const { dates } = dailyCtx;
  let lo = 0, hi = dates.length - 1, k = -1;
  while (lo <= hi) { const m = (lo + hi) >> 1; if (dates[m] < date) { k = m; lo = m + 1; } else hi = m - 1; }
  if (k < 0) return false;
  const c = dailyCtx.close[k], s20 = dailyCtx.sma20[k], s50 = dailyCtx.sma50[k], s200 = dailyCtx.sma200[k];
  let ok;
  const mode = String(trendMode).toUpperCase();
  if (mode === 'NONE') ok = true;
  else if (mode === 'SMA200') ok = s200 !== null && c > s200;
  else if (mode === 'SMA20_50') ok = s20 !== null && s50 !== null && c > s20 && s20 > s50;
  else ok = s50 !== null && s200 !== null && s50 > s200 && c > s50; // SMA50_200
  if (ok && minRet20Pct !== null && minRet20Pct !== undefined) {
    const p = k >= 20 ? dailyCtx.close[k - 20] : null;
    ok = p !== null && ((c / p) - 1) * 100 >= minRet20Pct;
  }
  return ok;
}

/** 5m 컨텍스트 각 봉의 날짜별 일봉 필터 적용 결과(직전 완성 일봉만) */
export function alignDaily(dailyCtx, ctx, trendMode, minRet20Pct = null) {
  const cache = new Map();
  const out = new Array(ctx.n).fill(false);
  for (let i = 0; i < ctx.n; i++) {
    const d = ctx.date[i];
    if (!cache.has(d)) cache.set(d, dailyTrendAt(dailyCtx, d, trendMode, minRet20Pct));
    out[i] = cache.get(d);
  }
  return out;
}

// ---------- 신호 7종 (i 봉 종가 확정 시점의 정보만 사용) ----------
export const STRATEGY_IDS = Object.freeze(['S5-1', 'S5-2', 'S15-1', 'S15-2', 'MTF-1', 'MTF-2', 'MTF-3']);

/** S5-1: 5분 EMA 9/21 눌림목 + 거래량 재점화 */
export function signalS5_1(ctx, i, p) {
  const a = ctx.arr;
  if (i < 25) return false;
  const e9 = a.ema9[i], e21 = a.ema21[i];
  if (e9 === null || e21 === null) return false;
  const k = i - 3;
  if (k < 0 || a.ema21[k] === null || !(a.ema21[i] > a.ema21[k])) return false; // 완만한 우상향
  if (!(e9 > e21 && ctx.c[i] > e21)) return false;                              // 상승 추세 + 느린선 위
  // 최근 pullbackLookback봉 안에 EMA9 부근까지 실제로 눌린 봉이 있어야 한다(전일 종가 아래로 딥)
  const lb = Math.max(1, Number(p.pullbackLookback) || 3);
  const touch = Number(p.touchPct) || 0.15;
  let touched = false;
  for (let m = Math.max(1, i - lb + 1); m <= i; m++) {
    const e9m = a.ema9[m];
    if (e9m !== null && ctx.l[m] <= e9m * (1 + touch / 100) && ctx.l[m] < ctx.c[m - 1]) { touched = true; break; }
  }
  if (!touched) return false;
  if (!(ctx.c[i] > ctx.o[i] && ctx.c[i] > e9)) return false; // 반등 확정봉
  const av = a.avgVol20[i];
  if (av === null || av <= 0) return false;
  if (ctx.v[i] / av < (Number(p.volRatio) || 1.2)) return false; // 거래량 재점화
  if (p.aboveVwap && !(a.vwap[i] !== null && ctx.c[i] > a.vwap[i])) return false;
  return true;
}

/** S5-2: 5분 VWAP 돌파 → 리테스트 → 재상승 돌파 */
export function signalS5_2(ctx, i, p) {
  const a = ctx.arr;
  if (i < 25 || a.vwap[i] === null || a.vwap[i - 1] === null) return false;
  if (ctx.barInDay[i] < (Number(p.minBarsIntoDay) || 0)) return false;
  const lb = Math.max(2, Number(p.breakoutLookback) || 12);
  let j = -1;
  for (let m = i - 1; m >= Math.max(1, i - lb); m--) {
    if (a.vwap[m] !== null && a.vwap[m - 1] !== null && ctx.c[m] > a.vwap[m] && ctx.c[m - 1] <= a.vwap[m - 1]) { j = m; break; }
  }
  if (j < 0) return false;
  const structTol = Number(p.structureTolPct) || 0.3;
  for (let m = j; m <= i; m++) {
    if (a.vwap[m] === null || ctx.c[m] < a.vwap[m] * (1 - structTol / 100)) return false; // 구조 유지(종가가 VWAP 아래로 붕괴 안 함)
  }
  const retestTol = Number(p.retestTolPct) || 0.15;
  let retested = false;
  for (let m = j + 1; m <= i; m++) {
    if (a.vwap[m] !== null && ctx.l[m] <= a.vwap[m] * (1 + retestTol / 100)) { retested = true; break; }
  }
  if (!retested) return false;
  if (!(ctx.c[i] > ctx.o[i] && ctx.c[i] > a.vwap[i] && ctx.c[i] > ctx.h[i - 1])) return false; // 재상승 돌파봉
  const av = a.avgVol20[i];
  if (av === null || av <= 0 || ctx.v[i] / av < (Number(p.volRatio) || 1.1)) return false;
  return true;
}

/** S15-1: 15분 오전 볼린저 스퀴즈 + 박스권 돌파 */
export function signalS15_1(ctx, i, p) {
  const a = ctx.arr;
  if (i < 40) return false;
  if (!ctx.dayComplete[i]) return false;
  if (ctx.barInDay[i] < (Number(p.minBarInDay) || 3)) return false; // 박스 최소 3봉(45분) 이상 형성 후
  const morningEnd = p.morningEnd || '12:00';
  if (!(ctx.hm[i] < morningEnd)) return false; // 오전만
  const sq = a.bbWidthPctile[i - 1];
  if (sq === null || sq > (Number(p.squeezePctile) || 0.25)) return false; // 직전 봉 밴드폭이 최근 120봉 하위 25%
  const boxBars = Math.max(2, Number(p.boxBars) || 8);
  const b0 = Math.max(ctx.dayStart[i], i - boxBars); // 박스는 당일 봉만으로 구성(최근 boxBars봉)
  let boxHigh = -Infinity;
  for (let m = b0; m < i; m++) boxHigh = Math.max(boxHigh, ctx.h[m]);
  if (!(ctx.c[i] > boxHigh && ctx.c[i] > ctx.o[i])) return false;
  if (p.minBreakPct && ((ctx.c[i] / boxHigh) - 1) * 100 < p.minBreakPct) return false;
  const av = a.avgVol20[i];
  if (av === null || av <= 0 || ctx.v[i] / av < (Number(p.volRatio) || 1.0)) return false;
  return true;
}

/** S15-2: 15분 장초반 ORB(첫 15분 봉 고점) 돌파 — 당일 첫 돌파만 */
export function signalS15_2(ctx, i, p) {
  const a = ctx.arr;
  if (!ctx.dayComplete[i]) return false;      // 개장 첫 15분 봉이 있어야 함
  const ds = ctx.dayStart[i];
  if (i === ds) return false;
  const idx = ctx.barInDay[i];
  const win = Math.max(1, Number(p.entryWindowBars) || 8);
  if (idx > win) return false;                  // 장초반(기본 2시간)만
  const orbHigh = ctx.h[ds];                    // 첫 15분 봉 고점
  for (let m = ds + 1; m < i; m++) if (ctx.c[m] > orbHigh) return false; // 이미 돌파했으면 제외(첫 돌파만)
  if (!(ctx.c[i] > orbHigh && ctx.c[i] > ctx.o[i])) return false;
  if (p.requireVwapAbove !== false && !(a.vwap[i] !== null && ctx.c[i] > a.vwap[i])) return false;
  const av = a.avgVol20[i];
  if (av === null || av <= 0) return false;
  if ((Number(p.volRatio) || 0) > 0 && ctx.v[i] / av < p.volRatio) return false;
  return true;
}

/** MTF-1/MTF-2 공통 진입: 15분 방향(완성봉) + 5분 눌림 진입 */
export function signalMTF1(ctx, i, p, aux) {
  const htfIdx = aux?.htfIdx?.[i];
  if (htfIdx === undefined || htfIdx < 0) return false;
  const htf = aux.htf;
  const ha = htf.arr;
  if (ha.vwap[htfIdx] === null || ha.ema9[htfIdx] === null || ha.ema21[htfIdx] === null) return false;
  const dirUp = htf.c[htfIdx] > ha.vwap[htfIdx] && ha.ema9[htfIdx] > ha.ema21[htfIdx];
  if (!dirUp) return false;
  if (p.requireVwap5 && !(ctx.arr.vwap[i] !== null && ctx.c[i] > ctx.arr.vwap[i])) return false;
  return signalS5_1(ctx, i, p);
}

/** MTF-3: 일봉 상승 추세(직전 완성 일봉) + 5분 당일 신고가 돌파 */
export function signalMTF3(ctx, i, p, aux) {
  if (!aux?.dailyOk?.[i]) return false;
  const a = ctx.arr;
  const ds = ctx.dayStart[i];
  if (ctx.barInDay[i] < (Number(p.minBarsIntoDay) || 3)) return false;
  const hi = a.dayHigh[i - 1];
  if (hi === undefined || !Number.isFinite(hi)) return false;
  if (!(ctx.c[i] > hi && ctx.c[i] > ctx.o[i])) return false; // 당일 신고가(직전 봉까지의 당일 고점) 돌파
  if (p.requireVwapAbove !== false && !(a.vwap[i] !== null && ctx.c[i] > a.vwap[i])) return false;
  const av = a.avgVol20[i];
  if (av === null || av <= 0) return false;
  if ((Number(p.volRatio) || 0) > 0 && ctx.v[i] / av < p.volRatio) return false;
  if (p.maxDayGainPct && ((ctx.c[i] / a.dayOpen[i]) - 1) * 100 > p.maxDayGainPct) return false;
  return true;
}

export const SIGNAL_FNS = Object.freeze({
  'S5-1': signalS5_1, 'S5-2': signalS5_2, 'S15-1': signalS15_1, 'S15-2': signalS15_2,
  'MTF-1': signalMTF1, 'MTF-2': signalMTF1, 'MTF-3': signalMTF3,
});

/**
 * 7종 전략 정의 — timeframe은 신호·기본 청산 봉, htf는 상위 방향 봉, exit1m은 1분봉 청산 여부, daily는 일봉 필터.
 * 파라미터 기본값은 사전 고정값(라운드 넘버). Arena 설계 호출이 화이트리스트 범위 안에서 최종값을 제안하면
 * out/intraday-mtf-params.json으로 오버레이한다(탐색·과최적화 없음).
 */
export const INTRADAY_STRATEGIES = [
  {
    id: 'S5-1', name: '5분 EMA 9/21 눌림목 + 거래량 재점화', kind: 'single', timeframe: '5m', htf: null, exit1m: false, daily: false,
    desc: '5분봉 EMA9>EMA21 상승 추세에서 최근 3봉 내 EMA9 부근 눌림 후, 거래량이 20봉 평균의 1.3배 이상으로 재점화된 양봉 종가에 다음 봉 시가 진입.',
    params: { emaFast: 9, emaSlow: 21, pullbackLookback: 3, touchPct: 0.15, volRatio: 1.3, stopPct: 0.8, targetPct: 1.5, tp1Pct: 0, trailPct: 0, maxHoldBars: 24, noEntryFirstBars: 3, noEntryLastBars: 6, aboveVwap: true },
  },
  {
    id: 'S5-2', name: '5분 VWAP 돌파 리테스트', kind: 'single', timeframe: '5m', htf: null, exit1m: false, daily: false,
    desc: 'VWAP 상향 돌파(1시간 이내) 후 VWAP까지 눌림 리테스트를 지키고, 직전 봉 고점을 넘는 양봉(거래량 1.1배)에 다음 봉 시가 진입.',
    params: { breakoutLookback: 12, retestTolPct: 0.15, structureTolPct: 0.3, volRatio: 1.1, stopPct: 0.8, targetPct: 1.5, tp1Pct: 0, trailPct: 0, maxHoldBars: 24, noEntryFirstBars: 3, noEntryLastBars: 6 },
  },
  {
    id: 'S15-1', name: '15분 오전 볼린저 스퀴즈/박스권 돌파', kind: 'single', timeframe: '15m', htf: null, exit1m: false, daily: false,
    desc: '오전(12:00 전) 15분봉, 직전 봉 볼린저 밴드폭이 최근 120봉 하위 25%(스퀴즈)일 때 당일 최근 8봉(2시간) 박스 고점을 종가로 돌파하면 다음 봉 시가 진입(박스는 최소 3봉=45분 형성 후).',
    params: { squeezePctile: 0.25, boxBars: 8, morningEnd: '12:00', minBarInDay: 3, volRatio: 1.0, stopPct: 1.0, targetPct: 1.8, tp1Pct: 0, trailPct: 0, maxHoldBars: 8, noEntryFirstBars: 1, noEntryLastBars: 2 },
  },
  {
    id: 'S15-2', name: '15분 장초반 ORB(15분 고점) 돌파', kind: 'single', timeframe: '15m', htf: null, exit1m: false, daily: false,
    desc: '개장 첫 15분 봉 고점을 장초반(첫 2시간) 종가로 처음 돌파하는 봉(거래량 1.0배 이상, VWAP 위)에 다음 봉 시가 진입. 손절은 OR 저점(최대 stopPct% 캡).',
    params: { orbBars: 1, entryWindowBars: 8, volRatio: 1.0, requireVwapAbove: true, stopMode: 'orLow', stopPct: 1.2, stopCapPct: 1.2, minStopPct: 0.6, targetPct: 1.8, tp1Pct: 0, trailPct: 0, maxHoldBars: 12, noEntryFirstBars: 1, noEntryLastBars: 2 },
  },
  {
    id: 'MTF-1', name: 'MTF-1: 15분 방향(VWAP 위) + 5분 눌림 진입', kind: 'mtf', timeframe: '5m', htf: '15m', exit1m: false, daily: false,
    desc: '이미 완성된 최신 15분봉이 VWAP 위 & EMA9>EMA21(상승 방향)일 때만, 5분봉 EMA 눌림+거래량 재점화 신호로 다음 5분봉 시가 진입. 청산은 5분봉 기준.',
    params: { pullbackLookback: 3, touchPct: 0.15, volRatio: 1.3, requireVwap5: true, stopPct: 0.8, targetPct: 1.5, tp1Pct: 0, trailPct: 0, maxHoldBars: 24, noEntryFirstBars: 3, noEntryLastBars: 6 },
  },
  {
    id: 'MTF-2', name: 'MTF-2: 15분 추세 + 5분 진입 + 1분 손절/본절/트레일링', kind: 'mtf', timeframe: '5m', htf: '15m', exit1m: true, daily: false,
    desc: 'MTF-1과 같은 진입 규칙을 쓰되, 체결 후 1분봉으로 손절·1차 부분익절(본절 스톱 이동)·트레일링을 관리한다. 1분봉은 Yahoo 한도상 최근 8거래일만 있어 그 구간만 실측한다(참고 등급).',
    params: { pullbackLookback: 3, touchPct: 0.15, volRatio: 1.3, requireVwap5: true, stopPct: 0.8, tp1Pct: 0.6, trailPct: 0.4, targetPct: 1.5, maxHoldBars: 24, noEntryFirstBars: 3, noEntryLastBars: 6 },
  },
  {
    id: 'MTF-3', name: 'MTF-3: 일봉 상승 추세 필터 + 5분 당일 돌파', kind: 'mtf', timeframe: '5m', htf: null, exit1m: false, daily: true, dailySymbol: true,
    desc: '직전 완성 일봉이 상승 추세(종가>SMA50 & SMA50>SMA200)인 종목에서만, 5분봉이 당일 신고가를 거래량 1.2배 이상·VWAP 위에서 돌파하면 다음 봉 시가 진입.',
    params: { trendMode: 'SMA50_200', minRet20Pct: null, minBarsIntoDay: 3, volRatio: 1.2, requireVwapAbove: true, maxDayGainPct: 3.0, stopPct: 0.8, targetPct: 1.5, tp1Pct: 0, trailPct: 0, maxHoldBars: 24, noEntryFirstBars: 3, noEntryLastBars: 6 },
  },
];

export function getStrategy(id) {
  const s = INTRADAY_STRATEGIES.find((x) => x.id === id);
  if (!s) throw new Error(`unknown strategy ${id}`);
  return s;
}

/** 시장별 파라미터 해석: overlay = { [strategyId]: { default?: {}, KR?: {}, US?: {} } } */
export function resolveParams(strategy, market, overlay = {}) {
  const o = overlay?.[strategy.id] || {};
  return { ...strategy.params, ...(o.default || {}), ...(o[market] || {}) };
}
