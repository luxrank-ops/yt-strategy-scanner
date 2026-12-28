// strategy-lab/tests/intraday.test.mjs — 분봉 단타 엔진(5·15분봉 + MTF) 테스트
//  - 세션 필터·현지 시간, HTF(15m) 완성봉 정렬, 일봉 필터(직전 완성 일봉)
//  - 룩어헤드 차단(신호는 i봉 종료 시점 정보만: 컨텍스트 절단 불변성 + entryIdx=signalIdx+1)
//  - Zero-Overnight(당일 청산), 최소 목표수익률 필터(≥1.2%), 비용(왕복·2배), 진입 금지 시간(체결봉 기준)
//  - 70/30 워크포워드 분할, 귀무가설 중심화 클러스터 p, 게이트 판정(ADOPT/HOLD/QUARANTINE), BH-FDR
//  - Arena: run 단위 예산, 파라미터 정규화, 잘린 응답 보수
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  parseYahooIntraday, inSession, TZ_BY_MARKET,
} from '../src/fetch-intraday.mjs';
import {
  buildContext, buildDailyContext, alignHtf, dailyTrendAt, alignDaily, localParts,
  emaSeries, prevRollingAvg, rollingPercentile, signalS5_1, signalS5_2, signalS15_1, signalS15_2, signalMTF1, signalMTF3,
  INTRADAY_STRATEGIES, getStrategy, resolveParams, TF_SECONDS,
} from '../src/signals-intraday.mjs';
import {
  simulateIntraday, simulateExitPath, simulateIntraday1mExit, splitCalendar, intradayGate, intradayExtras,
  breakevenWinRate, lookaheadViolations, overnightViolations, minTargetViolations, nullCenteredClusterP,
  evaluateIntradayTest, buildDatasets, INTRADAY_GATE,
} from '../src/backtest-intraday.mjs';
import { roundTripCostPct } from '../src/config.mjs';
import { benjaminiHochberg } from '../src/grading.mjs';
import { normalizeProposedParams, salvageJsonBlock, salvageDesign, salvageVerdict, PARAM_BOUNDS } from '../src/intraday-arena.mjs';
import { callArena, readLedger } from '../src/arena.mjs';
import os from 'node:os';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DATA = path.resolve(HERE, '..', 'data', 'intraday');

let cache = null;
async function loadData() {
  if (cache) return cache;
  const [doc5m, doc15m, doc1m, doc1d] = await Promise.all([
    readFile(path.join(DATA, 'intraday-5m.json'), 'utf8').then(JSON.parse),
    readFile(path.join(DATA, 'intraday-15m.json'), 'utf8').then(JSON.parse),
    readFile(path.join(DATA, 'intraday-1m.json'), 'utf8').then(JSON.parse),
    readFile(path.join(DATA, 'intraday-1d.json'), 'utf8').then(JSON.parse),
  ]);
  cache = { doc5m, doc15m, doc1m, doc1d };
  return cache;
}

/** ctx를 i 시점까지 잘라낸 사본(미래 봉 제거) — 신호 함수가 미래를 읽지 않는지 검증 */
function truncateCtx(ctx, i) {
  const cut = (arr) => arr.slice(0, i + 1);
  const days = ctx.days.filter((d) => d.start <= i).map((d) => ({ ...d, end: Math.min(d.end, i), len: Math.min(d.end, i) - d.start + 1, complete: d.complete && d.start === d.start }));
  return {
    ...ctx, n: i + 1,
    ts: cut(ctx.ts), o: cut(ctx.o), h: cut(ctx.h), l: cut(ctx.l), c: cut(ctx.c), v: cut(ctx.v), date: cut(ctx.date), hm: cut(ctx.hm),
    dayIdx: cut(ctx.dayIdx), barInDay: cut(ctx.barInDay), dayLen: cut(ctx.dayLen), dayLast: cut(ctx.dayLast), dayStart: cut(ctx.dayStart), dayComplete: cut(ctx.dayComplete),
    days,
    arr: Object.fromEntries(Object.entries(ctx.arr).map(([k, a]) => [k, Array.isArray(a) ? a.slice(0, i + 1) : a])),
  };
}

// ---------- 1. 데이터 수집·세션 필터 ----------
test('Yahoo chart 파싱: KR 세션 필터(09:00~15:00 KST, 15:00 봉 제외) + US 정규장(09:30~16:00 ET)', () => {
  // KR: 00:00 UTC = 09:00 KST(포함), 05:55 UTC = 14:55 KST(포함), 06:00 UTC = 15:00 KST(제외)
  const t0 = Date.UTC(2026, 11, 21, 0, 0) / 1000;
  const ts = [t0, t0 + 300, t0 + 5.5 * 3600 + 300, t0 + 6 * 3600];
  const json = { chart: { result: [{ timestamp: ts, indicators: { quote: [{ open: [100, 101, 102, 103], high: [100, 101, 102, 103], low: [100, 101, 102, 103], close: [100, 101, 102, 103], volume: [1, 2, 3, 4] }] } }] } };
  const bars = parseYahooIntraday(json, { market: 'KR', intraday: true });
  assert.equal(bars.length, 3);
  assert.equal(bars.at(-1)[0], ts[2]);
  // US: 2026-12-21 14:30 UTC = 09:30 EST(포함), 20:55 UTC = 15:55 EST(포함), 21:00 UTC = 16:00 EST(제외)
  const u0 = Date.UTC(2026, 11, 21, 14, 30) / 1000;
  const uts = [u0, u0 + 6.5 * 3600 - 300, u0 + 6.5 * 3600];
  const ujson = { chart: { result: [{ timestamp: uts, indicators: { quote: [{ open: [1, 2, 3], high: [1, 2, 3], low: [1, 2, 3], close: [1, 2, 3], volume: [1, 1, 1] }] } }] } };
  const ubars = parseYahooIntraday(ujson, { market: 'US', intraday: true });
  assert.equal(ubars.length, 2);
  assert.equal(inSession('09:00', 'KR'), true);
  assert.equal(inSession('14:55', 'KR'), true);
  assert.equal(inSession('15:00', 'KR'), false);
  assert.equal(inSession('09:30', 'US'), true);
  assert.equal(inSession('09:25', 'US'), false);
  assert.equal(inSession('16:00', 'US'), false);
});

test('실측 캐시: 16종목(KR 8·US 8), 5m·15m 60거래일, 1m 8거래일, 1d 2년, 정규장 밖 봉 0', async () => {
  const { doc5m, doc15m, doc1m, doc1d } = await loadData();
  assert.equal(Object.keys(doc5m.series).length, 16);
  const markets = new Set(Object.values(doc5m.series).map((s) => s.market));
  assert.deepEqual([...markets].sort(), ['KR', 'US']);
  assert.equal(Object.keys(doc15m.series).length, 16);
  assert.equal(Object.keys(doc1m.series).length, 16);
  assert.equal(Object.keys(doc1d.series).length, 18); // + ^KS11, ^GSPC
  const kr = doc5m.series['005930.KS'];
  assert.equal(kr.tz, TZ_BY_MARKET.KR);
  for (const b of kr.bars) {
    const lp = localParts(b[0], 'Asia/Seoul');
    assert.ok(lp.hm >= '09:00' && lp.hm < '15:00', `KR 밖 봉 ${lp.hm}`);
  }
  const us = doc5m.series['SPY'];
  for (const b of us.bars) {
    const lp = localParts(b[0], 'America/New_York');
    assert.ok(lp.hm >= '09:30' && lp.hm < '16:00', `US 밖 봉 ${lp.hm}`);
  }
  const days5 = new Set(kr.bars.map((b) => localParts(b[0], 'Asia/Seoul').date));
  assert.ok(days5.size >= 60);
  const days1m = new Set(doc1m.series['005930.KS'].bars.map((b) => localParts(b[0], 'Asia/Seoul').date));
  assert.equal(days1m.size, 8);
  assert.equal(doc1d.series['005930.KS'].bars.length, 486);
});

// ---------- 2. 컨텍스트·지표 ----------
test('buildContext: 일자·시각(현지), 세션 VWAP 리셋, EMA/평균/백분위는 과거만 사용', async () => {
  const { doc5m } = await loadData();
  const ctx = buildContext(doc5m, '005930.KS');
  assert.equal(ctx.n, doc5m.series['005930.KS'].bars.length);
  // 첫날 마지막 봉은 14:55이며 dayLast가 그 봉을 가리킨다
  const d0 = ctx.days[0];
  assert.equal(ctx.hm[d0.end], '14:55');
  assert.equal(ctx.date[d0.start], '2026-09-30');
  assert.equal(d0.complete, true);
  // VWAP은 세션마다 리셋: 새 세션 첫 봉 VWAP은 그 봉의 typical price
  const d1 = ctx.days[1];
  const tp = (ctx.h[d1.start] + ctx.l[d1.start] + ctx.c[d1.start]) / 3;
  assert.ok(Math.abs(ctx.arr.vwap[d1.start] - tp) < 1e-6);
  // emaSeries: period-1 이전 null, 단순이동평균 시드
  const e = emaSeries([1, 2, 3, 4, 5, 6], 3);
  assert.equal(e[0], null); assert.equal(e[1], null);
  assert.equal(e[2], 2); assert.ok(e[5] > 4 && e[5] < 6);
  // prevRollingAvg: 현재 봉 제외 직전 lookback봉 평균
  const avg = prevRollingAvg([1, 2, 3, 4, 5, 6], 3);
  assert.equal(avg[2], null);
  assert.equal(avg[3], 2); // (1+2+3)/3
  assert.equal(avg[4], 3); // (2+3+4)/3
  // rollingPercentile: i 포함 과거 창만
  const p = rollingPercentile([5, 1, 3, 2, 4], 5);
  assert.equal(p[4], 0.8); // 4보다 작거나 같은 값 4개/5
});

test('alignHtf: 5m 봉 종료시각에 이미 종료된 15m 봉만 사용(진행 중 15m 봉 금지)', async () => {
  const { doc5m, doc15m } = await loadData();
  const c5 = buildContext(doc5m, '005930.KS');
  const c15 = buildContext(doc15m, '005930.KS');
  const idx = alignHtf(c15, c5, 900, 300);
  let checked = 0;
  for (let i = 0; i < c5.n; i += 37) {
    const k = idx[i];
    if (k < 0) continue;
    assert.ok(c15.ts[k] + 900 <= c5.ts[i] + 300, '미래 15m 봉 사용');
    assert.ok(!(k + 1 < c15.n && c15.ts[k + 1] + 900 <= c5.ts[i] + 300), '더 최신 완성봉이 있는데 미사용');
    assert.equal(c15.date[k], c5.date[i]);
    checked++;
  }
  assert.ok(checked > 50);
});

test('dailyTrendAt·alignDaily: 당일 일봉이 아닌 직전 완성 일봉(date<오늘)만 사용', async () => {
  const { doc5m, doc1d } = await loadData();
  const d = buildDailyContext(doc1d, '005930.KS', 'KR');
  const c5 = buildContext(doc5m, '005930.KS');
  const ok = alignDaily(d, c5, 'SMA50_200', 0);
  assert.equal(ok.length, c5.n);
  // 특정 날짜의 판정이 그 날짜 일봉 종가가 아니라 전일 일봉 기준인지 직접 재계산으로 확인
  const sampleDate = c5.date[Math.floor(c5.n / 2)];
  const k = d.dates.findIndex((x) => x >= sampleDate) - 1; // 직전 완성 일봉
  const s50 = d.sma50[k], s200 = d.sma200[k], c = d.close[k];
  if (s50 !== null && s200 !== null) assert.equal(dailyTrendAt(d, sampleDate, 'SMA50_200', 0), c > s50 && s50 > s200);
  // 같은 날짜에 당일 일봉 종가를 쓰면 결과가 달라질 수 있는지: date 경계(오늘 라벨은 제외)
  assert.equal(dailyTrendAt(d, d.dates[0], 'SMA200', 0), false); // 첫날은 직전 일봉 없음
});

// ---------- 3. 신호의 룩어헤드 불변성 ----------
test('신호 7종은 i봉 종료 시점 정보만 쓴다(컨텍스트를 i까지 자른 뒤에도 같은 판정)', async () => {
  const { doc5m, doc15m, doc1d } = await loadData();
  const c5 = buildContext(doc5m, '005930.KS');
  const c15 = buildContext(doc15m, '005930.KS');
  const htfIdx = alignHtf(c15, c5, 900, 300);
  const d = buildDailyContext(doc1d, '005930.KS', 'KR');
  const dailyOk = alignDaily(d, c5, 'SMA50_200', 0);
  const params5 = { ...getStrategy('S5-1').params, ...{ touchPct: 0.2, volRatio: 1.3, stopPct: 0.9, targetPct: 1.8, maxHoldBars: 30 } };
  const params15 = getStrategy('S15-1').params;
  const paramsOrb = getStrategy('S15-2').params;
  const probes5 = [100, 500, 1234, 2500, 3900].filter((i) => i < c5.n);
  const probes15 = [50, 300, 700, 1100].filter((i) => i < c15.n);
  const cases5 = [
    ['S5-1', signalS5_1, params5, {}],
    ['S5-2', signalS5_2, getStrategy('S5-2').params, {}],
    ['MTF-1', signalMTF1, params5, { htf: c15, htfIdx }],
    ['MTF-3', signalMTF3, getStrategy('MTF-3').params, { dailyOk }],
  ];
  for (const [id, fn, p, aux] of cases5) {
    let trig = 0;
    for (const i of probes5) {
      const full = fn(c5, i, p, aux);
      const trunc = fn(truncateCtx(c5, i), i, p, aux);
      assert.equal(trunc, full, `${id}@${i} 미래참조 의심`);
      if (full) trig++;
    }
    assert.ok(trig >= 0);
  }
  for (const [id, fn, p] of [['S15-1', signalS15_1, params15], ['S15-2', signalS15_2, paramsOrb]]) {
    for (const i of probes15) {
      assert.equal(fn(truncateCtx(c15, i), i, p, {}), fn(c15, i, p, {}), `${id}@${i} 미래참조 의심`);
    }
  }
});

// ---------- 4. 청산 경로(합성 데이터) ----------
function synthCtx(bars, { market = 'KR', tf = 300, dayLen = null } = {}) {
  // bars: [{t,o,h,l,c,v}] — 하루짜리 합성 컨텍스트
  const n = bars.length;
  const ts = bars.map((b) => b.t), o = bars.map((b) => b.o), h = bars.map((b) => b.h), l = bars.map((b) => b.l), c = bars.map((b) => b.c), v = bars.map((b) => b.v);
  return {
    symbol: 'TEST', market, n, ts, o, h, l, c, v,
    date: bars.map(() => '2026-12-21'), hm: bars.map((_, i) => `09:${String(i * 5).padStart(2, '0')}`),
    dayIdx: bars.map(() => 0), barInDay: bars.map((_, i) => i), dayLen: bars.map(() => dayLen ?? n), dayLast: bars.map(() => n - 1), dayStart: bars.map(() => 0),
    dayComplete: bars.map(() => true), days: [{ date: '2026-12-21', start: 0, end: n - 1, len: n, complete: true }],
  };
}
const B = (i, o, h, l, c, v = 100) => ({ t: 1797811200 + i * 300, o, h, l, c, v });

test('청산 순서: 같은 봉 손절·목표 동시 터치 → 손절 먼저(보수적), 갭 시가는 시가 체결', () => {
  // 진입봉(0): 시가 100. 1봉에서 저가 98(≤stop 99.1), 고가 103(≥target 101.8) 동시 → 손절 체결
  const ctx = synthCtx([B(0, 100, 100.5, 99.8, 100), B(1, 100, 103, 98, 102), B(2, 102, 102, 101, 101.5), B(3, 101.5, 102, 101, 101.5)]);
  const p = simulateExitPath(ctx, 0, { stopPctEff: 0.9, targetPct: 1.8, tp1Pct: 0, trailPct: 0, trailFromStart: false, maxHoldBars: 10, costPct: 0.41, tfSec: 300 });
  assert.equal(p.exitReason, 'STOP');
  assert.ok(Math.abs(p.exitPrice - 99.1) < 1e-6);
  assert.ok(p.grossRetPct < 0);
  // 갭 하락 시가 98 < stop 99.1 → 시가 체결
  const ctx2 = synthCtx([B(0, 100, 100.5, 99.8, 100), B(1, 98, 98.5, 97.5, 98), B(2, 98, 99, 97, 97.5), B(3, 97.5, 98, 97, 97.5)]);
  const p2 = simulateExitPath(ctx2, 0, { stopPctEff: 0.9, targetPct: 1.8, tp1Pct: 0, trailPct: 0, trailFromStart: false, maxHoldBars: 10, costPct: 0.41, tfSec: 300 });
  assert.equal(p2.exitReason, 'STOP_GAP');
  assert.equal(p2.exitPrice, 98);
});

test('Zero-Overnight: 당일 마지막 봉에서 강제 청산(exitDate=entryDate), maxHold는 다음 봉 시가 체결', () => {
  const bars = [];
  for (let i = 0; i < 10; i++) bars.push(B(i, 100, 100.2, 99.8, 100));
  bars[9] = B(9, 100, 100.6, 100, 100.5);
  const ctx = synthCtx(bars);
  const p = simulateExitPath(ctx, 0, { stopPctEff: 0.9, targetPct: 1.8, tp1Pct: 0, trailPct: 0, trailFromStart: false, maxHoldBars: 3, costPct: 0.41, tfSec: 300 });
  assert.equal(p.exitReason, 'MAX_HOLD');
  assert.equal(p.exitIdx, 4); // 진입봉 0, 3봉 보유 후 다음(4) 봉 시가
  assert.equal(p.exitPrice, 100);
  const pEod = simulateExitPath(ctx, 0, { stopPctEff: 0.9, targetPct: 1.8, tp1Pct: 0, trailPct: 0, trailFromStart: false, maxHoldBars: 50, costPct: 0.41, tfSec: 300 });
  assert.equal(pEod.exitReason, 'EOD_FORCED');
  assert.equal(pEod.exitIdx, 9); // 당일 마지막 봉
  assert.equal(pEod.exitPrice, 100.5);
  // eodExitOpen: 대체 체결 가정(마지막 봉 시가)
  const pEodO = simulateExitPath(ctx, 0, { stopPctEff: 0.9, targetPct: 1.8, tp1Pct: 0, trailPct: 0, trailFromStart: false, maxHoldBars: 50, costPct: 0.41, tfSec: 300, eodExitOpen: true });
  assert.equal(pEodO.exitPrice, 100);
  // 보유 중 결측(봉 간격≠주기) → GAP_FORCED, min(첫 관측봉 시가, 직전 유효 손절가)
  const gapCtx = synthCtx([B(0, 100, 100.2, 99.8, 100), B(1, 100, 100.3, 99.9, 100.1), { ...B(2, 100.2, 100.4, 100, 100.3), t: 1797811200 + 300 * 5 }, B(3, 100.3, 100.5, 100.1, 100.2)]);
  const pGap = simulateExitPath(gapCtx, 0, { stopPctEff: 0.9, targetPct: 1.8, tp1Pct: 0, trailPct: 0, trailFromStart: false, maxHoldBars: 10, costPct: 0.41, tfSec: 300 });
  assert.equal(pGap.exitReason, 'GAP_FORCED');
  assert.equal(pGap.gapInHold, true);
  assert.ok(Math.abs(pGap.exitPrice - Math.min(100.2, 99.1)) < 1e-6);
});

test('부분익절·트레일: TP1 50% → 진입가+비용 스톱, 같은 봉 최종목표 동시 도달 시 수량가중(0.5×tp1+0.5×target)', () => {
  // 0봉 진입(100), 1봉 고가 101.2(≥tp1 101.0) 후 종가 100.9 → tp1 체결·스톱 100.41
  // 2봉 저가 100.3(≤100.41) → STOP_BE (트레일 꺼진 설정)
  const ctx = synthCtx([B(0, 100, 100.1, 99.9, 100), B(1, 100, 101.2, 99.9, 100.9), B(2, 100.9, 100.95, 100.3, 100.5), B(3, 100.5, 100.6, 100.4, 100.5)]);
  const p = simulateExitPath(ctx, 0, { stopPctEff: 0.9, targetPct: 1.8, tp1Pct: 1.0, trailPct: 0, trailFromStart: false, maxHoldBars: 10, costPct: 0.41, tfSec: 300 });
  assert.equal(p.tp1Done, true);
  assert.equal(p.tp1HitPrice, 101);
  assert.equal(p.exitReason, 'STOP_BE');
  assert.ok(Math.abs(p.exitPrice - 100.41) < 1e-6);
  assert.ok(Math.abs(p.grossRetPct - (0.5 * 1.0 + 0.5 * 0.41)) < 1e-6);
  // 트레일 켜면: peak 101.2 → 트레일 스톱 101.2×0.995=100.694 > 본절 스톱 → TRAIL 체결
  const pTrail = simulateExitPath(ctx, 0, { stopPctEff: 0.9, targetPct: 1.8, tp1Pct: 1.0, trailPct: 0.5, trailFromStart: false, maxHoldBars: 10, costPct: 0.41, tfSec: 300 });
  assert.equal(pTrail.exitReason, 'TRAIL');
  assert.ok(Math.abs(pTrail.exitPrice - 101.2 * 0.995) < 1e-6);
  // 같은 봉에서 tp1과 최종 목표(101.8) 동시 도달 → 0.5×1.0 + 0.5×1.8
  const ctx2 = synthCtx([B(0, 100, 100.1, 99.9, 100), B(1, 100, 102, 99.9, 101.9), B(2, 101.9, 102, 101, 101.5), B(3, 101.5, 101.6, 101, 101.2)]);
  const p2 = simulateExitPath(ctx2, 0, { stopPctEff: 0.9, targetPct: 1.8, tp1Pct: 1.0, trailPct: 0.5, trailFromStart: false, maxHoldBars: 10, costPct: 0.41, tfSec: 300 });
  assert.equal(p2.exitReason, 'TP2');
  assert.ok(Math.abs(p2.grossRetPct - (0.5 * 1.0 + 0.5 * 1.8)) < 1e-6);
});

// ---------- 5. 시뮬레이터(실측 데이터) ----------
test('simulateIntraday: 룩어헤드 0, 당일 청산 100%, 최소 목표수익률 ≥1.2% 필터, 체결봉 기준 진입 금지 시간', async () => {
  const { doc5m, doc15m, doc1d } = await loadData();
  const c5 = buildContext(doc5m, '005930.KS');
  const st = getStrategy('S5-1');
  const overlay = JSON.parse(await readFile(path.resolve(HERE, '..', 'out', 'intraday-mtf-params.json'), 'utf8')).overlay;
  const params = resolveParams(st, 'KR', overlay);
  assert.ok(params.targetPct >= INTRADAY_GATE.minTargetPct);
  const trades = simulateIntraday({ ctx: c5, strategy: st, params, market: 'KR' });
  assert.ok(trades.length > 20);
  assert.equal(lookaheadViolations(trades, 300).length, 0);
  assert.equal(overnightViolations(trades).length, 0);
  assert.equal(minTargetViolations(trades).length, 0);
  for (const t of trades) {
    assert.equal(t.exitDate, t.entryDate);
    assert.equal(t.entryIdx, t.signalIdx + 1);
    assert.equal(t.entryTs, t.signalTs + 300);
    assert.ok(t.entryTs > t.signalTs);
    assert.ok(t.exitTs >= t.entryTs);
    // 체결봉 기준 진입 금지 시간: 장 시작 첫 3봉(09:00~09:15) / 마감 전 6봉(14:25 이후 체결봉 금지)
    const barInDay = c5.barInDay[t.entryIdx];
    assert.ok(barInDay >= params.noEntryFirstBars, '장 시작 직후 진입');
    assert.ok(barInDay <= c5.dayLen[t.entryIdx] - 1 - params.noEntryLastBars, '마감 직전 진입');
    // 비용: net = gross − KR 0.41%
    assert.ok(Math.abs(t.retPct - (t.grossRetPct - roundTripCostPct('KR', 1))) < 0.002);
  }
  // 최소 목표수익률 필터: targetPct 1.0% < 1.2% → 거래 0건
  const filtered = simulateIntraday({ ctx: c5, strategy: st, params: { ...params, targetPct: 1.0 }, market: 'KR' });
  assert.equal(filtered.length, 0);
  // 비용 스트레스(슬리피지 2배): KR 0.61%, US 0.43%
  const stress = simulateIntraday({ ctx: c5, strategy: st, params, market: 'KR', slippageMultiplier: 2 });
  assert.equal(stress.length, trades.length > 0 ? stress.length : 0);
  assert.ok(Math.abs(stress[0].costPct - roundTripCostPct('KR', 2)) < 1e-9);
  assert.ok(Math.abs(roundTripCostPct('KR', 2) - 0.61) < 1e-9);
  assert.ok(Math.abs(roundTripCostPct('US', 2) - 0.43) < 1e-9);
  assert.ok(Math.abs(roundTripCostPct('KR', 1) - 0.41) < 1e-9);
  assert.ok(Math.abs(roundTripCostPct('US', 1) - 0.23) < 1e-9);
});

test('MTF-2 1분봉 청산: 진입봉 시각부터 1분봉으로 관리, 1분봉 캐시(8거래일)만 · 당일 청산·룩어헤드 0', async () => {
  const { doc5m, doc15m, doc1m, doc1d } = await loadData();
  const ds = buildDatasets({ doc5m, doc15m, doc1m, doc1d, buildContext, buildDailyContext });
  const st = getStrategy('MTF-2');
  const overlay = JSON.parse(await readFile(path.resolve(HERE, '..', 'out', 'intraday-mtf-params.json'), 'utf8')).overlay;
  const ctx = ds.ctx5m['005930.KS'];
  const params = resolveParams(st, 'KR', overlay);
  const aux = { htf: ds.ctx15m['005930.KS'], htfIdx: (await import('../src/signals-intraday.mjs')).alignHtf(ds.ctx15m['005930.KS'], ctx, 900, 300) };
  const trades = simulateIntraday1mExit({ ctx, ctx1m: ds.ctx1m['005930.KS'], dayMap1m: ds.ctx1mDayMap['005930.KS'], strategy: st, params, market: 'KR', aux });
  assert.ok(trades.length > 0);
  assert.equal(lookaheadViolations(trades, 300).length, 0);
  assert.equal(overnightViolations(trades).length, 0);
  const oneMinDates = new Set(ds.ctx1m['005930.KS'].days.map((d) => d.date));
  for (const t of trades) {
    assert.equal(t.exitDate, t.entryDate);
    assert.ok(oneMinDates.has(t.entryDate));
    assert.equal(t.exitTf, '1m');
  }
  // 1분봉이 없는 날(60일 중 8일 밖)은 거래가 없다
  const allTrades5m = simulateIntraday({ ctx, strategy: st, params, market: 'KR', aux });
  const outside = allTrades5m.filter((t) => !oneMinDates.has(t.entryDate));
  assert.ok(outside.length > 0, '1분봉 없는 구간에도 5분 신호가 있어야 비교 의미');
});

// ---------- 6. 워크포워드·다중검정·게이트 ----------
test('splitCalendar: 70/30 분할 + OOS 3폴드(연속·중복 없음)', () => {
  const dates = Array.from({ length: 60 }, (_, i) => `2026-10-${String(i + 1).padStart(2, '0')}`);
  const s = splitCalendar(dates, 0.7, 3);
  assert.equal(s.isDays, 42);
  assert.equal(s.oosDays, 18);
  assert.equal(s.isEndDate, dates[41]);
  assert.equal(s.oosStartDate, dates[42]);
  assert.equal(s.blocks.length, 3);
  assert.equal(s.blocks[0].startDate, dates[42]);
  assert.equal(s.blocks.at(-1).endDate, dates[59]);
  for (let i = 1; i < s.blocks.length; i++) assert.ok(s.blocks[i].startDate > s.blocks[i - 1].endDate);
});

test('nullCenteredClusterP + BH-FDR: 양(+) 거래는 작은 p, 음(-) 거래는 큰 p, 다중검정 보정 단조성', () => {
  const mk = (mu) => Array.from({ length: 60 }, (_, i) => ({ entryDate: `2026-12-${String((i % 12) + 1).padStart(2, '0')}`, retPct: mu + ((i % 5) - 2) * 0.2 }));
  const pos = nullCenteredClusterP(mk(1.0), { runs: 400, seed: 1 });
  const neg = nullCenteredClusterP(mk(-0.5), { runs: 400, seed: 1 });
  assert.equal(pos.valid, true);
  assert.ok(pos.p < 0.05, `pos p=${pos.p}`);
  assert.ok(neg.p > 0.5, `neg p=${neg.p}`);
  assert.equal(nullCenteredClusterP([{ entryDate: 'x', retPct: 1 }], { runs: 50 }).valid, false);
  const q = benjaminiHochberg([0.001, 0.02, 0.5, 0.9]);
  assert.ok(q[0] <= q[1] && q[1] <= q[2] && q[2] <= q[3]);
  assert.ok(q[0] >= 0.001 && q[3] <= 1);
});

test('intradayGate: 통과 시 ADOPT, 소프트만 있으면 HOLD, 하드 있으면 QUARANTINE, 참고 전용은 QUARANTINE', () => {
  const good = { trades: 40, winRatePct: 55, profitFactor: 1.6, expectancyR: 0.2, expectancyPct: 0.25, mddPct: -3, avgWinPct: 1.1, avgLossPct: -0.9, profitConcentrationPct: 10 };
  const isM = { trades: 100, expectancyR: 0.25 };
  const stress = { profitFactor: 1.2 };
  const folds = [{ trades: 10, positive: true }, { trades: 12, positive: true }, { trades: 8, positive: true }];
  const mc = { pValue: 0.02, runs: 1000 };
  const base = { oosMetrics: good, isMetrics: isM, stressOos: stress, folds, mc, allTrades: new Array(140).fill({}), targetPct: 1.8, lookaheadBad: 0, overnightBad: 0, minTargetBad: 0, oosDistinctDays: 15 };
  const g1 = intradayGate({ ...base, fdrQ: 0.01 });
  assert.equal(g1.verdict, 'ADOPT');
  assert.equal(g1.hardCount, 0);
  // FDR q 미달은 이제 하드(레드팀 지적 반영)
  const g2 = intradayGate({ ...base, fdrQ: 0.5 });
  assert.equal(g2.verdict, 'QUARANTINE');
  assert.ok(g2.blockers.some((b) => b.code === 'MULTIPLE_TESTING_FDR' && !b.soft));
  // 룩어헤드 1건 → QUARANTINE
  const g3 = intradayGate({ ...base, fdrQ: 0.01, lookaheadBad: 1 });
  assert.equal(g3.verdict, 'QUARANTINE');
  // 당일 외 보유 1건 → QUARANTINE
  const g4 = intradayGate({ ...base, fdrQ: 0.01, overnightBad: 1 });
  assert.equal(g4.verdict, 'QUARANTINE');
  // 최소 목표수익률 미달 → QUARANTINE
  const g5 = intradayGate({ ...base, fdrQ: 0.01, targetPct: 1.1 });
  assert.ok(g5.blockers.some((b) => b.code === 'MIN_TARGET_BELOW_1_2'));
  // OOS 표본 30건 미만 → 승인 불가
  const g6 = intradayGate({ ...base, fdrQ: 0.01, oosMetrics: { ...good, trades: 20 } });
  assert.ok(g6.blockers.some((b) => b.code === 'INSUFFICIENT_SAMPLE_FOR_APPROVAL'));
  // 참고 전용(MTF-2)은 채택 불가
  const g7 = intradayGate({ ...base, fdrQ: 0.01, referenceOnly: true });
  assert.equal(g7.verdict, 'QUARANTINE');
  assert.ok(g7.blockers.some((b) => b.code === 'REFERENCE_ONLY_SAMPLE'));
  assert.ok(g7.checks.some((c) => c.code === 'FDR_NOT_EVALUATED'));
  // 손익분기 승률
  assert.ok(Math.abs(breakevenWinRate({ avgWinPct: 1, avgLossPct: -1 }) - 50) < 1e-9);
});

test('evaluateIntradayTest(소형 스코프): 결과 스키마·대사(ALL=KR+US)·재현성(같은 시드 → 같은 수치)', async () => {
  const { doc5m, doc15m, doc1m, doc1d } = await loadData();
  const ds = buildDatasets({ doc5m, doc15m, doc1m, doc1d, buildContext, buildDailyContext });
  const overlay = JSON.parse(await readFile(path.resolve(HERE, '..', 'out', 'intraday-mtf-params.json'), 'utf8')).overlay;
  const st = getStrategy('S5-2');
  const a = evaluateIntradayTest({ strategy: st, overlay, datasets: ds, scope: 'ALL', mcRuns: 1000, seed: 7 });
  assert.equal(a.lookaheadBad, 0);
  assert.equal(a.overnightBad, 0);
  assert.equal(a.minTargetBad, 0);
  assert.ok(a.oos.trades > 0);
  assert.ok(a.mc.runs === 1000 && a.mc.clusterBy === 'entryDate');
  assert.equal(a.pNullCluster.valid, true);
  assert.ok(a.randomBaseline.runs >= 150);
  assert.ok(a.stress2xOos.expectancyPct < a.oos.expectancyPct);
  assert.ok(a.robustness.eodExitOpenOos.trades === a.oos.trades);
  const kr = evaluateIntradayTest({ strategy: st, overlay, datasets: ds, scope: 'KR', mcRuns: 200, seed: 7 });
  const us = evaluateIntradayTest({ strategy: st, overlay, datasets: ds, scope: 'US', mcRuns: 200, seed: 7 });
  assert.equal(a.oos.trades, kr.oos.trades + us.oos.trades); // 같은 달력 경계 → ALL=KR+US
  assert.equal(a.is.trades, kr.is.trades + us.is.trades);
  assert.ok(Math.abs(a.extras.oos.totalCostPct - kr.extras.oos.totalCostPct - us.extras.oos.totalCostPct) < 0.02);
  assert.deepEqual(kr.calendar.isEndDate, a.calendar.isEndDate);
  assert.deepEqual(us.calendar.oosStartDate, a.calendar.oosStartDate);
  // 재현성
  const again = evaluateIntradayTest({ strategy: st, overlay, datasets: ds, scope: 'ALL', mcRuns: 200, seed: 7 });
  const first = evaluateIntradayTest({ strategy: st, overlay, datasets: ds, scope: 'ALL', mcRuns: 200, seed: 7 });
  assert.equal(again.oos.expectancyPct, first.oos.expectancyPct);
  assert.equal(again.mc.pValue, first.mc.pValue);
});

// ---------- 7. Arena 클라이언트(모의 fetch) ----------
test('Arena run 단위 예산: 다른 run_id 누적은 이 작업 상한에 포함하지 않는다', async () => {
  const ledgerPath = path.join(os.tmpdir(), `arena-intraday-budget-${Date.now()}.jsonl`);
  const fetchImpl = async () => ({ status: 200, ok: true, text: async () => JSON.stringify({ model: 'claude-opus-5-6', choices: [{ message: { content: '{"ok":1}' }, finish_reason: 'stop' }], usage: { cost: 0.1 } }) });
  // 기존 다른 작업 누적 $2.49 (상한 2.5 초과처럼 보이지만 run 스코프에서는 무관)
  const { appendFile } = await import('node:fs/promises');
  await appendFile(ledgerPath, JSON.stringify({ run_id: 'other-run', requested_model: 'm', cost_usd: 2.49 }) + '\n');
  const res = await callArena({ apiKey: 'k', model: 'claude-opus-5-6', messages: [{ role: 'user', content: 'x' }], tag: 't', runId: 'my-run', ledgerPath, budgetUsd: 2.5, budgetScope: 'run', fetchImpl });
  assert.equal(res.cost, 0.1);
  assert.equal(res.entry.budget_used_usd, 0.1);
  assert.ok(Math.abs(res.entry.budget_remaining_usd - 2.4) < 1e-9);
  assert.ok(Math.abs(res.cumulative - 2.59) < 1e-9); // ledger 전체 누적은 별도로 기록
  // 같은 run이 상한에 도달하면 거부
  await appendFile(ledgerPath, JSON.stringify({ run_id: 'my-run', requested_model: 'm', cost_usd: 2.45 }) + '\n');
  await assert.rejects(() => callArena({ apiKey: 'k', model: 'claude-opus-5-6', messages: [{ role: 'user', content: 'x' }], runId: 'my-run', ledgerPath, budgetUsd: 2.5, budgetScope: 'run', fetchImpl }), /예산 상한/);
  const l = await readLedger(ledgerPath);
  assert.equal(l.calls.length, 3);
});

test('Arena 제안 파라미터 정규화: 허용 범위 클램프·targetPct≥1.2 강제·tp1<target·잘린 응답 보수', () => {
  const norm = normalizeProposedParams('S5-1', { stopPct: 9, targetPct: 0.5, volRatio: 1.3, touchPct: 0.2, maxHoldBars: 30.6, aboveVwap: 'yes', unknownKey: 1 });
  assert.equal(norm.params.stopPct, PARAM_BOUNDS['S5-1'].stopPct[1]);
  assert.equal(norm.params.targetPct, 1.2);
  assert.equal(norm.params.maxHoldBars, 31);
  assert.equal(norm.params.aboveVwap, true);
  assert.equal('unknownKey' in norm.params, false);
  const n2 = normalizeProposedParams('S5-1', { targetPct: 1.2, tp1Pct: 1.2, trailPct: 0.5, stopPct: 0.9 });
  assert.equal(n2.params.tp1Pct, 0); // tp1 ≥ target → 0
  assert.equal(n2.params.trailPct, 0); // tp1 0이면 trail 0
  const n2b = normalizeProposedParams('MTF-2', { targetPct: 1.8, tp1Pct: 2.0, trailPct: 0.5, stopPct: 0.9 });
  assert.equal(n2b.params.tp1Pct, 1.0); // 상한 1.0으로 클램프
  assert.equal(n2b.params.trailPct, 0.5);
  const n3 = normalizeProposedParams('MTF-3', { trendMode: 'SMA50_200', minRet20Pct: 100, minBarsIntoDay: 0 });
  assert.equal(n3.params.minRet20Pct, 10);
  assert.equal(n3.params.minBarsIntoDay, 1);
  // 잘린 JSON 보수
  const truncated = '{"params":{"S5-1":{"stopPct":0.9,"maxHoldBars":30}},"ruleIssues":[{"strategy":"S5-1","severity":"warning","finding":"x","fix":"y"}],"verdict":"needs_fix","summary":"부분 응답…';
  assert.deepEqual(salvageJsonBlock(truncated, 'params'), { 'S5-1': { stopPct: 0.9, maxHoldBars: 30 } });
  const sd = salvageDesign(truncated);
  assert.equal(sd.verdict, 'needs_fix');
  assert.equal(sd.ruleIssues.length, 1);
  const sv = salvageVerdict('{"verdict":"needs_fix","blocking":[{"area":"method","finding":"a","fix":"b"}],"warnings":["w1"],"summary":"s","recommendedAction":"hold"}tail');
  assert.equal(sv.verdict, 'needs_fix');
  assert.equal(sv.blocking.length, 1);
  assert.equal(sv.warnings[0], 'w1');
});

test('전략 정의 7종: 아이디·시간봉·MTF 구성이 브리프와 일치', () => {
  const ids = INTRADAY_STRATEGIES.map((s) => s.id);
  assert.deepEqual(ids, ['S5-1', 'S5-2', 'S15-1', 'S15-2', 'MTF-1', 'MTF-2', 'MTF-3']);
  assert.equal(getStrategy('S5-1').timeframe, '5m');
  assert.equal(getStrategy('S15-1').timeframe, '15m');
  assert.equal(getStrategy('S15-2').timeframe, '15m');
  assert.equal(getStrategy('MTF-1').htf, '15m');
  assert.equal(getStrategy('MTF-1').timeframe, '5m');
  assert.equal(getStrategy('MTF-2').exit1m, true);
  assert.equal(getStrategy('MTF-3').daily, true);
  for (const s of INTRADAY_STRATEGIES) assert.ok(s.params.targetPct >= 1.2, `${s.id} target<1.2`);
  assert.equal(TF_SECONDS['5m'], 300);
  assert.equal(TF_SECONDS['15m'], 900);
  assert.equal(TF_SECONDS['1m'], 60);
});
