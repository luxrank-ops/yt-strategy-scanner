// strategy-lab/tests/signals-canon.test.mjs — 정통 퀀트 원형 12개 신호·청산 모듈 테스트 (2026-12-27)
// - 정의 파일 검증 · 정규화 · 지표 확장(RSI2·IBS·스퀴즈·교차단면·벤치마크 국면·거래소 달력 월말)
// - 룩어헤드 차단(신호 i봉 종가 → 체결 i+1봉 시가 / 장중 스톱 진입) · 손절 우선 · 예약 시가 청산 · 비용 차감
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import {
  CANON_TYPES, CANON_DEFAULTS, isCanonType, normalizeCanonParams, ensureCanonExtras, attachCanonFeatures,
  isMonthEnd, evalCanonEntry, evalCanonExit, evalCanonSignal, simulateCanonSymbol, minerviniTemplate,
} from '../src/signals-canon.mjs';
import { buildIndicatorSeries } from '../src/indicators.mjs';
import { preparePriceData, simulateSymbol, computeMetrics } from '../src/backtest.mjs';
import { lookaheadViolations } from '../src/redteam.mjs';
import { loadCanonCandidates } from '../src/canon-eval.mjs';
import { syntheticBars, makePriceJson, TEST_ROOT } from './helpers.mjs';

const upInd = () => buildIndicatorSeries(syntheticBars({ days: 380, drift: 0.0022, vol: 0.008, seed: 13 }));

test('정통 원형 12개 정의 파일: id 중복 없음 · CANON_TYPES 12개 · 출처·원 규칙·프록시 한계 필수', async () => {
  assert.equal(CANON_TYPES.length, 12);
  assert.equal(new Set(CANON_TYPES).size, 12);
  const doc = JSON.parse(await readFile(path.join(TEST_ROOT, 'candidates', 'quant-canon-12.json'), 'utf8'));
  const { candidates, issues } = loadCanonCandidates(doc);
  assert.equal(issues.length, 0, JSON.stringify(issues));
  assert.equal(candidates.length, 12);
  assert.deepEqual(candidates.map((c) => c.id), ['CQ01', 'CQ02', 'CQ03', 'CQ04', 'CQ05', 'CQ06', 'CQ07', 'CQ08', 'CQ09', 'CQ10', 'CQ11', 'CQ12']);
  for (const c of candidates) {
    assert.ok(isCanonType(c.params.signalType), c.id);
    assert.ok(CANON_TYPES.includes(c.family), c.id);
    assert.ok(c.source && c.source.title && c.source.author, `${c.id} 출처 누락`);
    assert.ok(typeof c.originalRule === 'string' && c.originalRule.length > 30, `${c.id} 원 규칙 누락`);
    assert.ok(typeof c.dailyProxy === 'string' && c.dailyProxy.length > 30, `${c.id} 일봉 프록시 누락`);
    assert.ok(Array.isArray(c.limitations) && c.limitations.length >= 1, `${c.id} 한계 누락`);
    assert.equal(c.breakevenMode, 'realizedPayoff');
    assert.equal(c.params.breakevenMode, 'realizedPayoff');
  }
  // 12개 signalType 이 서로 다르다(구조적 다양성)
  assert.equal(new Set(candidates.map((c) => c.params.signalType)).size, 12);
});

test('normalizeCanonParams: 알 수 없는 타입 · 범위 밖 숫자 클램프 · 화이트리스트 밖 필드 제거', () => {
  const bad = normalizeCanonParams({ signalType: 'NOT_A_TYPE', k: 99 });
  assert.equal(bad.params.signalType, 'CANON_RSI2');
  assert.ok(bad.issues.length >= 1);
  const r = normalizeCanonParams({ signalType: 'canon_rsi2', rsi2Max: 500, exitSma: 0, hack: 'x' });
  assert.equal(r.params.signalType, 'CANON_RSI2');
  assert.ok(r.params.rsi2Max <= 30 && r.params.exitSma >= 2);
  assert.equal(r.params.hack, undefined);
  assert.equal(r.params.canon, true);
  for (const t of CANON_TYPES) {
    const n = normalizeCanonParams({ signalType: t });
    assert.deepEqual(Object.keys(CANON_DEFAULTS[t]).every((k) => Number.isFinite(n.params[k])), true, t);
  }
});

test('ensureCanonExtras: RSI2·IBS·TTM 스퀴즈·선형회귀 모멘텀·ROC126/252 — 룩어헤드 없는 i시점 지표', () => {
  const ind = upInd();
  const ex = ensureCanonExtras(ind);
  assert.equal(ex.rsi2.length, ind.n);
  assert.equal(ex.roc252[251], null, 'ROC252는 252봉 전까지 미정의');
  assert.ok(Number.isFinite(ex.roc252[300]));
  for (let i = 250; i < ind.n; i++) {
    if (ex.rsi2[i] !== null) assert.ok(ex.rsi2[i] >= 0 && ex.rsi2[i] <= 100);
    if (ex.ibs[i] !== null) assert.ok(ex.ibs[i] >= 0 && ex.ibs[i] <= 1);
    if (ex.squeezeOn[i] !== null) assert.equal(typeof ex.squeezeOn[i], 'boolean');
  }
  assert.ok(Number.isFinite(ex.ttmMomentum[300]), 'TTM 모멘텀(20봉 선형회귀 적합값)이 워밍업 후 계산됨');
  // IBS 정의: (close−low)/(high−low)
  const i = 300;
  const ibs = (ind.close[i] - ind.low[i]) / (ind.high[i] - ind.low[i]);
  assert.ok(Math.abs(ex.ibs[i] - ibs) < 1e-9);
  // 캐시 동일성
  assert.equal(ensureCanonExtras(ind), ex);
});

test('attachCanonFeatures: 벤치마크 국면(SMA200 상회) · 교차단면 ROC252 백분위 · 거래소 달력 월말 부착', () => {
  const barsA = syntheticBars({ days: 420, drift: 0.0018, vol: 0.01, seed: 1 });
  const barsB = syntheticBars({ days: 420, drift: 0.0004, vol: 0.01, seed: 2 });
  const barsC = syntheticBars({ days: 420, drift: -0.0006, vol: 0.01, seed: 3 });
  const bench = syntheticBars({ days: 420, drift: 0.001, vol: 0.006, seed: 9 });
  const pj = makePriceJson({ 'AAA.KS': barsA, 'BBB.KS': barsB, 'CCC.KS': barsC, 'DDD': barsA.map((b) => [b[0], b[1] * 10, b[2] * 10, b[3] * 10, b[4] * 10, b[5]]), '^KS11': bench, '^GSPC': bench });
  const pd = preparePriceData(pj);
  const info = attachCanonFeatures(pd);
  assert.equal(info.universe, 4);
  assert.equal(info.hasKRBench, true);
  const ind = pd.series['AAA.KS'].ind;
  const ex = ensureCanonExtras(ind);
  assert.equal(ex.benchRiskOn.length, ind.n);
  assert.equal(typeof ex.benchRiskOn[ind.n - 1], 'boolean');
  assert.ok(ex.roc252RankPct[ind.n - 1] !== null && ex.roc252RankPct[ind.n - 1] >= 0 && ex.roc252RankPct[ind.n - 1] <= 100);
  assert.equal(typeof ex.calMonthEnd[ind.n - 1], 'boolean');
  // 월말 판정: 벤치마크 달력에서 다음 거래일의 월이 바뀌는 날만 true
  let monthEnds = 0;
  for (let i = 0; i < ind.n - 1; i++) {
    if (ex.calMonthEnd[i]) { monthEnds++; assert.notEqual(ind.dates[i].slice(0, 7), pd.series['^KS11'].ind.dates[pd.series['^KS11'].ind.dates.indexOf(ind.dates[i]) + 1]?.slice(0, 7) ?? ind.dates[i + 1].slice(0, 7)); }
  }
  assert.ok(monthEnds >= 12, `월말이 12회 이상이어야 함 (got ${monthEnds})`);
  assert.equal(isMonthEnd(ind, ind.n - 1), ex.calMonthEnd[ind.n - 1] === true);
  // 멱등
  const info2 = attachCanonFeatures(pd);
  assert.deepEqual(info2, info);
});

test('evalCanonEntry: RSI-2(200일선 위 & RSI2<10) · Double-7(7일 종가 신저가) · Turtle(55일 돌파+2N) · Faber/TSMOM/GEM 월말', () => {
  const ind = upInd();
  const ex = ensureCanonExtras(ind);
  const i = 300;
  ind.close[i] = ind.sma200[i] + 5;
  ex.rsi2[i] = 5;
  const rsi2 = normalizeCanonParams({ signalType: 'CANON_RSI2' }).params;
  const e = evalCanonEntry(ind, i, rsi2);
  assert.equal(e.mode, 'next_open'); assert.equal(e.riskUnit, 'atr1');
  assert.equal(evalCanonSignal(ind, i, rsi2), true);
  ex.rsi2[i] = 15;
  assert.equal(evalCanonEntry(ind, i, rsi2), null, 'RSI2<10 미충족이면 신호 없음');

  // Double 7: 7일 종가 최저(오늘 포함) & 종가>SMA200
  const d7 = normalizeCanonParams({ signalType: 'CANON_DOUBLE7' }).params;
  for (let k = i - 6; k <= i; k++) ind.close[k] = 100 + (k - (i - 6));
  ind.close[i] = 90; ind.sma200[i] = 80;
  assert.ok(evalCanonEntry(ind, i, d7));
  ind.close[i] = 120; // 7일 최고 → 신호 아님
  assert.equal(evalCanonEntry(ind, i, d7), null);

  // Turtle: 종가 > 직전 55일 고가 + ATR20 존재 → 손절 2N(atr_points)
  const tu = normalizeCanonParams({ signalType: 'CANON_TURTLE' }).params;
  ind.close[i] = ind.high55Prev[i] * 1.01;
  ex.atr20[i] = 2.5;
  const et = evalCanonEntry(ind, i, tu);
  assert.equal(et.stop.mode, 'atr_points'); assert.equal(et.stop.mult, 2); assert.equal(et.stop.atrVal, 2.5); assert.equal(et.riskUnit, 'stop');

  // 월간 전략: 월말이 아니면 신호 없음
  const fab = normalizeCanonParams({ signalType: 'CANON_FABER_TIMING' }).params;
  ind.close[i] = ind.sma200[i] + 10;
  assert.equal(evalCanonEntry(ind, i, fab), null, '월말이 아니면 Faber 신호 없음');
  // 가격 일자 기반 fallback 월말 판정(달력 정보만)
  let lastIdx = -1;
  for (let k = 260; k < ind.n; k++) if (ind.dates[k].slice(0, 7) !== ind.dates[k - 1].slice(0, 7)) { lastIdx = k - 1; break; }
  assert.ok(lastIdx > 250 && isMonthEnd(ind, lastIdx) === true);
  ind.close[lastIdx] = ind.sma200[lastIdx] + 10;
  assert.ok(evalCanonEntry(ind, lastIdx, fab), '월말 & 종가>SMA200 이면 Faber 신호');
  ex.roc252[lastIdx] = 5;
  const ts = normalizeCanonParams({ signalType: 'CANON_TSMOM' }).params;
  assert.ok(evalCanonEntry(ind, lastIdx, ts), '월말 & ROC252>0 이면 TSMOM 신호');
});

test('evalCanonExit: RSI2(종가>SMA5) · Turtle(20일 저점) · IBS(0.8 초과) · Double7(7일 고점) 청산 신호 → next_open', () => {
  const ind = upInd();
  const ex = ensureCanonExtras(ind);
  const j = 320;
  const rsi2 = normalizeCanonParams({ signalType: 'CANON_RSI2' }).params;
  ind.sma5[j] = ind.close[j] - 1;
  assert.deepEqual(evalCanonExit(ind, j, { entryIdx: 300, leg: null }, rsi2), { when: 'next_open', reason: 'RSI2_EXIT_SMA5' });
  ind.sma5[j] = ind.close[j] + 1;
  assert.equal(evalCanonExit(ind, j, { entryIdx: 300, leg: null }, rsi2), null);

  const ibs = normalizeCanonParams({ signalType: 'CANON_IBS' }).params;
  ex.ibs[j] = 0.9;
  assert.equal(evalCanonExit(ind, j, { entryIdx: 300 }, ibs).reason, 'IBS_OVERBOUGHT');
  ex.ibs[j] = 0.5;
  assert.equal(evalCanonExit(ind, j, { entryIdx: 300 }, ibs), null);

  const tu = normalizeCanonParams({ signalType: 'CANON_TURTLE' }).params;
  ex.low20Prev[j] = ind.close[j] + 1;
  assert.equal(evalCanonExit(ind, j, { entryIdx: 300 }, tu).reason, 'TURTLE_LOW_EXIT');

  const d7 = normalizeCanonParams({ signalType: 'CANON_DOUBLE7' }).params;
  for (let k = j - 6; k <= j; k++) ind.close[k] = 100;
  ind.close[j] = 110;
  assert.equal(evalCanonExit(ind, j, { entryIdx: 300 }, d7).reason, 'DOUBLE7_HIGH_EXIT');

  // CQ02 변동성 돌파는 진입 당일에만 당일 종가 청산
  const vb = normalizeCanonParams({ signalType: 'CANON_VOLATILITY_BREAKOUT' }).params;
  assert.deepEqual(evalCanonExit(ind, 300, { entryIdx: 300 }, vb), { when: 'close', reason: 'SAME_DAY_CLOSE' });
  assert.equal(evalCanonExit(ind, 301, { entryIdx: 300 }, vb), null);
});

test('simulateCanonSymbol(CQ02): 장중 매수스톱 = 시가 + k×전일레인지 체결 · 미달이면 취소 · 당일 종가 청산 · 비용 차감', () => {
  // 합성 일봉으로 직접 시나리오 구성
  const days = 40;
  const dates = Array.from({ length: days }, (_, k) => `2025-01-${String((k % 28) + 1).padStart(2, '0')}`);
  const flat = () => { const a = new Array(days).fill(100); return a; };
  const ind = {
    n: days, dates,
    open: flat(), high: flat(), low: flat(), close: flat(), vol: flat(),
    sma5: flat(), sma20: flat(), sma50: flat(), sma200: flat(), ema20: flat(), ema50: flat(), rsi14: flat(), atr14: flat(2), atrPct: flat(2),
    adx14: flat(20), avgVol20: flat(), macdHist: flat(0), bbUpper: flat(105), bbLower: flat(95), bbWidthPctile252: flat(20),
    high20Prev: flat(99), high55Prev: flat(99), high120Prev: flat(99), low14: flat(98), high14: flat(102), high252: flat(110),
    stochK14: flat(50), roc20: flat(1), roc60: flat(2), vol20AnnualPct: flat(15),
  };
  // i=10 신호일: 레인지 = high−low = 2 (100~102) → 다음날 트리거 = open(11) + 0.5*2
  ind.high[10] = 102; ind.low[10] = 100; ind.close[10] = 101;
  ind.open[11] = 100; ind.high[11] = 102; ind.low[11] = 99.5; ind.close[11] = 101.5; // 고가 102 ≥ 트리거 101 → 체결가 101
  const p = { ...normalizeCanonParams({ signalType: 'CANON_VOLATILITY_BREAKOUT' }).params, id: 'CQ02' };
  const trades = simulateCanonSymbol(ind, p, { symbol: 'TEST', market: 'KR', startIdx: 5, endIdx: 30 });
  assert.equal(trades.length, 1);
  const t = trades[0];
  assert.equal(t.signalIdx, 10); assert.equal(t.entryIdx, 11);
  assert.ok(t.entryIdx >= t.signalIdx + 1, '룩어헤드 차단: 체결 ≥ 신호+1봉');
  assert.equal(t.entryPrice, 101);
  assert.equal(t.exitIdx, 11); assert.equal(t.exitPrice, 101.5); assert.equal(t.exitReason, 'SAME_DAY_CLOSE');
  assert.ok(Math.abs(t.grossRetPct - (101.5 / 101 - 1) * 100) < 1e-3);
  assert.ok(Math.abs(t.retPct - (t.grossRetPct - 0.41)) < 0.01, 'KR 왕복 비용 0.41% 차감');
  assert.ok(t.stopPct > 0 && Number.isFinite(t.retR));
  assert.equal(lookaheadViolations(trades).length, 0);

  // 고가가 트리거 미달이면 주문 취소 → 거래 없음
  ind.high[11] = 100.9;
  const none = simulateCanonSymbol(ind, p, { symbol: 'TEST', market: 'KR', startIdx: 5, endIdx: 30 });
  assert.equal(none.length, 0);
});

test('simulateCanonSymbol(RSI2): 신호 i봉 종가 → i+1 시가 진입, 종가>SMA5 → j+1 시가 청산, 진입일 장중 손절 없음(무손절 규칙)', () => {
  const ind = upInd();
  const ex = ensureCanonExtras(ind);
  const p = { ...normalizeCanonParams({ signalType: 'CANON_RSI2' }).params, id: 'CQ03' };
  // 신호: i=300에서 RSI2<10 & 종가>SMA200
  const i = 300;
  // 확실히 신호가 나도록 지표 조작(자연 신호가 섞이지 않게 rsi2를 전부 50으로 초기화)
  for (let k = 240; k <= 330; k++) ex.rsi2[k] = 50;
  ex.rsi2[i] = 5;
  for (let k = i; k <= 320; k++) ind.sma5[k] = ind.close[k] - 1000; // SMA5가 항상 아래 → 청산 안 됨
  ind.sma200[i] = ind.close[i] - 1000;
  // 301(진입일)은 종가<SMA5로 보유, j=302에서 종가>SMA5 → j+1=303 시가 청산
  ind.sma5[301] = ind.close[301] + 1000;
  ind.sma5[302] = ind.close[302] - 1;
  const trades = simulateCanonSymbol(ind, p, { symbol: 'TEST', market: 'KR', startIdx: 240, endIdx: 330 });
  assert.equal(trades.length, 1);
  const t = trades[0];
  assert.equal(t.signalIdx, i);
  assert.equal(t.entryIdx, i + 1);
  assert.equal(t.entryPrice, +ind.open[i + 1].toFixed(4));
  assert.equal(t.exitIdx, 303);
  assert.equal(t.exitPrice, +ind.open[303].toFixed(4));
  assert.equal(t.exitReason, 'RSI2_EXIT_SMA5');
  assert.equal(t.exitReason === 'STOP' || t.exitReason === 'STOP_GAP', false);
  assert.equal(lookaheadViolations(trades).length, 0);
});

test('simulateCanonSymbol: 같은 봉에서 손절·청산신호가 겹치면 손절 먼저(보수적) · 예약된 시가 청산은 다음날 장중 손절보다 우선', () => {
  const ind = upInd();
  const ex = ensureCanonExtras(ind);
  const p = { ...normalizeCanonParams({ signalType: 'CANON_MINERVINI' }).params, id: 'CQ09' };
  for (let k = 0; k < ind.n; k++) { ind.sma50[k] = ind.close[k] - 1000; ex.sma150[k] = ind.close[k] - 1500; ind.sma200[k] = ind.close[k] - 2000; }
  ind.sma200[300] = ind.sma200[279] + 10; // 200일선 상승 조건 충족(50일선 > 150일선 > 200일선)
  for (let k = 0; k < ind.n; k++) ex.roc252RankPct[k] = k >= 300 ? 90 : 10; // 300 이전에는 RS 조건 미충족
  const lo = 260, hi = 299;
  // 300: 템플릿 8조건 충족 + 20일 고점 돌파
  ind.close[300] = ind.high20Prev[300] + 1;
  const tpl = minerviniTemplate(ind, 300, p);
  assert.equal(tpl, true, 'Minervini 템플릿 8조건 충족');

  // (a) 진입일(=301) 장중 저가가 손절가(entry*0.92) 이하 → STOP 우선
  ind.open[301] = 100; ind.high[301] = 101; ind.low[301] = 80; ind.close[301] = 95;
  const a = simulateCanonSymbol(ind, p, { symbol: 'T', market: 'US', startIdx: 280, endIdx: 302 });
  assert.equal(a.length, 1); assert.equal(a[0].entryIdx, 301); assert.equal(a[0].exitReason, 'STOP');
  assert.ok(Math.abs(a[0].exitPrice - 92) < 1e-6, '손절가 = 진입가×(1−8%)');
  assert.ok(Math.abs(a[0].retPct - ((92 / 100 - 1) * 100 - 0.23)) < 0.01, 'US 왕복 비용 0.23%');

  // (b) 301·302 정상, 302 종가 < SMA50 → 303 시가 청산 예약. 303 시가가 손절가 아래로 갭해도
  //     "예약된 시가 청산"이 장중 손절 처리보다 먼저 실행돼야 한다.
  ind.low[301] = 99; ind.high[301] = 101; ind.close[301] = 100; ind.sma50[301] = 90; // 301 정상 보유(종가 > SMA50, 저가 > 손절가)
  ind.open[302] = 100; ind.high[302] = 101; ind.low[302] = 98; ind.close[302] = 99;
  ind.sma50[302] = 100; // 99 < 100 → 302 종가 청산 신호 → 303 시가 청산 예약
  ind.open[303] = 80; ind.high[303] = 85; ind.low[303] = 75; ind.close[303] = 82; // 시가 80 < 손절가 92
  const b = simulateCanonSymbol(ind, p, { symbol: 'T', market: 'US', startIdx: 280, endIdx: 304 });
  assert.equal(b.length, 1);
  assert.equal(b[0].exitIdx, 303);
  assert.equal(b[0].exitPrice, 80, '예약된 시가 청산은 시가(80)로 체결 — STOP_GAP(92) 아님');
  assert.equal(b[0].exitReason, 'MINERVINI_BELOW_SMA50');
});

test('backtest.runBacktest 통합: CANON_* 은 simulateCanonSymbol 로 위임되고 모든 거래가 룩어헤드 위반 0', () => {
  const bars = syntheticBars({ days: 420, drift: 0.002, vol: 0.012, seed: 21 });
  const dip = syntheticBars({ days: 420, drift: 0.0015, vol: 0.02, seed: 22 });
  const bench = syntheticBars({ days: 420, drift: 0.001, vol: 0.008, seed: 23 });
  const pj = makePriceJson({ 'AAA.KS': bars, 'BBB.KS': dip, '^KS11': bench, '^GSPC': bench });
  const pd = preparePriceData(pj);
  attachCanonFeatures(pd);
  const ind = pd.series['AAA.KS'].ind;
  const ex = ensureCanonExtras(ind);
  for (let k = 0; k < ind.n; k++) { ind.sma200[k] = ind.close[k] * 0.8; ex.rsi2[k] = 50; }
  ex.rsi2[300] = 3; ex.rsi2[340] = 3;
  for (let k = 300; k <= 360; k++) ind.sma5[k] = ind.close[k] * 1.001; // 청산 신호 없음
  const p = { ...normalizeCanonParams({ signalType: 'CANON_RSI2' }).params, id: 'CQ03' };
  // simulateSymbol 이 정통 전용 시뮬레이터로 위임되는지
  const direct = simulateSymbol(ind, p, { symbol: 'AAA.KS', market: 'KR', startIdx: 250, endIdx: 360 });
  assert.ok(direct.length >= 1);
  assert.equal(direct[0].canonLeg, 'rsi2');
  assert.equal(lookaheadViolations(direct).length, 0);
  // computeMetrics 호환
  const m = computeMetrics(direct, { startDate: ind.dates[250], endDate: ind.dates[360] });
  assert.equal(m.trades, direct.length);
  assert.ok(Number.isFinite(m.expectancyR) && Number.isFinite(m.winRatePct) && Number.isFinite(m.expectancyPct));
});

test('실데이터 스냅샷 회귀: 37종목 5년 캐시로 RSI2·Turtle 신호가 실제 발생하고 룩어헤드 위반 0', async () => {
  const pj = JSON.parse(await readFile(path.join(TEST_ROOT, 'data', 'prices', 'prices-5y-expanded.json'), 'utf8'));
  const pd = preparePriceData(pj);
  attachCanonFeatures(pd);
  for (const [type, id] of [['CANON_RSI2', 'CQ03'], ['CANON_TURTLE', 'CQ04'], ['CANON_DUAL_MOMENTUM', 'CQ01'], ['CANON_SQUEEZE_TTM', 'CQ08']]) {
    const p = { ...normalizeCanonParams({ signalType: type }).params, id };
    let total = 0;
    for (const sym of pd.universe.slice(0, 8)) {
      const ind = pd.series[sym].ind;
      const trades = simulateCanonSymbol(ind, p, { symbol: sym, market: pd.series[sym].market, startIdx: 260, endIdx: ind.n - 1 });
      total += trades.length;
      assert.equal(lookaheadViolations(trades).length, 0, `${id} 룩어헤드 위반`);
      for (const t of trades) {
        assert.ok(Number.isFinite(t.retPct) && Number.isFinite(t.retR) && t.stopPct > 0, `${id} 지표 이상`);
        assert.ok(t.entryIdx >= t.signalIdx + 1);
      }
    }
    assert.ok(total >= 1, `${id}: 실데이터에서 거래가 1건 이상 발생해야 함`);
  }
});
