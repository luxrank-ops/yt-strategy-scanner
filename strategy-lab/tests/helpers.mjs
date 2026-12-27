// strategy-lab/tests/helpers.mjs — 테스트 공용 유틸(합성 일봉·가격 JSON)
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const TEST_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const FIXTURES = path.join(TEST_ROOT, 'fixtures');

/** 결정론적 합성 일봉: [date, o,h,l,c,v] — drift(일 수익률), vol(일 변동), period(기간) */
export function syntheticBars({ days = 320, startPrice = 10000, drift = 0.0008, vol = 0.012, seed = 7, trendBreaks = [] } = {}) {
  let a = seed >>> 0;
  const rand = () => { a = (a + 0x6D2B79F5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
  const bars = [];
  let c = startPrice;
  const d0 = new Date(Date.UTC(2024, 0, 1));
  for (let i = 0; i < days; i++) {
    const date = new Date(d0.getTime() + i * 86400000).toISOString().slice(0, 10);
    let mu = drift;
    for (const tb of trendBreaks) if (i >= tb.from && i < (tb.to ?? days)) mu = tb.drift;
    const r = mu + vol * (rand() * 2 - 1); // 균등 노이즈(결정론)
    const o = c * (1 + vol * 0.2 * (rand() * 2 - 1));
    const next = Math.max(100, c * (1 + r));
    const hi = Math.max(o, next) * (1 + vol * 0.4 * rand());
    const lo = Math.min(o, next) * (1 - vol * 0.4 * rand());
    bars.push([date, +o.toFixed(2), +hi.toFixed(2), +lo.toFixed(2), +next.toFixed(2), Math.round(100000 + 50000 * rand())]);
    c = next;
  }
  return bars;
}

export function makePriceJson(seriesMap, benchmarks = ['^KS11', '^GSPC']) {
  const series = {};
  for (const [sym, bars] of Object.entries(seriesMap)) {
    series[sym] = { symbol: sym, name: sym, market: sym.startsWith('^') ? 'BENCH' : (sym.endsWith('.KS') || sym.endsWith('.KQ') ? 'KR' : 'US'), bars };
  }
  return { meta: { source: 'synthetic-test', fetchedAt: '2026-01-01T00:00:00.000Z', range: 'synthetic', interval: '1d', barFormat: '[date, open, high, low, close, volume]' }, benchmarks, universe: Object.keys(series).filter((s) => !s.startsWith('^')), series };
}

export function strategy(id, overrides = {}) {
  return {
    idx: 0, id, name: overrides.name || `test-${id}`, category: 'test', createdAt: null, updatedAt: null,
    sourceUrl: overrides.sourceUrl || `https://www.youtube.com/watch?v=${id}`, sourceVideoTitle: '',
    market: overrides.market || 'KR', timeframe: overrides.timeframe || '일봉 스윙', isDay: Boolean(overrides.isDay),
    maRule: overrides.maRule || 'PRICE_NEAR_MA20', rsiMin: overrides.rsiMin ?? 40, rsiMax: overrides.rsiMax ?? 65,
    volumeRatio: overrides.volumeRatio ?? 1.0, buyBandPct: overrides.buyBandPct ?? 2.0,
    stopLossPct: overrides.stopLossPct ?? 5.0, sellTargetPct: overrides.sellTargetPct ?? 8.5, takeProfitPct: overrides.takeProfitPct ?? 16.0,
    confidenceScore: overrides.confidenceScore ?? 70, quantFilters: null,
    coreLogic: overrides.coreLogic || '20일선 눌림목 매수 전략', entryConditions: overrides.entryConditions || ['20일선 근처에서 반등 시 매수'], exitConditions: overrides.exitConditions || ['손절 5% 또는 1차 익절 8.5%'], avoidConditions: [], missingInfo: [], conditionEvidence: null, hasParamMeta: false, raw: {},
  };
}
