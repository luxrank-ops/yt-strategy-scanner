// tests/paper-candle-arena.test.mjs — [v22.20] A안 페이퍼 캔들 Arena 장후 진단·가설 생성기 회귀 테스트
//  1) buildPaperDigest: 그날 청산 0건 → 호출 스킵 · 정상 집계(≤3k tokens · 계좌/키/잔고 제외) · trades index 병합
//  2) validateArenaHypotheses: 잘못된 JSON · 미등록 키 · 범위 밖(clamp 없음) · 안전 패턴 · 상한(가설 ≤3·변형 ≤5) 거부
//  3) runPaperCandleArenaDaily: 0건 스킵 · 월 상한 $2.00 차단 · 402 즉시 중단(재시도 0·플래그) · 정상 → 제안 KV 저장
//  4) 모델 선택(평일 gemini-3.8-flash · 금요일 claude-opus-5-6 · env 오버라이드) · max_tokens 필수 · 타임아웃 20s
//  5) 격리 정적 검증: trade-engine.js import 0 · 실주문 경로 0 · paper_candle:arena:* KV 전용 · 크론 연결
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import worker from '../workers/yt-strategy-extractor/src/index.js';
import * as A from '../workers/yt-strategy-extractor/src/paper-candle-arena.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const SRC = join(ROOT, 'workers/yt-strategy-extractor/src');
const originalFetch = globalThis.fetch;

/** KST 일시 → epoch ms */
const kst = (y, mo, d, hh = 0, mi = 0) => Date.UTC(y, mo - 1, d, hh, mi) - 9 * 3600 * 1000;

const DAY_WED = '2026-12-30'; // 수요일
const NOW_WED_1540 = kst(2026, 12, 30, 15, 40);
const DAY_FRI = '2027-01-01'; // 금요일
const NOW_FRI_1540 = kst(2027, 1, 1, 15, 40);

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

function sampleTrade(over = {}) {
  const entryMs = kst(2026, 12, 30, 14, 5);
  const exitMs = kst(2026, 12, 30, 14, 11);
  return {
    id: 'pc-010140-20261230-1', code: '010140', name: '삼성중공업', date: DAY_WED,
    pattern: 'P3', breakoutIndex: 100, qty: 4,
    entryAtMs: entryMs, entryAtKst: '2026-12-30 14:05', entryBarT: entryMs - 60000,
    signalClose: 12250, entryPrice: 12262,
    exitAtMs: exitMs, exitAtKst: '2026-12-30 14:11', exitBarT: exitMs - 60000, exitReason: 'EX2',
    exitTriggerPrice: 12210, exitPrice: 12198,
    buyAmountKrw: 49048, sellAmountKrw: 48792,
    grossPnlKrw: -160, slippageKrw: 97, feeKrw: 15, taxKrw: 88, costKrw: 200,
    netPnlKrw: -360, netReturnPct: -0.73, holdMinutes: 6, mfePct: 0.03, maePct: -0.16,
    status: 'closed', liveOrder: false,
    ...over,
  };
}

function sampleLedger(date = DAY_WED, trades = [sampleTrade()]) {
  const barT = kst(2026, 12, 30, 14, 5);
  const signals = [
    ...Array.from({ length: 5 }, (_, i) => ({ at: barT + i * 60000, barT: barT + i * 60000, code: '010140', action: 'HOLD', reason: 'no_pattern', pattern: null })),
    { at: barT, barT, code: '006800', action: 'HOLD', reason: 'filter_F8', pattern: null },
    { at: barT + 30000, barT, code: '006800', action: 'HOLD', reason: 'filter_F8', pattern: null },
    { at: barT, barT, code: '010140', action: 'BUY', reason: 'P3', pattern: 'P3' },
    { at: kst(2026, 12, 30, 14, 11), barT: kst(2026, 12, 30, 14, 11), code: '010140', action: 'SELL', reason: 'EX2', pattern: 'P3' },
  ];
  return {
    date, schema: 1, createdAt: '2026-12-30T00:00:00.000Z', updatedAt: '2026-12-30T06:00:00.000Z',
    realizedPnlKrw: trades.reduce((s, t) => s + (Number(t.netPnlKrw) || 0), 0),
    halted: false, haltedAtMs: null, haltReason: null, positions: {}, symbols: {}, trades, signals,
  };
}

function storeForDay(date = DAY_WED, trades = [sampleTrade()]) {
  return kv({
    [`paper_candle:ledger:${date}`]: sampleLedger(date, trades),
    'paper_candle:trades_index': trades,
  });
}

function arenaChatReply(content, { cost = 0.012, model = 'gemini-3.8-flash' } = {}) {
  return new Response(JSON.stringify({
    id: 'chatcmpl-test', object: 'chat.completion', model,
    choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: typeof content === 'string' ? content : JSON.stringify(content) } }],
    usage: { prompt_tokens: 900, completion_tokens: 300, total_tokens: 1200, cost },
  }), { status: 200, headers: { 'Content-Type': 'application/json' } });
}

const VALID_PROPOSAL = {
  schema: 'pc.hypotheses.v1',
  date: DAY_WED,
  noChange: false,
  diagnosis: [{
    finding: '신호 2건 모두 MFE 가 왕복비용 0.41% 미만 — 진입 신호의 비용 전 기대값이 병목',
    evidence: ['roundTripCostPct=0.41', 'stats.byExitReason.EX2.count=1', 'signalStats.holdReasons.filter_F8=2'],
    severity: 'high',
  }],
  hypotheses: [{
    id: 'H-20261230-1',
    title: '5분봉 MTF 최소 버킷 20→10 완화로 진입 가능 시각 확대',
    changeType: 'filter_param',
    targets: ['F8'],
    params: { F8_M5_MIN_BUCKETS: { from: 20, to: 10 } },
    preRegisteredVariants: [
      { id: 'v1', overrides: { F8_M5_MIN_BUCKETS: 12 } },
      { id: 'v2', overrides: { F8_M5_MIN_BUCKETS: 8 } },
    ],
    costPreExpectancyTarget: 'MFE 중앙 >= +0.45%',
    killCriteria: 'OOS trades<10 또는 2배 비용 PF<=1.0',
    rationale: 'F8 은 완성 5분봉 20개를 요구해 10:40 이전 진입이 구조적으로 0건이다',
  }],
};

async function withArenaMock(handler, fn) {
  const calls = [];
  globalThis.fetch = async (input, init = {}) => {
    const raw = typeof input === 'string' ? input : (input.url || String(input));
    const url = new URL(raw);
    if (url.hostname === 'api.arena.ai') {
      const body = JSON.parse(init.body || '{}');
      calls.push({ url: raw, method: (init.method || 'GET').toUpperCase(), headers: init.headers || {}, body });
      return handler(body, calls.length);
    }
    return new Response('', { status: 404 });
  };
  try { return await fn(calls); } finally { globalThis.fetch = originalFetch; }
}

// ────────────────────────────────────────────────────────────────────────────
// 1) buildPaperDigest
// ────────────────────────────────────────────────────────────────────────────
test('buildPaperDigest: 그날 청산 거래 0건이면 skipped(no_closed_trades) — 원장·거래 인덱스 읽기만', async () => {
  const store = kv({
    [`paper_candle:ledger:${DAY_WED}`]: sampleLedger(DAY_WED, []),
    'paper_candle:trades_index': [sampleTrade({ id: 'pc-old', date: '2026-12-29', exitAtMs: kst(2026, 12, 29, 14, 0) })],
  });
  const out = await A.buildPaperDigest({ LEARNING_KV: store }, DAY_WED);
  assert.equal(out.skipped, true);
  assert.equal(out.reason, 'no_closed_trades');
  assert.equal(store.writes.length, 0, '다이제스트 생성은 KV 쓰기를 하지 않는다');

  // 원장 자체가 없는 날도 동일하게 스킵
  const out2 = await A.buildPaperDigest({ LEARNING_KV: kv({}) }, DAY_WED);
  assert.equal(out2.skipped, true);
  assert.equal(out2.reason, 'no_closed_trades');
});

test('buildPaperDigest: 정상 집계 — pc.digest.v1 · ≤3k tokens · 계좌/키/잔고/이름 제외 · 집계 수치 포함', async () => {
  const store = storeForDay();
  const out = await A.buildPaperDigest({ LEARNING_KV: store }, DAY_WED);
  assert.equal(out.skipped, false);
  assert.equal(out.tradeCount, 1);
  const d = out.digest;
  assert.equal(d.schema, 'pc.digest.v1');
  assert.equal(d.date, DAY_WED);
  assert.equal(d.roundTripCostPct, 0.41);
  assert.equal(d.config.gate.minPF, 1.15);
  assert.equal(d.config.params.F8_M5_MIN_BUCKETS, 20);
  assert.equal(d.config.params.HARD_STOP_PCT, 3);
  assert.equal(d.trades[0].code, '010140');
  assert.equal(d.trades[0].pattern, 'P3');
  assert.equal(d.trades[0].exitReason, 'EX2');
  assert.equal(d.trades[0].signalKst, '14:05');
  assert.equal(d.trades[0].mfePct, 0.03);
  assert.equal(d.trades[0].netReturnPct, -0.73);
  assert.equal(d.signalStats.holdReasons.no_pattern, 5);
  assert.equal(d.signalStats.holdReasons.filter_F8, 2);
  assert.equal(d.signalStats.patternCounts.P3, 1);
  assert.equal(d.signalStats.entryByHourKst['14'], 1);
  assert.equal(d.stats.trades, 1);
  assert.equal(d.stats.byExitReason.EX2.count, 1);
  assert.equal(d.sampleNote.includes('trades<10'), true, '표본 10건 미만이면 잠정 진단 강제');
  assert.equal(d.constraints.proposalOnly, true);
  assert.deepEqual(d.constraints.forbidden, ['live_orders', 'auto_adopt', 'code_patch']);
  assert.ok(d.structuralFacts.length >= 2);
  // 크기 상한: ≤3k tokens(12,000 chars)
  assert.ok(out.chars <= A.ARENA_DIGEST_MAX_CHARS, `digest chars ${out.chars} > cap`);
  assert.ok(out.estTokens <= 3000, `estTokens ${out.estTokens} > 3000`);
  // 최소화: 계좌·키·잔고·종목명 등 불필요 정보 없음
  const json = JSON.stringify(d);
  for (const banned of ['account', 'accountNo', 'balance', 'API_KEY', 'apiKey', '삼성중공업', 'kis']) {
    assert.ok(!json.toLowerCase().includes(banned.toLowerCase()), `digest 에 ${banned} 가 들어가면 안 된다`);
  }
  assert.equal(d.trades[0].name, undefined);
});

test('buildPaperDigest: 거래가 많아도 다이제스트 크기는 상한(≤3k tokens) 이하로 결정론적 축약', async () => {
  const trades = Array.from({ length: 40 }, (_, i) => sampleTrade({
    id: `pc-010140-20261230-${i}`, exitAtMs: kst(2026, 12, 30, 9, 10) + i * 60000,
    entryAtMs: kst(2026, 12, 30, 9, 5) + i * 60000, entryAtKst: null,
  }));
  const store = storeForDay(DAY_WED, trades);
  const out = await A.buildPaperDigest({ LEARNING_KV: store }, DAY_WED);
  assert.equal(out.skipped, false);
  assert.equal(out.tradeCount, 40);
  assert.ok(out.tradesIncluded <= A.ARENA_DIGEST_MAX_TRADES);
  assert.ok(out.tradesIncluded >= 1);
  assert.ok(out.chars <= A.ARENA_DIGEST_MAX_CHARS);
  assert.ok(out.estTokens <= 3000);
  assert.equal(out.digest.tradesTotal, 40);
  // 가장 최근 거래 15건이 남는다(0..39 → 25..39 = 09:30..09:44)
  assert.equal(out.digest.trades[out.digest.trades.length - 1].signalKst, '09:44');
  assert.equal(out.digest.trades[0].signalKst, '09:30');
});

// ────────────────────────────────────────────────────────────────────────────
// 2) validateArenaHypotheses
// ────────────────────────────────────────────────────────────────────────────
test('validateArenaHypotheses: 정상 제안 통과 · 코드블록/앞뒤 잡문 허용(parseJsonLoose)', () => {
  const raw = '```json\n' + JSON.stringify(VALID_PROPOSAL) + '\n```';
  const out = A.validateArenaHypotheses(raw, { expectedDate: DAY_WED });
  assert.equal(out.ok, true, JSON.stringify(out.rejected));
  assert.equal(out.value.schema, 'pc.hypotheses.v1');
  assert.equal(out.value.hypotheses.length, 1);
  assert.deepEqual(out.value.hypotheses[0].params.F8_M5_MIN_BUCKETS, { from: 20, to: 10 });
  assert.equal(out.value.hypotheses[0].preRegisteredVariants.length, 2);
  assert.equal(out.value.diagnosis[0].severity, 'high');

  const loose = '설명 텍스트...\n' + JSON.stringify(VALID_PROPOSAL) + '\n끝.';
  assert.equal(A.validateArenaHypotheses(loose).ok, true);
});

test('validateArenaHypotheses: 잘못된 JSON·스키마·날짜·noChange 타입 거부', () => {
  for (const bad of ['not json at all', '', '{"schema":', null, 123, '[]']) {
    const out = A.validateArenaHypotheses(bad);
    assert.equal(out.ok, false);
    assert.equal(out.value, null);
    assert.equal(out.rejected[0].reason, 'invalid_json');
  }
  assert.equal(A.validateArenaHypotheses({ ...VALID_PROPOSAL, schema: 'other' }).rejected[0].reason, 'invalid_schema');
  assert.equal(A.validateArenaHypotheses({ ...VALID_PROPOSAL, date: '2026/12/30' }).rejected[0].reason, 'invalid_date');
  assert.equal(A.validateArenaHypotheses(VALID_PROPOSAL, { expectedDate: '2026-12-31' }).rejected[0].reason, 'date_mismatch');
  assert.equal(A.validateArenaHypotheses({ ...VALID_PROPOSAL, noChange: 'false' }).rejected[0].reason, 'invalid_noChange');
  assert.equal(A.validateArenaHypotheses({ ...VALID_PROPOSAL, extra: 1 }).rejected[0].reason, 'unknown_key:extra');
});

test('validateArenaHypotheses: 미등록 키·범위 밖 수치는 clamp 없이 거부 · from==to 거부', () => {
  const withParams = (params) => ({ ...VALID_PROPOSAL, hypotheses: [{ ...VALID_PROPOSAL.hypotheses[0], params }] });

  const unknown = A.validateArenaHypotheses(withParams({ LIVE_ORDER_MODE: { from: 0, to: 1 } }));
  assert.equal(unknown.ok, false);
  assert.match(unknown.rejected[0].reason, /^unknown_param:/);

  const outLow = A.validateArenaHypotheses(withParams({ HARD_STOP_PCT: { from: 3.0, to: 0.5 } })); // 범위 [1.0, 5.0] 밖
  assert.equal(outLow.ok, false);
  assert.equal(outLow.rejected[0].reason, 'out_of_range_to_HARD_STOP_PCT');
  assert.equal(outLow.value, null, 'clamp 하지 않고 거부');

  const outHigh = A.validateArenaHypotheses(withParams({ F8_M5_MIN_BUCKETS: { from: 20, to: 25 } })); // 범위 [5, 20] 밖
  assert.equal(outHigh.ok, false);
  assert.equal(outHigh.rejected[0].reason, 'out_of_range_to_F8_M5_MIN_BUCKETS');

  const strNum = A.validateArenaHypotheses(withParams({ F8_M5_MIN_BUCKETS: { from: '20', to: 10 } }));
  assert.equal(strNum.ok, false);
  assert.equal(strNum.rejected[0].reason, 'invalid_param_type');

  const noop = A.validateArenaHypotheses(withParams({ F8_M5_MIN_BUCKETS: { from: 20, to: 20 } }));
  assert.equal(noop.ok, false);
  assert.equal(noop.rejected[0].reason, 'param_noop');

  const extraField = A.validateArenaHypotheses(withParams({ F8_M5_MIN_BUCKETS: { from: 20, to: 10, why: 'x' } }));
  assert.equal(extraField.ok, false);
  assert.equal(extraField.rejected[0].reason, 'unknown_param_field');
});

test('validateArenaHypotheses: 안전 패턴·금지 토큰(HARD_SAFETY_PATTERNS·live_order·auto_adopt·code_patch) 거부', () => {
  const base = VALID_PROPOSAL.hypotheses[0];
  for (const token of ['tight_stop_1pct', 'target_eq_stop', 'rsi_impossible', 'live_order', 'auto_adopt', 'code_patch']) {
    const asTitle = A.validateArenaHypotheses({ ...VALID_PROPOSAL, hypotheses: [{ ...base, title: `제안 ${token} 적용` }] });
    assert.equal(asTitle.ok, false, token);
    assert.equal(asTitle.rejected[0].reason, 'forbidden_safety_pattern');
    const asRationale = A.validateArenaHypotheses({ ...VALID_PROPOSAL, hypotheses: [{ ...base, rationale: `근거: ${token}` }] });
    assert.equal(asRationale.ok, false, token);
    assert.equal(asRationale.rejected[0].reason, 'forbidden_safety_pattern');
  }
  const inDiagnosis = A.validateArenaHypotheses({ ...VALID_PROPOSAL, diagnosis: [{ finding: 'auto_adopt 필요', evidence: [], severity: 'low' }] });
  assert.equal(inDiagnosis.ok, false);
  assert.equal(inDiagnosis.rejected[0].reason, 'forbidden_safety_pattern');
});

test('validateArenaHypotheses: 가설 ≤3개 · 변형 합계 ≤5개 상한 · 변경 유형/타깃/키 화이트리스트', () => {
  const base = VALID_PROPOSAL.hypotheses[0];
  const four = Array.from({ length: 4 }, (_, i) => ({ ...base, id: `H-20261230-${i + 1}`, preRegisteredVariants: [] }));
  assert.equal(A.validateArenaHypotheses({ ...VALID_PROPOSAL, hypotheses: four }).rejected[0].reason, 'too_many_hypotheses');

  const three = Array.from({ length: 3 }, (_, i) => ({ ...base, id: `H-20261230-${i + 1}`, preRegisteredVariants: [] }));
  assert.equal(A.validateArenaHypotheses({ ...VALID_PROPOSAL, hypotheses: three }).ok, true);

  const v3 = [{ id: 'v1', overrides: { F8_M5_MIN_BUCKETS: 14 } }, { id: 'v2', overrides: { F8_M5_MIN_BUCKETS: 12 } }, { id: 'v3', overrides: { F8_M5_MIN_BUCKETS: 10 } }];
  const overVariants = [
    { ...base, id: 'H-20261230-1', preRegisteredVariants: v3 },
    { ...base, id: 'H-20261230-2', params: { F1_MAX_CHANGE_PCT: { from: 8, to: 7 } }, preRegisteredVariants: v3 },
  ];
  const outV = A.validateArenaHypotheses({ ...VALID_PROPOSAL, hypotheses: overVariants });
  assert.equal(outV.ok, false);
  assert.equal(outV.rejected[0].reason, 'too_many_variants');
  assert.equal(outV.rejected[0].index, 1);

  const badVariantRange = A.validateArenaHypotheses({ ...VALID_PROPOSAL, hypotheses: [{ ...base, preRegisteredVariants: [{ id: 'v1', overrides: { HARD_STOP_PCT: 0.5 } }] }] });
  assert.equal(badVariantRange.ok, false);
  assert.equal(badVariantRange.rejected[0].reason, 'out_of_range_HARD_STOP_PCT');

  const badVariantKey = A.validateArenaHypotheses({ ...VALID_PROPOSAL, hypotheses: [{ ...base, preRegisteredVariants: [{ id: 'v1', overrides: { FOO: 1 } }] }] });
  assert.equal(badVariantKey.ok, false);
  assert.equal(badVariantKey.rejected[0].reason, 'unknown_param:FOO');

  const badChange = A.validateArenaHypotheses({ ...VALID_PROPOSAL, hypotheses: [{ ...base, changeType: 'code_patch' }] });
  assert.equal(badChange.ok, false);
  assert.equal(badChange.rejected[0].reason, 'invalid_changeType');

  const badTarget = A.validateArenaHypotheses({ ...VALID_PROPOSAL, hypotheses: [{ ...base, targets: ['f8'] }] });
  assert.equal(badTarget.ok, false);
  assert.equal(badTarget.rejected[0].reason, 'invalid_targets');

  const badHypKey = A.validateArenaHypotheses({ ...VALID_PROPOSAL, hypotheses: [{ ...base, strategyId: 'abc' }] });
  assert.equal(badHypKey.ok, false);
  assert.equal(badHypKey.rejected[0].reason, 'unknown_key:strategyId');

  const emptyWhenChange = A.validateArenaHypotheses({ ...VALID_PROPOSAL, noChange: false, hypotheses: [] });
  assert.equal(emptyWhenChange.ok, false);
  assert.equal(emptyWhenChange.rejected[0].reason, 'no_hypotheses');

  const noChange = A.validateArenaHypotheses({ ...VALID_PROPOSAL, noChange: true, hypotheses: [] });
  assert.equal(noChange.ok, true);
  assert.equal(noChange.value.noChange, true);
});

// ────────────────────────────────────────────────────────────────────────────
// 3) runPaperCandleArenaDaily — 스킵·상한·402·정상 저장
// ────────────────────────────────────────────────────────────────────────────
test('runPaperCandleArenaDaily: 그날 청산 0건이면 Arena 호출 0회 · KV 쓰기 0', async () => {
  let fetched = 0;
  await withArenaMock(() => { fetched += 1; return arenaChatReply(VALID_PROPOSAL); }, async () => {
    const store = kv({ [`paper_candle:ledger:${DAY_WED}`]: sampleLedger(DAY_WED, []) });
    const out = await A.runPaperCandleArenaDaily({ LEARNING_KV: store, ARENA_API_KEY: 'k' }, { nowMs: NOW_WED_1540 });
    assert.equal(out.ok, true);
    assert.equal(out.skipped, 'no_closed_trades');
    assert.equal(fetched, 0, '청산 0건인 날은 Arena 를 호출하지 않는다');
    assert.equal(store.writes.length, 0);
  });
});

test('runPaperCandleArenaDaily: 월 상한 $2.00 도달 시 자동 스킵(호출 0) · 당월 누적만 차감', async () => {
  let fetched = 0;
  await withArenaMock(() => { fetched += 1; return arenaChatReply(VALID_PROPOSAL); }, async () => {
    const trades = [sampleTrade()];
    // 상한 도달
    const store = storeForDay(DAY_WED, trades);
    await store.put('paper_candle:arena:usage', JSON.stringify({ month: '2026-12', costUsd: 2.0, calls: 40 }));
    const out = await A.runPaperCandleArenaDaily({ LEARNING_KV: store, ARENA_API_KEY: 'k' }, { nowMs: NOW_WED_1540 });
    assert.equal(out.ok, true);
    assert.equal(out.skipped, 'monthly_cap');
    assert.equal(out.capUsd, 2.0);
    assert.equal(fetched, 0, '월 상한 도달 시 Arena 호출 0회');

    // 상한 직전 → 1회 호출 후 누적 2.012 → 다음 날 같은 달은 스킵
    const store2 = storeForDay(DAY_WED, trades);
    await store2.put('paper_candle:arena:usage', JSON.stringify({ month: '2026-12', costUsd: 1.99, calls: 39 }));
    const out2 = await A.runPaperCandleArenaDaily({ LEARNING_KV: store2, ARENA_API_KEY: 'k' }, { nowMs: NOW_WED_1540 });
    assert.equal(out2.ok, true);
    assert.equal(out2.accepted, true);
    assert.equal(out2.costUsd, 0.012);
    assert.equal(out2.spentUsd, 2.002);
    assert.equal(fetched, 1);
    assert.equal(store2.readJson('paper_candle:arena:usage').costUsd, 2.002);

    const out3 = await A.runPaperCandleArenaDaily({ LEARNING_KV: store2, ARENA_API_KEY: 'k' }, { nowMs: NOW_WED_1540 + 86400000, dayKey: DAY_WED });
    assert.equal(out3.skipped, 'monthly_cap');
    assert.equal(fetched, 1, '상한 초과 후 호출 없음');

    // 지난달 사용액은 이번 달 상한에 반영되지 않는다
    const store3 = storeForDay(DAY_WED, trades);
    await store3.put('paper_candle:arena:usage', JSON.stringify({ month: '2026-11', costUsd: 9.99, calls: 99 }));
    const out4 = await A.runPaperCandleArenaDaily({ LEARNING_KV: store3, ARENA_API_KEY: 'k' }, { nowMs: NOW_WED_1540 });
    assert.equal(out4.accepted, true);
    assert.equal(out4.spentUsd, 0.012);
    assert.equal(store3.readJson('paper_candle:arena:usage').month, '2026-12');
  });
});

test('runPaperCandleArenaDaily: 402(크레딧 소진)는 재시도 없이 즉시 중단 · 플래그 후 다음 날도 호출 0', async () => {
  let fetched = 0;
  await withArenaMock(() => {
    fetched += 1;
    return new Response(JSON.stringify({ error: { message: 'insufficient credits' } }), { status: 402, headers: { 'Content-Type': 'application/json' } });
  }, async () => {
    const store = storeForDay(DAY_WED, [sampleTrade()]);
    const env = { LEARNING_KV: store, ARENA_API_KEY: 'k' };
    const out = await A.runPaperCandleArenaDaily(env, { nowMs: NOW_WED_1540 });
    assert.equal(out.ok, false);
    assert.equal(out.stopped, 'arena_402');
    assert.equal(out.httpStatus, 402);
    assert.equal(fetched, 1, '402 는 재시도하지 않는다(정확히 1회)');

    const usage = store.readJson('paper_candle:arena:usage');
    assert.equal(usage.creditsExhausted, true);
    assert.equal(usage.costUsd, 0, '402 호출은 비용 누적 없음');
    const prop = store.readJson(`paper_candle:arena:proposal:${DAY_WED}`);
    assert.equal(prop.status, 'credits_exhausted');
    assert.equal(prop.applied, false);
    assert.equal(prop.autoAdopt, false);
    assert.equal(prop.strategyId, null);
    assert.equal(store.readJson('paper_candle:arena:rounds')[0].status, 'credits_exhausted');

    // 플래그 이후: 같은 달 다음 실행은 Arena 호출 0
    for (const k of store.writes) assert.ok(k.startsWith('paper_candle:arena:'), `paper_candle:arena:* 외 KV 쓰기: ${k}`);
    const writesBeforeSeed = store.writes.length;
    await store.put(`paper_candle:ledger:2026-12-31`, JSON.stringify(sampleLedger('2026-12-31', [sampleTrade({ id: 'pc-next', date: '2026-12-31', exitAtMs: kst(2026, 12, 31, 14, 11), entryAtMs: kst(2026, 12, 31, 14, 5), entryAtKst: '2026-12-31 14:05', exitAtKst: '2026-12-31 14:11' })])));
    const out2 = await A.runPaperCandleArenaDaily(env, { nowMs: kst(2026, 12, 31, 15, 40), dayKey: '2026-12-31' });
    assert.equal(out2.ok, true);
    assert.equal(out2.skipped, 'arena_credits_exhausted');
    assert.equal(fetched, 1, '402 플래그 후에는 호출하지 않는다');
    assert.equal(store.writes.length, writesBeforeSeed + 1, '스킵된 실행은 KV 쓰기 없음(시드 1건 외)');
    for (const k of store.writes) if (!k.startsWith('paper_candle:ledger:')) assert.ok(k.startsWith('paper_candle:arena:'), `paper_candle:arena:* 외 KV 쓰기: ${k}`);
  });
});

test('runPaperCandleArenaDaily: 정상 1회 — 다이제스트→Arena(flash·max_tokens)→검증→제안 KV 저장(실주문·ADOPT 자동반영 0)', async () => {
  await withArenaMock((body) => arenaChatReply(VALID_PROPOSAL, { cost: 0.012, model: 'gemini-3.8-flash' }), async (calls) => {
    const store = storeForDay(DAY_WED, [sampleTrade()]);
    const env = { LEARNING_KV: store, ARENA_API_KEY: 'test-key' };
    const out = await A.runPaperCandleArenaDaily(env, { nowMs: NOW_WED_1540, trigger: 'cron' });
    assert.equal(out.ok, true);
    assert.equal(out.accepted, true);
    assert.equal(out.status, 'proposed');
    assert.equal(out.model, 'gemini-3.8-flash');
    assert.equal(out.liveOrderCalls, 0);
    assert.equal(out.costUsd, 0.012);
    assert.equal(out.spentUsd, 0.012);
    assert.equal(out.hypotheses, 1);

    // 호출 규약: api.arena.ai 1회 · Bearer 키 · max_tokens 필수 · JSON 응답 모드 · 다이제스트만 전송
    assert.equal(calls.length, 1);
    const call = calls[0];
    assert.equal(call.url, 'https://api.arena.ai/v1/chat/completions');
    assert.equal(call.headers.Authorization, 'Bearer test-key');
    assert.equal(call.body.model, 'gemini-3.8-flash');
    assert.equal(call.body.max_tokens, A.ARENA_MAX_OUTPUT_TOKENS);
    assert.ok(call.body.max_tokens > 0 && call.body.max_tokens <= 1500);
    assert.deepEqual(call.body.response_format, { type: 'json_object' });
    assert.equal(call.body.messages[0].role, 'system');
    const userText = call.body.messages[1].content;
    assert.ok(userText.includes('"schema":"pc.digest.v1"'), '집계 다이제스트만 전송');
    assert.ok(userText.length <= A.ARENA_DIGEST_MAX_CHARS, '프롬프트 크기 ≤ 3k tokens 급');
    assert.ok(!userText.includes('test-key'), 'API 키가 프롬프트에 섞이지 않는다');

    // KV: paper_candle:arena:* 만 쓰기 · 제안 기록 전용
    for (const k of store.writes) assert.ok(k.startsWith('paper_candle:arena:'), `paper_candle:arena:* 외 KV 쓰기: ${k}`);
    const digest = store.readJson(`paper_candle:arena:digest:${DAY_WED}`);
    assert.equal(digest.schema, 'pc.digest.v1');
    const prop = store.readJson(`paper_candle:arena:proposal:${DAY_WED}`);
    assert.equal(prop.schema, 'pc.proposal.v1');
    assert.equal(prop.status, 'proposed');
    assert.equal(prop.applied, false);
    assert.equal(prop.autoAdopt, false);
    assert.equal(prop.liveOrderCalls, 0);
    assert.equal(prop.strategyId, null);
    assert.equal(prop.model, 'gemini-3.8-flash');
    assert.equal(prop.proposal.schema, 'pc.hypotheses.v1');
    assert.equal(prop.proposal.hypotheses[0].id, 'H-20261230-1');
    assert.deepEqual(prop.proposal.hypotheses[0].params, { F8_M5_MIN_BUCKETS: { from: 20, to: 10 } });

    const rounds = store.readJson('paper_candle:arena:rounds');
    assert.equal(rounds.length, 1);
    assert.equal(rounds[0].date, DAY_WED);
    assert.equal(rounds[0].status, 'proposed');
    assert.equal(rounds[0].hypothesisCount, 1);
    assert.equal(rounds[0].outcome, 'not_tested');
    assert.ok(rounds[0].hypothesisTitles[0].includes('H-20261230-1'));

    const usage = store.readJson('paper_candle:arena:usage');
    assert.equal(usage.month, '2026-12');
    assert.equal(usage.costUsd, 0.012);
    assert.equal(usage.calls, 1);
    assert.equal(usage.creditsExhausted, false);

    // 원장·거래 인덱스는 읽기만 — 변경 없음
    assert.equal(store.readJson(`paper_candle:ledger:${DAY_WED}`).trades.length, 1);
    assert.equal(store.readJson('paper_candle:trades_index').length, 1);
  });
});

test('runPaperCandleArenaDaily: Arena 가 범위 밖/금지 제안을 주면 rejected 로 기록하고 제안은 저장하지 않는다', async () => {
  const bad = {
    ...VALID_PROPOSAL,
    hypotheses: [{ ...VALID_PROPOSAL.hypotheses[0], params: { HARD_STOP_PCT: { from: 3, to: 0.5 } } }],
  };
  await withArenaMock(() => arenaChatReply(bad, { cost: 0.011 }), async (calls) => {
    const store = storeForDay(DAY_WED, [sampleTrade()]);
    const out = await A.runPaperCandleArenaDaily({ LEARNING_KV: store, ARENA_API_KEY: 'k' }, { nowMs: NOW_WED_1540 });
    assert.equal(calls.length, 1);
    assert.equal(out.ok, true);
    assert.equal(out.accepted, false);
    assert.equal(out.status, 'rejected');
    assert.equal(out.rejected[0].reason, 'out_of_range_to_HARD_STOP_PCT');
    const prop = store.readJson(`paper_candle:arena:proposal:${DAY_WED}`);
    assert.equal(prop.status, 'rejected');
    assert.equal(prop.proposal, null);
    assert.equal(prop.applied, false);
    assert.equal(store.readJson('paper_candle:arena:rounds')[0].status, 'rejected');
    assert.equal(store.readJson('paper_candle:arena:usage').costUsd, 0.011, '호출 비용은 기록');
  });
});

test('runPaperCandleArenaDaily: Arena 응답에 costUsd 가 없으면 보수적 추정치로 누적(상한 우회 방지)', async () => {
  await withArenaMock(() => {
    // usage.cost 누락
    return new Response(JSON.stringify({
      model: 'gemini-3.8-flash',
      choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: JSON.stringify(VALID_PROPOSAL) } }],
      usage: { prompt_tokens: 900, completion_tokens: 300, total_tokens: 1200 },
    }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  }, async () => {
    const store = storeForDay(DAY_WED, [sampleTrade()]);
    const out = await A.runPaperCandleArenaDaily({ LEARNING_KV: store, ARENA_API_KEY: 'k' }, { nowMs: NOW_WED_1540 });
    assert.equal(out.accepted, true);
    assert.equal(out.costUsd, 0.02);
    assert.equal(store.readJson('paper_candle:arena:usage').costUsd, 0.02);
  });
});

test('runPaperCandleArenaDaily: 호출 실패(5xx/타임아웃) 시 엔진 무영향 — call_failed 기록 후 정상 반환', async () => {
  await withArenaMock(() => new Response('upstream down', { status: 503 }), async () => {
    const store = storeForDay(DAY_WED, [sampleTrade()]);
    const out = await A.runPaperCandleArenaDaily({ LEARNING_KV: store, ARENA_API_KEY: 'k' }, { nowMs: NOW_WED_1540 });
    assert.equal(out.ok, false);
    assert.equal(out.error, 'arena_call_failed');
    assert.equal(out.httpStatus, 503);
    assert.equal(store.readJson('paper_candle:arena:rounds')[0].status, 'call_failed');
    assert.equal(store.readJson('paper_candle:arena:usage'), null, '실패 호출은 사용량 미기록');
    for (const k of store.writes) assert.ok(k.startsWith('paper_candle:arena:'));
  });

  // ARENA_API_KEY 없음 → fetch 없이 503 취급
  let fetched = 0;
  await withArenaMock(() => { fetched += 1; return arenaChatReply(VALID_PROPOSAL); }, async () => {
    const store = storeForDay(DAY_WED, [sampleTrade()]);
    const out = await A.runPaperCandleArenaDaily({ LEARNING_KV: store }, { nowMs: NOW_WED_1540 });
    assert.equal(out.ok, false);
    assert.equal(out.error, 'arena_call_failed');
    assert.equal(fetched, 0);
  });
});

// ────────────────────────────────────────────────────────────────────────────
// 4) 모델 선택 · 요일 분기
// ────────────────────────────────────────────────────────────────────────────
test('pickArenaModel: 평일 gemini-3.8-flash · 금요일 claude-opus-5-6 · env 오버라이드', () => {
  assert.equal(A.pickArenaModel({}, 1), 'gemini-3.8-flash');
  assert.equal(A.pickArenaModel({}, 4), 'gemini-3.8-flash');
  assert.equal(A.pickArenaModel({}, 5), 'claude-opus-5-6');
  assert.equal(A.pickArenaModel({ PAPER_CANDLE_ARENA_MODEL: 'custom-daily' }, 2), 'custom-daily');
  assert.equal(A.pickArenaModel({ PAPER_CANDLE_ARENA_MODEL_FRIDAY: 'custom-fri' }, 5), 'custom-fri');
  assert.equal(A.pickArenaModel({ PAPER_CANDLE_ARENA_MODEL: 'custom-daily' }, 5), 'claude-opus-5-6');
});

test('runPaperCandleArenaDaily: 금요일 실행은 claude-opus-5-6 으로 호출', async () => {
  const friTrade = sampleTrade({
    id: 'pc-010140-20270101-1', date: DAY_FRI,
    entryAtMs: kst(2027, 1, 1, 14, 5), entryAtKst: '2027-01-01 14:05', exitAtMs: kst(2027, 1, 1, 14, 11), exitAtKst: '2027-01-01 14:11',
  });
  const friProposal = { ...VALID_PROPOSAL, date: DAY_FRI };
  await withArenaMock(() => arenaChatReply(friProposal, { cost: 0.081, model: 'claude-opus-5-6' }), async (calls) => {
    const store = storeForDay(DAY_FRI, [friTrade]);
    const out = await A.runPaperCandleArenaDaily({ LEARNING_KV: store, ARENA_API_KEY: 'k' }, { nowMs: NOW_FRI_1540 });
    assert.equal(out.accepted, true);
    assert.equal(out.model, 'claude-opus-5-6');
    assert.equal(calls[0].body.model, 'claude-opus-5-6');
    assert.equal(out.costUsd, 0.081);
  });
});

// ────────────────────────────────────────────────────────────────────────────
// 5) 크론 연결 · 격리 정적 검증
// ────────────────────────────────────────────────────────────────────────────
test('scheduled(): 40 6 * * 1-5(15:40 KST) 크론만 Arena 장후 배치 실행 — trigger cron · liveOrderCalls 0', async () => {
  const origNow = Date.now;
  try {
    Date.now = () => NOW_WED_1540;
    await withArenaMock(() => arenaChatReply(VALID_PROPOSAL), async (calls) => {
      const store = storeForDay(DAY_WED, [sampleTrade()]);
      const env = { LEARNING_KV: store, ARENA_API_KEY: 'k' };
      const waited = [];
      await worker.scheduled({ cron: '40 6 * * 1-5' }, env, { waitUntil(p) { waited.push(p); } });
      assert.equal(waited.length, 1);
      await Promise.all(waited);
      assert.equal(calls.length, 1);
      const prop = store.readJson(`paper_candle:arena:proposal:${DAY_WED}`);
      assert.equal(prop.status, 'proposed');
      assert.equal(prop.liveOrderCalls, 0);
      assert.equal(store.readJson('paper_candle:arena:rounds')[0].status, 'proposed');
    });

    // 1분 페이퍼 틱 크론은 Arena 를 호출하지 않는다
    await withArenaMock(() => arenaChatReply(VALID_PROPOSAL), async (calls) => {
      const store = kv({});
      globalThis.fetch = async () => new Response('', { status: 503 });
      const waited = [];
      await worker.scheduled({ cron: '*/1 0-6 * * 1-5' }, { LEARNING_KV: store, PAPER_CANDLE_CODES: '006800,010140,047040' }, { waitUntil(p) { waited.push(p); } });
      await Promise.all(waited);
      assert.equal(calls.length, 0);
      assert.ok(![...store.data.keys()].some((k) => k.startsWith('paper_candle:arena:')), '1분 크론은 arena KV 를 만들지 않는다');
    });
  } finally {
    Date.now = origNow;
    globalThis.fetch = originalFetch;
  }
});

test('격리 정적 검증: paper-candle-arena.js 는 trade-engine.js import 0 · 실주문 경로 0 · paper_candle:arena:* KV 전용', () => {
  const src = readFileSync(join(SRC, 'paper-candle-arena.js'), 'utf8');
  const index = readFileSync(join(SRC, 'index.js'), 'utf8');
  const wrangler = readFileSync(join(ROOT, 'workers/yt-strategy-extractor/wrangler.toml'), 'utf8');

  // trade-engine.js 직접 import 0
  assert.ok(!/from\s+['"]\.\/trade-engine(?:\.js)?['"]/.test(src), 'paper-candle-arena.js 가 trade-engine.js 를 import 하면 안 된다');
  assert.ok(!/import\s*\(\s*['"]\.\/trade-engine/.test(src));
  assert.ok(!src.includes('resolveKisCredentials'));
  // 실주문·계좌 경로 호출 금지
  for (const forbidden of [
    /\/api\/auto-trade/, /handleExecuteAutoTrade/, /handleKisSellOrder/, /handleKisOrderHistory/, /postKisOrder/,
    /order-cash/, /TTTC0801/i, /VTTC0801/i, /order_cash/, /kis_mode_override/, /trade_engine/, /trade_kill_switch/,
  ]) {
    assert.ok(!forbidden.test(src), `paper-candle-arena.js 에 금지 패턴이 있다: ${forbidden}`);
  }
  // KV 키: ARENA_KV 전부 paper_candle:arena:* · 다른 네임스페이스 쓰기 없음
  for (const [name, key] of Object.entries(A.ARENA_KV)) {
    assert.ok(key.startsWith('paper_candle:arena:'), `ARENA_KV.${name} = ${key}`);
  }
  assert.ok(src.includes('liveOrderCalls: 0'));
  assert.ok(src.includes('applied: false') && src.includes('autoAdopt: false'));
  const putCallLines = src.split('\n').filter((l) => l.includes('arenaKvPut(env,') && !l.trim().startsWith('async function'));
  assert.ok(putCallLines.length >= 5);
  for (const line of putCallLines) assert.ok(line.includes('ARENA_KV.'), `KV 쓰기는 ARENA_KV 키만 허용: ${line.trim()}`);
  // 파라미터 화이트리스트·상한·비용 상수
  assert.equal(A.ARENA_MONTHLY_CAP_USD, 2.0);
  assert.equal(A.ARENA_TIMEOUT_MS, 20000);
  assert.ok(A.ARENA_MAX_HYPOTHESES <= 3);
  assert.ok(A.ARENA_MAX_VARIANTS <= 5);
  assert.ok(A.ARENA_MAX_OUTPUT_TOKENS <= 1500);
  // index.js: import + scheduled() 15:40 KST 분기
  assert.ok(index.includes("import { runPaperCandleArenaDaily } from './paper-candle-arena.js';"));
  assert.ok(index.includes("    if (cronExpr === '40 6 * * 1-5') {\n      ctx.waitUntil(runPaperCandleArenaDaily(env, { trigger: 'cron' }).catch(() => {}));\n      return;\n    }"));
  // wrangler.toml: 기존 크론 보존 + 15:40 KST 크론 추가
  assert.ok(wrangler.includes('crons = ["*/5 * * * 1-5", "0 7 * * 1-5", "30 21 * * 1-5", "*/1 0-6 * * 1-5", "40 6 * * 1-5"]'));
});
