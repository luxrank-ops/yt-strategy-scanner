import { computeIndicators, smaAt } from './src/indicators.js';
import { getTossStatus, fetchBarsViaToss } from './src/toss-adapter.js';

// toss-strategy-scanner — 매매 전략 조건으로 국내(KOSPI/KOSDAQ)/미국 대표 종목 실시세 스캔
// Cloudflare Worker (ES Module). 데이터: Yahoo Finance Chart API (실일봉)

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type',
  'Access-Control-Max-Age': '86400',
};

const VERSION = '5.0.0';
const DATA_SOURCE = 'yahoo-finance-live';
const NOTE = '토스증권 Open API 미연동(PARTNER 자격 대기) 상태라 Yahoo Finance 공개 차트 API의 실제 일봉 시세로 스캔합니다. 시세는 몇 분~수십 분 지연될 수 있으며 투자 권유가 아닙니다.';

const UNIVERSE = [
  // KOSPI (16)
  { symbol: '005930.KS', code: '005930', name: '삼성전자', market: 'KR', exchange: 'KOSPI', sector: '반도체' },
  { symbol: '000660.KS', code: '000660', name: 'SK하이닉스', market: 'KR', exchange: 'KOSPI', sector: '반도체' },
  { symbol: '035420.KS', code: '035420', name: 'NAVER', market: 'KR', exchange: 'KOSPI', sector: '인터넷' },
  { symbol: '035720.KS', code: '035720', name: '카카오', market: 'KR', exchange: 'KOSPI', sector: '플랫폼' },
  { symbol: '005380.KS', code: '005380', name: '현대차', market: 'KR', exchange: 'KOSPI', sector: '자동차' },
  { symbol: '000270.KS', code: '000270', name: '기아', market: 'KR', exchange: 'KOSPI', sector: '자동차' },
  { symbol: '068270.KS', code: '068270', name: '셀트리온', market: 'KR', exchange: 'KOSPI', sector: '바이오' },
  { symbol: '006400.KS', code: '006400', name: '삼성SDI', market: 'KR', exchange: 'KOSPI', sector: '2차전지' },
  { symbol: '373220.KS', code: '373220', name: 'LG에너지솔루션', market: 'KR', exchange: 'KOSPI', sector: '2차전지' },
  { symbol: '207940.KS', code: '207940', name: '삼성바이오로직스', market: 'KR', exchange: 'KOSPI', sector: '바이오' },
  { symbol: '105560.KS', code: '105560', name: 'KB금융', market: 'KR', exchange: 'KOSPI', sector: '금융' },
  { symbol: '055550.KS', code: '055550', name: '신한지주', market: 'KR', exchange: 'KOSPI', sector: '금융' },
  { symbol: '042700.KS', code: '042700', name: '한미반도체', market: 'KR', exchange: 'KOSPI', sector: '반도체장비' },
  { symbol: '012330.KS', code: '012330', name: '현대모비스', market: 'KR', exchange: 'KOSPI', sector: '자동차부품' },
  { symbol: '066570.KS', code: '066570', name: 'LG전자', market: 'KR', exchange: 'KOSPI', sector: '가전' },
  { symbol: '034020.KS', code: '034020', name: '두산에너빌리티', market: 'KR', exchange: 'KOSPI', sector: '에너지기계' },
  // KOSDAQ (16)
  { symbol: '247540.KQ', code: '247540', name: '에코프로비엠', market: 'KR', exchange: 'KOSDAQ', sector: '2차전지' },
  { symbol: '086520.KQ', code: '086520', name: '에코프로', market: 'KR', exchange: 'KOSDAQ', sector: '2차전지' },
  { symbol: '196170.KQ', code: '196170', name: '알테오젠', market: 'KR', exchange: 'KOSDAQ', sector: '바이오' },
  { symbol: '028300.KQ', code: '028300', name: 'HLB', market: 'KR', exchange: 'KOSDAQ', sector: '바이오' },
  { symbol: '141080.KQ', code: '141080', name: '리가켐바이오', market: 'KR', exchange: 'KOSDAQ', sector: '바이오' },
  { symbol: '000250.KQ', code: '000250', name: '삼천당제약', market: 'KR', exchange: 'KOSDAQ', sector: '제약' },
  { symbol: '214150.KQ', code: '214150', name: '클래시스', market: 'KR', exchange: 'KOSDAQ', sector: '미용의료' },
  { symbol: '277810.KQ', code: '277810', name: '레인보우로보틱스', market: 'KR', exchange: 'KOSDAQ', sector: '로봇' },
  { symbol: '058470.KQ', code: '058470', name: '리노공업', market: 'KR', exchange: 'KOSDAQ', sector: '반도체부품' },
  { symbol: '145020.KQ', code: '145020', name: '휴젤', market: 'KR', exchange: 'KOSDAQ', sector: '바이오' },
  { symbol: '348370.KQ', code: '348370', name: '엔켐', market: 'KR', exchange: 'KOSDAQ', sector: '2차전지' },
  { symbol: '403870.KQ', code: '403870', name: 'HPSP', market: 'KR', exchange: 'KOSDAQ', sector: '반도체장비' },
  { symbol: '214450.KQ', code: '214450', name: '파마리서치', market: 'KR', exchange: 'KOSDAQ', sector: '미용바이오' },
  { symbol: '035900.KQ', code: '035900', name: 'JYP Ent.', market: 'KR', exchange: 'KOSDAQ', sector: '엔터' },
  { symbol: '263750.KQ', code: '263750', name: '펄어비스', market: 'KR', exchange: 'KOSDAQ', sector: '게임' },
  { symbol: '293490.KQ', code: '293490', name: '카카오게임즈', market: 'KR', exchange: 'KOSDAQ', sector: '게임' },
  // US (8)
  { symbol: 'NVDA', code: 'NVDA', name: 'NVIDIA', market: 'US', exchange: 'US', sector: 'AI 반도체' },
  { symbol: 'AAPL', code: 'AAPL', name: 'Apple', market: 'US', exchange: 'US', sector: '빅테크' },
  { symbol: 'MSFT', code: 'MSFT', name: 'Microsoft', market: 'US', exchange: 'US', sector: '소프트웨어' },
  { symbol: 'AMZN', code: 'AMZN', name: 'Amazon', market: 'US', exchange: 'US', sector: '이커머스' },
  { symbol: 'META', code: 'META', name: 'Meta', market: 'US', exchange: 'US', sector: '플랫폼' },
  { symbol: 'GOOGL', code: 'GOOGL', name: 'Alphabet', market: 'US', exchange: 'US', sector: '빅테크' },
  { symbol: 'TSLA', code: 'TSLA', name: 'Tesla', market: 'US', exchange: 'US', sector: '전기차' },
  { symbol: 'AMD', code: 'AMD', name: 'AMD', market: 'US', exchange: 'US', sector: '반도체' },
];

const UNIVERSE_BREAKDOWN = {
  kospi: UNIVERSE.filter((u) => u.exchange === 'KOSPI').length,
  kosdaq: UNIVERSE.filter((u) => u.exchange === 'KOSDAQ').length,
  us: UNIVERSE.filter((u) => u.exchange === 'US').length,
};

const VALID_MARKETS = ['ALL', 'KR', 'KOSPI', 'KOSDAQ', 'US'];

const MA_CANON = {
  PRICE_NEAR_MA20: 'PRICE_NEAR_MA20',
  MA5_ABOVE_MA20: 'MA5_ABOVE_MA20',
  GOLDEN_CROSS: 'GOLDEN_CROSS',
  pullback: 'PRICE_NEAR_MA20',
  PULLBACK: 'PRICE_NEAR_MA20',
  breakout: 'MA5_ABOVE_MA20',
  BREAKOUT: 'MA5_ABOVE_MA20',
  golden: 'GOLDEN_CROSS',
  GOLDEN: 'GOLDEN_CROSS',
};

const BROWSER_HEADERS = {
  'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
  'Accept': 'application/json,text/plain,*/*',
  'Accept-Language': 'en-US,en;q=0.9,ko;q=0.8',
};

function jsonResponse(obj, status = 200) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...CORS_HEADERS },
  });
}

function clampNum(v, min, max, fallback) {
  const n = Number(v);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}
const round1 = (n) => Math.round(n * 10) / 10;
const round2 = (n) => Math.round(n * 100) / 100;

function normalizeMaRule(v) {
  const s = String(v || '').trim();
  if (MA_CANON[s]) return MA_CANON[s];
  const up = s.toUpperCase();
  if (MA_CANON[up]) return MA_CANON[up];
  if (/NEAR|PULL|눌림/.test(up + s)) return 'PRICE_NEAR_MA20';
  if (/CROSS|GOLD|골든/.test(up + s)) return 'GOLDEN_CROSS';
  if (/ABOVE|BREAK|정배열|돌파/.test(up + s)) return 'MA5_ABOVE_MA20';
  return 'PRICE_NEAR_MA20';
}

function normalizeMarket(v) {
  const mkRaw = String(v || 'ALL').trim().toUpperCase();
  return VALID_MARKETS.includes(mkRaw) ? mkRaw : 'ALL';
}

function matchesMarket(item, marketFilter) {
  if (marketFilter === 'ALL') return true;
  if (marketFilter === 'KR') return item.exchange === 'KOSPI' || item.exchange === 'KOSDAQ';
  return item.exchange === marketFilter;
}

function normalizeStrategy(raw) {
  const s = raw && typeof raw === 'object' ? raw : {};
  let rsiMin = Math.round(clampNum(s.rsiMin, 5, 90, 40));
  let rsiMax = Math.round(clampNum(s.rsiMax, 10, 95, 65));
  if (rsiMin >= rsiMax) rsiMin = Math.max(5, rsiMax - 10);
  const market = normalizeMarket(s.market);
  let sellTargetPct = round1(clampNum(s.sellTargetPct, 1, 60, 8.5));
  let takeProfitPct = round1(clampNum(s.takeProfitPct, 2, 120, 16));
  if (takeProfitPct < sellTargetPct) takeProfitPct = Math.min(120, round1(sellTargetPct + 4));
  return {
    name: String(s.name || '스캔 전략').slice(0, 60),
    market,
    maRule: normalizeMaRule(s.maRule),
    rsiMin,
    rsiMax,
    volumeRatio: round2(clampNum(s.volumeRatio, 0.5, 10, 1.2)),
    buyBandPct: round2(clampNum(s.buyBandPct, 0.5, 10, 2.0)),
    stopLossPct: round1(clampNum(s.stopLossPct, 1, 30, 5.0)),
    sellTargetPct,
    takeProfitPct,
  };
}

function roundPrice(val, market) {
  if (market === 'US') return Math.round(val * 100) / 100;
  if (val >= 500000) return Math.round(val / 1000) * 1000;
  if (val >= 100000) return Math.round(val / 500) * 500;
  if (val >= 10000) return Math.round(val / 100) * 100;
  return Math.round(val / 10) * 10;
}

async function fetchWithTimeout(url, opts = {}, ms = 9000) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), ms);
  try {
    return await fetch(url, { ...opts, signal: ctrl.signal });
  } finally {
    clearTimeout(t);
  }
}

async function fetchYahooChart(symbol) {
  const paths = [
    `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(symbol)}?range=3mo&interval=1d&includePrePost=false`,
    `https://query2.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(symbol)}?range=3mo&interval=1d&includePrePost=false`,
  ];
  let lastErr = '';
  for (const u of paths) {
    try {
      const res = await fetchWithTimeout(u, { headers: BROWSER_HEADERS }, 8500);
      if (!res.ok) { lastErr = `HTTP ${res.status}`; continue; }
      const data = await res.json();
      const result = data?.chart?.result?.[0];
      if (!result || !Array.isArray(result.timestamp)) { lastErr = 'empty chart'; continue; }
      return result;
    } catch (e) {
      lastErr = String(e?.message || e).slice(0, 120);
    }
  }
  throw new Error(lastErr || 'fetch failed');
}

function parseChart(result) {
  const meta = result.meta || {};
  const ts = result.timestamp || [];
  const q = result.indicators?.quote?.[0] || {};
  const opens = q.open || [], highs = q.high || [], lows = q.low || [], closes = q.close || [], vols = q.volume || [];
  const gmtoffset = Number(meta.gmtoffset || 0);
  const bars = [];
  for (let i = 0; i < ts.length; i++) {
    const close = closes[i];
    if (close == null || !Number.isFinite(Number(close))) continue;
    const open = opens[i] ?? close;
    const high = highs[i] ?? Math.max(open, close);
    const low = lows[i] ?? Math.min(open, close);
    const vol = vols[i] ?? 0;
    const date = new Date((ts[i] + gmtoffset) * 1000).toISOString().slice(0, 10);
    bars.push({
      date,
      open: Number(open), high: Number(high), low: Number(low), close: Number(close),
      vol: Number(vol) || 0,
    });
  }
  return { meta, bars };
}

function calcRSI(closes, period = 14) {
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
  const rs = avgGain / avgLoss;
  return 100 - 100 / (1 + rs);
}

function emaSeries(values, period) {
  const out = new Array(values.length).fill(null);
  if (!values.length) return out;
  const k = 2 / (period + 1);
  out[0] = values[0];
  for (let i = 1; i < values.length; i++) out[i] = values[i] * k + out[i - 1] * (1 - k);
  return out;
}

function calcMACD(closes) {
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
  return { macd: macdVal, signal: signalVal, hist, wind: direction === '중립' ? '중립' : direction, direction };
}

function calcVolumeRatio(bars) {
  const vols = bars.map((b) => b.vol).filter((v) => Number.isFinite(v));
  if (vols.length < 2) return 1;
  const lastVol = vols[vols.length - 1];
  const prev = vols.slice(Math.max(0, vols.length - 21), vols.length - 1);
  if (!prev.length) return 1;
  const avg = prev.reduce((a, b) => a + b, 0) / prev.length;
  if (!avg) return 1;
  return lastVol / avg;
}

async function analyzeStock(item, bars, meta, st) {
  const closes = bars.map((b) => b.close);
  const isUS = item.market === 'US';
  const n = closes.length;
  const lastBar = bars[n - 1];

  const metaPrice = Number(meta.regularMarketPrice);
  const price = Number.isFinite(metaPrice) && metaPrice > 0 ? metaPrice : lastBar.close;
  const lastClose = Number.isFinite(metaPrice) && metaPrice > 0 ? metaPrice : lastBar.close;
  const closesAdj = closes.slice(0, -1).concat([lastClose]);
  const prevClose = n >= 2 ? closes[n - 2] : lastBar.close;

  let changePct = prevClose > 0 ? ((lastClose - prevClose) / prevClose) * 100 : 0;
  const metaChg = Number(meta.regularMarketChangePercent);
  if (Number.isFinite(metaChg) && prevClose > 0 && Math.abs(((lastClose - prevClose) / prevClose) * 100 - metaChg) < 1) {
    changePct = metaChg;
  }
  if (!Number.isFinite(changePct)) changePct = 0;

  const indRes = await computeIndicators(bars, closesAdj);
  const rsi = round1(indRes.rsi);
  const volRatio = round2(calcVolumeRatio(bars));
  const macdInfo = indRes.macdInfo;
  const macd = macdInfo.direction;
  const ma5 = indRes.ma5;
  const ma20 = indRes.ma20;
  const ma60 = indRes.ma60;
  const ma20Prev = indRes.ma20Prev;
  const bbPctB = indRes.bb && Number.isFinite(indRes.bb.pctB) ? round2(indRes.bb.pctB) : null;
  const atrVal = Number.isFinite(indRes.atr) ? (isUS ? round2(indRes.atr) : Math.round(indRes.atr)) : null;
  const atrStopRef = Number.isFinite(indRes.atr) ? roundPrice(price - indRes.atr * 2, item.market) : null;

  const hasMA = ma5 != null && ma20 != null;
  let goldenCross = false;
  if (hasMA) {
    for (let back = 0; back <= 3; back++) {
      const idx = n - 1 - back;
      if (idx < 0) break;
      const a5 = smaAt(closesAdj, idx, 5);
      const a20 = smaAt(closesAdj, idx, 20);
      const p5 = smaAt(closesAdj, idx - 1, 5);
      const p20 = smaAt(closesAdj, idx - 1, 20);
      if (a5 != null && a20 != null && p5 != null && p20 != null && p5 <= p20 && a5 > a20) { goldenCross = true; break; }
    }
  }
  const distMa20 = ma20 ? (price - ma20) / ma20 * 100 : null;
  const nearMa20 = distMa20 != null && Math.abs(distMa20) <= Math.max(3, st.buyBandPct * 1.5) && price >= ma20 * 0.965;
  const aboveMa5Ma20 = hasMA && ma5 > ma20;

  let maState = 'N/A';
  if (hasMA) {
    if (goldenCross) maState = 'GOLDEN_CROSS';
    else if (nearMa20) maState = 'PRICE_NEAR_MA20';
    else if (aboveMa5Ma20) maState = 'MA5_ABOVE_MA20';
    else if (distMa20 != null && distMa20 > 0) maState = 'ABOVE_MA20';
    else maState = 'BELOW_MA20';
  }

  let maFit = 0;
  let maReason = '';
  const rule = st.maRule;
  if (rule === 'MA5_ABOVE_MA20') {
    if (aboveMa5Ma20) {
      maFit = maState === 'MA5_ABOVE_MA20' ? 22 : 18;
      maReason = `5일선(${Math.round(ma5).toLocaleString('en-US')}) > 20일선(${Math.round(ma20).toLocaleString('en-US')}) 정배열`;
    } else if (hasMA && ma5 > ma20 * 0.99) { maFit = 8; maReason = '5·20일선 수렴'; }
    else { maFit = 0; maReason = '5일선이 20일선 아래'; }
  } else if (rule === 'GOLDEN_CROSS') {
    if (goldenCross) { maFit = 22; maReason = '최근 3일 내 5일선/20일선 골든크로스'; }
    else if (aboveMa5Ma20) { maFit = 10; maReason = '5일선>20일선 유지(크로스 임박)'; }
    else { maFit = 0; maReason = '골든크로스 신호 없음'; }
  } else {
    if (nearMa20) {
      maFit = 22;
      maReason = `현재가가 20일선(${Math.round(ma20).toLocaleString('en-US')}) 대비 ${distMa20 >= 0 ? '+' : ''}${distMa20.toFixed(1)}% 눌림 구간`;
    } else if (distMa20 != null && Math.abs(distMa20) <= Math.max(6, st.buyBandPct * 3)) {
      maFit = 9; maReason = `20일선과 거리 ${distMa20 >= 0 ? '+' : ''}${distMa20.toFixed(1)}%`;
    } else {
      maFit = 0; maReason = '20일선 눌림 구간 이탈';
    }
  }

  let rsiFit = 0;
  let rsiReason = '';
  if (rsi >= st.rsiMin && rsi <= st.rsiMax) {
    rsiFit = 18;
    rsiReason = `RSI ${rsi} 목표 구간(${st.rsiMin}~${st.rsiMax}) 진입`;
  } else {
    const diff = rsi < st.rsiMin ? st.rsiMin - rsi : rsi - st.rsiMax;
    if (diff <= 5) { rsiFit = 7; rsiReason = `RSI ${rsi} 구간 경계 근접(목표 ${st.rsiMin}~${st.rsiMax})`; }
    else { rsiFit = 0; rsiReason = `RSI ${rsi} 목표 구간(${st.rsiMin}~${st.rsiMax}) 밖`; }
  }

  let volFit = 0;
  let volReason = '';
  if (volRatio >= st.volumeRatio) {
    volFit = 14;
    volReason = `거래량 ${volRatio.toFixed(2)}배 (기준 ${st.volumeRatio}배 이상)`;
  } else {
    volFit = Math.round(Math.max(0, Math.min(1, volRatio / st.volumeRatio)) * 10);
    volReason = `거래량 ${volRatio.toFixed(2)}배 (기준 ${st.volumeRatio}배 미달)`;
  }

  let macdFit = 0;
  if (macd === '상승') macdFit = 8;
  else if (macd === '중립') macdFit = 4;
  const macdReason = `MACD ${macd}`;

  let trendFit = 0;
  const trendReasons = [];
  if (ma20Prev != null && ma20 != null && ma20 > ma20Prev) { trendFit += 3; trendReasons.push('20일선 상승 기울기'); }
  if (ma20 != null && price > ma20) { trendFit += 3; trendReasons.push('현재가 20일선 위'); }
  if (ma60 != null && price > ma60) { trendFit += 2; trendReasons.push('현재가 60일선 위'); }

  const rawScore = 30 + maFit + rsiFit + volFit + macdFit + trendFit;
  const score = Math.min(98, Math.max(40, Math.round(rawScore)));
  const grade = score >= 90 ? 'S' : score >= 80 ? 'A' : 'B';

  const reasons = [maReason, rsiReason, volReason, macdReason, ...trendReasons].filter(Boolean).slice(0, 6);

  const buyLow = roundPrice(price * (1 - st.buyBandPct / 100), item.market);
  const buyHigh = roundPrice(price * (1 + st.buyBandPct / 100), item.market);
  const stopLoss = roundPrice(price * (1 - st.stopLossPct / 100), item.market);
  const sellTarget = roundPrice(price * (1 + st.sellTargetPct / 100), item.market);
  const takeProfit = roundPrice(price * (1 + st.takeProfitPct / 100), item.market);
  const rr = st.stopLossPct > 0 ? Number((st.takeProfitPct / st.stopLossPct).toFixed(2)) : 0;

  const chart = bars.slice(-30).map((b) => ({
    date: b.date,
    open: Number(b.open.toFixed(2)),
    high: Number(b.high.toFixed(2)),
    low: Number(b.low.toFixed(2)),
    close: Number(b.close.toFixed(2)),
    vol: Math.round(b.vol),
  }));

  const isKR = item.exchange === 'KOSPI' || item.exchange === 'KOSDAQ';
  const tossUrl = isKR
    ? `https://tossinvest.com/stocks/A${encodeURIComponent(item.code)}/order`
    : `https://tossinvest.com/stocks/${encodeURIComponent(item.code)}/order`;

  return {
    code: item.code,
    symbol: item.symbol,
    name: item.name,
    market: item.market,
    exchange: item.exchange,
    sector: item.sector,
    price: isUS ? round2(price) : Math.round(price),
    changePct: round2(changePct),
    rsi,
    volRatio,
    macd,
    maState,
    maRuleMatch: maFit >= 18,
    score,
    grade,
    buyLow,
    buyHigh,
    stopLoss,
    sellTarget,
    takeProfit,
    rr,
    tossUrl,
    reasons,
    indicators: {
      rsi,
      volumeRatio: volRatio,
      macd,
      sma5: ma5 != null ? (isUS ? round2(ma5) : Math.round(ma5)) : null,
      sma20: ma20 != null ? (isUS ? round2(ma20) : Math.round(ma20)) : null,
      sma60: ma60 != null ? (isUS ? round2(ma60) : Math.round(ma60)) : null,
      maState,
      macdHist: round2(macdInfo.hist),
      bbPctB,
      bbPercentB: bbPctB,
      atr: atrVal,
      atrStopRef,
      indicatorEngine: indRes.engine,
    },
    chart,
  };
}

async function handleScan(request, env) {
  let body;
  try { body = await request.json(); } catch { return jsonResponse({ error: 'invalid_json', message: '요청 본문이 JSON이 아닙니다.' }, 400); }
  const st = normalizeStrategy(body?.strategy || body || {});

  const targets = UNIVERSE.filter((u) => matchesMarket(u, st.market));
  const results = [];
  const failed = [];

  const BATCH = 6;
  for (let i = 0; i < targets.length; i += BATCH) {
    const batch = targets.slice(i, i + BATCH);
    const settled = await Promise.allSettled(batch.map(async (item) => {
      const tossRes = await fetchBarsViaToss(item, env);
      if (tossRes && tossRes.bars && tossRes.bars.length) {
        return await analyzeStock(item, tossRes.bars, tossRes.meta || {}, st);
      }
      const result = await fetchYahooChart(item.symbol);
      const { meta, bars } = parseChart(result);
      if (!bars.length) throw new Error('no bars');
      return await analyzeStock(item, bars, meta, st);
    }));
    settled.forEach((s, idx) => {
      if (s.status === 'fulfilled') results.push(s.value);
      else failed.push({ symbol: batch[idx].symbol, reason: String(s.reason?.message || s.reason || 'failed').slice(0, 100) });
    });
  }

  if (!results.length) {
    return jsonResponse({
      error: 'upstream_failed',
      message: 'Yahoo Finance에서 모든 종목 시세를 가져오지 못했습니다.',
      failedCount: failed.length,
      failedSymbols: failed.map((f) => f.symbol),
    }, 502);
  }

  results.sort((a, b) => b.score - a.score || b.volRatio - a.volRatio || Math.abs(b.changePct) - Math.abs(a.changePct));
  const top = results.slice(0, UNIVERSE.length);

  return jsonResponse({
    service: 'toss-strategy-scanner',
    results: top,
    stocks: top,
    scannedAt: new Date().toISOString(),
    source: DATA_SOURCE,
    count: top.length,
    requestedCount: targets.length,
    failedCount: failed.length,
    failedSymbols: failed.map((f) => f.symbol),
    universeBreakdown: UNIVERSE_BREAKDOWN,
    strategy: st,
    note: NOTE,
  });
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const method = request.method.toUpperCase();

    if (method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: CORS_HEADERS });
    }

    if (url.pathname === '/' || url.pathname === '') {
      if (method !== 'GET') return jsonResponse({ error: 'method_not_allowed' }, 405);
      return jsonResponse({
        service: 'toss-strategy-scanner',
        status: 'ok',
        version: VERSION,
        ...getTossStatus(env),
        dataSource: DATA_SOURCE,
        note: NOTE,
        universeCount: UNIVERSE.length,
        universeBreakdown: UNIVERSE_BREAKDOWN,
        supportedMarkets: VALID_MARKETS,
        endpoints: ['GET /', 'POST /api/scan'],
      });
    }

    if (url.pathname === '/api/scan') {
      if (method !== 'POST') return jsonResponse({ error: 'method_not_allowed' }, 405);
      try {
        return await handleScan(request, env);
      } catch (e) {
        return jsonResponse({ error: 'internal_error', message: String(e?.message || e).slice(0, 300) }, 500);
      }
    }

    return jsonResponse({ error: 'not_found' }, 404);
  },
};
