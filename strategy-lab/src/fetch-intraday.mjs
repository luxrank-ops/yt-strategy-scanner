// strategy-lab/src/fetch-intraday.mjs — 분봉(5m·15m·1m) + 일봉(국면 필터용) 실측 캐시 생성기
// 데이터 출처: Yahoo Finance 공개 chart API (인증 불필요, 2026-12-27 실측 확인)
//  - 5m  : range=60d  (Yahoo 무료 API 최대 60일)
//  - 15m : range=60d
//  - 1m  : range=8d   (Yahoo 무료 API는 1분봉을 8일까지만 허용 → 실측 겹침 구간 ≈ 7~8거래일, MTF-2 청산 전용)
//  - 1d  : range=2y   (일봉 국면 스위치·MTF-3 상승 추세 필터용, SMA200 계산에 필요)
//  - 3m  : Yahoo 무료 API 미지원 확인 완료(interval=3m → HTTP 400 "Invalid input - interval=3m is not supported")
//          → MTF-1은 브리프대로 "15분봉 + 5분봉"으로 구현하고 3분봉 대체를 쓴 사실을 리포트에 정직 표기.
//
// 장 시간 필터(현지 시간, Intl timeZone 기준 — DST 자동 반영):
//  - KR: 09:00 ≤ bar 시작시각 < 15:00 KST  (Yahoo KR 분봉은 15:00 KST까지 제공; 15:00~15:30 종가 동시호가는 미제공)
//  - US: 09:30 ≤ bar 시작시각 < 16:00 ET   (정규장만; 반일장은 당일 마지막 봉이 강제 청산 기준)
// 저장 형식: bars = [[ts_unix_sec, open, high, low, close, volume], ...]  (ts는 UTC epoch, 시간순)
//
// 실행: node src/fetch-intraday.mjs [--out-dir data/intraday] [--sleep 350]
import { writeFile, mkdir } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');

export const TZ_BY_MARKET = Object.freeze({ KR: 'Asia/Seoul', US: 'America/New_York' });
/** 정규장 세션(현지 HH:MM, bar 시작시각 기준 [start, end)) */
export const SESSION_BY_MARKET = Object.freeze({
  KR: { start: '09:00', end: '15:00', label: '09:00~15:00 KST (Yahoo 제공 범위)' },
  US: { start: '09:30', end: '16:00', label: '09:30~16:00 ET 정규장' },
});

/** 거래대금·유동성 상위 대표 종목 (KR 8 + US 8) + 지수 벤치마크(일봉) */
export const INTRADAY_UNIVERSE = [
  { symbol: '005930.KS', name: '삼성전자', market: 'KR' },
  { symbol: '000660.KS', name: 'SK하이닉스', market: 'KR' },
  { symbol: '035420.KS', name: 'NAVER', market: 'KR' },
  { symbol: '005380.KS', name: '현대차', market: 'KR' },
  { symbol: '068270.KS', name: '셀트리온', market: 'KR' },
  { symbol: '012450.KS', name: '한화에어로스페이스', market: 'KR' },
  { symbol: '247540.KQ', name: '에코프로비엠', market: 'KR' },
  { symbol: '196170.KQ', name: '알테오젠', market: 'KR' },
  { symbol: 'SPY', name: 'SPDR S&P 500 ETF', market: 'US' },
  { symbol: 'QQQ', name: 'Invesco QQQ Trust', market: 'US' },
  { symbol: 'NVDA', name: 'NVIDIA', market: 'US' },
  { symbol: 'AAPL', name: 'Apple', market: 'US' },
  { symbol: 'TSLA', name: 'Tesla', market: 'US' },
  { symbol: 'AMD', name: 'AMD', market: 'US' },
  { symbol: 'MSFT', name: 'Microsoft', market: 'US' },
  { symbol: 'AMZN', name: 'Amazon', market: 'US' },
];

export const INTRADAY_BENCHMARKS = [
  { symbol: '^KS11', name: 'KOSPI 지수', market: 'KR' },
  { symbol: '^GSPC', name: 'S&P 500 지수', market: 'US' },
];

/** 수집 스펙: 키 → Yahoo range/interval */
export const INTERVAL_SPECS = Object.freeze([
  { key: '5m', interval: '5m', range: '60d', intraday: true },
  { key: '15m', interval: '15m', range: '60d', intraday: true },
  { key: '1m', interval: '1m', range: '8d', intraday: true },
  { key: '1d', interval: '1d', range: '2y', intraday: false },
]);

const YAHOO = 'https://query1.finance.yahoo.com/v8/finance/chart/';
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36';

const fmtCache = new Map();
function localParts(unixSec, timeZone) {
  let f = fmtCache.get(timeZone);
  if (!f) {
    f = new Intl.DateTimeFormat('en-GB', { timeZone, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' });
    fmtCache.set(timeZone, f);
  }
  const parts = Object.fromEntries(f.formatToParts(new Date(unixSec * 1000)).map((p) => [p.type, p.value]));
  return { date: `${parts.year}-${parts.month}-${parts.day}`, hm: `${parts.hour}:${parts.minute}` };
}

/** 현지 HH:MM(bar 시작)을 세션 필터에 통과하는지 */
export function inSession(hm, market) {
  const s = SESSION_BY_MARKET[String(market).toUpperCase()] || SESSION_BY_MARKET.US;
  return hm >= s.start && hm < s.end;
}

/**
 * Yahoo chart JSON → bars [[ts,o,h,l,c,v]].
 * @param {object} json  Yahoo chart 응답
 * @param {object} opts {market, intraday:boolean}
 */
export function parseYahooIntraday(json, { market = 'US', intraday = true } = {}) {
  const r = json?.chart?.result?.[0];
  if (!r || !Array.isArray(r.timestamp)) throw new Error('yahoo chart: empty result');
  const q = r.indicators?.quote?.[0] || {};
  const tz = TZ_BY_MARKET[String(market).toUpperCase()] || TZ_BY_MARKET.US;
  const out = [];
  for (let i = 0; i < r.timestamp.length; i++) {
    const ts = r.timestamp[i];
    const o = q.open?.[i], h = q.high?.[i], l = q.low?.[i], c = q.close?.[i], v = q.volume?.[i];
    if (![o, h, l, c].every((x) => Number.isFinite(x) && x > 0)) continue;
    const lp = localParts(ts, tz);
    if (intraday && !inSession(lp.hm, market)) continue;
    out.push([ts, round(o), round(h), round(l), round(c), Math.round(v || 0)]);
  }
  // 중복 타임스탬프 제거(마지막 값 우선) + 시간 오름차순
  const byTs = new Map();
  for (const b of out) byTs.set(b[0], b);
  return [...byTs.values()].sort((a, b) => a[0] - b[0]);
}

function round(x) {
  const a = Math.abs(x);
  if (a >= 1000) return +x.toFixed(2);
  if (a >= 10) return +x.toFixed(3);
  return +x.toFixed(4);
}

/** 현지 거래일 라벨 배열(일봉: ts → 현지 날짜) */
export function dailyDateLabel(unixSec, market) {
  return localParts(unixSec, TZ_BY_MARKET[String(market).toUpperCase()] || TZ_BY_MARKET.US).date;
}

export async function fetchYahooChart(symbol, { range, interval, fetchImpl = fetch, timeoutMs = 30000 } = {}) {
  const url = `${YAHOO}${encodeURIComponent(symbol)}?range=${encodeURIComponent(range)}&interval=${encodeURIComponent(interval)}&includePrePost=false&events=div%2Csplit`;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetchImpl(url, { headers: { 'User-Agent': UA, Accept: 'application/json' }, signal: ctrl.signal });
    if (!res.ok) throw new Error(`yahoo ${symbol} ${interval}: HTTP ${res.status}`);
    return await res.json();
  } finally { clearTimeout(timer); }
}

/** 종목 1개 × 인터벌 1개 수집(429/5xx는 지수 백오프 재시도) */
export async function fetchSymbolInterval(symbol, market, spec, { fetchImpl = fetch, retries = 3, waitMs = 1500 } = {}) {
  let lastErr = null;
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      const json = await fetchYahooChart(symbol, { range: spec.range, interval: spec.interval, fetchImpl });
      return parseYahooIntraday(json, { market, intraday: spec.intraday });
    } catch (e) {
      lastErr = e;
      if (attempt < retries) await new Promise((r) => setTimeout(r, waitMs * (attempt + 1)));
    }
  }
  throw lastErr;
}

/**
 * 전체 캐시 생성 → { '5m': {...}, '15m': {...}, '1m': {...}, '1d': {...} }
 * @returns {{files:Object, summary:Object}}
 */
export async function buildIntradayCaches({ sleepMs = 350, fetchImpl = fetch, log = () => {} } = {}) {
  const files = {};
  const summary = { requested: [], received: {}, failed: {} };
  for (const spec of INTERVAL_SPECS) {
    const series = {};
    const failed = [];
    const items = spec.intraday ? INTRADAY_UNIVERSE : [...INTRADAY_UNIVERSE, ...INTRADAY_BENCHMARKS];
    for (const item of items) {
      try {
        const bars = await fetchSymbolInterval(item.symbol, item.market, spec, { fetchImpl });
        if (bars.length < 10) throw new Error(`too few bars (${bars.length})`);
        series[item.symbol] = {
          symbol: item.symbol, name: item.name, market: item.market,
          tz: spec.intraday ? TZ_BY_MARKET[item.market] : 'exchange-local-date',
          bars,
        };
        if (!summary.received[spec.key]) summary.received[spec.key] = [];
        summary.received[spec.key].push(item.symbol);
      } catch (e) {
        failed.push({ symbol: item.symbol, error: String(e.message || e).slice(0, 200) });
        summary.failed[`${spec.key}:${item.symbol}`] = String(e.message || e).slice(0, 200);
      }
      log(`${spec.key} ${item.symbol}: ${series[item.symbol]?.bars.length ?? 'FAIL'}`);
      await new Promise((r) => setTimeout(r, sleepMs));
    }
    files[spec.key] = {
      meta: {
        source: 'Yahoo Finance chart API (query1.finance.yahoo.com/v8/finance/chart)',
        fetchedAt: new Date().toISOString(),
        range: spec.range, interval: spec.interval, intraday: spec.intraday,
        timezone: TZ_BY_MARKET, session: SESSION_BY_MARKET,
        barFormat: '[ts_unix_sec, open, high, low, close, volume]',
        note: spec.intraday
          ? '분봉 캐시 — 정규장 필터 적용. ts는 UTC epoch, 현지 시간은 timezone으로 변환. 투자 조언 아님.'
          : '일봉 캐시 — 국면 스위치·MTF-3 상승 추세 필터용. [ts_unix_sec, o, h, l, c, v], 일자 라벨은 market의 timezone 기준.',
        failed,
      },
      universe: items.map((u) => u.symbol).filter((s) => series[s]),
      series,
    };
  }
  summary.requested = INTRADAY_UNIVERSE.map((u) => u.symbol);
  return { files, summary };
}

async function main() {
  const args = process.argv.slice(2);
  const getArg = (name, def) => { const i = args.indexOf(name); return i >= 0 && args[i + 1] ? args[i + 1] : def; };
  const outDir = path.resolve(ROOT, getArg('--out-dir', 'data/intraday'));
  const sleepMs = Number(getArg('--sleep', '350'));
  const { files, summary } = await buildIntradayCaches({ sleepMs, log: (s) => process.stdout.write(s + '\n') });
  await mkdir(outDir, { recursive: true });
  for (const [key, doc] of Object.entries(files)) {
    await writeFile(path.join(outDir, `intraday-${key}.json`), JSON.stringify(doc));
  }
  const brief = Object.fromEntries(Object.entries(files).map(([k, doc]) => [k, {
    symbols: Object.keys(doc.series).length,
    bars: Object.values(doc.series).reduce((a, s) => a + s.bars.length, 0),
    firstDate: Object.values(doc.series).map((s) => localParts(s.bars[0][0], TZ_BY_MARKET[s.market] || 'UTC').date).sort()[0],
    lastDate: Object.values(doc.series).map((s) => localParts(s.bars.at(-1)[0], TZ_BY_MARKET[s.market] || 'UTC').date).sort().at(-1),
  }]));
  await writeFile(path.join(outDir, 'fetch-summary.json'), JSON.stringify({ fetchedAt: new Date().toISOString(), brief, summary }, null, 1));
  console.log(JSON.stringify({ outDir, brief, failed: summary.failed }, null, 1));
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((e) => { console.error(e); process.exit(1); });
}
