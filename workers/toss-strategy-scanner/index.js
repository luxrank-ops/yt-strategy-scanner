import { computeIndicators, smaAt, detectCandlePatterns } from './src/indicators.js';
import { getTossStatus, fetchBarsViaToss } from './src/toss-adapter.js';
import { validateIndicatorOutputs, ENGINE_GUARD_VERSION } from './src/engine-guard.js';
import { evaluateQuantFilters } from './src/strategy-filters.js';
import {
  analyzeMacroSensitivity,
  fetchKoreaSupplyDemand,
  fetchGlobalMarketOverview,
  MACRO_EVENTS,
  MACRO_OUTCOMES,
} from './src/macro-eod.js';
import { runStrategyBacktest, runOosBacktest, fetchDynamicTopStocks } from './src/backtest.js';
import { runWinRateOptimizer } from './src/optimizer.js';
import { scanFvgSmcUniverse, runFvgComparisonBacktest } from './src/fvg-smc.js';

// ==========================================
// toss-strategy-scanner (v8.0.0)
// 1. POST /api/scan          : 국내(KOSPI/KOSDAQ)·미국 동적 확장 풀(최대 64종목) 실시간 일봉 스캔
// 2. POST /api/analyze-stock : 임의 종목(국내·미국 전 종목) 6개월 정밀 기술적 분석 + Top 3 매칭
// 3. POST /api/backtest      : 1년(250거래일) 실일봉 매매법 과거 수익률 백테스터 (승률·MDD·Sharpe·자산곡선)
// ==========================================

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type',
  'Access-Control-Max-Age': '86400',
};

const VERSION = '10.1.0';
const DATA_SOURCE = 'yahoo-finance-live';
const NOTE = '토스증권 Open API 미연동(PARTNER 자격 대기) 상태라 Yahoo Finance 공개 차트 API의 실제 일봉 시세로 스캔·분석합니다. 시세는 몇 분~수십 분 지연될 수 있으며 투자 권유가 아닙니다.';

export const UNIVERSE = [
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

// 자주 검색되는 미국 종목 한글 별칭 매핑
const US_KR_ALIASES = {
  '엔비디아': 'NVDA',
  '애플': 'AAPL',
  '마이크로소프트': 'MSFT',
  '아마존': 'AMZN',
  '메타': 'META',
  '구글': 'GOOGL',
  '알파벳': 'GOOGL',
  '테슬라': 'TSLA',
  '팔란티어': 'PLTR',
  '아이온큐': 'IONQ',
  '넷플릭스': 'NFLX',
  '브로드컴': 'AVGO',
  '슈퍼마이크로': 'SMCI',
  '코스트코': 'COST',
  '스타벅스': 'SBUX',
  '월마트': 'WMT',
  '마이크론': 'MU',
  '인텔': 'INTC',
  '퀄컴': 'QCOM',
  '티에스엠씨': 'TSM',
  '버크셔해서웨이': 'BRK-B',
  '리얼티인컴': 'O',
  '슈드': 'SCHD',
  '큐큐큐': 'QQQ',
  '스파이': 'SPY',
  '네이버': '035420.KS',
  '에스케이하이닉스': '000660.KS',
  '엘지전자': '066570.KS',
  '엘지에너지솔루션': '373220.KS',
};

// 보관함이 비어 있을 때 사용하는 기본 대표 전략 4종
const FALLBACK_STRATEGIES = [
  {
    id: 'builtin_pullback',
    name: '20일선 눌림목 스윙',
    category: '눌림목/스윙',
    memo: '상승 추세 종목이 20일 이동평균선 부근에서 눌림 지지를 받을 때 분할 진입하는 표준 스윙 전략',
    strategy: {
      name: '20일선 눌림목 스윙',
      summary: '상승 추세의 20일 이동평균선 부근 눌림목 지지와 거래량 재유입 확인 후 분할 매수',
      market: 'ALL',
      maRule: 'PRICE_NEAR_MA20',
      rsiMin: 40,
      rsiMax: 62,
      volumeRatio: 1.2,
      buyBandPct: 2.0,
      stopLossPct: 4.5,
      sellTargetPct: 8.5,
      takeProfitPct: 16,
    },
  },
  {
    id: 'builtin_breakout',
    name: '정배열 거래량 돌파 모멘텀',
    category: '단타/돌파',
    memo: '5일선이 20일선 위 정배열 상태에서 거래량 1.5배 이상 돌파 시 추세 추종 진입',
    strategy: {
      name: '정배열 거래량 돌파 모멘텀',
      summary: '5일선 > 20일선 정배열 및 거래량 급증 돌파 구간 추세 추종 전략',
      market: 'ALL',
      maRule: 'MA5_ABOVE_MA20',
      rsiMin: 50,
      rsiMax: 72,
      volumeRatio: 1.5,
      buyBandPct: 1.5,
      stopLossPct: 4.0,
      sellTargetPct: 10,
      takeProfitPct: 20,
    },
  },
  {
    id: 'builtin_rsi_rebound',
    name: 'RSI 과매도 볼린저 반등 전략',
    category: 'RSI/과매도',
    memo: 'RSI 40 이하 과매도 구간에서 볼린저 하단 지지와 반등 캔들 확인 후 진입',
    strategy: {
      name: 'RSI 과매도 볼린저 반등 전략',
      summary: 'RSI 과매도 및 볼린저 밴드 하단 반등 구간 분할 저가 매수 전략',
      market: 'ALL',
      maRule: 'PRICE_NEAR_MA20',
      rsiMin: 20,
      rsiMax: 42,
      volumeRatio: 1.0,
      buyBandPct: 2.5,
      stopLossPct: 5.0,
      sellTargetPct: 9.0,
      takeProfitPct: 18,
    },
  },
  {
    id: 'builtin_golden',
    name: '5·20일선 골든크로스 추세 전환',
    category: '추세/이평선',
    memo: '단기 5일선이 20일선을 상향 돌파하는 골든크로스 초입 공략 전략',
    strategy: {
      name: '5·20일선 골든크로스 추세 전환',
      summary: '5일선과 20일선 골든크로스 및 MACD 상승 전환 확인 후 중기 스윙 진입',
      market: 'ALL',
      maRule: 'GOLDEN_CROSS',
      rsiMin: 42,
      rsiMax: 68,
      volumeRatio: 1.3,
      buyBandPct: 2.0,
      stopLossPct: 5.0,
      sellTargetPct: 10,
      takeProfitPct: 20,
    },
  },
];

// 보관함 매매법은 상한 없이(무제한) 쌓이므로, 클라이언트가 전부 실어 보내는 대신
// 스캐너 Worker가 추출 Worker의 보관함 API에서 직접 읽어 매칭한다.
// 동일 계정 Worker 간 workers.dev 공개 URL 호출은 Error 1042 로 막히므로,
// EXTRACTOR_SERVICE 서비스 바인딩(wrangler.toml)을 우선 사용하고 없을 때만 공개 URL 로 폴백한다.
const STRATEGY_LIBRARY_URL = 'https://yt-strategy-extractor.luxrank.workers.dev/api/strategies';
const STRATEGY_LIBRARY_BINDING_URL = 'https://yt-strategy-extractor.internal/api/strategies';
const LIBRARY_STRATEGY_KEYS = [
  'name', 'summary', 'market', 'maRule', 'rsiMin', 'rsiMax', 'volumeRatio', 'buyBandPct',
  'stopLossPct', 'sellTargetPct', 'takeProfitPct', 'timeframe', 'keyIndicators', 'entryConditions',
  'exitConditions', 'avoidConditions', 'riskManagement', 'quantFilters',
];

function slimLibraryItem(it) {
  const st = (it && it.strategy && typeof it.strategy === 'object') ? it.strategy : {};
  const outSt = {};
  for (const k of LIBRARY_STRATEGY_KEYS) {
    if (st[k] !== undefined && st[k] !== null) outSt[k] = st[k];
  }
  return {
    id: it?.id,
    name: it?.name || it?.title,
    category: it?.category,
    memo: String(it?.memo || it?.note || '').slice(0, 800),
    strategy: outSt,
  };
}

/** 추출 Worker 보관함(/api/strategies)에서 저장된 매매법 전체를 읽는다. 실패하면 빈 배열. */
async function fetchSavedStrategyLibrary(env, timeoutMs = 6000) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const init = { headers: { Accept: 'application/json' }, signal: ctrl.signal };
    const binding = env && env.EXTRACTOR_SERVICE;
    const res = (binding && typeof binding.fetch === 'function')
      ? await binding.fetch(STRATEGY_LIBRARY_BINDING_URL, init)
      : await fetch(STRATEGY_LIBRARY_URL, init);
    if (!res.ok) return [];
    const data = await res.json();
    const list = Array.isArray(data?.strategies) ? data.strategies : [];
    return list.filter((it) => it && typeof it === 'object').map(slimLibraryItem);
  } catch {
    return [];
  } finally {
    clearTimeout(timer);
  }
}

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
  'Accept-Language': 'ko-KR,ko;q=0.9,en-US;q=0.8,en;q=0.7',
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
    summary: String(s.summary || '').slice(0, 260),
    market,
    maRule: normalizeMaRule(s.maRule),
    rsiMin,
    rsiMax,
    volumeRatio: round2(clampNum(s.volumeRatio, 0.5, 10, 1.2)),
    buyBandPct: round2(clampNum(s.buyBandPct, 0.5, 10, 2.0)),
    stopLossPct: round1(clampNum(s.stopLossPct, 1, 30, 5.0)),
    sellTargetPct,
    takeProfitPct,
    timeframe: String(s.timeframe || '').slice(0, 60),
    keyIndicators: Array.isArray(s.keyIndicators) ? s.keyIndicators.slice(0, 8) : [],
    entryConditions: Array.isArray(s.entryConditions) ? s.entryConditions.slice(0, 6) : [],
    exitConditions: Array.isArray(s.exitConditions) ? s.exitConditions.slice(0, 6) : [],
    avoidConditions: Array.isArray(s.avoidConditions) ? s.avoidConditions.slice(0, 6) : [],
    riskManagement: String(s.riskManagement || '').slice(0, 260),
    quantFilters: (s.quantFilters && typeof s.quantFilters === 'object') ? {
      regime60: Boolean(s.quantFilters.regime60),
      bullCandle: Boolean(s.quantFilters.bullCandle),
      atrDynamic: Boolean(s.quantFilters.atrDynamic),
      atrStopMult: clampNum(s.quantFilters.atrStopMult, 1.0, 5.0, 2.3),
      atrTp1Mult: clampNum(s.quantFilters.atrTp1Mult, 0.8, 5.0, 1.6),
      atrTp2Mult: clampNum(s.quantFilters.atrTp2Mult, 1.5, 8.0, 3.8),
      splitBreakeven: Boolean(s.quantFilters.splitBreakeven),
      trailPct: clampNum(s.quantFilters.trailPct, 0, 15, 5.0),
      closeStop: Boolean(s.quantFilters.closeStop),
      minAdx: clampNum(s.quantFilters.minAdx, 0, 45, 0),
    } : null,
  };
}

function roundPrice(val, market) {
  const n = Number(val);
  if (!Number.isFinite(n) || n <= 0) return 0;
  if (market === 'US') return Math.round(n * 100) / 100;
  // [v22.0] KRX 호가단위(2023 개편) 정확 적용: <2,000원 1원 / 2,000~5,000 5원 / 5,000~20,000 10원 /
  // 20,000~50,000 50원 / 50,000~200,000 100원 / 200,000~500,000 500원 / ≥500,000 1,000원
  if (n >= 500000) return Math.round(n / 1000) * 1000;
  if (n >= 200000) return Math.round(n / 500) * 500;
  if (n >= 50000) return Math.round(n / 100) * 100;
  if (n >= 20000) return Math.round(n / 50) * 50;
  if (n >= 5000) return Math.round(n / 10) * 10;
  if (n >= 2000) return Math.round(n / 5) * 5;
  return Math.round(n);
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

function parseRangeDays(range = '3mo') {
  const r = String(range || '3mo').toLowerCase();
  if (r === '5y' || r === '60mo') return 1900;
  if (r === '2y' || r === '24mo') return 760;
  if (r === '1y' || r === '12mo') return 380;
  if (r === '6mo') return 195;
  if (r === '1mo') return 35;
  return 100;
}

/** 국내주식(KOSPI/KOSDAQ) 네이버 증권 공식 KRX 일봉 차트 조회 (최신일 누락·종가 오차 0%) */
async function fetchNaverDomesticChart(symbol, range = '3mo') {
  const m = String(symbol || '').match(/^(\d{6})\.(KS|KQ)$/i);
  if (!m) return null;
  const code = m[1];
  const days = parseRangeDays(range);
  const nowKst = new Date(Date.now() + 9 * 3600 * 1000);
  const startKst = new Date(nowKst.getTime() - days * 86400 * 1000);
  const fmt = (d) => `${d.getUTCFullYear()}${String(d.getUTCMonth() + 1).padStart(2, '0')}${String(d.getUTCDate()).padStart(2, '0')}`;
  const url = `https://m.stock.naver.com/api/chart/domestic/item/${code}/day?startDateTime=${fmt(startKst)}0000&endDateTime=${fmt(nowKst)}2359`;

  try {
    const res = await fetchWithTimeout(url, { headers: { ...BROWSER_HEADERS, Referer: 'https://m.stock.naver.com/' } }, 7500);
    if (!res.ok) return null;
    const arr = await res.json();
    if (!Array.isArray(arr) || arr.length < 5) return null;

    const bars = [];
    for (const row of arr) {
      const ld = String(row?.localDate || '');
      const close = Number(row?.closePrice);
      if (ld.length !== 8 || !Number.isFinite(close) || close <= 0) continue;
      const open = Number(row?.openPrice) || close;
      const high = Number(row?.highPrice) || Math.max(open, close);
      const low = Number(row?.lowPrice) || Math.min(open, close);
      const vol = Number(row?.accumulatedTradingVolume) || 0;
      bars.push({
        date: `${ld.slice(0, 4)}-${ld.slice(4, 6)}-${ld.slice(6, 8)}`,
        open,
        high,
        low,
        close,
        vol,
      });
    }
    if (bars.length < 5) return null;
    const last = bars[bars.length - 1];
    const prev = bars[bars.length - 2];
    const chgPct = prev && prev.close > 0 ? ((last.close - prev.close) / prev.close) * 100 : 0;
    return {
      __source: 'naver-krx-live',
      meta: {
        regularMarketPrice: last.close,
        regularMarketChangePercent: chgPct,
        chartPreviousClose: prev ? prev.close : last.close,
        gmtoffset: 32400,
      },
      __naverBars: bars,
    };
  } catch {
    return null;
  }
}

async function fetchYahooChart(symbol, range = '3mo') {
  // 1) 국내 6자리 종목(.KS/.KQ)은 KRX 공식 최신 일봉(네이버 증권 API) 최우선 사용!
  if (/^\d{6}\.(KS|KQ)$/i.test(String(symbol || ''))) {
    const naverChart = await fetchNaverDomesticChart(symbol, range);
    if (naverChart) return naverChart;
  }

  // 2) 미국 종목 및 국내 폴백: Yahoo Finance 일봉 API
  const paths = [
    `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(symbol)}?range=${encodeURIComponent(range)}&interval=1d&includePrePost=false`,
    `https://query2.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(symbol)}?range=${encodeURIComponent(range)}&interval=1d&includePrePost=false`,
  ];
  let lastErr = '';
  for (const u of paths) {
    try {
      const res = await fetchWithTimeout(u, { headers: BROWSER_HEADERS }, 8500);
      if (!res.ok) { lastErr = `HTTP ${res.status}`; continue; }
      const data = await res.json();
      const result = data?.chart?.result?.[0];
      if (!result || !Array.isArray(result.timestamp) || result.timestamp.length < 5) { lastErr = 'empty chart'; continue; }
      return result;
    } catch (e) {
      lastErr = String(e?.message || e).slice(0, 120);
    }
  }
  throw new Error(lastErr || 'fetch failed');
}

function parseChart(result) {
  // 네이버 KRX 공식 일봉 응답이면 즉시 반환
  if (result && Array.isArray(result.__naverBars) && result.__naverBars.length) {
    return { meta: result.meta || {}, bars: result.__naverBars };
  }

  const meta = result.meta || {};
  const ts = result.timestamp || [];
  const q = result.indicators?.quote?.[0] || {};
  const opens = q.open || [], highs = q.high || [], lows = q.low || [], closes = q.close || [], vols = q.volume || [];
  const gmtoffset = Number(meta.gmtoffset || 0);
  const metaPrice = Number(meta.regularMarketPrice);
  const bars = [];
  for (let i = 0; i < ts.length; i++) {
    let close = closes[i];
    // Yahoo 최신일 봉에서 close가 null이지만 시가/고가/저가와 regularMarketPrice가 있는 경우 자동 복구!
    if ((close == null || !Number.isFinite(Number(close))) && i === ts.length - 1 && Number.isFinite(metaPrice) && metaPrice > 0) {
      close = metaPrice;
    }
    if (close == null || !Number.isFinite(Number(close))) continue;
    const cNum = Number(close);
    const open = opens[i] != null && Number.isFinite(Number(opens[i])) ? Number(opens[i]) : cNum;
    const high = highs[i] != null && Number.isFinite(Number(highs[i])) ? Math.max(Number(highs[i]), open, cNum) : Math.max(open, cNum);
    const low = lows[i] != null && Number.isFinite(Number(lows[i])) ? Math.min(Number(lows[i]), open, cNum) : Math.min(open, cNum);
    const vol = vols[i] ?? 0;
    const date = new Date((ts[i] + gmtoffset) * 1000).toISOString().slice(0, 10);
    // 동일 날짜 중복 봉 방지 (최신 값으로 덮어쓰기)
    if (bars.length && bars[bars.length - 1].date === date) {
      bars[bars.length - 1] = { date, open, high, low, close: cNum, vol: Number(vol) || 0 };
    } else {
      bars.push({ date, open, high, low, close: cNum, vol: Number(vol) || 0 });
    }
  }
  return { meta, bars };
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

/** 네이버 증권 자동완성 공개 API로 한글 종목명 또는 6자리 코드 해석 */
async function lookupNaverStock(query) {
  try {
    const u = `https://ac.stock.naver.com/ac?q=${encodeURIComponent(query)}&target=stock`;
    const res = await fetchWithTimeout(u, { headers: BROWSER_HEADERS }, 5000);
    if (!res.ok) return null;
    const data = await res.json();
    const items = Array.isArray(data?.items) ? data.items : [];
    // 국내 주식(KOSPI/KOSDAQ) 우선 탐색
    const krHit = items.find((it) => {
      const code = String(it?.code || '');
      const typeCode = String(it?.typeCode || '').toUpperCase();
      return /^\d{6}$/.test(code) && (typeCode.includes('KOSPI') || typeCode.includes('KOSDAQ'));
    }) || items.find((it) => /^\d{6}$/.test(String(it?.code || '')));

    if (krHit) {
      const code = String(krHit.code);
      const typeCode = String(krHit.typeCode || '').toUpperCase();
      const isKosdaq = typeCode.includes('KOSDAQ');
      return {
        symbol: code + (isKosdaq ? '.KQ' : '.KS'),
        altSymbol: code + (isKosdaq ? '.KS' : '.KQ'),
        code,
        name: String(krHit.name || query).slice(0, 40),
        market: 'KR',
        exchange: isKosdaq ? 'KOSDAQ' : 'KOSPI',
        sector: String(krHit.category || '국내주식').slice(0, 24),
      };
    }

    // 미국 등 해외 종목 매칭 시
    const usHit = items.find((it) => /^[A-Z][A-Z0-9.-]{0,9}$/.test(String(it?.code || '')));
    if (usHit) {
      const code = String(usHit.code);
      return {
        symbol: code,
        code,
        name: String(usHit.name || code).slice(0, 40),
        market: 'US',
        exchange: 'US',
        sector: '해외주식',
      };
    }
    return null;
  } catch {
    return null;
  }
}

/** Yahoo Finance Search API로 영문/글로벌 종목명·티커 해석 */
async function lookupYahooSearch(query) {
  try {
    const u = `https://query1.finance.yahoo.com/v1/finance/search?q=${encodeURIComponent(query)}&quotesCount=6&newsCount=0`;
    const res = await fetchWithTimeout(u, { headers: BROWSER_HEADERS }, 6000);
    if (!res.ok) return null;
    const data = await res.json();
    const quotes = Array.isArray(data?.quotes) ? data.quotes : [];
    const hit = quotes.find((q) => (q.quoteType === 'EQUITY' || q.quoteType === 'ETF') && q.symbol) || quotes[0];
    if (!hit || !hit.symbol) return null;
    const sym = String(hit.symbol);
    const isKS = sym.endsWith('.KS');
    const isKQ = sym.endsWith('.KQ');
    return {
      symbol: sym,
      code: (isKS || isKQ) ? sym.slice(0, 6) : sym,
      name: String(hit.shortname || hit.longname || sym).slice(0, 40),
      market: (isKS || isKQ) ? 'KR' : 'US',
      exchange: isKS ? 'KOSPI' : (isKQ ? 'KOSDAQ' : 'US'),
      sector: String(hit.sector || (hit.quoteType === 'ETF' ? 'ETF' : '글로벌')).slice(0, 24),
    };
  } catch {
    return null;
  }
}

/** 3단계 스마트 종목 해석기: 국내 한글명·6자리 코드·미국 티커·영문명 전 종목 지원 */
async function resolveStockAndFetchBars(rawQuery) {
  const clean = String(rawQuery || '').replace(/[\r\n\t]+/g, ' ').trim().slice(0, 50);
  if (!clean) throw new Error('분석할 종목명 또는 티커를 입력해 주세요.');

  const compact = clean.replace(/\s+/g, '');
  const upper = compact.toUpperCase();

  // 1) 별칭 테이블 우선 확인 (예: 엔비디아 -> NVDA, 팔란티어 -> PLTR)
  const aliased = US_KR_ALIASES[compact] || US_KR_ALIASES[clean];
  const lookupKey = aliased || clean;
  const lookupUpper = lookupKey.toUpperCase();

  // 2) 내장 UNIVERSE 40종목 우선 확인
  const uniHit = UNIVERSE.find((u) =>
    u.code.toUpperCase() === lookupUpper ||
    u.symbol.toUpperCase() === lookupUpper ||
    u.name.replace(/\s+/g, '').toUpperCase() === compact.toUpperCase()
  );
  if (uniHit) {
    const result = await fetchYahooChart(uniHit.symbol, '6mo');
    const { meta, bars } = parseChart(result);
    return { item: uniHit, meta, bars };
  }

  // 3) 한국 6자리 코드 (예: 012450, 005930.KS, 247540.KQ)
  const krCodeMatch = lookupUpper.match(/^(\d{6})(?:\.(KS|KQ))?$/);
  if (krCodeMatch) {
    const code = krCodeMatch[1];
    const forcedEx = krCodeMatch[2];
    const naverInfo = await lookupNaverStock(code);
    const tryList = forcedEx
      ? [`${code}.${forcedEx}`]
      : (naverInfo?.symbol ? [naverInfo.symbol, naverInfo.altSymbol].filter(Boolean) : [`${code}.KS`, `${code}.KQ`]);

    for (const sym of tryList) {
      try {
        const result = await fetchYahooChart(sym, '6mo');
        const { meta, bars } = parseChart(result);
        const isKQ = sym.endsWith('.KQ');
        return {
          item: {
            symbol: sym,
            code,
            name: naverInfo?.name || String(meta.shortName || meta.longName || code).slice(0, 40),
            market: 'KR',
            exchange: isKQ ? 'KOSDAQ' : 'KOSPI',
            sector: naverInfo?.sector || '국내주식',
          },
          meta,
          bars,
        };
      } catch {
        // 다음 거래소 접미사 시도
      }
    }
    throw new Error(`종목코드 ${code}의 시세를 찾지 못했습니다. 코드를 다시 확인해 주세요.`);
  }

  // 4) 한글이 포함된 임의 종목명 → 네이버 증권 자동완성 우선, 실패 시 Yahoo Search
  const hasKorean = /[가-힣]/.test(lookupKey);
  if (hasKorean) {
    const naverHit = await lookupNaverStock(lookupKey);
    if (naverHit) {
      const syms = [naverHit.symbol, naverHit.altSymbol].filter(Boolean);
      for (const sym of syms) {
        try {
          const result = await fetchYahooChart(sym, '6mo');
          const { meta, bars } = parseChart(result);
          const isKQ = sym.endsWith('.KQ');
          const isKR = sym.endsWith('.KS') || isKQ;
          return {
            item: {
              ...naverHit,
              symbol: sym,
              market: isKR ? 'KR' : 'US',
              exchange: isKR ? (isKQ ? 'KOSDAQ' : 'KOSPI') : 'US',
            },
            meta,
            bars,
          };
        } catch {
          // 폴백 계속
        }
      }
    }
    const yHit = await lookupYahooSearch(lookupKey);
    if (yHit) {
      const result = await fetchYahooChart(yHit.symbol, '6mo');
      const { meta, bars } = parseChart(result);
      return { item: yHit, meta, bars };
    }
    throw new Error(`‘${clean}’ 종목을 찾지 못했습니다. 정확한 한글 종목명이나 6자리 종목코드(예: 012450), 미국 티커(예: PLTR)를 입력해 주세요.`);
  }

  // 5) 영문 티커 직접 조회 (예: PLTR, TSLA, QQQ, BRK-B)
  if (/^[A-Z0-9.-]{1,12}$/.test(lookupUpper)) {
    try {
      const result = await fetchYahooChart(lookupUpper, '6mo');
      const { meta, bars } = parseChart(result);
      const isKS = lookupUpper.endsWith('.KS');
      const isKQ = lookupUpper.endsWith('.KQ');
      const isKR = isKS || isKQ;
      return {
        item: {
          symbol: lookupUpper,
          code: isKR ? lookupUpper.slice(0, 6) : lookupUpper,
          name: String(meta.shortName || meta.longName || lookupUpper).slice(0, 40),
          market: isKR ? 'KR' : 'US',
          exchange: isKS ? 'KOSPI' : (isKQ ? 'KOSDAQ' : 'US'),
          sector: isKR ? '국내주식' : '미국주식',
        },
        meta,
        bars,
      };
    } catch {
      // 티커가 아닌 회사명일 수 있으므로 Yahoo Search로 폴백
    }
  }

  // 6) 최종 Yahoo Finance Search 폴백
  const yFallback = await lookupYahooSearch(lookupKey);
  if (yFallback) {
    const result = await fetchYahooChart(yFallback.symbol, '6mo');
    const { meta, bars } = parseChart(result);
    return { item: yFallback, meta, bars };
  }

  throw new Error(`‘${clean}’ 종목 시세를 찾을 수 없습니다. 종목코드(예: 005930)나 티커(예: NVDA, PLTR)로 다시 시도해 주세요.`);
}

/** 단건 종목의 공통 정밀 기술적 분석 스냅샷 계산 */
async function buildStockSnapshot(item, bars, meta) {
  const closes = bars.map((b) => b.close);
  const isUS = item.market === 'US';
  const n = closes.length;
  const lastBar = bars[n - 1];

  const metaPrice = Number(meta.regularMarketPrice);
  const price = Number.isFinite(metaPrice) && metaPrice > 0 ? metaPrice : lastBar.close;
  const closesAdj = closes.slice(0, -1).concat([price]);
  const prevClose = n >= 2 ? closes[n - 2] : lastBar.close;

  let changePct = prevClose > 0 ? ((price - prevClose) / prevClose) * 100 : 0;
  const metaChg = Number(meta.regularMarketChangePercent);
  if (Number.isFinite(metaChg) && prevClose > 0 && Math.abs(((price - prevClose) / prevClose) * 100 - metaChg) < 1) {
    changePct = metaChg;
  }
  if (!Number.isFinite(changePct)) changePct = 0;

  const indRes = await computeIndicators(bars, closesAdj);
  const rsi = round1(indRes.rsi);
  const volRatio = round2(calcVolumeRatio(bars));
  const macdInfo = indRes.macdInfo;
  const ma5 = indRes.ma5;
  const ma20 = indRes.ma20;
  const ma60 = indRes.ma60;
  const ma120 = indRes.ma120;
  const ma20Prev = indRes.ma20Prev;
  const hasMA = ma5 != null && ma20 != null;

  let goldenCross = false;
  if (hasMA) {
    for (let back = 0; back <= 3; back++) {
      const idx = n - 1 - back;
      if (idx < 1) break;
      const a5 = smaAt(closesAdj, idx, 5);
      const a20 = smaAt(closesAdj, idx, 20);
      const p5 = smaAt(closesAdj, idx - 1, 5);
      const p20 = smaAt(closesAdj, idx - 1, 20);
      if (a5 != null && a20 != null && p5 != null && p20 != null && p5 <= p20 && a5 > a20) { goldenCross = true; break; }
    }
  }

  const distMa20 = ma20 ? round1(((price - ma20) / ma20) * 100) : null;
  const distVwap20 = indRes.vwap20 ? round1(((price - indRes.vwap20) / indRes.vwap20) * 100) : null;
  const distHigh60 = indRes.high60 ? round1(((price - indRes.high60) / indRes.high60) * 100) : null;
  const aboveMa5Ma20 = hasMA && ma5 > ma20;
  const alignedBull = Boolean(ma5 && ma20 && ma60 && ma5 > ma20 && ma20 > ma60);
  const alignedBear = Boolean(ma5 && ma20 && ma60 && ma5 < ma20 && ma20 < ma60);
  const candlePatterns = detectCandlePatterns(bars, volRatio);

  const fmtP = (v) => (v != null && Number.isFinite(v) ? (isUS ? round2(v) : Math.round(v)) : null);
  const bbPctB = indRes.bb && Number.isFinite(indRes.bb.pctB) ? round2(indRes.bb.pctB) : null;
  const atrVal = fmtP(indRes.atr);
  const atrPct = indRes.atr && price > 0 ? round1((indRes.atr / price) * 100) : null;
  const atrStopRef = Number.isFinite(indRes.atr) ? roundPrice(price - indRes.atr * 2, item.market) : null;
  const adxVal = Number.isFinite(indRes.adx) ? round1(indRes.adx) : null;
  const cciVal = Number.isFinite(indRes.cci) ? round1(indRes.cci) : null;
  const stochK = Number.isFinite(indRes.stoch?.k) ? round1(indRes.stoch.k) : null;
  const stochD = Number.isFinite(indRes.stoch?.d) ? round1(indRes.stoch.d) : null;

  // 현재 종목 차트 국면(Regime) 자동 진단
  let regime = '박스권 방향성 탐색';
  let regimeTone = 'neutral';
  if (rsi >= 72 || (bbPctB != null && bbPctB >= 0.98)) {
    regime = '단기 과열 · 추격 매수 주의';
    regimeTone = 'warn';
  } else if (rsi <= 33 || (bbPctB != null && bbPctB <= 0.12)) {
    regime = '과매도 반등 모색 구간';
    regimeTone = 'rebound';
  } else if (goldenCross || (aboveMa5Ma20 && volRatio >= 1.5 && changePct > 1.5)) {
    regime = '거래량 동반 상승 돌파';
    regimeTone = 'bull';
  } else if (aboveMa5Ma20 && distMa20 != null && distMa20 >= -3.5 && distMa20 <= 4.0) {
    regime = '상승 추세 20일선 눌림목';
    regimeTone = 'bull';
  } else if (alignedBull) {
    regime = '강세 정배열 추세 지속';
    regimeTone = 'bull';
  } else if (alignedBear) {
    regime = '역배열 하락 추세 · 관망 권고';
    regimeTone = 'bear';
  }

  // 디테일 기술적 요약 문장 생성
  const diagnosticNotes = [];
  if (alignedBull) diagnosticNotes.push('5일 > 20일 > 60일 이동평균선 완전 정배열로 중기 상승 추세가 살아 있습니다.');
  else if (alignedBear) diagnosticNotes.push('5일 < 20일 < 60일 역배열 구간이므로 성급한 추격보다 바닥 지지 확인이 우선입니다.');
  else if (aboveMa5Ma20) diagnosticNotes.push('단기 5일선이 20일선 위에 자리 잡아 단기 매수 우위 흐름을 유지 중입니다.');
  else diagnosticNotes.push('5일선이 20일선 아래에 있어 20일선 돌파·안착 여부를 확인해야 합니다.');

  if (distMa20 != null) {
    diagnosticNotes.push(`현재가는 20일 이동평균선 대비 ${distMa20 >= 0 ? '+' : ''}${distMa20}% 이격 상태입니다.`);
  }
  if (rsi <= 35) diagnosticNotes.push(`RSI(14) ${rsi}로 과매도권에 진입해 기술적 반등 여력이 큽니다.`);
  else if (rsi >= 70) diagnosticNotes.push(`RSI(14) ${rsi}로 과매수 구간이므로 분할 익절 또는 눌림목 대기가 유리합니다.`);
  else diagnosticNotes.push(`RSI(14) ${rsi}로 과열 부담 없는 중립~강세 구간입니다.`);

  if (adxVal != null) {
    diagnosticNotes.push(adxVal >= 25
      ? `ADX(14) ${adxVal}로 뚜렷한 추세장입니다(추세 추종·돌파 매매 유리).`
      : (adxVal >= 20 ? `ADX(14) ${adxVal}로 추세가 형성되는 초입입니다.` : `ADX(14) ${adxVal}로 횡보·박스권 성향이 강합니다(지지/저항 분할 매매 유리).`));
  }
  if (distVwap20 != null) {
    diagnosticNotes.push(`최근 20일 거래량 가중 평균가(VWAP) 대비 ${distVwap20 >= 0 ? '+' : ''}${distVwap20}% 위치(${distVwap20 >= 0 ? '매수 세력 평균 단가 위' : '평균 단가 아래 조정 구간'})입니다.`);
  }
  if (candlePatterns.length) {
    diagnosticNotes.push(`최근 캔들 패턴: ${candlePatterns.join(', ')} · OBV 수급 ${indRes.obvTrend}.`);
  }

  const chart = bars.slice(-60).map((b) => ({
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
    item,
    price: isUS ? round2(price) : Math.round(price),
    changePct: round2(changePct),
    regime,
    regimeTone,
    diagnosticNotes,
    candlePatterns,
    tossUrl,
    raw: {
      price, rsi, volRatio, macdInfo, ma5, ma20, ma60, ma120, ma20Prev,
      hasMA, goldenCross, distMa20, distVwap20, distHigh60, aboveMa5Ma20,
      alignedBull, alignedBear, bbPctB, indRes, adxVal, cciVal, stochK, stochD, atrPct, atrStopRef,
      lastOpen: lastBar.open, lastClose: lastBar.close, prevClose,
    },
    indicators: {
      rsi,
      volumeRatio: volRatio,
      macd: macdInfo.direction,
      macdHist: round2(macdInfo.hist),
      macdTurningUp: Boolean(macdInfo.turningUp),
      sma5: fmtP(ma5),
      sma20: fmtP(ma20),
      sma60: fmtP(ma60),
      sma120: fmtP(ma120),
      distMa20,
      bbUpper: fmtP(indRes.bb?.upper),
      bbMiddle: fmtP(indRes.bb?.middle),
      bbLower: fmtP(indRes.bb?.lower),
      bbPctB,
      bbBandwidthPct: indRes.bb?.bandwidthPct != null ? round1(indRes.bb.bandwidthPct) : null,
      atr: atrVal,
      atrPct,
      atrStopRef,
      adx: adxVal,
      cci: cciVal,
      stochK,
      stochD,
      vwap20: fmtP(indRes.vwap20),
      distVwap20,
      obvTrend: indRes.obvTrend,
      support20: fmtP(indRes.support20),
      resistance20: fmtP(indRes.resistance20),
      high60: fmtP(indRes.high60),
      low60: fmtP(indRes.low60),
      distHigh60,
      indicatorEngine: indRes.engine,
      diagnostics: validateIndicatorOutputs(indRes),
      guardVersion: ENGINE_GUARD_VERSION,
    },
    chart,
  };
}

/** 기존 40종목 스캔용 분석 함수 (100% 하위 호환 유지) */
async function analyzeStock(item, bars, meta, st) {
  const snap = await buildStockSnapshot(item, bars, meta);
  const r = snap.raw;
  const nearMa20 = r.distMa20 != null && Math.abs(r.distMa20) <= Math.max(3, st.buyBandPct * 1.5) && r.price >= r.ma20 * 0.965;

  let maState = 'N/A';
  if (r.hasMA) {
    if (r.goldenCross) maState = 'GOLDEN_CROSS';
    else if (nearMa20) maState = 'PRICE_NEAR_MA20';
    else if (r.aboveMa5Ma20) maState = 'MA5_ABOVE_MA20';
    else if (r.distMa20 != null && r.distMa20 > 0) maState = 'ABOVE_MA20';
    else maState = 'BELOW_MA20';
  }

  let maFit = 0;
  let maReason = '';
  const rule = st.maRule;
  if (rule === 'MA5_ABOVE_MA20') {
    if (r.aboveMa5Ma20) {
      maFit = maState === 'MA5_ABOVE_MA20' ? 22 : 18;
      maReason = `5일선(${Math.round(r.ma5).toLocaleString('en-US')}) > 20일선(${Math.round(r.ma20).toLocaleString('en-US')}) 정배열`;
    } else if (r.hasMA && r.ma5 > r.ma20 * 0.99) { maFit = 8; maReason = '5·20일선 수렴'; }
    else { maFit = 0; maReason = '5일선이 20일선 아래'; }
  } else if (rule === 'GOLDEN_CROSS') {
    if (r.goldenCross) { maFit = 22; maReason = '최근 3일 내 5일선/20일선 골든크로스'; }
    else if (r.aboveMa5Ma20) { maFit = 10; maReason = '5일선>20일선 유지(크로스 임박)'; }
    else { maFit = 0; maReason = '골든크로스 신호 없음'; }
  } else {
    if (nearMa20) {
      maFit = 22;
      maReason = `현재가가 20일선(${Math.round(r.ma20).toLocaleString('en-US')}) 대비 ${r.distMa20 >= 0 ? '+' : ''}${r.distMa20.toFixed(1)}% 눌림 구간`;
    } else if (r.distMa20 != null && Math.abs(r.distMa20) <= Math.max(6, st.buyBandPct * 3)) {
      maFit = 9; maReason = `20일선과 거리 ${r.distMa20 >= 0 ? '+' : ''}${r.distMa20.toFixed(1)}%`;
    } else {
      maFit = 0; maReason = '20일선 눌림 구간 이탈';
    }
  }

  let rsiFit = 0;
  let rsiReason = '';
  if (r.rsi >= st.rsiMin && r.rsi <= st.rsiMax) {
    rsiFit = 18;
    rsiReason = `RSI ${r.rsi} 목표 구간(${st.rsiMin}~${st.rsiMax}) 진입`;
  } else {
    const diff = r.rsi < st.rsiMin ? st.rsiMin - r.rsi : r.rsi - st.rsiMax;
    if (diff <= 5) { rsiFit = 7; rsiReason = `RSI ${r.rsi} 구간 경계 근접(목표 ${st.rsiMin}~${st.rsiMax})`; }
    else { rsiFit = 0; rsiReason = `RSI ${r.rsi} 목표 구간(${st.rsiMin}~${st.rsiMax}) 밖`; }
  }

  let volFit = 0;
  let volReason = '';
  if (r.volRatio >= st.volumeRatio) {
    volFit = 14;
    volReason = `거래량 ${r.volRatio.toFixed(2)}배 (기준 ${st.volumeRatio}배 이상)`;
  } else {
    volFit = Math.round(Math.max(0, Math.min(1, r.volRatio / st.volumeRatio)) * 10);
    volReason = `거래량 ${r.volRatio.toFixed(2)}배 (기준 ${st.volumeRatio}배 미달)`;
  }

  const macd = r.macdInfo.direction;
  let macdFit = macd === '상승' ? 8 : (macd === '중립' ? 4 : 0);
  const macdReason = `MACD ${macd}`;

  let trendFit = 0;
  const trendReasons = [];
  if (r.ma20Prev != null && r.ma20 != null && r.ma20 > r.ma20Prev) { trendFit += 3; trendReasons.push('20일선 상승 기울기'); }
  if (r.ma20 != null && r.price > r.ma20) { trendFit += 3; trendReasons.push('현재가 20일선 위'); }
  if (r.ma60 != null && r.price > r.ma60) { trendFit += 2; trendReasons.push('현재가 60일선 위'); }

  const rawScore = 30 + maFit + rsiFit + volFit + macdFit + trendFit;
  const score = Math.min(98, Math.max(40, Math.round(rawScore)));
  const grade = score >= 90 ? 'S' : score >= 80 ? 'A' : 'B';
  const reasons = [maReason, rsiReason, volReason, macdReason, ...trendReasons].filter(Boolean).slice(0, 6);

  const buyLow = roundPrice(r.price * (1 - st.buyBandPct / 100), item.market);
  const buyHigh = roundPrice(r.price * (1 + st.buyBandPct / 100), item.market);
  const stopLoss = roundPrice(r.price * (1 - st.stopLossPct / 100), item.market);
  const sellTarget = roundPrice(r.price * (1 + st.sellTargetPct / 100), item.market);
  const takeProfit = roundPrice(r.price * (1 + st.takeProfitPct / 100), item.market);
  const rr = st.stopLossPct > 0 ? Number((st.takeProfitPct / st.stopLossPct).toFixed(2)) : 0;

  return {
    code: item.code,
    symbol: item.symbol,
    name: item.name,
    market: item.market,
    exchange: item.exchange,
    sector: item.sector,
    price: snap.price,
    changePct: snap.changePct,
    rsi: r.rsi,
    volRatio: r.volRatio,
    macd,
    maState,
    maRuleMatch: maFit >= 18,
    filterEvaluation: evaluateQuantFilters(st, snap),
    score,
    grade,
    buyLow,
    buyHigh,
    stopLoss,
    sellTarget,
    takeProfit,
    rr,
    tossUrl: snap.tossUrl,
    reasons,
    indicators: {
      ...snap.indicators,
      maState,
      bbPercentB: snap.indicators.bbPctB,
    },
    chart: snap.chart.slice(-30),
  };
}

/** 단건 종목 스냅샷에 대해 보관함 매매법 1건의 심층 적합도와 맞춤 매매전략 계산 */
function evaluateStrategyFit(snap, savedItem) {
  const st = normalizeStrategy(savedItem?.strategy || savedItem || {});
  const name = String(savedItem?.name || savedItem?.title || st.name || '저장된 매매법').slice(0, 60);
  const category = String(savedItem?.category || '기타').slice(0, 30);
  const memo = String(savedItem?.memo || savedItem?.note || '').slice(0, 1200);
  const textBlob = [
    name, category, st.summary, memo,
    ...(st.keyIndicators || []),
    ...(st.entryConditions || []),
    ...(st.exitConditions || []),
  ].join(' ').toUpperCase();

  const r = snap.raw;
  const item = snap.item;
  const matchedReasons = [];
  const cautionReasons = [];

  // 1) 이평 규칙 적합도 (0~22점)
  const nearMa20 = r.distMa20 != null && Math.abs(r.distMa20) <= Math.max(3.5, st.buyBandPct * 1.6) && r.price >= r.ma20 * 0.96;
  let maFit = 0;
  if (st.maRule === 'MA5_ABOVE_MA20') {
    if (r.aboveMa5Ma20) { maFit = 22; matchedReasons.push('5일선 > 20일선 정배열 조건 충족'); }
    else if (r.hasMA && r.ma5 > r.ma20 * 0.99) { maFit = 10; cautionReasons.push('5일선·20일선 수렴 구간(돌파 확인 필요)'); }
    else { cautionReasons.push('5일선이 20일선 아래에 위치(정배열 미충족)'); }
  } else if (st.maRule === 'GOLDEN_CROSS') {
    if (r.goldenCross) { maFit = 22; matchedReasons.push('최근 3거래일 내 5·20일선 골든크로스 포착'); }
    else if (r.aboveMa5Ma20) { maFit = 12; matchedReasons.push('5일선 > 20일선 상승 추세 유지'); }
    else { cautionReasons.push('최근 골든크로스 신호 미발생'); }
  } else {
    if (nearMa20) { maFit = 22; matchedReasons.push(`20일선 대비 ${r.distMa20 >= 0 ? '+' : ''}${r.distMa20}% 적정 눌림 구간`); }
    else if (r.distMa20 != null && Math.abs(r.distMa20) <= 7) { maFit = 11; cautionReasons.push(`20일선 이격 ${r.distMa20 >= 0 ? '+' : ''}${r.distMa20}%로 다소 벗어남`); }
    else { cautionReasons.push(`20일선 이격(${r.distMa20 ?? 'N/A'}%)이 눌림목 범위 밖`); }
  }

  // 2) RSI 적합도 (0~18점)
  let rsiFit = 0;
  if (r.rsi >= st.rsiMin && r.rsi <= st.rsiMax) {
    rsiFit = 18;
    matchedReasons.push(`RSI(14) ${r.rsi} — 매매법 목표 범위(${st.rsiMin}~${st.rsiMax}) 정확히 일치`);
  } else {
    const diff = r.rsi < st.rsiMin ? st.rsiMin - r.rsi : r.rsi - st.rsiMax;
    if (diff <= 6) { rsiFit = 8; cautionReasons.push(`RSI ${r.rsi} — 목표 범위(${st.rsiMin}~${st.rsiMax}) 경계 근접`); }
    else { cautionReasons.push(`RSI ${r.rsi} — 목표 범위(${st.rsiMin}~${st.rsiMax}) 이탈`); }
  }

  // 3) 거래량 적합도 (0~14점)
  let volFit = 0;
  if (r.volRatio >= st.volumeRatio) {
    volFit = 14;
    matchedReasons.push(`거래량 ${r.volRatio}배 (매매법 기준 ${st.volumeRatio}배 이상 충족)`);
  } else {
    volFit = Math.round(Math.max(0, Math.min(1, r.volRatio / st.volumeRatio)) * 9);
    cautionReasons.push(`거래량 ${r.volRatio}배로 기준(${st.volumeRatio}배)보다 약함`);
  }

  // 4) MACD & 추세 정합성 (0~16점)
  const macdFit = r.macdInfo.direction === '상승' ? 8 : (r.macdInfo.direction === '중립' ? 4 : 0);
  if (r.macdInfo.direction === '상승') matchedReasons.push('MACD 상승 모멘텀 유지');
  else if (r.macdInfo.turningUp) { matchedReasons.push('MACD 히스토그램 저점 반전 포착'); }

  let trendFit = 0;
  if (r.ma20Prev != null && r.ma20 != null && r.ma20 > r.ma20Prev) trendFit += 3;
  if (r.ma20 != null && r.price > r.ma20) trendFit += 3;
  if (r.ma60 != null && r.price > r.ma60) trendFit += 2;

  // 5) 심층 지표 키워드 정합성 보너스 (최대 +12점 — trading-signals 지표 직접 교차검증)
  let specialtyBonus = 0;
  if (textBlob.includes('VWAP') && r.distVwap20 != null) {
    if (r.distVwap20 >= -1.5 && r.distVwap20 <= 6) {
      specialtyBonus += 6;
      matchedReasons.push(`VWAP 매매법 핵심 부합: 20일 VWAP 대비 ${r.distVwap20 >= 0 ? '+' : ''}${r.distVwap20}%`);
    } else if (r.distVwap20 < -3) {
      cautionReasons.push(`현재가가 20일 VWAP 아래(${r.distVwap20}%)에 위치`);
    }
  }
  if (textBlob.includes('ADX') && r.adxVal != null) {
    if (r.adxVal >= 20) {
      specialtyBonus += 6;
      matchedReasons.push(`ADX(14) ${r.adxVal} ≥ 20 추세 강도 핵심 조건 충족`);
    } else {
      cautionReasons.push(`ADX(14) ${r.adxVal} < 20 (추세 힘 약함 · 횡보 주의)`);
    }
  }
  if (textBlob.includes('CCI') && r.cciVal != null) {
    if (r.cciVal >= -120 && r.cciVal <= 120) {
      specialtyBonus += 5;
      matchedReasons.push(`CCI(20) ${r.cciVal} — 반등/추세 유효 구간`);
    }
  }
  if ((textBlob.includes('볼린저') || textBlob.includes('BOLLINGER')) && r.bbPctB != null) {
    if (r.bbPctB <= 0.35 && st.rsiMin <= 35) {
      specialtyBonus += 6;
      matchedReasons.push(`볼린저 %B ${(r.bbPctB * 100).toFixed(0)}% — 하단 반등 타점 근접`);
    } else if (r.bbPctB >= 0.65 && st.maRule === 'MA5_ABOVE_MA20') {
      specialtyBonus += 5;
      matchedReasons.push(`볼린저 %B ${(r.bbPctB * 100).toFixed(0)}% — 상단 돌파 모멘텀`);
    }
  }
  if ((textBlob.includes('MACD') || textBlob.includes('엘더')) && (r.macdInfo.direction === '상승' || r.macdInfo.turningUp)) {
    specialtyBonus += 5;
    matchedReasons.push('MACD 추세/히스토그램 전환 조건 부합');
  }
  if ((textBlob.includes('장악') || textBlob.includes('돌파') || textBlob.includes('지지')) && snap.candlePatterns.some((p) => /장악|돌파|지지/.test(p))) {
    specialtyBonus += 4;
    matchedReasons.push(`캔들 패턴 정합: ${snap.candlePatterns[0]}`);
  }
  specialtyBonus = Math.min(12, specialtyBonus);

  // 6) 시장 일치 여부
  let marketAdjust = 0;
  if (!matchesMarket(item, st.market)) {
    marketAdjust = -8;
    cautionReasons.push(`원래 ${st.market} 시장 기준 전략(현재 종목: ${item.exchange})`);
  }

  const rawScore = 24 + maFit + rsiFit + volFit + macdFit + trendFit + specialtyBonus + marketAdjust;
  const fitScore = Math.min(99, Math.max(30, Math.round(rawScore)));
  const grade = fitScore >= 88 ? 'S' : fitScore >= 76 ? 'A' : fitScore >= 62 ? 'B' : 'C';

  // 실전 매매 가격표 및 3단계 분할 매수 시나리오 계산
  const buyLow = roundPrice(r.price * (1 - st.buyBandPct / 100), item.market);
  const buyHigh = roundPrice(r.price * (1 + st.buyBandPct / 100), item.market);
  const entry1 = snap.price; // 1차 (30%): 현재가 부근
  const entry2 = buyLow;     // 2차 (40%): 매수밴드 하단 눌림
  const entry3 = roundPrice(Math.max(r.price * (1 - (st.buyBandPct * 1.8) / 100), r.price * (1 - st.stopLossPct * 0.7 / 100)), item.market); // 3차 (30%): 지지선 확인
  const stopLoss = roundPrice(r.price * (1 - st.stopLossPct / 100), item.market);
  const sellTarget = roundPrice(r.price * (1 + st.sellTargetPct / 100), item.market);
  const takeProfit = roundPrice(r.price * (1 + st.takeProfitPct / 100), item.market);
  const rr = st.stopLossPct > 0 ? Number((st.takeProfitPct / st.stopLossPct).toFixed(2)) : 0;

  // 실행 가이드 한 줄 액션 판정
  let actionVerdict = '분할 매수 관심';
  if (fitScore >= 85 && snap.regimeTone !== 'warn' && snap.regimeTone !== 'bear') actionVerdict = '적극 매수 타점 부합';
  else if (snap.regimeTone === 'warn') actionVerdict = '단기 과열 · 눌림 대기 권장';
  else if (snap.regimeTone === 'bear' || fitScore < 62) actionVerdict = '관망 · 지지/돌파 확인 후 진입';

  return {
    id: savedItem?.id || '',
    name,
    category,
    fitScore,
    grade,
    actionVerdict,
    filterEvaluation: evaluateQuantFilters(st, snap),
    matchedReasons: matchedReasons.slice(0, 6),
    cautionReasons: cautionReasons.slice(0, 4),
    plan: {
      buyLow,
      buyHigh,
      splitEntries: [
        { step: '1차 진입 (30%)', price: entry1, desc: '현재가 부근 탐색 진입' },
        { step: '2차 진입 (40%)', price: entry2, desc: `매수밴드 하단(-${st.buyBandPct}%) 눌림 매수` },
        { step: '3차 진입 (30%)', price: entry3, desc: '단기 지지 확인 후 추가 비중' },
      ],
      sellTarget,
      sellTargetPct: st.sellTargetPct,
      takeProfit,
      takeProfitPct: st.takeProfitPct,
      stopLoss,
      stopLossPct: st.stopLossPct,
      atrStopRef: r.atrStopRef,
      rr,
    },
    strategy: st,
    memo,
  };
}

/** 선택된 미국 금융 이벤트 분석 결과를 개별 매매전략 가격표에 자동 대입 */
function applyMacroAdjustmentToMatch(match, macro, market, currentPrice) {
  if (!macro || !match || !match.plan) return match;
  const adj = macro.strategyAdjustments || {};
  const scale = adj.positionScalePct || 100;
  const shiftPct = Number(adj.entryShiftPct) || 0;
  const stopBuf = Number(adj.stopBufferPct) || 0;
  const targetBoost = Number(adj.targetBoostPct) || 0;

  const basePlan = match.plan;
  const adjBuyLow = roundPrice(basePlan.buyLow * (1 + shiftPct / 100), market);
  const adjBuyHigh = roundPrice(basePlan.buyHigh * (1 + shiftPct / 100), market);
  const adjStopPct = round1(Math.min(25, basePlan.stopLossPct + stopBuf));
  const adjStopLoss = roundPrice(currentPrice * (1 - adjStopPct / 100), market);
  const adjSellPct = round1(Math.max(2, basePlan.sellTargetPct + targetBoost));
  const adjTakePct = round1(Math.max(adjSellPct + 3, basePlan.takeProfitPct + targetBoost * 1.5));
  const adjSellTarget = roundPrice(currentPrice * (1 + adjSellPct / 100), market);
  const adjTakeProfit = roundPrice(currentPrice * (1 + adjTakePct / 100), market);
  const adjRr = adjStopPct > 0 ? Number((adjTakePct / adjStopPct).toFixed(2)) : basePlan.rr;

  return {
    ...match,
    macroAdjustedPlan: {
      eventLabel: macro.event.label,
      outcomeLabel: macro.outcome.label,
      impactLevel: macro.impactLevel,
      positionScalePct: scale,
      buyLow: adjBuyLow,
      buyHigh: adjBuyHigh,
      stopLoss: adjStopLoss,
      stopLossPct: adjStopPct,
      sellTarget: adjSellTarget,
      sellTargetPct: adjSellPct,
      takeProfit: adjTakeProfit,
      takeProfitPct: adjTakePct,
      rr: adjRr,
      summary: scale <= 55
        ? `이벤트 부담 반영: 권장 진입 비중 ${scale}%로 축소, 매수밴드 ${shiftPct}% 보수적 하향, 변동성 버퍼 포함 손절 -${adjStopPct}%`
        : (targetBoost > 0
          ? `이벤트 우호 반영: 권장 비중 ${scale}%, 목표 수익률 +${adjSellPct}% / +${adjTakePct}% 상향 조정`
          : `중립 시나리오 반영: 권장 비중 ${scale}%, 발표 직후 30분 흔들림 통과 후 원칙 진입`),
    },
  };
}

/** 신규 엔드포인트: 임의 종목 정밀 분석 + 보관함 최적 매매법 매칭 + 미국 금융 이벤트 시나리오 대입 */
async function handleAnalyzeStock(request, env) {
  let body;
  try { body = await request.json(); } catch { return jsonResponse({ error: 'invalid_json', message: '요청 본문이 JSON이 아닙니다.' }, 400); }

  const query = String(body?.query || body?.symbol || '').trim();
  if (!query) {
    return jsonResponse({ error: 'missing_query', message: '분석할 종목명, 종목코드(6자리), 또는 미국 티커를 입력해 주세요.' }, 400);
  }

  let resolved;
  try {
    resolved = await resolveStockAndFetchBars(query);
  } catch (e) {
    return jsonResponse({ error: 'symbol_not_found', message: String(e?.message || e).slice(0, 220) }, 404);
  }

  const macroEventId = String(body?.macroEvent || '').trim();
  const macroOutcomeId = String(body?.macroOutcome || 'inline').trim();

  const [snap, supplyDemand, macroAnalysis] = await Promise.all([
    buildStockSnapshot(resolved.item, resolved.bars, resolved.meta),
    resolved.item.market === 'KR' ? fetchKoreaSupplyDemand(resolved.item.code) : Promise.resolve(null),
    macroEventId && MACRO_EVENTS[macroEventId]
      ? analyzeMacroSensitivity(resolved.item, resolved.bars, macroEventId, macroOutcomeId)
      : Promise.resolve(null),
  ]);

  // [보관함 상한 해제] 예전에는 body.strategies.slice(0, 100) 으로 100건만 매칭했다.
  // 이제 클라이언트가 보낸 전략은 전부 매칭하고, useSavedLibrary 가 켜져 있으면
  // 스캐너 Worker가 보관함 전체를 직접 읽어 매칭한다(요청 본문 192KB 제한과 무관).
  let incoming;
  let usedFallbackStrategies = false;
  if (Array.isArray(body?.strategies) && body.strategies.length) {
    incoming = body.strategies;
  } else if (body?.useSavedLibrary === true) {
    const library = await fetchSavedStrategyLibrary(env);
    incoming = library.length ? library : FALLBACK_STRATEGIES;
    usedFallbackStrategies = !library.length;
  } else {
    incoming = FALLBACK_STRATEGIES;
    usedFallbackStrategies = true;
  }

  const scored = incoming.map((s) => {
    const base = evaluateStrategyFit(snap, s);
    return macroAnalysis ? applyMacroAdjustmentToMatch(base, macroAnalysis, snap.item.market, snap.raw.price) : base;
  });
  scored.sort((a, b) => b.fitScore - a.fitScore || b.matchedReasons.length - a.matchedReasons.length);

  const topMatches = scored.slice(0, 3);

  return jsonResponse({
    ok: true,
    service: 'toss-strategy-scanner',
    version: VERSION,
    analyzedAt: new Date().toISOString(),
    source: DATA_SOURCE,
    note: NOTE,
    stock: {
      code: snap.item.code,
      symbol: snap.item.symbol,
      name: snap.item.name,
      market: snap.item.market,
      exchange: snap.item.exchange,
      sector: snap.item.sector,
      price: snap.price,
      changePct: snap.changePct,
      regime: snap.regime,
      regimeTone: snap.regimeTone,
      diagnosticNotes: snap.diagnosticNotes,
      candlePatterns: snap.candlePatterns,
      tossUrl: snap.tossUrl,
      indicators: snap.indicators,
      supplyDemand,
      chart: snap.chart,
    },
    macroAnalysis,
    evaluatedCount: scored.length,
    usedFallbackStrategies,
    bestMatch: topMatches[0] || null,
    topMatches,
  });
}

/** 보유 매수 종목 1건의 장마감 수급·시황·기술적 지표 기반 익일 매매전략 업그레이드 */
function buildHoldingUpgradedStrategy(holding, snap, supply, macro, marketOverview) {
  const mkt = snap.item.market;
  const price = snap.raw.price;
  const avgPrice = Number(holding.avgPrice) > 0 ? Number(holding.avgPrice) : price;
  const qty = Math.max(1, Number(holding.quantity) || 1);
  const pnlPct = avgPrice > 0 ? round2(((price - avgPrice) / avgPrice) * 100) : 0;
  const pnlAmount = mkt === 'US' ? round2((price - avgPrice) * qty) : Math.round((price - avgPrice) * qty);
  const evalAmount = mkt === 'US' ? round2(price * qty) : Math.round(price * qty);

  const origStop = Number(holding.stopLoss) > 0 ? Number(holding.stopLoss) : roundPrice(avgPrice * 0.95, mkt);
  const origTarget = Number(holding.targetPrice) > 0 ? Number(holding.targetPrice) : roundPrice(avgPrice * 1.12, mkt);

  const r = snap.raw;
  const upgradeReasons = [];
  let nextAction = '보유 유지 (추세 관찰)';
  let actionTone = 'neutral';
  let upgradedStop = origStop;
  let upgradedTarget1 = origTarget;
  let upgradedFinalTarget = roundPrice(origTarget * 1.08, mkt);
  let trailingStop = null;
  let positionAdvice = '기존 보유 비중 유지';

  // 1) 수익률·목표·손절 상태 점검
  if (price <= origStop) {
    nextAction = '🚨 손절선 도달 · 리스크 정리 검토';
    actionTone = 'bear';
    positionAdvice = '규칙 손절(전량 또는 50% 이상 비중 축소) 우선 검토';
    upgradeReasons.push(`현재가(${snap.price})가 기존 손절가(${origStop}) 이하로 이탈했습니다.`);
  } else if (pnlPct >= 10) {
    trailingStop = roundPrice(Math.max(avgPrice * 1.03, price - (r.indRes.atr || price * 0.03) * 1.6), mkt);
    upgradedStop = Math.max(origStop, trailingStop);
    nextAction = '🎯 수익 구간 · 분할 익절 & 트레일링 스탑 상향';
    actionTone = 'bull';
    positionAdvice = '30~50% 1차 분할 익절 후 잔여 물량은 트레일링 스탑으로 수익 보호';
    upgradeReasons.push(`평가수익률 +${pnlPct}% 달성 → 본전 이상 트레일링 스탑(${upgradedStop})으로 손절선을 상향 업그레이드합니다.`);
  } else if (pnlPct >= 4) {
    upgradedStop = roundPrice(Math.max(origStop, avgPrice * 0.995), mkt);
    nextAction = '✅ 안정 수익 · 본전 보호 스탑 상향 유지';
    actionTone = 'bull';
    positionAdvice = '보유 유지 (1차 목표가 도달 시 40% 분할 익절 대기)';
    upgradeReasons.push(`+${pnlPct}% 수익 진입 → 손절가를 본전 부근(${upgradedStop})으로 끌어올려 하방 리스크를 차단합니다.`);
  } else if (pnlPct <= -3.5) {
    nextAction = '⚠️ 손실 구간 · 지지선 및 손절선 엄수';
    actionTone = 'warn';
    positionAdvice = '성급한 물타기 금지 · 20일 지지선/손절가 이탈 여부 집중 확인';
    upgradeReasons.push(`평가손실 ${pnlPct}% 구간입니다. 추가 매수보다 기존 손절가(${origStop}) 준수가 우선입니다.`);
  }

  // 2) 수급 반영 (국내 외국인·기관 또는 OBV/VWAP)
  if (supply) {
    if (supply.foreign5d > 0 && supply.institution5d > 0) {
      upgradeReasons.push(`수급 강세: 최근 5거래일 외국인·기관 쌍끌이 순매수 → 추세 연장 가능성 우세.`);
      if (actionTone !== 'bear') upgradedTarget1 = roundPrice(Math.max(origTarget, price * 1.08), mkt);
    } else if (supply.foreign5d < 0 && supply.institution5d < 0) {
      upgradeReasons.push(`수급 이탈 주의: 외국인·기관 동반 순매도 → 반등 시 비중 축소 및 보수적 스탑 권장.`);
      if (actionTone === 'neutral') { nextAction = '⚠️ 수급 약화 · 반등 시 비중 축소 권장'; actionTone = 'warn'; }
    } else {
      upgradeReasons.push(`수급 현황: ${supply.verdict}.`);
    }
  } else {
    upgradeReasons.push(`거래량·OBV 수급 진단: ${r.indRes.obvTrend} · 20일 VWAP 대비 ${r.distVwap20 != null ? ((r.distVwap20 >= 0 ? '+' : '') + r.distVwap20 + '%') : '-'}.`);
  }

  // 3) 기술적 과열/반등 반영
  if (r.rsi >= 72) {
    upgradeReasons.push(`단기 과열(RSI ${r.rsi}) → 익일 시초가 강세 시 30~40% 분할 익절 권장.`);
    if (actionTone === 'bull') nextAction = '🔥 과열권 도달 · 분할 익절 실행 권장';
  } else if (r.rsi <= 35 && pnlPct > -8) {
    upgradeReasons.push(`과매도 구간(RSI ${r.rsi}) + 지지선(${snap.indicators.support20}) 근접 → 반등 캔들 확인 시 2차 분할 매수 검토 가능.`);
  }

  // 4) 거시 이벤트 & 글로벌 시황 반영
  if (macro) {
    if (macro.strategyAdjustments.positionScalePct <= 55) {
      upgradeReasons.push(`미국 이벤트 경계([${macro.event.label}] ${macro.outcome.label}): 민감도 ${macro.impactLevel} → 발표 전 비중 30~50% 축소 또는 헷지 권장.`);
      positionAdvice = `이벤트 리스크 반영: 비중 ${macro.strategyAdjustments.positionScalePct}% 수준으로 보수적 축소 권장`;
    } else if (macro.strategyAdjustments.targetBoostPct > 0) {
      upgradedFinalTarget = roundPrice(upgradedFinalTarget * 1.03, mkt);
      upgradeReasons.push(`미국 이벤트 우호([${macro.event.label}] ${macro.outcome.label}): 최종 익절 목표(${upgradedFinalTarget}) 상향 유지.`);
    }
  }
  const vixIdx = marketOverview?.indices?.find((x) => x.symbol === '^VIX');
  if (vixIdx && vixIdx.value >= 24) {
    upgradeReasons.push(`글로벌 공포지수 VIX(${vixIdx.value}) 상승 → 변동성 장세 대응을 위해 손절선 자동 감시 강화.`);
  }

  return {
    holdingId: holding.id || '',
    code: snap.item.code,
    symbol: snap.item.symbol,
    name: snap.item.name,
    market: mkt,
    exchange: snap.item.exchange,
    sector: snap.item.sector,
    strategyName: holding.strategyName || '사용자 매매법',
    avgPrice,
    quantity: qty,
    currentPrice: snap.price,
    changePct: snap.changePct,
    evalAmount,
    pnlAmount,
    pnlPct,
    regime: snap.regime,
    regimeTone: snap.regimeTone,
    indicators: snap.indicators,
    candlePatterns: snap.candlePatterns,
    supplyDemand: supply,
    macroAnalysis: macro,
    originalPlan: { stopLoss: origStop, targetPrice: origTarget },
    upgradedPlan: {
      nextAction,
      actionTone,
      positionAdvice,
      stopLoss: upgradedStop,
      trailingStop,
      target1: upgradedTarget1,
      finalTarget: upgradedFinalTarget,
      atrStopRef: snap.indicators.atrStopRef,
      upgradeReasons,
    },
    memo: holding.memo || '',
  };
}

/** 신규 엔드포인트: 정규장 종료 후 매수 종목 수급·시황 정밀 리뷰 & 매매전략 자동 업그레이드 */
async function handleEodReview(request) {
  let body;
  try { body = await request.json(); } catch { return jsonResponse({ error: 'invalid_json', message: '요청 본문이 JSON이 아닙니다.' }, 400); }

  const holdings = Array.isArray(body?.holdings) ? body.holdings.slice(0, 20) : [];
  if (!holdings.length) {
    return jsonResponse({ error: 'no_holdings', message: '먼저 매수 종목을 1개 이상 등록해 주세요.' }, 400);
  }

  const macroEventId = String(body?.macroEvent || '').trim();
  const macroOutcomeId = String(body?.macroOutcome || 'inline').trim();

  const marketOverview = await fetchGlobalMarketOverview();
  const reviews = [];
  const failed = [];

  for (const h of holdings) {
    const q = String(h.symbol || h.code || h.name || '').trim();
    if (!q) continue;
    try {
      const resolved = await resolveStockAndFetchBars(q);
      const [snap, supply, macro] = await Promise.all([
        buildStockSnapshot(resolved.item, resolved.bars, resolved.meta),
        resolved.item.market === 'KR' ? fetchKoreaSupplyDemand(resolved.item.code) : Promise.resolve(null),
        macroEventId && MACRO_EVENTS[macroEventId]
          ? analyzeMacroSensitivity(resolved.item, resolved.bars, macroEventId, macroOutcomeId)
          : Promise.resolve(null),
      ]);
      reviews.push(buildHoldingUpgradedStrategy(h, snap, supply, macro, marketOverview));
    } catch (e) {
      failed.push({ query: q, reason: String(e?.message || e).slice(0, 100) });
    }
  }

  return jsonResponse({
    ok: true,
    service: 'toss-strategy-scanner',
    version: VERSION,
    reviewedAt: new Date().toISOString(),
    marketOverview,
    macroSelection: macroEventId && MACRO_EVENTS[macroEventId]
      ? { event: MACRO_EVENTS[macroEventId], outcome: MACRO_OUTCOMES[macroOutcomeId] || MACRO_OUTCOMES.inline }
      : null,
    count: reviews.length,
    reviews,
    failed,
    note: NOTE,
  });
}

async function resolveBacktestTargets(query, market) {
  if (query) {
    const resolved = await resolveStockAndFetchBars(query);
    if (!resolved || !resolved.item) throw new Error(`‘${query}’ 종목을 찾지 못했습니다.`);
    return [resolved.item];
  }
  const dynamicExtras = await fetchDynamicTopStocks();
  const seen = new Set();
  const combined = [...UNIVERSE, ...dynamicExtras].filter((u) => {
    if (!u || seen.has(u.symbol)) return false;
    seen.add(u.symbol);
    return matchesMarket(u, market);
  });
  const priorityCodes = ['005930', '000660', '012450', '005380', '196170', '277810', 'NVDA', 'TSLA', 'PLTR', 'AAPL'];
  const prioritized = combined.filter((u) => priorityCodes.includes(u.code));
  return (prioritized.length >= 4 ? prioritized : combined).slice(0, 8);
}

async function handleBacktest(request) {
  let body;
  try { body = await request.json(); } catch { return jsonResponse({ error: 'invalid_json', message: '요청 본문이 JSON이 아닙니다.' }, 400); }
  const st = normalizeStrategy(body?.strategy || body || {});
  const query = String(body?.query || '').trim();
  // [v22.19] mode:'oos' — 5년 일봉 70/30 분할 OOS(표본외) 검증. 저장 전 게이트가 쓰는 oosBacktest 를 만든다.
  const mode = String(body?.mode || '').trim().toLowerCase();

  let targets = [];
  try {
    targets = await resolveBacktestTargets(query, st.market);
  } catch (e) {
    if (mode === 'oos') {
      return jsonResponse({ ok: false, mode: 'oos', error: 'stock_not_found', timedOut: false, message: String(e?.message || `‘${query}’ 종목을 찾지 못했습니다.`) }, 404);
    }
    return jsonResponse({ error: 'stock_not_found', message: String(e?.message || `‘${query}’ 종목을 찾지 못했습니다.`) }, 404);
  }

  if (mode === 'oos') {
    const oosReport = await runOosBacktest({ targets, strategy: st, fetchYahooChart, parseChart });
    return jsonResponse({ service: 'toss-strategy-scanner', version: VERSION, ...oosReport });
  }

  const report = await runStrategyBacktest({
    targets,
    strategy: st,
    fetchYahooChart,
    parseChart,
  });
  return jsonResponse({ service: 'toss-strategy-scanner', version: VERSION, ...report });
}

async function handleFvgSmcScan(request) {
  let body = {};
  try { body = await request.json(); } catch {}
  const market = normalizeMarket(body?.market || 'ALL');
  const query = String(body?.query || '').trim();

  let targets = [];
  if (query) {
    try {
      const resolved = await resolveStockAndFetchBars(query);
      if (!resolved || !resolved.item) throw new Error('not_found');
      targets = [resolved.item];
    } catch (e) {
      return jsonResponse({ error: 'stock_not_found', message: String(e?.message || `‘${query}’ 종목을 찾지 못했습니다.`) }, 404);
    }
  } else {
    const dynamicExtras = await fetchDynamicTopStocks();
    const seen = new Set();
    const combined = [...UNIVERSE, ...dynamicExtras].filter((u) => {
      if (!u || !u.symbol || seen.has(u.symbol)) return false;
      seen.add(u.symbol);
      return matchesMarket(u, market);
    });
    targets = combined.slice(0, 48);
  }

  const report = await scanFvgSmcUniverse({ targets, fetchYahooChart, parseChart });
  return jsonResponse({ service: 'toss-strategy-scanner', version: VERSION, market, ...report });
}

async function handleFvgSmcBacktest(request) {
  let body = {};
  try { body = await request.json(); } catch {}
  const market = normalizeMarket(body?.market || 'ALL');
  const query = String(body?.query || '').trim();

  let targets = [];
  try {
    if (query) {
      targets = await resolveBacktestTargets(query, market);
    } else {
      const dynamicExtras = await fetchDynamicTopStocks();
      const seen = new Set();
      const combined = [...UNIVERSE, ...dynamicExtras].filter((u) => {
        if (!u || seen.has(u.symbol)) return false;
        seen.add(u.symbol);
        return matchesMarket(u, market);
      });
      const priorityCodes = ['005930', '000660', '012450', '329180', '064350', '298040', 'NVDA', 'AAPL', 'MSFT', 'PLTR', 'AVGO', 'TSM'];
      const prioritized = combined.filter((u) => priorityCodes.includes(u.code));
      targets = (prioritized.length >= 6 ? prioritized : combined).slice(0, 12);
    }
  } catch (e) {
    return jsonResponse({ error: 'stock_not_found', message: String(e?.message || '종목 조회 실패') }, 404);
  }

  const res = await runFvgComparisonBacktest({ targets, fetchYahooChart, parseChart });
  return jsonResponse({ service: 'toss-strategy-scanner', version: VERSION, ...res }, res.ok ? 200 : 502);
}

async function handleBacktestOptimize(request) {
  let body;
  try { body = await request.json(); } catch { return jsonResponse({ error: 'invalid_json', message: '요청 본문이 JSON이 아닙니다.' }, 400); }
  const st = normalizeStrategy(body?.strategy || body || {});
  const query = String(body?.query || '').trim();
  const targetWinRate = Number(body?.targetWinRate) || 52;

  let targets = [];
  try {
    targets = await resolveBacktestTargets(query, st.market);
  } catch (e) {
    return jsonResponse({ error: 'stock_not_found', message: String(e?.message || `‘${query}’ 종목을 찾지 못했습니다.`) }, 404);
  }

  const result = await runWinRateOptimizer({
    targets,
    strategy: st,
    targetWinRate,
    fetchYahooChart,
    parseChart,
  });
  return jsonResponse({ service: 'toss-strategy-scanner', version: VERSION, ...result }, result.ok ? 200 : 502);
}

async function handleScan(request, env) {
  let body;
  try { body = await request.json(); } catch { return jsonResponse({ error: 'invalid_json', message: '요청 본문이 JSON이 아닙니다.' }, 400); }
  const st = normalizeStrategy(body?.strategy || body || {});

  // v8.0 동적 확장 유니버스 (기존 40종목 + 국내 주도주/거래대금 상위 + 미국 AI 주도주, 최대 64종목)
  const dynamicExtras = await fetchDynamicTopStocks();
  const seenSyms = new Set();
  const expandedUniverse = [...UNIVERSE, ...dynamicExtras].filter((u) => {
    if (!u || !u.symbol || seenSyms.has(u.symbol)) return false;
    seenSyms.add(u.symbol);
    return true;
  });

  const targets = expandedUniverse.filter((u) => matchesMarket(u, st.market)).slice(0, 64);
  const results = [];
  const failed = [];

  const BATCH = 8;
  for (let i = 0; i < targets.length; i += BATCH) {
    const batch = targets.slice(i, i + BATCH);
    const settled = await Promise.allSettled(batch.map(async (item) => {
      const tossRes = await fetchBarsViaToss(item, env);
      if (tossRes && tossRes.bars && tossRes.bars.length) {
        return await analyzeStock(item, tossRes.bars, tossRes.meta || {}, st);
      }
      const result = await fetchYahooChart(item.symbol, '3mo');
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
  const top = results.slice(0, targets.length);

  return jsonResponse({
    service: 'toss-strategy-scanner',
    results: top,
    stocks: top,
    scannedAt: new Date().toISOString(),
    source: DATA_SOURCE,
    count: top.length,
    requestedCount: targets.length,
    dynamicPoolSize: expandedUniverse.length,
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
        endpoints: ['GET /', 'GET /api/market-overview', 'POST /api/scan', 'POST /api/analyze-stock', 'POST /api/eod-review', 'POST /api/backtest', 'POST /api/backtest/optimize', 'POST /api/fvg-smc/scan', 'POST /api/fvg-smc/backtest'],
      });
    }

    if (url.pathname === '/api/fvg-smc/scan') {
      if (method !== 'POST') return jsonResponse({ error: 'method_not_allowed' }, 405);
      try {
        return await handleFvgSmcScan(request);
      } catch (e) {
        return jsonResponse({ error: 'internal_error', message: String(e?.message || e).slice(0, 300) }, 500);
      }
    }

    if (url.pathname === '/api/fvg-smc/backtest') {
      if (method !== 'POST') return jsonResponse({ error: 'method_not_allowed' }, 405);
      try {
        return await handleFvgSmcBacktest(request);
      } catch (e) {
        return jsonResponse({ error: 'internal_error', message: String(e?.message || e).slice(0, 300) }, 500);
      }
    }

    if (url.pathname === '/api/backtest') {
      if (method !== 'POST') return jsonResponse({ error: 'method_not_allowed' }, 405);
      try {
        return await handleBacktest(request);
      } catch (e) {
        return jsonResponse({ error: 'internal_error', message: String(e?.message || e).slice(0, 300) }, 500);
      }
    }

    if (url.pathname === '/api/backtest/optimize') {
      if (method !== 'POST') return jsonResponse({ error: 'method_not_allowed' }, 405);
      try {
        return await handleBacktestOptimize(request);
      } catch (e) {
        return jsonResponse({ error: 'internal_error', message: String(e?.message || e).slice(0, 300) }, 500);
      }
    }

    if (url.pathname === '/api/market-overview') {
      if (method !== 'GET') return jsonResponse({ error: 'method_not_allowed' }, 405);
      try {
        const overview = await fetchGlobalMarketOverview();
        return jsonResponse({ ok: true, ...overview });
      } catch (e) {
        return jsonResponse({ error: 'internal_error', message: String(e?.message || e).slice(0, 300) }, 500);
      }
    }

    if (url.pathname === '/api/scan') {
      if (method !== 'POST') return jsonResponse({ error: 'method_not_allowed' }, 405);
      try {
        return await handleScan(request, env);
      } catch (e) {
        return jsonResponse({ error: 'internal_error', message: String(e?.message || e).slice(0, 300) }, 500);
      }
    }

    if (url.pathname === '/api/analyze-stock') {
      if (method !== 'POST') return jsonResponse({ error: 'method_not_allowed' }, 405);
      try {
        return await handleAnalyzeStock(request, env);
      } catch (e) {
        return jsonResponse({ error: 'internal_error', message: String(e?.message || e).slice(0, 300) }, 500);
      }
    }

    if (url.pathname === '/api/eod-review') {
      if (method !== 'POST') return jsonResponse({ error: 'method_not_allowed' }, 405);
      try {
        return await handleEodReview(request);
      } catch (e) {
        return jsonResponse({ error: 'internal_error', message: String(e?.message || e).slice(0, 300) }, 500);
      }
    }

    return jsonResponse({ error: 'not_found' }, 404);
  },
};
