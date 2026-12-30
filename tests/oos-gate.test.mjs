// tests/oos-gate.test.mjs — [v22.19] 저장 전 OOS(표본외) 백테스트 게이트 회귀 테스트
//  1) oosBacktest 없음 → [HOLD·관찰] 격리 저장 + 실주문 차단(evaluateStrategyOrderPolicy)
//  2) OOS PF < 1.15 → [HOLD·관찰] 격리
//  3) 2배 비용 PF ≤ 1.0 → FAIL 판정 + [HOLD·관찰] 격리 + 실주문 차단
//  4) 기준 통과 → ADOPT · 정상 카테고리/이름 등록
//  5) 타임아웃·표본부족 → HOLD 격리
//  6) memo 객체 방어([object Object] 금지)
// 실제 라이브 KV에는 아무것도 쓰지 않고 인메모리 KV 모의 객체로만 검증한다.
import test from 'node:test';
import assert from 'node:assert/strict';
import worker from '../workers/yt-strategy-extractor/src/index.js';
import {
  evaluateOosGate,
  applyOosQuarantine,
  OOS_GATE_THRESHOLDS,
  OOS_QUARANTINE_BADGE,
  OOS_QUARANTINE_CATEGORY,
} from '../workers/yt-strategy-extractor/src/intake-gate.js';
import { evaluateStrategyOrderPolicy } from '../workers/yt-strategy-extractor/src/trade-engine.js';

function kv(initial = {}) {
  const data = new Map(Object.entries(initial));
  const puts = [];
  return {
    data,
    puts,
    async get(k) { return data.has(k) ? data.get(k) : null; },
    async put(k, v) { puts.push(k); data.set(k, v); },
  };
}

function call(env, path, method = 'GET', body) {
  const req = new Request('https://worker.test' + path, {
    method,
    ...(body ? { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) } : {}),
  });
  return worker.fetch(req, env).then(async (response) => ({ response, data: await response.json() }));
}

function healthyStrategy(overrides = {}) {
  return {
    name: '20일선 눌림목 스윙',
    market: 'KR',
    maRule: 'PRICE_NEAR_MA20',
    rsiMin: 40,
    rsiMax: 62,
    volumeRatio: 1.8,
    buyBandPct: 1.5,
    stopLossPct: 4,
    sellTargetPct: 8.5,
    takeProfitPct: 16,
    timeframe: '일봉 스윙',
    entryConditions: ['20일선 지지와 거래량 1.8배 증가를 확인한다.'],
    exitConditions: ['손절 -4%', '1차 목표 +8.5%에서 절반 익절'],
    coreLogic: '상승 추세 20일선 눌림목에서 거래량 동반 반등을 매수한다.',
    ...overrides,
  };
}

function itemFrom(strategy, extra = {}) {
  return { id: 'new_item', name: strategy.name, category: '기타', memo: '', strategy, ...extra };
}

const GOOD_OOS = {
  ok: true, mode: 'oos', trades: 32, entryDays: 24, winRate: 54.5,
  pf: 1.42, pf2x: 1.18, expectancyR: 0.21, mdd: -9.8, foldsPositive: 3, verdict: 'ADOPT',
};
const WEAK_OOS = { ...GOOD_OOS, pf: 1.09, pf2x: 1.02, verdict: 'HOLD' };       // PF < 1.15 → HOLD
const FAIL_OOS = { ...GOOD_OOS, pf: 1.30, pf2x: 0.92, verdict: 'FAIL' };        // 2배 비용 PF ≤ 1.0 → FAIL
const TINY_OOS = { ...GOOD_OOS, trades: 3, entryDays: 2, verdict: 'HOLD' };    // 표본 부족 → HOLD

// ─────────────────────────────────────────────────────────────────────────────
// 1. 순수 함수 — evaluateOosGate
// ─────────────────────────────────────────────────────────────────────────────
test('evaluateOosGate: oosBacktest 없음 → HOLD·격리 (OOS_MISSING)', () => {
  const gate = evaluateOosGate(undefined);
  assert.equal(gate.verdict, 'HOLD');
  assert.equal(gate.intakeGateVerdict, 'HOLD');
  assert.equal(gate.quarantine, true);
  assert.deepEqual(gate.reasonCodes, ['OOS_MISSING']);
  assert.equal(gate.requiresForceRegister, false);
  assert.equal(gate.thresholds.minOosTrades, 8);
  assert.equal(gate.thresholds.minEntryDays, 10);
  assert.equal(gate.thresholds.minOosPf, 1.15);
  assert.equal(gate.thresholds.minPf2x, 1.0);
});

test('evaluateOosGate: 타임아웃·실패 응답 → HOLD 격리, 지표가 깨진 응답도 HOLD', () => {
  assert.equal(evaluateOosGate({ timedOut: true }).verdict, 'HOLD');
  assert.deepEqual(evaluateOosGate({ timedOut: true }).reasonCodes, ['OOS_TIMEOUT']);
  assert.deepEqual(evaluateOosGate({ ok: false, error: 'network_error' }).reasonCodes, ['OOS_FAILED']);
  // 구형 Worker 의 1년 백테스트 응답(metrics.totalTrades 만 있고 pf2x 없음) → 미검증 HOLD
  const legacy = evaluateOosGate({ ok: true, metrics: { totalTrades: 12, winRatePct: 50, profitFactor: 1.4 } });
  assert.equal(legacy.verdict, 'HOLD');
  assert.equal(legacy.quarantine, true);
});

test('evaluateOosGate: 표본 부족(거래<8 또는 진입일<10) → HOLD', () => {
  assert.deepEqual(evaluateOosGate(TINY_OOS).reasonCodes, ['OOS_SAMPLE_TOO_SMALL']);
  assert.equal(evaluateOosGate({ ...GOOD_OOS, trades: 7, entryDays: 30 }).verdict, 'HOLD');
  assert.equal(evaluateOosGate({ ...GOOD_OOS, trades: 30, entryDays: 9 }).verdict, 'HOLD');
  assert.equal(evaluateOosGate({ ...GOOD_OOS, trades: 8, entryDays: 10 }).verdict, 'ADOPT');
});

test('evaluateOosGate: OOS PF < 1.15 → HOLD·격리, OOS PF < 1.0 또는 2배 비용 PF ≤ 1.0 → FAIL·격리', () => {
  const weak = evaluateOosGate(WEAK_OOS);
  assert.equal(weak.verdict, 'HOLD');
  assert.equal(weak.quarantine, true);
  assert.deepEqual(weak.reasonCodes, ['OOS_PF_BELOW_MIN']);

  const fail = evaluateOosGate(FAIL_OOS);
  assert.equal(fail.verdict, 'FAIL');
  assert.equal(fail.quarantine, true);
  assert.ok(fail.reasonCodes.includes('OOS_PF2X_NOT_ABOVE_1'));
  assert.equal(fail.requiresForceRegister, true, '명백 실패 + forceRegister 아님 → 명확한 안내 플래그');
  assert.match(fail.message, /OOS 검증 실패/);

  const failPf = evaluateOosGate({ ...GOOD_OOS, pf: 0.98, pf2x: 1.05 });
  assert.equal(failPf.verdict, 'FAIL');
  assert.ok(failPf.reasonCodes.includes('OOS_PF_BELOW_1'));

  // 경계값: 2배 비용 PF == 1.0 은 실패(≤ 1.0), PF == 1.15 는 통과(≥ 1.15)
  assert.equal(evaluateOosGate({ ...GOOD_OOS, pf2x: 1.0 }).verdict, 'FAIL');
  assert.equal(evaluateOosGate({ ...GOOD_OOS, pf: 1.15, pf2x: 1.0 }).verdict, 'FAIL');
  assert.equal(evaluateOosGate({ ...GOOD_OOS, pf: 1.15, pf2x: 1.01 }).verdict, 'ADOPT');

  // forceRegister:true 로도 격리(quarantine)는 유지되고 안내 플래그만 꺼진다
  const forced = evaluateOosGate(FAIL_OOS, { forceRegister: true });
  assert.equal(forced.verdict, 'FAIL');
  assert.equal(forced.quarantine, true);
  assert.equal(forced.requiresForceRegister, false);
});

test('evaluateOosGate: 기준 통과 → ADOPT · 격리 없음', () => {
  const gate = evaluateOosGate(GOOD_OOS);
  assert.equal(gate.verdict, 'ADOPT');
  assert.equal(gate.intakeGateVerdict, 'ADOPT');
  assert.equal(gate.quarantine, false);
  assert.deepEqual(gate.reasonCodes, []);
  assert.equal(gate.metrics.pf, 1.42);
  assert.equal(gate.metrics.pf2x, 1.18);
  assert.match(gate.message, /OOS 검증 통과/);
});

test('applyOosQuarantine: [HOLD·관찰] 접두·카테고리·observationOnly·executionPolicy 를 강제한다(중복 접두 없음)', () => {
  const gate = evaluateOosGate(WEAK_OOS);
  const item = { name: '테스트 전략', category: '눌림목/스윙', strategy: { name: '테스트 전략' } };
  applyOosQuarantine(item, gate);
  assert.equal(item.name, `${OOS_QUARANTINE_BADGE} 테스트 전략`);
  assert.equal(item.category, OOS_QUARANTINE_CATEGORY);
  assert.equal(item.category, 'HOLD·관찰');
  assert.equal(item.observationOnly, true);
  assert.equal(item.executionPolicy.observationOnly, true);
  assert.equal(item.executionPolicy.blockReason, 'observation_only_blocked');
  assert.equal(item.strategy.observationOnly, true);
  assert.equal(item.oosGate.verdict, 'HOLD');
  // 이미 접두가 붙은 항목에 다시 적용해도 '[HOLD·관찰] [HOLD·관찰]' 이 되지 않는다
  applyOosQuarantine(item, gate);
  assert.equal(item.name.match(/\[HOLD·관찰\]/g).length, 1);
  assert.equal(OOS_GATE_THRESHOLDS.minOosPf, 1.15);
});

// ─────────────────────────────────────────────────────────────────────────────
// 2. Worker API — POST /api/strategies 저장 전 OOS 게이트
// ─────────────────────────────────────────────────────────────────────────────
test('POST /api/strategies: oosBacktest 없음 → 200 이지만 [HOLD·관찰] 격리 저장 + 실주문 차단', async () => {
  const store = kv({});
  const env = { LEARNING_KV: store };
  const cand = itemFrom(healthyStrategy({ sourceUrl: 'https://youtu.be/AAAAAAAAAAA' }), { id: 'q_missing' });

  const res = await call(env, '/api/strategies', 'POST', cand);
  assert.equal(res.response.status, 200);
  assert.equal(res.data.ok, true);
  assert.equal(res.data.intake_gate_verdict, 'HOLD');
  assert.equal(res.data.observationOnly, true);
  assert.equal(res.data.oos_gate_message.includes('OOS'), true);
  assert.equal(res.data.oos_guidance.error, 'oos_hold');
  assert.equal(res.data.item.name.startsWith('[HOLD·관찰] '), true);
  assert.equal(res.data.item.category, 'HOLD·관찰');
  assert.equal(res.data.item.observationOnly, true);
  assert.equal(res.data.item.executionPolicy.observationOnly, true);
  assert.equal(res.data.item.strategy.observationOnly, true);
  assert.equal(res.data.intakeGate.observationOnly, true);
  assert.equal(res.data.intakeGate.intakeGateVerdict, 'HOLD');
  assert.equal(res.data.qualityReport.oosGate.verdict, 'HOLD');

  const stored = JSON.parse(store.data.get('saved_strategies'));
  assert.equal(stored.length, 1);
  assert.equal(stored[0].category, 'HOLD·관찰');
  assert.equal(stored[0].observationOnly, true);
  assert.equal(stored[0].name.startsWith('[HOLD·관찰] '), true);
  assert.deepEqual(stored[0].oosGate.reasonCodes, ['OOS_MISSING']);

  // 보관함 열람(GET)에도 관찰 전용 표시가 실린다
  const list = await call(env, '/api/strategies', 'GET');
  const got = list.data.strategies.find((x) => x.id === 'q_missing');
  assert.equal(got.executionPolicy.observationOnly, true);
  assert.ok(list.data.health.observationOnly >= 1);

  // 기존 evaluateStrategyOrderPolicy 가 자동매매·실주문을 차단한다
  const byId = await evaluateStrategyOrderPolicy(env, { strategyId: 'q_missing' });
  assert.equal(byId.blocked, true);
  assert.equal(byId.error, 'observation_only_blocked');
  assert.equal(byId.status, 409);
  const byName = await evaluateStrategyOrderPolicy(env, { strategyName: stored[0].name });
  assert.equal(byName.blocked, true);
  assert.equal(byName.error, 'observation_only_blocked');
});

test('POST /api/strategies: OOS PF < 1.15 → [HOLD·관찰] 격리 저장', async () => {
  const store = kv({});
  const env = { LEARNING_KV: store };
  const cand = itemFrom(healthyStrategy({ name: '약한 전략', sourceUrl: 'https://youtu.be/BBBBBBBBBBB' }), { id: 'q_weak' });
  const res = await call(env, '/api/strategies', 'POST', { ...cand, oosBacktest: WEAK_OOS });
  assert.equal(res.response.status, 200);
  assert.equal(res.data.intake_gate_verdict, 'HOLD');
  assert.equal(res.data.observationOnly, true);
  assert.deepEqual(res.data.oosGate.reasonCodes, ['OOS_PF_BELOW_MIN']);
  assert.equal(res.data.oosGate.metrics.pf, 1.09);
  const stored = JSON.parse(store.data.get('saved_strategies'))[0];
  assert.equal(stored.category, 'HOLD·관찰');
  assert.equal(stored.observationOnly, true);
  const pol = await evaluateStrategyOrderPolicy(env, { strategyId: 'q_weak' });
  assert.equal(pol.blocked, true);
  assert.equal(pol.error, 'observation_only_blocked');
});

test('POST /api/strategies: 2배 비용 PF ≤ 1.0 → FAIL 판정 + [HOLD·관찰] 격리 + 실주문 차단(forceRegister 로도 유지)', async () => {
  const store = kv({});
  const env = { LEARNING_KV: store };
  const cand = itemFrom(healthyStrategy({ name: '명백 실패 전략', sourceUrl: 'https://youtu.be/CCCCCCCCCCC' }), { id: 'f_fail' });
  const res = await call(env, '/api/strategies', 'POST', { ...cand, oosBacktest: FAIL_OOS });
  assert.equal(res.response.status, 200);
  assert.equal(res.data.ok, true);
  assert.equal(res.data.intake_gate_verdict, 'FAIL');
  assert.equal(res.data.observationOnly, true);
  assert.equal(res.data.oos_guidance.error, 'oos_failed');
  assert.equal(res.data.oos_guidance.requiresForceRegister, true);
  assert.equal(res.data.oos_guidance.status, 'fail');
  assert.match(res.data.oos_gate_message, /2배 비용 PF/);
  assert.equal(res.data.item.category, 'HOLD·관찰');
  assert.equal(res.data.item.name.startsWith('[HOLD·관찰] '), true);
  assert.equal(res.data.item.executionPolicy.observationOnly, true);
  assert.ok(res.data.oosGate.reasonCodes.includes('OOS_PF2X_NOT_ABOVE_1'));
  const pol = await evaluateStrategyOrderPolicy(env, { strategyId: 'f_fail' });
  assert.equal(pol.blocked, true);
  assert.equal(pol.error, 'observation_only_blocked');

  // forceRegister:true 로 강제 등록해도 [HOLD·관찰] 격리(실주문 차단)는 유지된다
  const store2 = kv({});
  const env2 = { LEARNING_KV: store2 };
  const forced = await call(env2, '/api/strategies', 'POST', { ...cand, oosBacktest: FAIL_OOS, forceRegister: true });
  assert.equal(forced.response.status, 200);
  assert.equal(forced.data.intake_gate_verdict, 'FAIL');
  assert.equal(forced.data.observationOnly, true);
  assert.equal(forced.data.oos_guidance.requiresForceRegister, false);
  assert.equal(forced.data.item.category, 'HOLD·관찰');
  assert.equal(forced.data.item.observationOnly, true);
  const storedForced = JSON.parse(store2.data.get('saved_strategies'))[0];
  assert.equal(storedForced.observationOnly, true);
  const pol2 = await evaluateStrategyOrderPolicy(env2, { strategyId: 'f_fail' });
  assert.equal(pol2.blocked, true);
});

test('POST /api/strategies: OOS 기준 통과 → ADOPT · 정상 이름·카테고리로 등록되고 실주문 차단 없음', async () => {
  const store = kv({});
  const env = { LEARNING_KV: store };
  const cand = itemFrom(healthyStrategy({ name: '통과 전략', sourceUrl: 'https://youtu.be/DDDDDDDDDDD' }), { id: 'a_pass', category: '눌림목/스윙' });
  const res = await call(env, '/api/strategies', 'POST', { ...cand, oosBacktest: GOOD_OOS });
  assert.equal(res.response.status, 200);
  assert.equal(res.data.ok, true);
  assert.equal(res.data.intake_gate_verdict, 'ADOPT');
  assert.equal(res.data.observationOnly, false);
  assert.equal(res.data.oos_guidance, null);
  assert.equal(res.data.item.name, '통과 전략');
  assert.equal(res.data.item.category, '눌림목/스윙');
  assert.equal(res.data.item.observationOnly, undefined);
  assert.equal(res.data.intakeGate.observationOnly, false);
  assert.equal(res.data.intakeGate.intakeGateVerdict, 'ADOPT');
  assert.equal(res.data.qualityReport.oosGate.verdict, 'ADOPT');
  const stored = JSON.parse(store.data.get('saved_strategies'))[0];
  assert.equal(stored.name, '통과 전략');
  assert.equal(stored.category, '눌림목/스윙');
  assert.equal(stored.observationOnly, undefined);
  const pol = await evaluateStrategyOrderPolicy(env, { strategyId: 'a_pass' });
  assert.equal(pol.blocked, false);
  assert.equal(pol.error, null);
});

test('POST /api/strategies: 타임아웃·표본부족 oosBacktest 도 [HOLD·관찰] 격리 저장', async () => {
  const env = { LEARNING_KV: kv({}) };
  const c1 = itemFrom(healthyStrategy({ name: '타임아웃 전략' }), { id: 'q_timeout' });
  const r1 = await call(env, '/api/strategies', 'POST', { ...c1, oosBacktest: { ok: false, error: 'timeout', timedOut: true } });
  assert.equal(r1.response.status, 200);
  assert.equal(r1.data.intake_gate_verdict, 'HOLD');
  assert.deepEqual(r1.data.oosGate.reasonCodes, ['OOS_TIMEOUT']);
  assert.equal(r1.data.item.category, 'HOLD·관찰');
  assert.equal(r1.data.item.observationOnly, true);

  const env2 = { LEARNING_KV: kv({}) };
  const c2 = itemFrom(healthyStrategy({ name: '표본부족 전략' }), { id: 'q_tiny' });
  const r2 = await call(env2, '/api/strategies', 'POST', { ...c2, oosBacktest: TINY_OOS });
  assert.equal(r2.response.status, 200);
  assert.equal(r2.data.intake_gate_verdict, 'HOLD');
  assert.deepEqual(r2.data.oosGate.reasonCodes, ['OOS_SAMPLE_TOO_SMALL']);
  assert.equal(r2.data.item.category, 'HOLD·관찰');
});

test('POST /api/strategies/preflight: oosBacktest 가 오면 intake_gate_verdict·quarantinePreview 를 돌려주고 KV 쓰기 0건', async () => {
  const store = kv({});
  const env = { LEARNING_KV: store };
  const cand = itemFrom(healthyStrategy({ name: '점검용 전략', sourceUrl: 'https://youtu.be/EEEEEEEEEEE' }), { id: 'p1' });

  const hold = await call(env, '/api/strategies/preflight', 'POST', cand);
  assert.equal(hold.response.status, 200);
  assert.equal(hold.data.intake_gate_verdict, 'HOLD');
  assert.equal(hold.data.observationOnly, true);
  assert.equal(hold.data.quarantinePreview.name.startsWith('[HOLD·관찰] '), true);
  assert.equal(hold.data.quarantinePreview.category, 'HOLD·관찰');

  const pass = await call(env, '/api/strategies/preflight', 'POST', { ...cand, oosBacktest: GOOD_OOS });
  assert.equal(pass.data.intake_gate_verdict, 'ADOPT');
  assert.equal(pass.data.observationOnly, false);
  assert.equal(pass.data.quarantinePreview, null);
  assert.equal(pass.data.blocked, false);

  const fail = await call(env, '/api/strategies/preflight', 'POST', { ...cand, oosBacktest: FAIL_OOS });
  assert.equal(fail.data.intake_gate_verdict, 'FAIL');
  assert.equal(fail.data.oos_guidance.error, 'oos_failed');
  assert.equal(fail.data.oos_guidance.requiresForceRegister, true);
  assert.equal(fail.data.quarantinePreview.category, 'HOLD·관찰');
  assert.equal(store.puts.length, 0, 'preflight 는 KV 에 아무것도 쓰지 않는다');
});

test('POST /api/strategies: memo 가 객체·배열이어도 [object Object] 로 저장되지 않는다', async () => {
  const env1 = { LEARNING_KV: kv({}) };
  const c1 = itemFrom(healthyStrategy({ name: '객체 메모 전략', sourceUrl: 'https://youtu.be/FFFFFFFFF1' }), { id: 'memo_obj', memo: { text: '박스 돌파 메모' } });
  const r1 = await call(env1, '/api/strategies', 'POST', c1);
  assert.equal(r1.response.status, 200);
  assert.equal(r1.data.item.memo, '박스 돌파 메모');
  assert.equal(r1.data.item.memo.includes('[object Object]'), false);

  const env2 = { LEARNING_KV: kv({}) };
  const c2 = itemFrom(healthyStrategy({ name: '배열 메모 전략', sourceUrl: 'https://youtu.be/FFFFFFFFF2' }), { id: 'memo_arr', memo: [{ text: '첫 메모' }, { message: '둘째 메모' }] });
  const r2 = await call(env2, '/api/strategies', 'POST', c2);
  assert.equal(r2.data.item.memo, '첫 메모 둘째 메모');

  const stored = JSON.parse(env2.LEARNING_KV.data.get('saved_strategies'));
  assert.ok(stored.every((it) => !String(it.memo || '').includes('[object Object]')));
});
