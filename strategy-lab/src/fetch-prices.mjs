// strategy-lab/src/fetch-prices.mjs — 공개 일봉(OHLCV) 캐시 생성기
// 데이터 출처: Yahoo Finance chart API (공개 시세, 인증 불필요)
// - 실행: node src/fetch-prices.mjs [--out data/prices/prices-3y.json] [--range 3y]
// - 스냅샷은 커밋되어 오프라인·재현 가능 테스트/진화 실행에 쓰인다(네트워크 0회).
// - 바 형식: [date(YYYY-MM-DD), open, high, low, close, volume]  (거래소 현지 거래일)
import { writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');

export const PRICE_UNIVERSE = [
  { symbol: '005930.KS', name: '삼성전자', market: 'KR' },
  { symbol: '000660.KS', name: 'SK하이닉스', market: 'KR' },
  { symbol: '035420.KS', name: 'NAVER', market: 'KR' },
  { symbol: '005380.KS', name: '현대차', market: 'KR' },
  { symbol: '068270.KS', name: '셀트리온', market: 'KR' },
  { symbol: '012450.KS', name: '한화에어로스페이스', market: 'KR' },
  { symbol: '247540.KQ', name: '에코프로비엠', market: 'KR' },
  { symbol: '196170.KQ', name: '알테오젠', market: 'KR' },
  { symbol: '058470.KQ', name: '리노공업', market: 'KR' },
  { symbol: 'AAPL', name: 'Apple', market: 'US' },
  { symbol: 'NVDA', name: 'NVIDIA', market: 'US' },
];

export const BENCHMARKS = [
  { symbol: '^KS11', name: 'KOSPI 지수', market: 'KR' },
  { symbol: '^GSPC', name: 'S&P 500 지수', market: 'US' },
];

/** 확장 유니버스(2026-12-27 진화 루프): 유동성 큰 KOSPI/KOSDAQ 대형주 + 미국 대형주 37종목.
 *  기존 11종목 기준점(PRICE_UNIVERSE)은 그대로 보존하고, 비교표 재현을 위해 별도 캐시로 받는다. */
export const EXPANDED_EXTRA_UNIVERSE = [
  { symbol: '373220.KS', name: 'LG에너지솔루션', market: 'KR' },
  { symbol: '207940.KS', name: '삼성바이오로직스', market: 'KR' },
  { symbol: '105560.KS', name: 'KB금융', market: 'KR' },
  { symbol: '055550.KS', name: '신한지주', market: 'KR' },
  { symbol: '035720.KS', name: '카카오', market: 'KR' },
  { symbol: '051910.KS', name: 'LG화학', market: 'KR' },
  { symbol: '000270.KS', name: '기아', market: 'KR' },
  { symbol: '015760.KS', name: '한국전력', market: 'KR' },
  { symbol: '033780.KS', name: 'KT&G', market: 'KR' },
  { symbol: '034020.KS', name: '두산에너빌리티', market: 'KR' },
  { symbol: '267260.KS', name: 'HD현대일렉트릭', market: 'KR' },
  { symbol: '000810.KS', name: '삼성화재', market: 'KR' },
  { symbol: '010140.KS', name: '삼성중공업', market: 'KR' },
  { symbol: '066570.KS', name: 'LG전자', market: 'KR' },
  { symbol: '012330.KS', name: '현대모비스', market: 'KR' },
  { symbol: '403870.KQ', name: 'HPSP', market: 'KR' },
  { symbol: '086520.KQ', name: '에코프로', market: 'KR' },
  { symbol: '095340.KQ', name: 'ISC', market: 'KR' },
  { symbol: 'MSFT', name: 'Microsoft', market: 'US' },
  { symbol: 'GOOGL', name: 'Alphabet', market: 'US' },
  { symbol: 'AMZN', name: 'Amazon', market: 'US' },
  { symbol: 'META', name: 'Meta', market: 'US' },
  { symbol: 'TSLA', name: 'Tesla', market: 'US' },
  { symbol: 'AVGO', name: 'Broadcom', market: 'US' },
  { symbol: 'AMD', name: 'AMD', market: 'US' },
  { symbol: 'JPM', name: 'JPMorgan', market: 'US' },
];
export const EXPANDED_UNIVERSE = [...PRICE_UNIVERSE, ...EXPANDED_EXTRA_UNIVERSE];
export const EXPANDED_BENCHMARKS = [...BENCHMARKS, { symbol: '^KQ11', name: 'KOSDAQ 지수', market: 'KR' }];

const YAHOO = 'https://query1.finance.yahoo.com/v8/finance/chart/';
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36';

function dayString(unixSec, tzOffsetSec) {
  // 거래소 현지 날짜(개장 시각 + tz 오프셋)
  const d = new Date((unixSec + (Number(tzOffsetSec) || 0)) * 1000);
  return d.toISOString().slice(0, 10);
}

export function parseYahooChart(json) {
  const r = json?.chart?.result?.[0];
  if (!r || !Array.isArray(r.timestamp)) throw new Error('yahoo chart: empty result');
  const tz = r.meta?.gmtoffset || 0;
  const q = r.indicators?.quote?.[0] || {};
  const bars = [];
  for (let i = 0; i < r.timestamp.length; i++) {
    const o = q.open?.[i], h = q.high?.[i], l = q.low?.[i], c = q.close?.[i], v = q.volume?.[i];
    if (![o, h, l, c].every((x) => Number.isFinite(x) && x > 0)) continue;
    bars.push([dayString(r.timestamp[i], tz), +o.toFixed(4), +h.toFixed(4), +l.toFixed(4), +c.toFixed(4), Math.round(v || 0)]);
  }
  // 중복 거래일 제거(마지막 값 우선) + 날짜 오름차순
  const byDate = new Map();
  for (const b of bars) byDate.set(b[0], b);
  return [...byDate.values()].sort((a, b) => a[0].localeCompare(b[0]));
}

export async function fetchYahooDaily(symbol, range = '3y', interval = '1d') {
  const url = `${YAHOO}${encodeURIComponent(symbol)}?range=${encodeURIComponent(range)}&interval=${encodeURIComponent(interval)}&events=div%2Csplit`;
  const res = await fetch(url, { headers: { 'User-Agent': UA, Accept: 'application/json' } });
  if (!res.ok) throw new Error(`yahoo ${symbol}: HTTP ${res.status}`);
  return parseYahooChart(await res.json());
}

export async function buildPriceCache({ range = '3y', interval = '1d', sleepMs = 350, universe = 'base' } = {}) {
  const expanded = universe === 'expanded';
  const stockList = expanded ? EXPANDED_UNIVERSE : PRICE_UNIVERSE;
  const benchList = expanded ? EXPANDED_BENCHMARKS : BENCHMARKS;
  const series = {};
  const all = [...stockList, ...benchList];
  for (const item of all) {
    const bars = await fetchYahooDaily(item.symbol, range, interval);
    series[item.symbol] = { ...item, bars };
    await new Promise((r) => setTimeout(r, sleepMs));
  }
  return {
    meta: {
      source: 'Yahoo Finance chart API (query1.finance.yahoo.com/v8/finance/chart)',
      fetchedAt: new Date().toISOString(),
      range, interval, universe,
      barFormat: '[date, open, high, low, close, volume]',
      note: '공개 일봉 시세 스냅샷 — 테스트/백테스트 재현용. 투자 조언 아님.',
    },
    benchmarks: benchList.map((b) => b.symbol),
    universe: stockList.map((u) => u.symbol),
    series,
  };
}

async function main() {
  const args = process.argv.slice(2);
  const getArg = (name, def) => {
    const i = args.indexOf(name);
    return i >= 0 && args[i + 1] ? args[i + 1] : def;
  };
  const range = getArg('--range', '3y');
  const universe = getArg('--universe', 'base');
  const out = path.resolve(ROOT, getArg('--out', `data/prices/prices-${range}.json`));
  const cache = await buildPriceCache({ range, universe });
  await writeFile(out, JSON.stringify(cache));
  const summary = Object.fromEntries(Object.entries(cache.series).map(([k, v]) => [k, `${v.bars.length} bars ${v.bars[0]?.[0]}~${v.bars.at(-1)?.[0]}`]));
  console.log(JSON.stringify({ out, summary }, null, 2));
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((e) => { console.error(e); process.exit(1); });
}
