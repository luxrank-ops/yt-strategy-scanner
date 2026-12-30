// tests/paper-candle-engine.test.mjs — v22.15 페이퍼 캔들 엔진(가상 원장 전용 · 실주문 0줄) 회귀 테스트
//  1) KST 시간 유틸 · 확정 1분봉 선택(진행 중 마지막 봉 제외) · 5분봉 합성/MTF 경계
//  2) 진입 패턴 P1/P2/P3 수식 · 우선순위(P1>P3>P2) · 분모 0/NaN fail-closed
//  3) 공통 필터 F1~F11 경계값 · 누락 시 fail-closed
//  4) 청산 SB1(최우선)·EX4·EX1·EX2·EX3 · 우선순위 · 신호봉 자체 청산 금지
//  5) 가상 체결 손익(수수료 0.015%×2 · 세금 0.18% · 슬리피지 0.10%/측) 정확성
//  6) processSymbolTick 전체 흐름: BUY → EX1 SELL → 쿨다운 → 2회/일 한도 → 일 손실 -3,000원 중단 → 다음 날 리셋
//  7) runPaperCandleTick(KV·deps 주입): paper_candle:* 격리 · 장외/주말 스킵 · 상태 엔드포인트 게이트 진행도
//  8) HTTP 라우트 인증(핸들러 PIN JWT · 내부 크론 토큰 · 428/401/405) & 실주문 경로 0줄 정적 검증
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import worker from '../workers/yt-strategy-extractor/src/index.js';
import * as E from '../workers/yt-strategy-extractor/src/candle-engine.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const SRC = join(ROOT, 'workers/yt-strategy-extractor/src');
const C = E.PAPER_CANDLE_CONFIG;

// 2026-12-29 (화) KST 기준 시각 헬퍼
const DAY0 = Date.UTC(2026, 11, 29, 0, 0, 0) - 9 * 3600 * 1000;
const at = (min) => DAY0 + min * 60000; // KST 자정 기준 분 → epoch ms
const mk = (min, o, h, l, c, v) => ({ t: at(min), o, h, l, c, v });

function kv(initial = {}) {
  const data = new Map(Object.entries(initial).map(([k, v]) => [k, JSON.stringify(v)]));
  const writes = [];
  return {
    data,
    writes,
    async get(k) { return data.has(k) ? data.get(k) : null; },
    async put(k, v) { writes.push(k); data.set(k, v); },
    readJson(k) { return data.has(k) ? JSON.parse(data.get(k)) : null; },
  };
}

const PIN = '1234';
const TEST_AUTH_SECRET = 'unit-test-app-auth-secret-0123456789abcdef';
let cachedToken = null;
async function adminToken() {
  if (cachedToken) return cachedToken;
  const tmp = kv({});
  const res = await worker.fetch(new Request('https://worker.test/api/auth/setup', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ pin: PIN }),
  }), { LEARNING_KV: tmp, APP_AUTH_SECRET: TEST_AUTH_SECRET });
  const data = await res.json();
  if (res.status !== 200 || !data.token) throw new Error('failed to mint admin token');
  cachedToken = data.token;
  return cachedToken;
}

const TEST_QUOTE = {
  code: '123456', name: '가상테스트', price: 10180, changePct: 3.2, prevClose: 9865,
  tradingValueKrw: 20_000_000_000, tradeStopType: 'TRADING', tradableStatus: 'tradable', marketStatus: 'OPEN', exchange: 'KQ',
};

/**
 * P1(VWAP·20선 재돌파) 시나리오 — 09:00~11:02 KST 123개 1분봉.
 *  - 09:00~10:39(100봉) 10,100→10,000 완만 하락, vol 100 (5분봉 20개 완성)
 *  - 10:40~10:54(15봉) 10,000→10,250 상승, vol 500
 *  - 10:55~10:59(5봉) 10,180 부근 횡보 → 5분봉 C5=10,180 (완성)
 *  - 11:00·11:01 10,080·10,060 눌림(전봉 종가 10,060 ≤ VWAP 10,085) → 5분봉 11:00 버킷은 미완성(2봉)
 *  - 11:02 신호봉: O 10,060 → C 10,180 양봉, vol 600(직전 5봉 평균 100 의 6배), 저가 10,055
 */
function p1Scenario() {
  const bars = [];
  for (let k = 0; k < 100; k++) {
    const c = Math.round(10100 - (100 * k) / 99);
    bars.push(mk(540 + k, c, c + 10, c - 10, c, 100));
  }
  let prev = 10000;
  for (let k = 0; k < 15; k++) {
    const c = Math.round(10000 + (250 * (k + 1)) / 15);
    bars.push(mk(540 + 100 + k, prev, c + 10, prev - 10, c, 500));
    prev = c;
  }
  for (let k = 115; k <= 119; k++) {
    const c = [10150, 10170, 10190, 10160, 10180][k - 115];
    bars.push(mk(540 + k, prev, Math.max(prev, c) + 10, Math.min(prev, c) - 10, c, 100));
    prev = c;
  }
  for (let k = 120; k <= 121; k++) {
    const c = k === 120 ? 10080 : 10060;
    bars.push(mk(540 + k, prev, prev + 5, c - 5, c, 100));
    prev = c;
  }
  const sig = mk(540 + 122, 10060, 10200, 10055, 10180, 600);
  bars.push(sig);
  return { bars, sig };
}

const signalsNow = at(663) + 10_000; // 11:03:10 KST — 11:02 신호봉 확정 직후

// ────────────────────────────────────────────────────────────────────────────
// 1) 시간 유틸 · 확정봉 · 5분봉 합성
// ────────────────────────────────────────────────────────────────────────────
test('KST 시간 유틸: 날짜키·분·HH:MM·요일·압축 일시 파싱', () => {
  assert.equal(E.kstDateKey(at(540)), '2026-12-29');
  assert.equal(E.kstMinuteOfDay(at(540)), 540);
  assert.equal(E.kstHhmm(at(540)), '09:00');
  assert.equal(E.kstDateTime(at(662)), '2026-12-29 11:02');
  assert.equal(E.kstDayOfWeek(at(540)), 2); // 화요일
  assert.equal(E.parseKstCompactDateTime('20261229090000'), at(540));
  assert.equal(E.parseKstCompactDateTime('202612290900'), at(540));
  assert.ok(Number.isNaN(E.parseKstCompactDateTime('bad')));
  assert.ok(Number.isNaN(E.parseKstCompactDateTime('20261301090000')));
  assert.equal(E.kstDateKeyToMs('2026-12-29'), at(0));
});

test('selectConfirmedBars: 진행 중 마지막 봉 제외(경계 포함) · 전일 봉 제외 · 정렬', () => {
  const bars = [mk(540, 100, 101, 99, 100, 10), mk(541, 100, 101, 99, 100, 10), mk(542, 100, 101, 99, 100, 10)];
  // 11:00:00 정각: 10:59 봉(t=659)까지 확정. 11:00 봉(t=660)은 진행 중
  const withNext = [...bars, mk(660, 102, 103, 101, 102, 30)];
  const conf1 = E.selectConfirmedBars(withNext, at(660));
  assert.equal(conf1.length, 3);
  assert.equal(conf1[conf1.length - 1].t, at(542));

  // 신호봉 11:02 자신: now=11:02:59.999 → 미확정 / now=11:03:00.000 → 확정
  const { bars: sc, sig } = p1Scenario();
  const before = E.selectConfirmedBars(sc, sig.t + 60_000 - 1);
  assert.equal(before.length, sc.length - 1, '11:02 봉은 11:02:59.999 시점에 진행 중이어야 한다');
  assert.equal(before[before.length - 1].t, at(661));
  const after = E.selectConfirmedBars(sc, sig.t + 60_000);
  assert.equal(after.length, sc.length);
  assert.equal(after[after.length - 1].t, sig.t);

  // 전일 봉 제외 + 정렬/중복 제거
  const mixed = [
    mk(660, 102, 103, 101, 102, 30),                          // 11:00 오늘
    { t: at(-60), o: 1, h: 2, l: 1, c: 2, v: 5 },             // 전일 23:00
    mk(540, 100, 101, 99, 100, 10),
    mk(540, 100, 101, 99, 100, 10),                           // 중복
  ];
  const conf = E.selectConfirmedBars(mixed, at(661));
  assert.deepEqual(conf.map((b) => b.t), [at(540), at(660)]);
});

test('resample5m: 09:00 앵커 경계 · 완성 5봉만 complete · 미완성 마지막 버킷', () => {
  const bars = [];
  for (let k = 0; k < 23; k++) bars.push(mk(540 + k, 100 + k, 100 + k, 99, 100 + k, 1)); // 09:00~09:22 (4 버킷 + 3봉)
  const b = E.resample5m(bars);
  assert.equal(b.length, 5);
  assert.deepEqual(b.map((x) => E.kstHhmm(x.t)), ['09:00', '09:05', '09:10', '09:15', '09:20']);
  assert.deepEqual(b.map((x) => x.count), [5, 5, 5, 5, 3]);
  assert.deepEqual(b.map((x) => x.complete), [true, true, true, true, false]);
  assert.equal(b[0].o, 100);
  assert.equal(b[0].c, 104);
  assert.equal(b[0].h, 104);
  assert.equal(b[0].l, 99);
  assert.equal(b[0].v, 5);
  // 09:05 봉이 1번째(09:00) 버킷에 섞이지 않는다
  assert.equal(b[1].o, 105);
});

test('computeMtf: 완성 5분봉만 사용(형성 중 버킷 제외) · 20버킷 미만은 null/fail-closed', () => {
  const { bars } = p1Scenario();
  const beforeSignal = bars.slice(0, -1); // 11:02 신호봉 제외, 11:00·11:01 미완성 2봉 포함
  const mtf = E.computeMtf(beforeSignal);
  assert.equal(mtf.completeBuckets, 24);
  assert.equal(mtf.c5, 10180, 'C5 는 마지막 완성 5분봉(10:55~10:59) 종가 — 형성 중 11:00 버킷(10,060)이 아니다');
  assert.ok(Math.abs(mtf.sma20_5 - 10064.3) < 0.01, `sma20_5=${mtf.sma20_5}`);
  assert.ok(Math.abs(mtf.vwap5 - 10090.6481) < 0.01, `vwap5=${mtf.vwap5}`);
  assert.equal(mtf.ok, true);

  // 20버킷 미만 → c5/sma20_5 null, ok false
  const short = [];
  for (let k = 0; k < 99; k++) short.push(mk(540 + k, 100, 101, 99, 100, 10)); // 19 완성 + 4봉
  const m2 = E.computeMtf(short);
  assert.equal(m2.completeBuckets, 19);
  assert.equal(m2.c5, null);
  assert.equal(m2.sma20_5, null);
  assert.equal(m2.ok, false);

  // 횡보(모두 같은 종가) → c5 == sma20_5 → strict > 불만족
  const flat = [];
  for (let k = 0; k < 121; k++) flat.push(mk(540 + k, 100, 101, 99, 100, 10));
  const m3 = E.computeMtf(flat);
  assert.equal(m3.ok, false);
});

// ────────────────────────────────────────────────────────────────────────────
// 2) 진입 패턴 P1 / P2 / P3
// ────────────────────────────────────────────────────────────────────────────
test('P1: VWAP·1분 20선 재돌파 — 6조건 AND (거래량·전봉 VWAP·5분 C5)', () => {
  const { bars } = p1Scenario();
  const s = E.buildSeries(bars);
  const i = bars.length - 1;
  const mtf = E.computeMtf(bars);
  const pat = E.evaluateEntryPatterns(bars, s, mtf, i);
  assert.equal(pat.pattern, 'P1');
  assert.equal(pat.checks.P1, true);

  // 거래량 조건 제거(600→150 < 2.0×100) → P1 불성립
  const lowVol = bars.map((b, k) => (k === i ? { ...b, v: 150 } : b));
  const patLow = E.evaluateEntryPatterns(lowVol, E.buildSeries(lowVol), E.computeMtf(lowVol), i);
  assert.notEqual(patLow.pattern, 'P1');
  // 전봉이 VWAP 위(재돌파 아님) → P1 불성립: 11:01 봉 종가를 VWAP 위로
  const noReclaim = bars.map((b, k) => (k === i - 1 ? { ...b, o: 10150, c: 10170, h: 10175, l: 10145 } : b));
  const s2 = E.buildSeries(noReclaim);
  const patNo = E.evaluateEntryPatterns(noReclaim, s2, E.computeMtf(noReclaim), i);
  assert.equal(patNo.checks.P1, false);
  // 5분봉 C5 ≤ SMA20_5 → P1 불성립
  const patMtf = E.evaluateEntryPatterns(bars, s, { ...mtf, c5: mtf.sma20_5 }, i);
  assert.equal(patMtf.checks.P1, false);
});

test('P2: 눌림 후 긴 밑꼬리 양봉 · 도지(body=0) 제외', () => {
  const bars = [];
  for (let k = 0; k < 25; k++) bars.push(mk(540 + k, 10000, 10100, 9980, 10000, 100)); // 고가 10,100 (P3 차단)
  const sig = mk(540 + 25, 10000, 10060, 9850, 10040, 200); // body 40 · lower_wick 150 ≥ 1.5×40
  bars.push(sig);
  const s = E.buildSeries(bars);
  const pat = E.evaluateEntryPatterns(bars, s, null, bars.length - 1);
  assert.equal(pat.pattern, 'P2');
  assert.equal(pat.checks.P2, true);

  // 도지(시가=종가) → body 0 → P2 제외
  bars[bars.length - 1] = mk(540 + 25, 10000, 10060, 9850, 10000, 200);
  const pat2 = E.evaluateEntryPatterns(bars, E.buildSeries(bars), null, bars.length - 1);
  assert.equal(pat2.checks.P2, false);
});

test('P3: 20봉 박스 고점 돌파 유지 — 돌파봉/유지봉 최대 3봉 · 음봉 0회', () => {
  const base = [];
  for (let k = 0; k < 25; k++) base.push(mk(540 + k, 9980, 10000, 9960, 9980, 100));
  // 당일 돌파봉(현재 봉)
  const b1 = [...base, mk(540 + 25, 10000, 10090, 9995, 10080, 300)];
  const p1 = E.evaluateEntryPatterns(b1, E.buildSeries(b1), null, b1.length - 1);
  assert.equal(p1.checks.P3, true);
  assert.equal(p1.breakoutIndex, b1.length - 1);

  // 돌파는 i-2 에서(고가 10,300), i-1·i 는 10,300 아래에서 유지(음봉 0회, 종가 ≥ boxHigh(j)=10,000) → P3 성립
  const b2 = [
    ...base,
    mk(540 + 25, 10000, 10300, 9995, 10080, 300), // j=i-2 돌파 (종가 > boxHigh(j)=10,000)
    mk(540 + 26, 10080, 10200, 10070, 10120, 150), // 유지(양봉)
    mk(540 + 27, 10120, 10250, 10110, 10240, 300), // i 유지(양봉, vol 3배, 종가 ≤ boxHigh(i)=10,300)
  ];
  const p2 = E.evaluateEntryPatterns(b2, E.buildSeries(b2), null, b2.length - 1);
  assert.equal(p2.checks.P3, true);
  assert.equal(p2.breakoutIndex, b2.length - 3);

  // 돌파 사이 음봉(C<O) 1회 → P3 불성립
  const b3 = [
    ...base,
    mk(540 + 25, 10000, 10300, 9995, 10080, 300),
    mk(540 + 26, 10110, 10200, 10070, 10080, 150), // 음봉(10110→10080) 이지만 boxHigh 위
    mk(540 + 27, 10080, 10250, 10070, 10240, 300),
  ];
  const p3 = E.evaluateEntryPatterns(b3, E.buildSeries(b3), null, b3.length - 1);
  assert.equal(p3.checks.P3, false);

  // 4번째 봉까지 유지(최대 3봉 초과) → P3 불성립
  const b4 = [
    ...base,
    mk(540 + 25, 10000, 10300, 9995, 10080, 300),
    mk(540 + 26, 10080, 10200, 10070, 10120, 150),
    mk(540 + 27, 10120, 10250, 10110, 10240, 150),
    mk(540 + 28, 10240, 10290, 10220, 10280, 300),
  ];
  const p4 = E.evaluateEntryPatterns(b4, E.buildSeries(b4), null, b4.length - 1);
  assert.equal(p4.checks.P3, false);
});

test('패턴 우선순위 P1 > P3 > P2 — 같은 봉에서 셋 다 성립하면 P1, mtf 없으면 P3, 박스 고점 위면 P2', () => {
  // 25봉 횡보(고가 10,000) → 현재 봉이 P1·P3·P2 모두 성립
  const bars = [];
  for (let k = 0; k < 25; k++) bars.push(mk(540 + k, 10000, 10000, 10000, 10000, 100));
  bars.push(mk(540 + 25, 10000, 10060, 9850, 10040, 200));
  const s = E.buildSeries(bars);
  const mtfGood = { c5: 10100, sma20_5: 10000, vwap5: 10000, ok: true };
  const all = E.evaluateEntryPatterns(bars, s, mtfGood, bars.length - 1);
  assert.deepEqual(all.checks, { P1: true, P2: true, P3: true });
  assert.equal(all.pattern, 'P1');
  // mtf 없음 → P1 불성립 → P3 > P2
  const noMtf = E.evaluateEntryPatterns(bars, E.buildSeries(bars), null, bars.length - 1);
  assert.equal(noMtf.pattern, 'P3');
  // 박스 고점(10,100) 위로 못 미치게 만들면 P3 불성립 → P2
  const blocked = bars.map((b, k) => (k < 25 ? { ...b, h: 10100 } : b));
  const p2only = E.evaluateEntryPatterns(blocked, E.buildSeries(blocked), null, blocked.length - 1);
  assert.equal(p2only.pattern, 'P2');
});
test('분모 0·NaN 가드: 거래량 0 → avgV5 0 → 거래량 배수 불성립, VWAP null, i 경계 검증', () => {
  const bars = [];
  for (let k = 0; k < 25; k++) bars.push(mk(540 + k, 10000, 10000, 9990, 10000, 0)); // 거래량 0
  bars.push(mk(540 + 25, 10000, 10060, 9850, 10040, 200));
  const zero = bars.slice(0, 25);
  const sZero = E.buildSeries(zero);
  assert.equal(sZero.vwap[24], null, '누적 거래량 0 → VWAP null(분모 0 가드)');
  assert.equal(sZero.avgV5[24], 0);
  const s = E.buildSeries(bars);
  const pat = E.evaluateEntryPatterns(bars, s, { c5: 10100, sma20_5: 10000 }, bars.length - 1);
  assert.equal(pat.checks.P1, false);
  assert.equal(pat.checks.P2, false);
  assert.equal(pat.checks.P3, false);
  // i 가 마지막 인덱스가 아니거나 범위 밖 → 패턴 없음
  assert.equal(E.evaluateEntryPatterns(bars, s, null, 3).pattern, null);
  assert.equal(E.evaluateEntryPatterns(bars, s, null, 999).pattern, null);
});

// ────────────────────────────────────────────────────────────────────────────
// 3) 공통 필터 F1~F11
// ────────────────────────────────────────────────────────────────────────────
const BASE_FILTERS = Object.freeze({
  changePct: 3.5, dailyMa20GapPct: 10, flagsOk: true, spreadPct: 0.1, tradingValueKrw: 20_000_000_000,
  barMinute: 600, viTriggered: false, mtfOk: true, cooldownOk: true, entryCountToday: 1,
  halted: false, dailyRealizedPnlKrw: 0, hasPosition: false, orderSizeOk: true,
});

test('공통 필터: 기준 입력은 전부 통과 · 필드 누락 시 11개 모두 fail-closed', () => {
  const r = E.evaluateFilters({ ...BASE_FILTERS });
  assert.equal(r.pass, true);
  assert.equal(r.failed.length, 0);
  const empty = E.evaluateFilters({});
  assert.equal(empty.pass, false);
  assert.equal(empty.failed.length, 11);
  assert.deepEqual(empty.failed, ['F1', 'F2', 'F3', 'F4', 'F5', 'F6', 'F7', 'F8', 'F9', 'F10', 'F11']);
});

test('공통 필터 경계값: 등락률 <8% · 시각 09:05≤t<15:00 · 쿨다운/횟수 · 일 손실 -3,000원', () => {
  const cases = [
    ['F1', { changePct: 8.0 }, false], ['F1', { changePct: 7.999 }, true], ['F1', { changePct: -5 }, true], ['F1', { changePct: NaN }, false],
    ['F2', { dailyMa20GapPct: 20.0 }, false], ['F2', { dailyMa20GapPct: 19.99 }, true], ['F2', { dailyMa20GapPct: null }, false],
    ['F3', { flagsOk: false }, false], ['F3', { flagsOk: null }, false],
    ['F4', { spreadPct: 0.30 }, true], ['F4', { spreadPct: 0.301 }, false], ['F4', { spreadPct: -0.01 }, false], ['F4', { spreadPct: undefined }, false],
    ['F5', { tradingValueKrw: 10_000_000_000 }, true], ['F5', { tradingValueKrw: 9_999_999_999 }, false],
    ['F6', { barMinute: 545 }, true], ['F6', { barMinute: 544 }, false], ['F6', { barMinute: 899 }, true], ['F6', { barMinute: 900 }, false],
    ['F7', { viTriggered: true }, false], ['F7', { viTriggered: null }, false],
    ['F8', { mtfOk: false }, false],
    ['F9', { cooldownOk: false }, false], ['F9', { entryCountToday: 2 }, false], ['F9', { entryCountToday: 1 }, true],
    ['F10', { halted: true }, false], ['F10', { dailyRealizedPnlKrw: -3000 }, false], ['F10', { dailyRealizedPnlKrw: -2999.99 }, true],
    ['F11', { hasPosition: true }, false], ['F11', { orderSizeOk: false }, false],
  ];
  for (const [id, patch, expectPass] of cases) {
    const r = E.evaluateFilters({ ...BASE_FILTERS, ...patch });
    assert.equal(r.checks[id], expectPass, `${id} ${JSON.stringify(patch)} → ${expectPass} 이어야 한다`);
    if (!expectPass) assert.ok(r.failed.includes(id));
  }
});

test('computeOrderSize: 1회 30,000~50,000원 · 50,000원 초과 종목은 주문 불가(fail-closed)', () => {
  assert.deepEqual(E.computeOrderSize(10180), { ok: true, qty: 4, notionalKrw: 40720, reason: null });
  assert.equal(E.computeOrderSize(50000).ok, true);
  assert.equal(E.computeOrderSize(50000).qty, 1);
  assert.equal(E.computeOrderSize(50001).ok, false);           // 1주도 상한 초과
  assert.equal(E.computeOrderSize(26000).ok, false);           // 1주 26,000 < 30,000
  assert.equal(E.computeOrderSize(0).ok, false);
  assert.equal(E.computeOrderSize(NaN).ok, false);
});

// ────────────────────────────────────────────────────────────────────────────
// 4) 청산 규칙 SB1 / EX4 / EX1 / EX2 / EX3
// ────────────────────────────────────────────────────────────────────────────
function holdBars() {
  // 25봉 기저(10,080) + 진입 신호봉(11:02 양봉, 저가 10,055, 몸통 120) — VWAP ≈ 10,093 (10,055 < VWAP < 10,180)
  const bars = [];
  for (let k = 0; k < 25; k++) bars.push(mk(540 + k, 10080, 10090, 10070, 10080, 100));
  bars.push(mk(540 + 25, 10060, 10200, 10055, 10180, 600)); // entry bar (bull, body 120, low 10055)
  return bars;
}
function holdPosition() {
  return { id: 'pc-123456-20261229-1', code: '123456', qty: 4, signalClose: 10180, entryPrice: 10190, entryAtMs: at(663), entryBarT: at(540 + 25), maxPrice: 10200, minPrice: 10055 };
}
function exitEval(bars, opts = {}) {
  const s = E.buildSeries(bars);
  return E.evaluateExit({ bars, series: s, position: holdPosition(), quote: opts.quote ?? null, nowMs: opts.nowMs ?? at(540 + 26) + 10_000 });
}

test('SB1 하드 손절(-3.0%): 최우선 — 15:20·EX 조건보다 먼저', () => {
  const entry = 10190;
  const stop = entry * 0.97; // 9,884.3
  const bars = holdBars();
  bars.push(mk(540 + 26, 10180, 10190, 10170, 10180, 100)); // 저가도 손절가 위
  // quote 9,884.3 이하 → SB1 (시각 15:25 EX4 시각이어도 SB1)
  const r1 = exitEval(bars, { quote: { price: 9880 }, nowMs: at(925) });
  assert.equal(r1.reason, 'SB1');
  assert.equal(r1.triggerPrice, 9880);
  assert.equal(r1.priceSource, 'quote');
  // 경계: quote == stop(9,884.3) → 손절 (≤)
  const r2 = exitEval(bars, { quote: { price: stop } });
  assert.equal(r2.reason, 'SB1');
  // quote 가 손절가 위여도 봉 저가가 손절가 이하 → SB1 (봉 내 관통)
  const barsLow = holdBars();
  barsLow.push(mk(540 + 26, 10180, 10190, 9800, 10100, 150));
  const r3 = exitEval(barsLow, { quote: { price: 10100 } });
  assert.equal(r3.reason, 'SB1');
  assert.equal(r3.triggerPrice, stop);
  assert.equal(r3.priceSource, 'bar_low');
  // 갭 하락: quote 9,750(≤ 손절가 9,884.3) → 실시간 현재가 기준 SB1
  const barsGap = holdBars();
  barsGap.push(mk(540 + 26, 9700, 9800, 9650, 9750, 150));
  const r4 = exitEval(barsGap, { quote: { price: 9750 } });
  assert.equal(r4.reason, 'SB1');
  assert.equal(r4.triggerPrice, 9750);
  assert.equal(r4.priceSource, 'quote');
  // quote 없이 봉만 있을 때: 봉 시가(9,700)가 손절가 아래 → 시가로 체결
  const r5 = exitEval(barsGap, { quote: null });
  assert.equal(r5.reason, 'SB1');
  assert.equal(r5.triggerPrice, 9700);
  assert.equal(r5.priceSource, 'bar_low');
});

test('EX4 시간 청산: KST 15:20 도달(경계 포함) · 15:19:59 미도달', () => {
  const bars = holdBars();
  bars.push(mk(540 + 26, 10180, 10310, 10170, 10300, 100));
  const at1520 = DAY0 + (15 * 60 + 20) * 60000;
  const r1 = exitEval(bars, { quote: { price: 10300 }, nowMs: at1520 });
  assert.equal(r1.reason, 'EX4');
  assert.equal(r1.triggerPrice, 10300);
  assert.equal(r1.priceSource, 'quote');
  const r0 = exitEval(bars, { quote: { price: 10300 }, nowMs: at1520 - 1 });
  assert.equal(r0, null, '15:19:59.999 에는 EX4 아님');
  // quote 없으면 확정봉 종가로 청산
  const r2 = exitEval(bars, { quote: null, nowMs: at1520 });
  assert.equal(r2.reason, 'EX4');
  assert.equal(r2.triggerPrice, 10300);
  assert.equal(r2.priceSource, 'bar_close');
});

test('EX1 양봉 저가 이탈: 종가 < 마지막 양봉 저가(10,055) → EX1', () => {
  const bars = holdBars();
  bars.push(mk(540 + 26, 10180, 10190, 10040, 10050, 150)); // 종가 10,050 < 10,055
  const r = exitEval(bars, { quote: { price: 10050 } });
  assert.equal(r.reason, 'EX1');
  assert.equal(r.triggerPrice, 10050);
  // 경계: 종가 == 저가(10,055) → EX1 아님
  bars[bars.length - 1] = mk(540 + 26, 10180, 10190, 10050, 10055, 150);
  const r2 = exitEval(bars, { quote: { price: 10055 } });
  assert.notEqual(r2?.reason, 'EX1');
});

test('EX2 음봉 장악: 음봉 몸통 ≥ 직전 양봉 몸통(120) AND 거래량 ≥ 1.5×600(900) → EX2 (EX1 보다 뒤)', () => {
  const bars = holdBars();
  bars.push(mk(540 + 26, 10200, 10210, 10060, 10070, 1000)); // 몸통 130 · vol 1000 · 종가 10070 ≥ 10055(EX1 아님)
  const r = exitEval(bars, { quote: { price: 10070 } });
  assert.equal(r.reason, 'EX2');
  assert.equal(r.triggerPrice, 10070);
  // 거래량 899 < 900 → EX2 불성립 — 종가는 VWAP 위(10,093)로 두어 EX3 도 아님 → null
  bars[bars.length - 1] = mk(540 + 26, 10300, 10310, 10100, 10120, 899);
  const r2 = exitEval(bars, { quote: { price: 10120 } });
  assert.equal(r2, null);
});

test('EX3 VWAP 종가 이탈: 연속 2봉 또는 1봉+거래량 1.5배', () => {
  const bars = holdBars();
  const s0 = E.buildSeries(bars);
  const vw = s0.vwap[s0.vwap.length - 1];
  assert.ok(vw > 10055 && vw < 10180, `vwap=${vw}`); // 10,055~10,180 사이에서 종가를 고를 수 있어야 함
  const closeBelowVwap = Math.round((vw + 10055) / 2);
  // (a) 연속 2봉: 1봉째는 거래량 120(<150) 로 거래량 조건 미달, 2봉째도 120 → 연속 이탈로 EX3
  const b1 = [...bars, mk(540 + 26, 10180, 10185, closeBelowVwap - 5, closeBelowVwap, 120), mk(540 + 27, closeBelowVwap, closeBelowVwap + 5, 10060, closeBelowVwap - 5, 120)];
  const r1 = exitEval(b1, { quote: { price: closeBelowVwap }, nowMs: at(540 + 28) + 10_000 });
  assert.equal(r1.reason, 'EX3');
  // 1봉만 이탈(전봉은 VWAP 위) + 거래량 부족 → EX3 아님
  const b2 = [...bars, mk(540 + 26, 10180, 10185, closeBelowVwap - 5, closeBelowVwap, 120)];
  const r2 = exitEval(b2, { quote: { price: closeBelowVwap } });
  assert.equal(r2, null);
  // (b) 1봉 이탈 + 거래량 900(≥1.5×avgV5 100) → EX3
  const b3 = [...bars, mk(540 + 26, 10180, 10185, closeBelowVwap - 5, closeBelowVwap, 900)];
  const r3 = exitEval(b3, { quote: { price: closeBelowVwap } });
  assert.equal(r3.reason, 'EX3');
});

test('신호봉 자체(entryBarT)에서는 EX1~EX3 미평가 — 다음 확정봉부터', () => {
  const bars = [];
  for (let k = 0; k < 25; k++) bars.push(mk(540 + k, 10000, 10010, 9990, 10000, 100));
  // 진입 신호봉: 종가가 VWAP 아래로 내려간 비정상(가정) 봉 — entryBarT 와 같은 봉
  bars.push(mk(540 + 25, 10000, 10020, 9885, 9885, 900)); // 저가 9,885 > 손절가 9,884.3 (SB1 아님)
  const pos = { ...holdPosition(), entryBarT: at(540 + 25), entryPrice: 10190 };
  const s = E.buildSeries(bars);
  const r = E.evaluateExit({ bars, series: s, position: pos, quote: { price: 10100 }, nowMs: at(540 + 26) + 1000 });
  assert.equal(r, null, '진입 신호봉 자체는 청산 평가 대상이 아니다');
  // 다음 확정봉에서 종가가 그대로 이탈 유지 → EX3/EX1 발동
  bars.push(mk(540 + 26, 9920, 9925, 9888, 9888, 900));
  const s2 = E.buildSeries(bars);
  const r2 = E.evaluateExit({ bars, series: s2, position: pos, quote: { price: 10100 }, nowMs: at(540 + 27) + 1000 });
  assert.ok(r2 && ['EX1', 'EX2', 'EX3'].includes(r2.reason), `expected EX exit, got ${JSON.stringify(r2)}`);
});

// ────────────────────────────────────────────────────────────────────────────
// 5) 가상 체결 손익 정확성
// ────────────────────────────────────────────────────────────────────────────
test('가상 체결가: 매수 +0.10% · 매도 -0.10% 슬리피지(원 단위 반올림)', () => {
  assert.equal(E.paperBuyFillPrice(10180), 10190); // 10180 × 1.001 = 10190.18
  assert.equal(E.paperSellFillPrice(10050), 10040); // 10050 × 0.999 = 10039.95 → 10040
  assert.equal(E.paperBuyFillPrice(10000), 10010);
  assert.equal(E.paperSellFillPrice(10500), 10490); // 10489.5 → 10490
});

test('closeVirtualPosition: 수수료 0.015%×2 · 세금 0.18%(매도만) · 슬리피지 0.10%×측 순손익', () => {
  const pos = {
    id: 'pc-123456-20261229-1', code: '123456', name: '가상테스트', date: '2026-12-29', pattern: 'P1', qty: 4,
    signalClose: 10000, entryPrice: 10010, entryAtMs: at(600), entryBarT: at(600), maxPrice: 10520, minPrice: 10000,
  };
  const t = E.closeVirtualPosition(pos, { reason: 'EX1', triggerPrice: 10500, barT: at(605) }, at(605));
  assert.equal(t.exitPrice, 10490);
  assert.equal(t.buyAmountKrw, 40040);
  assert.equal(t.sellAmountKrw, 41960);
  assert.equal(t.feeKrw, 12);        // round(40040×0.00015)=6 + round(41960×0.00015)=6
  assert.equal(t.taxKrw, 76);        // round(41960×0.0018)=75.528 → 76
  assert.equal(t.slippageKrw, 80);   // (10010-10000)×4 + (10500-10490)×4
  assert.equal(t.grossPnlKrw, 2000); // (10500-10000)×4
  assert.equal(t.costKrw, 168);
  assert.equal(t.netPnlKrw, 1832);
  assert.equal(t.netReturnPct, 4.58); // 1832/40040×100
  assert.equal(t.holdMinutes, 5);
  assert.equal(t.mfePct, 5.09);
  assert.equal(t.maePct, -0.1);
  assert.equal(t.status, 'closed');
  assert.equal(t.liveOrder, false);
  // 항등식: net = (exitPrice − entryPrice)×qty − fee − tax (반올림 없이 정확)
  assert.equal(t.netPnlKrw, (t.exitPrice - pos.entryPrice) * pos.qty - t.feeKrw - t.taxKrw);
  assert.equal(t.netPnlKrw, t.grossPnlKrw - t.costKrw);
});

// ────────────────────────────────────────────────────────────────────────────
// 6) processSymbolTick 전체 흐름
// ────────────────────────────────────────────────────────────────────────────
function tickArgs(ledger, bars, opts = {}) {
  return {
    code: '123456', name: '가상테스트', ledger, bars,
    quote: opts.quote !== undefined ? opts.quote : { ...TEST_QUOTE },
    nowMs: opts.nowMs ?? signalsNow,
    spreadPct: opts.spreadPct !== undefined ? opts.spreadPct : 0.05,
    dailyMa20GapPct: opts.dailyMa20GapPct !== undefined ? opts.dailyMa20GapPct : 6.0,
    viTriggered: opts.viTriggered, // undefined → quote.tradeStopType 에서 파생
  };
}

test('processSymbolTick: P1 BUY → 다음 확정봉 EX1 SELL → 손익·쿨다운 기록', () => {
  const { bars } = p1Scenario();
  const ledger = E.createDayLedger('2026-12-29');
  const buy = E.processSymbolTick(tickArgs(ledger, bars));
  assert.equal(buy.action, 'BUY');
  assert.equal(buy.pattern, 'P1');
  assert.equal(buy.entryPrice, 10190); // 10180 × 1.001
  assert.equal(buy.qty, 4);
  assert.equal(ledger.positions['123456'].entryBarT, at(662));
  assert.equal(ledger.symbols['123456'].entryCount, 1);
  assert.equal(ledger.realizedPnlKrw, 0);
  assert.equal(buy.liveOrder, undefined);
  assert.equal(ledger.positions['123456'].liveOrder, false);

  // 11:03 확정봉: 종가 10,050 < 신호 양봉 저가 10,055 → EX1
  const bars2 = [...bars, mk(540 + 123, 10180, 10190, 10040, 10050, 150)];
  const sell = E.processSymbolTick(tickArgs(ledger, bars2, { nowMs: at(664) + 10_000, quote: { ...TEST_QUOTE, price: 10050, changePct: 1.8 } }));
  assert.equal(sell.action, 'SELL');
  assert.equal(sell.exitReason, 'EX1');
  assert.equal(sell.exitPrice, 10040);
  assert.equal(sell.netPnlKrw, -684);
  assert.equal(ledger.positions['123456'], undefined);
  assert.equal(ledger.trades.length, 1);
  assert.equal(ledger.realizedPnlKrw, -684);
  assert.equal(ledger.symbols['123456'].lastExitAtMs, at(664) + 10_000);
  assert.equal(ledger.halted, false);
  // 신호 로그: BUY(P1) · SELL(EX1) 기록
  assert.ok(ledger.signals.some((s) => s.action === 'BUY' && s.pattern === 'P1'));
  assert.ok(ledger.signals.some((s) => s.action === 'SELL' && s.reason === 'EX1'));
  // 같은 봉(최신 확정봉 11:03)으로 다시 평가해도 중복 체결 없음 → 쿨다운(F9) 차단
  const again = E.processSymbolTick(tickArgs(ledger, bars2, { nowMs: at(666) + 10_000, quote: { ...TEST_QUOTE, price: 10050, changePct: 1.8 } }));
  assert.equal(again.action, 'HOLD');
  assert.equal(ledger.trades.length, 1, '중복 체결이 발생하면 안 된다');
});

test('쿨다운 10분 경계: 청산 후 9분 59초 차단 · 정확히 10분이면 재진입 허용', () => {
  const { bars } = p1Scenario();
  const now = signalsNow;
  const l1 = E.createDayLedger('2026-12-29');
  l1.symbols['123456'] = { entryCount: 0, lastExitAtMs: now - (10 * 60_000 - 1), lastEntryAtMs: null, lastEntryBarT: null, lastSignalBarT: null };
  const r1 = E.processSymbolTick(tickArgs(l1, bars, { nowMs: now }));
  assert.equal(r1.action, 'HOLD');
  assert.deepEqual(r1.failed, ['F9']);
  assert.equal(r1.reason, 'filter_F9');

  const l2 = E.createDayLedger('2026-12-29');
  l2.symbols['123456'] = { entryCount: 0, lastExitAtMs: now - 10 * 60_000, lastEntryAtMs: null, lastEntryBarT: null, lastSignalBarT: null };
  const r2 = E.processSymbolTick(tickArgs(l2, bars, { nowMs: now }));
  assert.equal(r2.action, 'BUY');
});

test('종목당 2회/일 한도: entryCount=2 + 쿨다운 경과 → F9 차단', () => {
  const { bars } = p1Scenario();
  const ledger = E.createDayLedger('2026-12-29');
  ledger.symbols['123456'] = { entryCount: 2, lastExitAtMs: signalsNow - 20 * 60_000, lastEntryAtMs: null, lastEntryBarT: null, lastSignalBarT: null };
  const r = E.processSymbolTick(tickArgs(ledger, bars));
  assert.equal(r.action, 'HOLD');
  assert.deepEqual(r.failed, ['F9']);
  assert.equal(ledger.symbols['123456'].entryCount, 2);
});

test('보유 중 추가 매수 금지(F11) 및 상태 이상(VI/장중 아님) 필터 차단', () => {
  const { bars } = p1Scenario();
  const ledger = E.createDayLedger('2026-12-29');
  const buy = E.processSymbolTick(tickArgs(ledger, bars));
  assert.equal(buy.action, 'BUY');
  // 같은 봉에서 한 번 더 → 보유 중 → position_open HOLD (추가매수 없음)
  const again = E.processSymbolTick(tickArgs(ledger, bars));
  assert.equal(again.action, 'HOLD');
  assert.equal(again.reason, 'position_open');
  assert.equal(ledger.symbols['123456'].entryCount, 1);

  // VI 발동(거래정지 상태) quote → F3·F7 차단
  const l2 = E.createDayLedger('2026-12-29');
  const r2 = E.processSymbolTick(tickArgs(l2, bars, { quote: { ...TEST_QUOTE, tradeStopType: 'VI' } }));
  assert.equal(r2.action, 'HOLD');
  assert.ok(r2.failed.includes('F3'));
  assert.ok(r2.failed.includes('F7'));
  // 호가 스프레드 누락(null) → F4 fail-closed
  const l3 = E.createDayLedger('2026-12-29');
  const r3 = E.processSymbolTick(tickArgs(l3, bars, { spreadPct: null }));
  assert.equal(r3.action, 'HOLD');
  assert.deepEqual(r3.failed, ['F4']);
  // 일봉 SMA20 괴리율 20% 이상 → F2
  const l4 = E.createDayLedger('2026-12-29');
  const r4 = E.processSymbolTick(tickArgs(l4, bars, { dailyMa20GapPct: 20.5 }));
  assert.equal(r4.action, 'HOLD');
  assert.deepEqual(r4.failed, ['F2']);
});

test('일 손실 -3,000원 한도: 도달 시 당일 중단(halted) · 보유분은 계속 청산 · 다음 날 원장은 리셋', async () => {
  const { bars } = p1Scenario();
  const ledger = E.createDayLedger('2026-12-29');
  ledger.realizedPnlKrw = -2400;
  ledger.positions['123456'] = {
    id: 'pc-123456-20261229-1', code: '123456', date: '2026-12-29', pattern: 'P1', qty: 4,
    signalClose: 10180, entryPrice: 10190, entryAtMs: at(663), entryBarT: at(662), maxPrice: 10200, minPrice: 10055,
  };
  // 11:03 봉 저가 9,800 ≤ 손절가 9,884.3 → SB1
  const bars2 = [...bars, mk(540 + 123, 10180, 10190, 9800, 10050, 150)];
  const sell = E.processSymbolTick(tickArgs(ledger, bars2, { nowMs: at(664) + 10_000, quote: { ...TEST_QUOTE, price: 10050 } }));
  assert.equal(sell.action, 'SELL');
  assert.equal(sell.exitReason, 'SB1');
  assert.ok(sell.netPnlKrw < -1000, `SB1 손실이 반영되어야 한다 (${sell.netPnlKrw})`);
  assert.ok(ledger.realizedPnlKrw <= -3000, `realized=${ledger.realizedPnlKrw}`);
  assert.equal(ledger.halted, true);
  assert.equal(ledger.haltReason, 'daily_loss_limit');

  // ✓ 다른 종목에도 신규 진입 중단(F10) — 보유 중 청산은 계속 동작
  const freshBars = bars.map((b) => ({ ...b }));
  const rBlocked = E.processSymbolTick({ ...tickArgs(ledger, freshBars), code: '654321', name: '다른종목' });
  assert.equal(rBlocked.action, 'HOLD');
  assert.equal(rBlocked.reason, 'daily_loss_halt');
  assert.deepEqual(rBlocked.failed, ['F10']);

  // ✓ 다음 날(2026-12-30 수) 새 원장은 realizedPnl 0 · halted false 로 리셋
  const store = kv({});
  const day1 = Date.UTC(2026, 11, 30, 0, 0, 0) - 9 * 3600 * 1000;
  const at1 = (min) => day1 + min * 60000;
  const barsDay1 = bars.map((b) => ({ ...b, t: b.t + 24 * 3600 * 1000 }));
  const env = { LEARNING_KV: store };
  // 전날 원장(중단 상태)을 그대로 넣어두고 다음 날 틱 실행
  await store.put('paper_candle:ledger:2026-12-29', JSON.stringify(ledger));
  const out = await E.runPaperCandleTick(env, {
    codes: ['123456'], nowMs: at1(663) + 10_000, ignoreSession: false,
    deps: {
      fetchQuote: async () => ({ ...TEST_QUOTE, price: 10180 }),
      fetchMinuteBars: async () => ({ source: 'test', bars: barsDay1 }),
      fetchSpreadPct: async () => 0.05,
      fetchDailySma20Gap: async () => 6.0,
    },
  });
  assert.equal(out.ok, true);
  assert.equal(out.date, '2026-12-30');
  const day1Ledger = store.readJson('paper_candle:ledger:2026-12-30');
  assert.equal(day1Ledger.realizedPnlKrw, 0);
  assert.equal(day1Ledger.halted, false);
  const day0Ledger = store.readJson('paper_candle:ledger:2026-12-29');
  assert.equal(day0Ledger.halted, true, '전날 원장은 그대로 보존');
  assert.ok(out.codes.includes('123456'));
});

test('runPaperCandleTick: 주말·장외 스킵', async () => {
  const env = { LEARNING_KV: kv({}) };
  const sat = Date.UTC(2026, 11, 26, 1, 0, 0); // 2026-12-26 10:00 KST (토)
  const r1 = await E.runPaperCandleTick(env, { codes: ['123456'], nowMs: sat });
  assert.equal(r1.skipped, 'weekend');
  const before = DAY0 + 8 * 60 * 60000 + 30 * 60000; // 08:30 KST
  const r2 = await E.runPaperCandleTick(env, { codes: ['123456'], nowMs: before });
  assert.equal(r2.skipped, 'outside_session');
  const after = DAY0 + 15 * 60 * 60000 + 31 * 60000; // 15:31 KST
  const r3 = await E.runPaperCandleTick(env, { codes: ['123456'], nowMs: after });
  assert.equal(r3.skipped, 'outside_session');
});

// ────────────────────────────────────────────────────────────────────────────
// 7) runPaperCandleTick (KV 격리 · 상태 엔드포인트)
// ────────────────────────────────────────────────────────────────────────────
test('runPaperCandleTick: KV 쓰기는 paper_candle:* 만 · BUY→SELL→거래 인덱스 · 외부 fetch 0회', async () => {
  const store = kv({});
  const env = { LEARNING_KV: store };
  const { bars } = p1Scenario();
  let barsNow = bars;
  const deps = {
    fetchQuote: async () => ({ ...TEST_QUOTE }),
    fetchMinuteBars: async () => ({ source: 'kis', bars: barsNow }),
    fetchSpreadPct: async () => 0.05,
    fetchDailySma20Gap: async () => 6.0,
  };
  const origFetch = globalThis.fetch;
  let fetchCalls = 0;
  globalThis.fetch = async () => { fetchCalls++; throw new Error('unexpected network call'); };
  try {
    const out1 = await E.runPaperCandleTick(env, { codes: ['123456'], nowMs: signalsNow, deps, trigger: 'test' });
    assert.equal(out1.ok, true);
    assert.equal(out1.mode, 'paper_only');
    assert.equal(out1.liveOrderCalls, 0);
    assert.equal(out1.results[0].action, 'BUY');
    assert.equal(out1.results[0].pattern, 'P1');
    assert.equal(out1.results[0].source, 'kis');

    // 두 번째 틱: 11:03 확정봉(EX1) → SELL
    barsNow = [...bars, mk(540 + 123, 10180, 10190, 10040, 10050, 150)];
    const out2 = await E.runPaperCandleTick(env, { codes: ['123456'], nowMs: at(664) + 10_000, deps, trigger: 'test' });
    assert.equal(out2.results[0].action, 'SELL');
    assert.equal(out2.results[0].exitReason, 'EX1');
    assert.equal(out2.closedTrades.length, 1);
    assert.equal(out2.ledger.realizedPnlKrw, -684);
    assert.equal(fetchCalls, 0, '주입된 deps 외에 어떤 외부 fetch 도 호출되면 안 된다(실주문 0)');
  } finally {
    globalThis.fetch = origFetch;
  }

  // KV 쓰기 키 전부 paper_candle:* 네임스페이스
  assert.ok(store.writes.length > 0);
  for (const k of store.writes) assert.ok(k.startsWith('paper_candle:'), `KV key leak: ${k}`);
  assert.ok(store.data.has('paper_candle:ledger:2026-12-29'));
  assert.ok(store.data.has('paper_candle:bars:2026-12-29:123456'));
  assert.ok(store.data.has('paper_candle:last_tick'));
  assert.ok(store.data.has('paper_candle:meta'));
  assert.deepEqual(store.readJson('paper_candle:ledger_index'), ['2026-12-29']);
  const idx = store.readJson('paper_candle:trades_index');
  assert.equal(idx.length, 1);
  assert.equal(idx[0].exitReason, 'EX1');
  assert.equal(idx[0].liveOrder, false);

  // 상태 핸들러: 게이트 진행도 1/30건 · 격리 표시
  // [v22.19] 핸들러가 today 원장을 Date.now() 기준으로 찾으므로, 시나리오 날짜(signalsNow, 2026-12-29)에
  //          시계를 고정한다 — 실행 날짜가 지나면 tests/today 가 0으로 실패하던 시간 의존 테스트 방어.
  let captured = null;
  const jsonResponse = (obj, status = 200) => { captured = { obj, status }; return { obj, status }; };
  const realDateNow = Date.now;
  Date.now = () => signalsNow;
  try {
    await E.handlePaperCandleStatus(new Request('https://worker.test/api/paper-candle/status'), env, jsonResponse);
  } finally {
    Date.now = realDateNow;
  }
  assert.equal(captured.status, 200);
  const st = captured.obj;
  assert.equal(st.ok, true);
  assert.equal(st.mode, 'paper_only');
  assert.equal(st.stats.trades, 1);
  assert.equal(st.stats.wins, 0);
  assert.equal(st.stats.losses, 1);
  assert.equal(st.stats.netPnlKrw, -684);
  assert.equal(st.gate.trades, 1);
  assert.equal(st.gate.tradesTarget, 30);
  assert.ok(st.gate.progressLabel.startsWith('1/30건'));
  assert.equal(st.gate.status, 'COLLECTING');
  assert.equal(st.isolation.liveOrderCalls, 0);
  assert.equal(st.isolation.kvPrefix, 'paper_candle:');
  assert.equal(st.today.realizedPnlKrw, -684);
  assert.equal(st.today.trades.length, 1);
});

test('상태: 거래 0건이면 게이트 0/30건 진행도 · 통계 0', async () => {
  const env = { LEARNING_KV: kv({}) };
  let captured = null;
  const jsonResponse = (obj, status = 200) => { captured = { obj, status }; return { obj, status }; };
  await E.handlePaperCandleStatus(new Request('https://worker.test/api/paper-candle/status'), env, jsonResponse);
  const st = captured.obj;
  assert.equal(st.stats.trades, 0);
  assert.equal(st.gate.trades, 0);
  assert.ok(st.gate.progressLabel.startsWith('0/30건'));
  assert.equal(st.gate.status, 'COLLECTING');
  assert.equal(st.today.halted, false);
  assert.deepEqual(st.today.openPositions, []);
});

// ────────────────────────────────────────────────────────────────────────────
// 8) 통계 · 검증 게이트
// ────────────────────────────────────────────────────────────────────────────
function tradeOf({ date, net, gross, slip, fee, tax, exitAtMs, pattern = 'P1', exitReason = 'EX1' }) {
  const costKrw = slip + fee + tax;
  return {
    date, pattern, exitReason, netPnlKrw: net, grossPnlKrw: gross, slippageKrw: slip, feeKrw: fee, taxKrw: tax, costKrw,
    netReturnPct: Math.round((net / 40000) * 10000) / 100, exitAtMs, holdMinutes: 5,
  };
}

test('computeStats: 승률·PF·최대DD·기대값·스트레스(슬리피지 2배·총비용 2배)', () => {
  const trades = [
    tradeOf({ date: '2026-12-29', net: 1500, gross: 1700, slip: 100, fee: 12, tax: 88, exitAtMs: 1 }),
    tradeOf({ date: '2026-12-29', net: -920, gross: -800, slip: 80, fee: 12, tax: 28, exitAtMs: 2 }),
  ];
  const s = E.computeStats(trades);
  assert.equal(s.trades, 2);
  assert.equal(s.wins, 1);
  assert.equal(s.losses, 1);
  assert.equal(s.winRatePct, 50);
  assert.equal(s.grossProfitKrw, 1500);
  assert.equal(s.grossLossKrw, 920);
  assert.equal(s.profitFactor, 1.63); // 1500/920 = 1.6304
  assert.equal(s.netPnlKrw, 580);
  assert.equal(s.expectancyKrw, 290);
  assert.equal(s.maxDrawdownKrw, -920);
  assert.equal(s.stress.pfSlip2, 1.4);   // 1400 / 1000
  assert.equal(s.stress.pfAll2, 1.25);   // 1300 / 1040
  assert.equal(s.stress.pass, true);
  assert.equal(s.entryDays, 1);
  // 모두 이익 → PF 무한대 표기
  const allWin = E.computeStats([trades[0]]);
  assert.equal(allWin.profitFactor, null);
  assert.equal(allWin.profitFactorInfinite, true);
  assert.equal(allWin.maxDrawdownKrw, 0);
  // 손실 우세 → 스트레스 불통과
  const bad = E.computeStats([tradeOf({ date: '2026-12-29', net: -500, gross: -400, slip: 60, fee: 12, tax: 28, exitAtMs: 1 })]);
  assert.equal(bad.stress.pass, false);
  assert.equal(E.computeStats([]).trades, 0);
});

test('computeGateProgress: 30건·10일 도달 → GATE_PASS_PENDING_REVIEW / 미달 → COLLECTING / 성과 미달 → QUARANTINE', () => {
  const nowMs = DAY0 + 30 * 24 * 3600 * 1000;
  // (a) 미달
  const g0 = E.computeGateProgress({ trades: [], ledgerDates: ['2026-12-29'], meta: { startedAtMs: DAY0 }, nowMs: DAY0 + 3 * 24 * 3600 * 1000 });
  assert.equal(g0.status, 'COLLECTING');
  assert.equal(g0.automatedPass, false);
  // (b) 30건/10일, 좋은 성과
  const good = [];
  for (let k = 0; k < 30; k++) {
    const day = `2026-12-${String(1 + Math.floor(k / 3)).padStart(2, '0')}`;
    good.push(tradeOf({ date: day, net: 800, gross: 950, slip: 100, fee: 12, tax: 38, exitAtMs: k + 1 }));
  }
  const g1 = E.computeGateProgress({ trades: good, ledgerDates: [], meta: { startedAtMs: DAY0 }, nowMs: DAY0 + 5 * 24 * 3600 * 1000 });
  assert.equal(g1.trades, 30);
  assert.equal(g1.entryDays, 10);
  assert.equal(g1.checks.G1.pass, true);
  assert.equal(g1.checks.G4.pass, true);
  assert.equal(g1.checks.G5.pass, true);
  assert.equal(g1.status, 'GATE_PASS_PENDING_REVIEW');
  assert.equal(g1.automatedPass, true);
  // (c) 30건이지만 진입일 9일 & 관찰 10일 → G1 미달 → COLLECTING
  const nineDays = good.filter((t, k) => k < 27); // 9일×3
  const g2 = E.computeGateProgress({ trades: nineDays, ledgerDates: [], meta: { startedAtMs: DAY0 }, nowMs: DAY0 + 10 * 24 * 3600 * 1000 });
  assert.equal(g2.trades, 27);
  assert.equal(g2.checks.G1.pass, false);
  assert.equal(g2.status, 'COLLECTING');
  // (d) 30건/10일이지만 손실 → QUARANTINE
  const bad = good.map((t) => ({ ...t, netPnlKrw: -500, grossPnlKrw: -400, slippageKrw: 60, feeKrw: 12, taxKrw: 28, costKrw: 100, netReturnPct: -1.25 }));
  const g3 = E.computeGateProgress({ trades: bad, ledgerDates: [], meta: { startedAtMs: DAY0 }, nowMs: DAY0 + 5 * 24 * 3600 * 1000 });
  assert.equal(g3.checks.G1.pass, true);
  assert.equal(g3.checks.G4.pass, false);
  assert.equal(g3.status, 'QUARANTINE');
  // (e) 관찰 28일 경과 + 진입일 10일(거래 10건 < 30건) → G1 통과
  const tenDays = good.filter((t, k) => k % 3 === 0); // 10건 · 10개 진입일
  const g4 = E.computeGateProgress({ trades: tenDays, ledgerDates: ['2026-12-01'], meta: { startedAtMs: DAY0 }, nowMs: DAY0 + 27 * 24 * 3600 * 1000 });
  assert.equal(g4.observationDays, 28);
  assert.equal(g4.entryDays, 10);
  assert.equal(g4.checks.G1.pass, true);
});

// ────────────────────────────────────────────────────────────────────────────
// 9) HTTP 라우트 · 인증 · 격리 정적 검증
// ────────────────────────────────────────────────────────────────────────────
function req(path, method = 'GET', body, headers = {}) {
  return new Request('https://worker.test' + path, {
    method,
    ...(body || Object.keys(headers).length
      ? { headers: { ...(body ? { 'Content-Type': 'application/json' } : {}), ...headers }, ...(body ? { body: JSON.stringify(body) } : {}) }
      : {}),
  });
}

test('라우트: GET /api/paper-candle/status (PIN 미설정 KV → 200) · 잘못된 메서드 405', async () => {
  const env = { LEARNING_KV: kv({}) };
  const res = await worker.fetch(req('/api/paper-candle/status'), env);
  assert.equal(res.status, 200);
  const data = await res.json();
  assert.equal(data.ok, true);
  assert.equal(data.isolation.liveOrderCalls, 0);
  assert.ok(data.gate.progressLabel.startsWith('0/30건'));
  assert.equal((await worker.fetch(req('/api/paper-candle/status', 'POST', {}), env)).status, 405);
  assert.equal((await worker.fetch(req('/api/paper-candle/tick', 'GET'), env)).status, 405);
  // 루트 엔드포인트 목록에 신규 라우트 2개 노출
  const root = await (await worker.fetch(req('/'), env)).json();
  assert.ok(root.endpoints.includes('GET /api/paper-candle/status'));
  assert.ok(root.endpoints.includes('POST /api/paper-candle/tick'));
});

test('틱 인증: PIN 미설정·크론 토큰 없음 → 428 · 잘못된 크론 토큰 401 · 유효 크론 토큰 200 · PIN 활성 시 JWT 필수', async () => {
  // 1) PIN 미설정 + 인증 없음 → 428 pin_setup_required
  const envNoPin = { LEARNING_KV: kv({}) };
  const r1 = await worker.fetch(req('/api/paper-candle/tick', 'POST', {}), envNoPin);
  assert.equal(r1.status, 428);
  assert.equal((await r1.json()).error, 'pin_setup_required');

  // 2) 잘못된 크론 토큰 → 401
  const envCron = { LEARNING_KV: kv({}), PAPER_CANDLE_CRON_TOKEN: 'cron-secret-xyz' };
  const r2 = await worker.fetch(req('/api/paper-candle/tick', 'POST', {}, { 'X-Paper-Candle-Cron': 'wrong' }), envCron);
  assert.equal(r2.status, 401);
  assert.equal((await r2.json()).error, 'cron_token_invalid');
  // env 토큰 미설정 시에도 헤더 제출은 401 (fail-closed)
  const r2b = await worker.fetch(req('/api/paper-candle/tick', 'POST', {}, { 'X-Paper-Candle-Cron': 'anything' }), envNoPin);
  assert.equal(r2b.status, 401);

  // 3) 유효 크론 토큰 → 200 (codes 미지정·보유 포지션 없음 → skipped no_codes, 외부 호출 0)
  const storeCron = kv({});
  const r3 = await worker.fetch(req('/api/paper-candle/tick', 'POST', { codes: [] }, { 'X-Paper-Candle-Cron': 'cron-secret-xyz' }), { LEARNING_KV: storeCron, PAPER_CANDLE_CRON_TOKEN: 'cron-secret-xyz' });
  // codes: [] 는 400 invalid_codes
  assert.equal(r3.status, 400);
  const r3b = await worker.fetch(req('/api/paper-candle/tick', 'POST', {}, { 'X-Paper-Candle-Cron': 'cron-secret-xyz' }), { LEARNING_KV: storeCron, PAPER_CANDLE_CRON_TOKEN: 'cron-secret-xyz' });
  assert.equal(r3b.status, 200);
  const d3 = await r3b.json();
  assert.equal(d3.ok, true);
  assert.equal(d3.authMode, 'cron');

  // 4) PIN 활성: 무토큰 status 401 · 무토큰 tick 401 · JWT 있으면 200
  const storePin = kv({});
  const envPin = { LEARNING_KV: storePin, APP_AUTH_SECRET: TEST_AUTH_SECRET };
  const token = await adminToken();
  storePin.data.set('auth_config_v1', JSON.stringify({ enabled: true, version: 1, updatedAt: '2026-12-29T00:00:00.000Z' }));
  const r4 = await worker.fetch(req('/api/paper-candle/status'), envPin);
  assert.equal(r4.status, 401);
  const r5 = await worker.fetch(req('/api/paper-candle/tick', 'POST', {}), envPin);
  assert.equal(r5.status, 401);
  const r6 = await worker.fetch(req('/api/paper-candle/status', 'GET', undefined, { Authorization: 'Bearer ' + token }), envPin);
  assert.equal(r6.status, 200);
  const r7 = await worker.fetch(req('/api/paper-candle/tick', 'POST', { codes: ['123456'] }, { Authorization: 'Bearer ' + token }), envPin);
  assert.equal(r7.status, 200);
  const d7 = await r7.json();
  assert.equal(d7.authMode, 'pin');
  // PIN 활성 + 크론 토큰 헤더도 허용(내부 크론 트리거)
  const r8 = await worker.fetch(req('/api/paper-candle/tick', 'POST', {}, { 'X-Paper-Candle-Cron': 'cron-secret-xyz' }), { ...envPin, PAPER_CANDLE_CRON_TOKEN: 'cron-secret-xyz' });
  assert.equal(r8.status, 200);
  assert.equal((await r8.json()).authMode, 'cron');
  // 잘못된 codes → 400
  const r9 = await worker.fetch(req('/api/paper-candle/tick', 'POST', { codes: ['bad'] }, { Authorization: 'Bearer ' + token }), envPin);
  assert.equal(r9.status, 400);
  // 4KB 초과 본문 → 413 (조용히 무시하지 않는다)
  const r10 = await worker.fetch(new Request('https://worker.test/api/paper-candle/tick', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Paper-Candle-Cron': 'cron-secret-xyz' }, body: JSON.stringify({ codes: ['123456'], pad: 'x'.repeat(5000) }) }), { ...envPin, PAPER_CANDLE_CRON_TOKEN: 'cron-secret-xyz' });
  assert.equal(r10.status, 413);
});

test('CORS preflight: /api/paper-candle 요청도 X-Yt-Auth 허용 유지', async () => {
  const res = await worker.fetch(new Request('https://worker.test/api/paper-candle/tick', { method: 'OPTIONS', headers: { Origin: 'https://luxrank-ops.github.io', 'Access-Control-Request-Method': 'POST', 'Access-Control-Request-Headers': 'content-type, authorization, x-yt-auth' } }), {});
  assert.equal(res.status, 204);
  assert.ok((res.headers.get('Access-Control-Allow-Headers') || '').toLowerCase().includes('x-yt-auth'));
  assert.ok((res.headers.get('Access-Control-Allow-Methods') || '').includes('POST'));
});

// ────────────────────────────────────────────────────────────────────────────
// 10) Arena 교차감사(2026-12-29 · claude-opus-5-6) P0 회귀 테스트 — B1~B4
// ────────────────────────────────────────────────────────────────────────────
test('[Arena B1] KIS 어댑터는 global fetch 를 메서드로 호출하지 않는다(Illegal invocation 차단) · 전일 봉 혼입 차단', async () => {
  const store = kv({ kis_token_live: { token: 'tok', expiresAt: Date.now() + 3600_000 } });
  const env = { LEARNING_KV: store, KIS_LIVE_APP_KEY: 'k', KIS_LIVE_APP_SECRET: 's', KIS_LIVE_ACCOUNT_NO: '12345678-01' };
  const orig = globalThis.fetch;
  const calls = [];
  globalThis.fetch = function (url, opts) {
    // native fetch 는 this 가 undefined/globalThis 가 아니면 "Illegal invocation" 을 던진다(workerd 동일)
    if (this !== undefined && this !== globalThis) throw new TypeError('Illegal invocation');
    const u = String(url);
    calls.push(u);
    if (u.includes('inquire-asking-price-exp-ccn')) {
      return Promise.resolve(new Response(JSON.stringify({ rt_cd: '0', output1: [{ askp1: '10001', bidp1: '10000' }] }), { status: 200 }));
    }
    if (u.includes('inquire-time-itemchartprice')) {
      const out2 = [
        { stck_bsop_date: '20261229', stck_cntg_hour: '090100', stck_oprc: '10100', stck_hgpr: '10110', stck_lwpr: '10090', stck_prpr: '10105', cntg_vol: '55' },
        { stck_bsop_date: '20261229', stck_cntg_hour: '090000', stck_oprc: '10000', stck_hgpr: '10020', stck_lwpr: '9990', stck_prpr: '10010', cntg_vol: '50' },
        { stck_bsop_date: '20261228', stck_cntg_hour: '153000', stck_oprc: '9000', stck_hgpr: '9010', stck_lwpr: '8990', stck_prpr: '9005', cntg_vol: '10' }, // 전일 — 제외돼야 함
      ];
      return Promise.resolve(new Response(JSON.stringify({ rt_cd: '0', output2: out2 }), { status: 200 }));
    }
    return Promise.resolve(new Response('{}', { status: 404 }));
  };
  try {
    const spread = await E.fetchKisSpreadPct('123456', env);
    assert.ok(spread != null && Math.abs(spread - 0.01) < 0.0001, `KIS 호가 스프레드가 계산돼야 한다(기존에는 Illegal invocation → null → F4 상시 실패): ${spread}`);
    const res = await E.fetchKisMinuteBars('123456', env, { nowMs: at(663) + 10_000 });
    assert.equal(res.source, 'kis');
    assert.deepEqual(res.bars.map((b) => E.kstHhmm(b.t)), ['09:00', '09:01'], '전일 봉은 제외돼야 한다');
    assert.equal(res.bars[0].c, 10010);
    assert.ok(calls.length >= 2);
    // 증분 수집: sinceT(마지막 캐시 확정봉)에 도달하면 1페이지에서 페이징을 멈춘다
    const before = calls.length;
    const inc = await E.fetchKisMinuteBars('123456', env, { nowMs: at(663) + 10_000, sinceT: at(541) });
    assert.equal(calls.length - before, 1, 'sinceT 도달 시 추가 페이지를 호출하면 안 된다');
    assert.equal(inc.bars.length, 2);
  } finally {
    globalThis.fetch = orig;
  }
});

test('[Arena B2] quote 결측(null·\'\'·0)은 0원이 아니라 미확인 — 0원 SB1 매도·F1 fail-open 차단', async () => {
  const bars = holdBars();
  bars.push(mk(540 + 26, 10180, 10190, 10170, 10180, 100));
  for (const bad of [null, '', 0, NaN, undefined]) {
    const r = exitEval(bars, { quote: { price: bad } });
    assert.equal(r, null, `quote.price=${JSON.stringify(bad)} 로 SB1(0원 매도)이 트리거되면 안 된다`);
  }
  // fetchNaverQuote: 결측 필드를 0 이 아니라 null 로
  const orig = globalThis.fetch;
  globalThis.fetch = async () => new Response(JSON.stringify({
    datas: [{ stockName: 'X', closePriceRaw: '', fluctuationsRatioRaw: null, accumulatedTradingValueRaw: '  ', tradeStopType: { name: 'TRADING' }, tradableStatus: 'tradable', marketStatus: 'OPEN' }],
  }), { status: 200 });
  try {
    const q = await E.fetchNaverQuote('123456');
    assert.equal(q.price, null);
    assert.equal(q.changePct, null);
    assert.equal(q.tradingValueKrw, null);
    assert.equal(q.tradeStopType, 'TRADING');
  } finally {
    globalThis.fetch = orig;
  }
  // changePct 누락 → F1 fail-closed(0% 로 통과하면 안 된다)
  const { bars: sc } = p1Scenario();
  const l = E.createDayLedger('2026-12-29');
  const r = E.processSymbolTick(tickArgs(l, sc, { quote: { ...TEST_QUOTE, changePct: null } }));
  assert.equal(r.action, 'HOLD');
  assert.deepEqual(r.failed, ['F1']);
  // 거래대금 누락 → F5 fail-closed
  const l2 = E.createDayLedger('2026-12-29');
  const r2 = E.processSymbolTick(tickArgs(l2, sc, { quote: { ...TEST_QUOTE, tradingValueKrw: null } }));
  assert.equal(r2.action, 'HOLD');
  assert.deepEqual(r2.failed, ['F5']);
  // 일봉 SMA20 괴리율: quote.price 결측 → null(이전에는 0원 기준 −100% 로 F2 통과)
  const gapStore = kv({ 'paper_candle:daily_sma20:2026-12-29:123456': { sma20: 10000 } });
  assert.equal(await E.fetchDailySma20Gap('123456', { price: null, exchange: 'KQ' }, { LEARNING_KV: gapStore }, { nowMs: at(663) }), null);
  assert.equal(await E.fetchDailySma20Gap('123456', { price: 0, exchange: 'KQ' }, { LEARNING_KV: gapStore }, { nowMs: at(663) }), null);
});

test('[Arena B3] SB1 봉 저가 손절은 진입 신호봉 이후 확정봉만 — P2 긴 밑꼬리 신호봉으로 당일 손절되지 않는다', () => {
  const bars = [];
  for (let k = 0; k < 90; k++) bars.push(mk(540 + k, 10000, 10000, 10000, 10000, 100));           // 09:00~10:29 (18 버킷)
  for (let k = 90; k < 95; k++) bars.push(mk(540 + k, 10000, 10100, 9990, 10000, 100));          // 10:30~10:34: 고가 10,100 스파이크 → boxHigh 10,100 (P3 차단)
  for (let k = 95; k < 100; k++) bars.push(mk(540 + k, 10020, 10030, 10010, 10020, 100));        // 10:35~10:39: 10,020 → 5분 C5 10,020 > SMA20_5 10,001
  // P2 신호봉(10:40): 밑꼬리 370·몸통 20 — 저가 9,650 < 신규 진입가 10,050 × 0.97 = 9,748.5
  const sigBar = mk(540 + 100, 10020, 10060, 9650, 10040, 200);
  bars.push(sigBar);
  const now = at(541 + 100) + 5000; // 10:41:05 — 10:40 봉 확정 직후
  const ledger = E.createDayLedger('2026-12-29');
  const args = (quotePrice, nowMs, b = bars) => ({ code: '123456', name: 'P2종목', ledger, bars: b, quote: { ...TEST_QUOTE, price: quotePrice }, nowMs, spreadPct: 0.05, dailyMa20GapPct: 5, viTriggered: false });
  const buy = E.processSymbolTick(args(10040, now));
  assert.equal(buy.pattern, 'P2');
  assert.equal(buy.action, 'BUY');
  assert.equal(buy.entryPrice, 10050); // 10,040 × 1.001
  const pos = ledger.positions['123456'];
  assert.equal(pos.minPrice, 10050, 'MAE 는 체결가에서 시작 — 신호봉 저가(9,650)가 섞이면 안 된다');
  assert.equal(pos.maxPrice, 10050, 'MFE 도 체결가에서 시작 — 신호봉 고가(10,060)가 섞이면 안 된다');
  // 같은 확정봉(신호봉)으로 재틱: quote 정상(10,040 > 손절가) → 봉 저가 9,650 으로 SB1 되면 안 됨 → HOLD position_open
  const again = E.processSymbolTick(args(10040, now + 3000));
  assert.equal(again.action, 'HOLD');
  assert.equal(again.reason, 'position_open');
  assert.equal(ledger.trades.length, 0);
  // evaluateExit 직접: 신호봉 자체의 저가 < 손절가여도 quote 정상이면 null
  const s = E.buildSeries(bars);
  const r = E.evaluateExit({ bars, series: s, position: { ...pos, entryBarT: sigBar.t }, quote: { price: 10040 }, nowMs: now + 3000 });
  assert.equal(r, null);
  // 이후 확정봉이 손절가를 찍으면 SB1 은 정상 동작(봉 내 관통 → 손절가 체결)
  const bars2 = [...bars, mk(540 + 101, 10040, 10050, 9700, 9900, 150)];
  const r2 = E.evaluateExit({ bars: bars2, series: E.buildSeries(bars2), position: { ...pos, entryBarT: sigBar.t }, quote: { price: 9900 }, nowMs: now + 65_000 });
  assert.equal(r2.reason, 'SB1');
  assert.equal(r2.priceSource, 'bar_low');
  assert.equal(r2.triggerPrice, 9748.5);
});

test('[Arena B4] 봉 캐시에는 확정봉만 저장 — 진행 중 봉이 다음 틱 폴백에서 확정봉으로 오인되지 않는다', async () => {
  const store = kv({});
  const env = { LEARNING_KV: store };
  const { bars } = p1Scenario();
  const forming = mk(540 + 123, 10180, 10190, 10050, 10100, 40); // 11:03 진행 중(11:03:10 시점 부분 데이터)
  const now1 = at(663) + 10_000;
  const deps1 = {
    fetchQuote: async () => ({ ...TEST_QUOTE }),
    fetchMinuteBars: async () => ({ source: 'kis', bars: [...bars, forming] }),
    fetchSpreadPct: async () => 0.05,
    fetchDailySma20Gap: async () => 6.0,
  };
  const out1 = await E.runPaperCandleTick(env, { codes: ['123456'], nowMs: now1, deps: deps1 });
  assert.equal(out1.results[0].action, 'BUY');
  const cached = store.readJson('paper_candle:bars:2026-12-29:123456');
  assert.equal(cached.bars[cached.bars.length - 1].t, at(662), '진행 중인 11:03 봉(t=at(663))은 캐시에 없어야 한다');
  assert.ok(!cached.bars.some((b) => b.t === forming.t));
  // 다음 틱: 분봉 수집 실패(네트워크 장애) → 캐시 폴백. 부분 봉이 없으므로 최신 확정봉은 11:02 그대로
  const deps2 = {
    fetchQuote: async () => ({ ...TEST_QUOTE, price: 10100 }),
    fetchMinuteBars: async () => { throw new Error('network down'); },
    fetchSpreadPct: async () => 0.05,
    fetchDailySma20Gap: async () => 6.0,
  };
  const out2 = await E.runPaperCandleTick(env, { codes: ['123456'], nowMs: at(664) + 10_000, deps: deps2 });
  assert.equal(out2.results[0].barT, at(662), '부분 봉이 확정봉으로 오인되면 barT 가 at(663) 이 된다');
  assert.equal(out2.results[0].action, 'HOLD');
  assert.equal(out2.results[0].reason, 'position_open');
  assert.equal(out2.ledger.tradeCount, 0);
});

test('격리 정적 검증: candle-engine.js 에 실주문 경로 0줄 · 1분 크론·PAPER_CANDLE_CODES 연결(v22.16)', () => {
  const engine = readFileSync(join(SRC, 'candle-engine.js'), 'utf8');
  const index = readFileSync(join(SRC, 'index.js'), 'utf8');
  const wrangler = readFileSync(join(ROOT, 'workers/yt-strategy-extractor/wrangler.toml'), 'utf8');

  // 실주문 API·실계좌 매매 경로 호출 금지
  for (const forbidden of [/\/api\/auto-trade\/execute/, /\/api\/auto-trade\/sell/, /handleExecuteAutoTrade/, /handleKisSellOrder/, /postKisOrder/, /order-cash/, /TTTC0801/i, /VTTC0801/i, /order_cash/, /kis_mode_override/]) {
    assert.ok(!forbidden.test(engine), `candle-engine.js 에 금지 패턴이 있다: ${forbidden}`);
  }
  // 실전 매매 원장 키 접근 금지 — KV 키는 paper_candle: 네임스페이스만
  assert.ok(!/trade_engine|trade_kill_switch|paper_trade_account|active_position/.test(engine), 'candle-engine.js 가 실전 원장 키를 참조하면 안 된다');
  assert.ok(engine.includes("KV_PREFIX: 'paper_candle:'"));
  // index.js: 페이퍼 라우트 2개 + scheduled() 1분 크론 → runPaperCandleTick({ trigger: 'cron' })
  assert.ok(index.includes("import { handlePaperCandleStatus, handlePaperCandleTick, runPaperCandleTick } from './candle-engine.js';"));
  assert.ok(index.includes("    if (cronExpr === '*/1 0-6 * * 1-5') {\n      ctx.waitUntil(runPaperCandleTick(env, { trigger: 'cron' }).catch(() => {}));\n      return;\n    }"), 'scheduled() 는 1분 크론에서 runPaperCandleTick(trigger: cron)을 호출해야 한다');
  // CORS X-Yt-Auth 헤더 보존
  assert.ok(index.includes("'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-Yt-Auth'"));
  // wrangler.toml: 기존 크론 3개 절대 보존 + 1분 크론 추가 · PAPER_CANDLE_CODES 정본
  assert.ok(wrangler.includes('crons = ["*/5 * * * 1-5", "0 7 * * 1-5", "30 21 * * 1-5", "*/1 0-6 * * 1-5", "40 6 * * 1-5"]'), '기존 크론 3개 + 1분 크론 + [v22.20] 15:40 KST Arena 크론이어야 한다');
  assert.ok(wrangler.includes('PAPER_CANDLE_CODES = "006800,010140,047040"'), 'PAPER_CANDLE_CODES = TOP 3 정본');
});

test('scheduled() 라우팅: 1분 크론만 페이퍼 틱 실행 — PAPER_CANDLE_CODES 3종목 · trigger cron · liveOrderCalls 0', async () => {
  const origNow = Date.now;
  const origFetch = globalThis.fetch;
  try {
    Date.now = () => at(660); // 2026-12-29(화) 11:00 KST — 장중
    globalThis.fetch = async () => new Response('', { status: 503 });

    const store = kv({});
    const env = { LEARNING_KV: store, PAPER_CANDLE_CODES: '006800,010140,047040' };
    const waited = [];
    await worker.scheduled({ cron: '*/1 0-6 * * 1-5' }, env, { waitUntil(p) { waited.push(p); } });
    assert.equal(waited.length, 1, 'waitUntil 1회');
    await Promise.all(waited);

    const lastTick = store.readJson('paper_candle:last_tick');
    assert.ok(lastTick, 'paper_candle:last_tick 이 기록되어야 한다');
    assert.equal(lastTick.mode, 'paper_only');
    assert.equal(lastTick.liveOrderCalls, 0);
    assert.equal(lastTick.trigger, 'cron');
    assert.deepEqual(lastTick.codes, ['006800', '010140', '047040']);
    assert.deepEqual(lastTick.results.map((r) => r.code), ['006800', '010140', '047040']);
    assert.ok(lastTick.results.every((r) => r.action === 'NO_DATA'), '시세 실패 시 가상 진입 없음(NO_DATA)');
    for (const k of store.data.keys()) assert.ok(k.startsWith('paper_candle:'), `paper_candle:* 외 KV 쓰기: ${k}`);

    // 다른 크론(5분 감시)은 페이퍼 틱을 실행하지 않는다
    const store2 = kv({});
    globalThis.fetch = async () => { throw new Error('offline'); };
    const waited2 = [];
    await worker.scheduled({ cron: '*/5 * * * 1-5' }, { LEARNING_KV: store2, PAPER_CANDLE_CODES: '006800,010140,047040' }, { waitUntil(p) { waited2.push(p); } });
    assert.equal(waited2.length, 1);
    await Promise.all(waited2);
    assert.equal(store2.readJson('paper_candle:last_tick'), null, '5분 크론에서는 페이퍼 틱을 실행하지 않는다');
    assert.ok(![...store2.data.keys()].some((k) => k.startsWith('paper_candle:')), '5분 크론은 paper_candle:* KV 를 만들지 않는다');
  } finally {
    Date.now = origNow;
    globalThis.fetch = origFetch;
  }
});

// ────────────────────────────────────────────────────────────────────────────
// 11) [v1.1.0 · M1+M2] 설계 work/daytrading-100k/arena/paper-candle-redesign-2026-12-31.md
//     M2: F2 일봉 range=3mo · M1: SMA20_5 전일 완성 5분봉 웜업(VWAP5 당일 한정) · 코호트 기록
// ────────────────────────────────────────────────────────────────────────────
const kstMs = (y, mo, d, hh = 0, mm = 0, ss = 0) => Date.UTC(y, mo - 1, d, hh, mm, ss) - 9 * 3600 * 1000;

/** 전일 완성 5분봉 웜업 20개(종가 10000) — 당일 09:00~09:14 15봉(완성 5분봉 3개: 10000·10100·10200) */
function m1TodayBars() {
  const today = [];
  for (let k = 0; k < 15; k++) {
    const c = 10000 + Math.floor(k / 5) * 100;
    today.push(mk(540 + k, c, c + 10, c - 10, c, 100));
  }
  return today;
}
function m1Warmup(dayOffset = 1) {
  const warm = [];
  const base = at(540) - dayOffset * 24 * 3600 * 1000;
  for (let j = 0; j < 20; j++) warm.push({ t: base + j * 5 * 60000, c: 10000 });
  return warm;
}

test('[M2] fetchDailySma20Gap: Yahoo range=3mo 로 완료 일봉 20개 확보 — 연말 휴장 뒤에도 F2=null 차단 방지', async () => {
  const nowMs = kstMs(2027, 1, 4, 9, 30); // 2027-01-04(월) 09:30 KST — 연말 휴장 뒤 첫 거래일
  const store = kv({});
  const urls = [];
  // 완료 일봉 60개(3mo) — 마지막 완료봉은 2026-12-30, 2027-01-04 당일 봉(미완성)은 제외돼야 한다
  const ts = [], closes = [];
  for (let k = 59; k >= 0; k--) {
    ts.push(Math.floor((kstMs(2026, 12, 30) - k * 24 * 3600 * 1000) / 1000));
    closes.push(10000 + (59 - k)); // 10000 … 10059 → 마지막 20개(10040..10059) 평균 10049.5
  }
  ts.push(Math.floor(nowMs / 1000)); closes.push(1); // 당일 미완성 봉 — 제외
  const fetchImpl = async (url) => {
    urls.push(String(url));
    return new Response(JSON.stringify({ chart: { result: [{ timestamp: ts, indicators: { quote: [{ close: closes }] } }] } }), { status: 200 });
  };
  const gap = await E.fetchDailySma20Gap('123456', { price: 10100, exchange: 'KQ' }, { LEARNING_KV: store }, { nowMs, deps: { fetchImpl } });
  assert.equal(urls.length, 1);
  assert.ok(urls[0].includes('range=3mo'), `range=3mo 여야 한다: ${urls[0]}`);
  assert.ok(!urls[0].includes('range=1mo'));
  assert.ok(urls[0].includes('interval=1d'));
  // (10100 / 10049.5 − 1) × 100 = 0.5025 → 0.5
  assert.ok(Math.abs(gap - 0.5) < 0.011, `gap=${gap}`);
  const cached = store.readJson('paper_candle:daily_sma20:2027-01-04:123456');
  assert.equal(cached.sma20, 10049.5, '당일 미완성 봉 제외 · 마지막 20개 평균');
  // 완료 일봉 19개뿐이면 여전히 null(F2 fail-closed) — 기간 20 조건 불변
  const shortCloses = closes.slice(-20);
  const shortTs = ts.slice(-20);
  const fetchShort = async () => new Response(JSON.stringify({ chart: { result: [{ timestamp: shortTs, indicators: { quote: [{ close: shortCloses }] } }] } }), { status: 200 });
  const store2 = kv({});
  const gap2 = await E.fetchDailySma20Gap('123456', { price: 10100, exchange: 'KQ' }, { LEARNING_KV: store2 }, { nowMs, deps: { fetchImpl: fetchShort } });
  assert.equal(gap2, null, '완료 19봉(당일 봉 제외)이면 F2=null');
});

test('[M1] computeMtf: SMA20_5 에만 전일 완성 5분봉 웜업 — VWAP5 는 당일 봉만 · 당일·미래 봉 배제', () => {
  const today = [];
  for (let k = 0; k < 15; k++) { // 09:00~09:14 → 완성 5분봉 3개(종가 101·102·103)
    const bucket = Math.floor(k / 5);
    const c = 101 + bucket;
    today.push(mk(540 + k, c, c, c, c, 10));
  }
  const noWarm = E.computeMtf(today);
  assert.equal(noWarm.completeBuckets, 3);
  assert.equal(noWarm.sma20_5, null);
  assert.equal(noWarm.warmupUsed, 0);
  assert.equal(noWarm.ok, false, '웜업이 없으면 기존처럼 완성 20봉 미만 → fail-closed');

  const warm = [];
  const prevBase = at(540) - 24 * 3600 * 1000; // 전일 09:00 KST
  for (let j = 0; j < 20; j++) warm.push({ t: prevBase + j * 5 * 60000, c: 100 });

  const mtf = E.computeMtf(today, { warmup5m: warm });
  assert.equal(mtf.completeBuckets, 3);
  assert.equal(mtf.warmupAvailable, 20);
  assert.equal(mtf.c5, 103);
  assert.equal(mtf.warmupUsed, 17, '마지막 20표본 = 전일 17봉 + 당일 3봉(기간 20 불변)');
  assert.ok(Math.abs(mtf.sma20_5 - (17 * 100 + 101 + 102 + 103) / 20) < 1e-9, `sma20_5=${mtf.sma20_5}`);
  assert.equal(mtf.vwap5, 102, 'VWAP5 는 당일 봉만(전일 웜업이 섞이면 100.2 가 된다)');
  assert.equal(mtf.ok, true);

  // look-ahead 0: 당일·미래 날짜 봉은 웜업으로 인정하지 않는다 → 16+3=19 < 20 → null/fail-closed
  const leaky = warm.slice(0, 16).concat([
    { t: at(540), c: 1 }, { t: at(540) + 5 * 60000, c: 1 }, { t: at(540) + 10 * 60000, c: 1 }, { t: at(540) - 3 * 3600 * 1000, c: 1 },
  ]);
  const m2 = E.computeMtf(today, { warmup5m: leaky });
  assert.equal(m2.warmupAvailable, 16, '당일 봉 3개는 배제');
  assert.equal(m2.sma20_5, null);
  assert.equal(m2.ok, false);

  // 당일 완성 5분봉이 없으면(형성 중 봉만) 웜업 20개가 있어도 c5 없음 → 신호 없음(기존과 동일)
  const m3 = E.computeMtf(today.slice(0, 4), { warmup5m: warm });
  assert.equal(m3.completeBuckets, 0);
  assert.equal(m3.c5, null);
  assert.equal(m3.ok, false);
});

test('[M1] fetchPrevTradingDay5mBars: 연말 휴장·주말 건너뛰고 직전 거래일 5분봉 확보 — 하루 캐시', async () => {
  const nowMs = kstMs(2027, 1, 4, 9, 16); // 2027-01-04(월) 09:16 KST — 12-31·01-01 휴장 + 주말 낀 개장일
  const store = kv({ kis_token_live: { token: 'tok', expiresAt: Date.now() + 3600_000 } });
  const env = { LEARNING_KV: store, KIS_LIVE_APP_KEY: 'k', KIS_LIVE_APP_SECRET: 's', KIS_LIVE_ACCOUNT_NO: '12345678-01' };
  const seenDates = [];
  const orig = globalThis.fetch;
  globalThis.fetch = async function (url) {
    if (this !== undefined && this !== globalThis) throw new TypeError('Illegal invocation');
    const u = new URL(String(url));
    const d = u.searchParams.get('FID_INPUT_DATE_1');
    seenDates.push(d);
    if (d === '20261230') {
      const out2 = [];
      for (let k = 0; k < 30; k++) { // 2026-12-30 09:00~09:29 (30봉 → 완성 5분봉 6개)
        const mm = 540 + k;
        const hhmm = `${String(Math.floor(mm / 60)).padStart(2, '0')}${String(mm % 60).padStart(2, '0')}00`;
        out2.push({ stck_bsop_date: '20261230', stck_cntg_hour: hhmm, stck_oprc: String(10000 + k), stck_hgpr: String(10010 + k), stck_lwpr: String(9990 + k), stck_prpr: String(10000 + k), cntg_vol: '10' });
      }
      return new Response(JSON.stringify({ rt_cd: '0', output2: out2 }), { status: 200 });
    }
    return new Response(JSON.stringify({ rt_cd: '0', output2: [] }), { status: 200 }); // 휴장일 → 빈 응답
  };
  try {
    const r = await E.fetchPrevTradingDay5mBars('123456', env, { nowMs });
    assert.ok(r, '휴장 직후에도 직전 거래일 웜업을 확보해야 한다');
    assert.equal(r.dateKey, '2026-12-30');
    assert.equal(r.bars.length, 6);
    assert.ok(r.bars.every((b) => E.kstDateKey(b.t) === '2026-12-30'), '전일 봉만 — 당일 봉 혼입 0');
    assert.ok(!seenDates.includes('20270103') && !seenDates.includes('20270102'), '주말은 조회하지 않는다');
    assert.ok(seenDates.includes('20270101') && seenDates.includes('20261231'), '휴장일(빈 응답)은 건너뛰고 더 이전 거래일을 찾는다');
    assert.ok(!seenDates.includes('20270104'), '당일 날짜는 조회하지 않는다');
    assert.equal(store.readJson('paper_candle:bars5m_prev:2027-01-04:123456').bars5m.length, 6);
    for (const k of store.writes) assert.ok(k.startsWith('paper_candle:'), `KV key leak: ${k}`);
    // 두 번째 호출은 하루 캐시에서(추가 KIS 호출 0)
    const before = seenDates.length;
    const r2 = await E.fetchPrevTradingDay5mBars('123456', env, { nowMs: nowMs + 60_000 });
    assert.equal(r2.cached, true);
    assert.equal(r2.dateKey, '2026-12-30');
    assert.equal(seenDates.length, before);
  } finally { globalThis.fetch = orig; }
});

test('[M1] processSymbolTick: 전일 5분봉 웜업으로 09:15 에도 F8 조기 통과 — 웜업 없으면 기존처럼 차단', () => {
  const today = m1TodayBars();
  const nowMs = at(540 + 14) + 60_000 + 10_000; // 09:15:10 KST — 09:14 봉 확정
  const warm = m1Warmup(1);

  const l0 = E.createDayLedger('2026-12-29');
  const r0 = E.processSymbolTick(tickArgs(l0, today, { nowMs, dailyMa20GapPct: 25 }));
  assert.equal(r0.action, 'HOLD');
  assert.ok(r0.failed.includes('F8'), '웜업 없이는 완성 5분봉 3개 → F8 차단(기존 09:05~10:39 0건 구조)');
  assert.equal(r0.filterChecks.F8, false);

  const l1 = E.createDayLedger('2026-12-29');
  const r1 = E.processSymbolTick({ ...tickArgs(l1, today, { nowMs, dailyMa20GapPct: 25 }), warmup5m: warm });
  assert.equal(r1.filterChecks.F8, true, '전일 웜업으로 SMA20_5 확보 → F8 통과');
  assert.ok(!r1.failed.includes('F8'));
  assert.equal(r1.mtfWarmupUsed, 17);
  assert.equal(r1.mtfWarmupVersion, 1);
  assert.equal(l1.mtfWarmupVersion, 1, '원장에 규칙 버전 기록');
  assert.equal(l1.engineVersion, '1.1.0');
});

test('[M1] runPaperCandleTick: 웜업 주입·거래/원장/메타 mtfWarmupVersion 기록 · 상태 게이트 코호트 분리', async () => {
  const store = kv({});
  const env = { LEARNING_KV: store };
  const today = m1TodayBars();
  const nowMs = at(540 + 14) + 70_000; // 09:15:10 KST
  const deps = {
    fetchQuote: async () => ({ ...TEST_QUOTE, price: 10200 }),
    fetchMinuteBars: async () => ({ source: 'kis', bars: today }),
    fetchSpreadPct: async () => 0.05,
    fetchDailySma20Gap: async () => 6.0,
    fetchPrev5mBars: async () => ({ dateKey: '2026-12-28', bars: m1Warmup(1), source: 'kis' }),
  };
  const out = await E.runPaperCandleTick(env, { codes: ['123456'], nowMs, deps, trigger: 'test' });
  assert.equal(out.ok, true);
  assert.equal(out.results[0].mtfWarmupBars, 20);
  assert.equal(out.results[0].mtfWarmupUsed, 17);
  assert.equal(out.results[0].mtfWarmupVersion, 1);
  assert.ok(!(out.results[0].failed || []).includes('F8'), 'F8 조기 통과');
  const ledger = store.readJson('paper_candle:ledger:2026-12-29');
  assert.equal(ledger.mtfWarmupVersion, 1);
  assert.equal(ledger.engineVersion, '1.1.0');
  const meta = store.readJson('paper_candle:meta');
  assert.equal(meta.mtfWarmupVersion, 1);
  assert.equal(meta.mtfWarmupSinceMs, nowMs);
  for (const k of store.writes) assert.ok(k.startsWith('paper_candle:'), `KV key leak: ${k}`);

  // BUY→SELL 거래 기록에도 규칙 버전이 남는다
  const l = E.createDayLedger('2026-12-29');
  const { bars } = p1Scenario();
  const buy = E.processSymbolTick(tickArgs(l, bars));
  assert.equal(buy.action, 'BUY');
  assert.equal(buy.position.mtfWarmupVersion, 1);
  const sell = E.processSymbolTick(tickArgs(l, [...bars, mk(540 + 123, 10180, 10190, 10040, 10050, 150)], { nowMs: at(664) + 10_000, quote: { ...TEST_QUOTE, price: 10050 } }));
  assert.equal(sell.action, 'SELL');
  assert.equal(sell.trade.mtfWarmupVersion, 1, '거래 기록에 규칙 버전(fmt)');
  assert.equal(sell.trade.engineVersion, '1.1.0');

  // 거래 인덱스에 v1.0.0(웜업 이전·필드 없음) 거래 2건 + 신규 코호트 1건이 섞인 상황
  const legacyA = { ...sell.trade, id: 'legacy-1' };
  delete legacyA.mtfWarmupVersion;
  const legacyB = { ...legacyA, id: 'legacy-2', exitAtMs: 5 };
  store.data.set('paper_candle:trades_index', JSON.stringify([legacyA, legacyB, sell.trade]));
  store.data.set('paper_candle:meta', JSON.stringify({ startedAtMs: at(540) - 3 * 24 * 3600 * 1000, mtfWarmupVersion: 1, mtfWarmupSinceMs: nowMs, tickCount: 3 }));
  let captured = null;
  const jsonResponse = (obj, status = 200) => { captured = { obj, status }; return { obj, status }; };
  const realNow = Date.now;
  Date.now = () => nowMs;
  try {
    await E.handlePaperCandleStatus(new Request('https://worker.test/api/paper-candle/status'), env, jsonResponse);
  } finally { Date.now = realNow; }
  const st = captured.obj;
  assert.equal(st.ok, true);
  assert.equal(st.version, '1.1.0');
  assert.equal(st.stats.trades, 3, '전체 가상 원장 통계(stats)는 그대로');
  assert.equal(st.gate.trades, 1, '게이트는 mtfWarmupVersion=1 코호트만 집계 — 기존 2건과 합산 금지');
  assert.equal(st.ruleset.mtfWarmupVersion, 1);
  assert.equal(st.ruleset.cohortTrades, 1);
  assert.equal(st.ruleset.legacyTradesExcluded, 2);
  assert.equal(st.gate.observationDays, 1, '관찰일수도 새 코호트 시작(mtfWarmupSinceMs)부터');
  assert.ok(st.gate.progressLabel.startsWith('1/30건'));
  assert.equal(st.meta.mtfWarmupVersion, 1);
});
