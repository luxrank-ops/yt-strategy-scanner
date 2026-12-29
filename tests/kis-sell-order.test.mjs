// tests/kis-sell-order.test.mjs — v22.14 KIS 국내주식 매도(TTTC0801U / VTTC0801U) · 보유종목(positions) 안전 가드 회귀 테스트
//  1) 무인증 401 · PIN 미설정 428 · 킬스위치 423
//  2) 보유수량 초과·미보유 종목 매도(공매도) 차단
//  3) 입력 검증(수량·orderType·지정가 필수·국내 전용)
//  4) dryRun 실전(TTTC0801U)/모의(VTTC0801U) 페이로드 — 주문 POST 없음
//  5) 실전 성공 시 감사로그 ORDER_SELL_SUBMITTED · 2단계 확인 · DO 원자 락 중복 매도 차단
//  6) 모의 성공 · KIS 거절(재시도 허용) · 응답 불명(락 유지)
//  7) /api/auto-trade/positions 읽기 전용 파싱 + 손절/익절/장마감 기준 점검
import test from 'node:test';
import assert from 'node:assert/strict';
import worker from '../workers/yt-strategy-extractor/src/index.js';
import { AnalyzerMemory } from '../workers/yt-strategy-extractor/index.js';

const originalFetch = globalThis.fetch;
const TEST_AUTH_SECRET = 'unit-test-app-auth-secret-0123456789abcdef';
const KIS_KEYS = { KIS_APP_KEY: 'fixture-app-key-xyz', KIS_APP_SECRET: 'fixture-app-secret-xyz', KIS_ACCOUNT_NO: '12345678-01' };
const FIXTURE_TOKEN = 'fixture-token';

function json(value, status = 200) {
  return new Response(JSON.stringify(value), { status, headers: { 'Content-Type': 'application/json' } });
}

/** 인메모리 KV 모의객체. */
function kv(initial = {}) {
  const data = new Map(Object.entries(initial).map(([k, v]) => [k, JSON.stringify(v)]));
  return {
    data,
    async get(k) { return data.has(k) ? data.get(k) : null; },
    async put(k, v) { data.set(k, v); },
    readJson(k) { return data.has(k) ? JSON.parse(data.get(k)) : null; },
  };
}

function req(path, method = 'GET', body, headers = {}) {
  return new Request('https://worker.test' + path, {
    method,
    ...(body || Object.keys(headers).length
      ? { headers: { ...(body ? { 'Content-Type': 'application/json' } : {}), ...headers }, ...(body ? { body: JSON.stringify(body) } : {}) }
      : {}),
  });
}

let cachedAdminToken = null;
async function adminToken() {
  if (cachedAdminToken) return cachedAdminToken;
  const tmp = kv({});
  const res = await worker.fetch(req('/api/auth/setup', 'POST', { pin: '1234' }), { LEARNING_KV: tmp, APP_AUTH_SECRET: TEST_AUTH_SECRET });
  const data = await res.json();
  if (res.status !== 200 || !data.token) throw new Error('failed to mint admin token');
  cachedAdminToken = data.token;
  return cachedAdminToken;
}

async function authed(path, method = 'POST', body) {
  return req(path, method, body, { Authorization: 'Bearer ' + (await adminToken()) });
}

/** env 생성 — 기본은 PIN 활성 + 해당 모드 토큰 캐시 + KIS 잔고·규칙 저장. */
function makeEnv(store, opts = {}) {
  const mode = opts.mode || 'paper';
  if (opts.pin !== false) {
    store.data.set('auth_config_v1', JSON.stringify({ enabled: true, version: 1, updatedAt: '2026-12-27T00:00:00.000Z' }));
  }
  if (!store.data.has(`kis_token_${mode}`)) {
    store.data.set(`kis_token_${mode}`, JSON.stringify({ token: FIXTURE_TOKEN, expiresAt: Date.now() + 3600000 }));
  }
  return {
    ...KIS_KEYS,
    KIS_MODE: mode,
    LEARNING_KV: store,
    APP_AUTH_SECRET: TEST_AUTH_SECRET,
    KV_LOCK_VERIFY_MS: 0,
    ...(opts.coordinator ? { ANALYZER_MEMORY: opts.coordinator.binding } : {}),
    ...(opts.extra || {}),
  };
}

/** 기존 배포 DO 클래스(AnalyzerMemory)를 전용 코디네이터 인스턴스로 감싼 가짜 바인딩. */
function createCoordinator() {
  const store = new Map();
  let chain = Promise.resolve();
  const state = {
    storage: {
      async get(k) { return store.has(k) ? store.get(k) : undefined; },
      async put(k, v) { store.set(k, v); },
      async delete(k) { store.delete(k); },
    },
    blockConcurrencyWhile(fn) {
      const run = chain.then(() => fn());
      chain = run.then(() => {}, () => {});
      return run;
    },
  };
  const instance = new AnalyzerMemory(state, {});
  const stub = { fetch: (url, init) => instance.fetch(new Request(url, init)) };
  return { store, binding: { idFromName: (name) => name, get: () => stub } };
}

const SAMSUNG = { pdno: '005930', prdt_name: '삼성전자', hldg_qty: '10', ord_psbl_qty: '8', pchs_avg_pric: '70000', prpr: '66500', evlu_amt: '665000', evlu_pfls_amt: '-35000', evlu_pfls_rt: '-5.00' };
const HYNIX = { pdno: '000660', prdt_name: 'SK하이닉스', hldg_qty: '4', ord_psbl_qty: '4', pchs_avg_pric: '200000', prpr: '230000', evlu_amt: '920000', evlu_pfls_amt: '120000', evlu_pfls_rt: '15.00' };

function kisMock(opts = {}) {
  const holdings = opts.holdings || [SAMSUNG];
  const calls = [];
  const mock = async (input, init = {}) => {
    const url = String(typeof input === 'string' ? input : input.url);
    const method = String(init.method || 'GET').toUpperCase();
    calls.push({ url, method, init });
    if (url.includes('/trading/order-cash')) {
      if (opts.orderThrows) throw new TypeError('fetch failed');
      return json(opts.orderResponse || { rt_cd: '0', output: { ODNO: '0000117057' } });
    }
    if (url.includes('/trading/inquire-balance')) {
      if (opts.balanceFails) return json({ rt_cd: '1', msg1: 'balance fail' });
      return json({ rt_cd: '0', output1: holdings, output2: [{ dnca_tot_amt: '1000000' }] });
    }
    throw new Error('unexpected fetch ' + url);
  };
  return { mock, calls };
}

async function withFetch(mock, fn) {
  globalThis.fetch = mock;
  try { return await fn(); } finally { globalThis.fetch = originalFetch; }
}

function assertNoSecrets(data) {
  const text = JSON.stringify(data);
  assert.doesNotMatch(text, /fixture-app-key-xyz|fixture-app-secret-xyz|12345678|fixture-token/);
}

function orderCalls(calls) { return calls.filter((c) => c.url.includes('/trading/order-cash')); }
function balanceCalls(calls) { return calls.filter((c) => c.url.includes('/trading/inquire-balance')); }

function kstNowMinute() {
  const kst = new Date(Date.now() + 9 * 3600 * 1000);
  return kst.getUTCHours() * 60 + kst.getUTCMinutes();
}
function hhmm(minuteOfDay) {
  return `${String(Math.floor(minuteOfDay / 60) % 24).padStart(2, '0')}:${String(minuteOfDay % 60).padStart(2, '0')}`;
}

// ─────────────────────────────────────────────────────────────────────────────
// 1. 인증·킬스위치 가드
// ─────────────────────────────────────────────────────────────────────────────
test('매도 라우트: PIN 미설정 428 · 무인증 401 · GET 405 (KIS 호출 0건)', async () => {
  const { mock, calls } = kisMock();
  await withFetch(mock, async () => {
    // PIN 미설정 (auth_config_v1 없음)
    const nopin = kv({});
    const r428 = await worker.fetch(req('/api/auto-trade/sell', 'POST', { code: '005930', quantity: 1, orderType: '00', price: 66500 }), makeEnv(nopin, { pin: false }));
    assert.equal(r428.status, 428);
    assert.equal((await r428.json()).error, 'pin_setup_required');

    // PIN 활성 + 토큰 없음 → 라우터 401
    const store = kv({});
    const env = makeEnv(store);
    const r401 = await worker.fetch(req('/api/auto-trade/sell', 'POST', { code: '005930', quantity: 1, orderType: '00', price: 66500 }), env);
    assert.equal(r401.status, 401);
    assert.equal((await r401.json()).error, 'auth_required');

    // 잘못된 메서드
    const r405 = await worker.fetch(await authed('/api/auto-trade/sell', 'GET'), env);
    assert.equal(r405.status, 405);
    assert.equal(calls.length, 0);
  });
});

test('킬스위치 활성 시 매도는 423으로 차단되고 ORDER_SELL_BLOCKED 감사로그를 남긴다', async () => {
  const store = kv({ trade_kill_switch: { active: true, reason: '긴급 정지', updatedAt: '2026-12-29T00:00:00.000Z' } });
  const env = makeEnv(store);
  const { mock, calls } = kisMock();
  await withFetch(mock, async () => {
    const res = await worker.fetch(await authed('/api/auto-trade/sell', 'POST', { code: '005930', quantity: 1, orderType: '00', price: 66500 }), env);
    assert.equal(res.status, 423);
    assert.equal((await res.json()).error, 'kill_switch_active');
    assert.equal(calls.length, 0, '킬스위치 중에는 KIS 호출 자체가 없어야 한다');
    const audit = store.readJson('trade_audit_log');
    assert.equal(audit[0].type, 'ORDER_SELL_BLOCKED');
    assert.equal(audit[0].status, 'KILL_SWITCH');
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// 2. 보유수량(공매도) 차단
// ─────────────────────────────────────────────────────────────────────────────
test('보유수량 초과·미보유 종목 매도는 공매도 차단(400)되고 주문은 전송되지 않는다', async () => {
  const store = kv({});
  const env = makeEnv(store);
  const { mock, calls } = kisMock({ holdings: [SAMSUNG] }); // 보유 10주, 주문가능 8주
  await withFetch(mock, async () => {
    // 주문가능 8주 초과 요청(9주)
    const over = await worker.fetch(await authed('/api/auto-trade/sell', 'POST', { code: '005930', quantity: 9, orderType: '00', price: 66500 }), env);
    assert.equal(over.status, 400);
    const overData = await over.json();
    assert.equal(overData.error, 'insufficient_holdings');
    assert.equal(overData.reason, 'short_sell_blocked');
    assert.equal(overData.holdingQty, 10);
    assert.equal(overData.sellableQty, 8);
    assert.equal(overData.requestedQty, 9);
    assert.equal(orderCalls(calls).length, 0);

    // 미보유 종목(000660) → 보유 0주
    const none = await worker.fetch(await authed('/api/auto-trade/sell', 'POST', { code: '000660', quantity: 1, orderType: '01' }), env);
    assert.equal(none.status, 400);
    const noneData = await none.json();
    assert.equal(noneData.error, 'insufficient_holdings');
    assert.equal(noneData.holdingQty, 0);
    assert.equal(noneData.sellableQty, 0);
    assert.equal(orderCalls(calls).length, 0);

    // 감사로그
    const audit = store.readJson('trade_audit_log');
    assert.ok(audit.some((a) => a.type === 'ORDER_SELL_BLOCKED' && a.status === 'SHORT_SELL_BLOCKED'));

    // 경계값: 주문가능 수량과 정확히 같은 8주는 dryRun 통과
    const edge = await worker.fetch(await authed('/api/auto-trade/sell', 'POST', { code: '005930', quantity: 8, orderType: '00', price: 66500, dryRun: true }), env);
    assert.equal(edge.status, 200);
    const edgeData = await edge.json();
    assert.equal(edgeData.dryRun, true);
    assert.equal(edgeData.sell.remainingSellableQty, 0);
    assert.equal(orderCalls(calls).length, 0);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// 3. 입력 검증
// ─────────────────────────────────────────────────────────────────────────────
test('매도 입력 검증: 수량·orderType·지정가 필수·국내 전용 — 거부 시 KIS 호출 없음', async () => {
  const store = kv({});
  const env = makeEnv(store);
  const { mock, calls } = kisMock();
  const base = { code: '005930', quantity: 1, orderType: '00', price: 66500 };
  await withFetch(mock, async () => {
    const cases = [
      [{ ...base, quantity: 0 }, 'invalid_order'],
      [{ ...base, quantity: -2 }, 'invalid_order'],
      [{ ...base, quantity: 1.5 }, 'invalid_order'],
      [{ ...base, quantity: 'abc' }, 'invalid_order'],
      [{ ...base, orderType: '99' }, 'invalid_order_type'],
      [{ ...base, orderType: undefined }, 'invalid_order_type'],
      [{ ...base, price: 0 }, 'invalid_price'],
      [{ ...base, price: undefined }, 'invalid_price'],
      [{ ...base, market: 'US' }, 'unsupported_market'],
      [{ ...base, code: 'ABC' }, 'invalid_order'],
      [{ ...base, symbol: '000660' }, 'symbol_mismatch'],
    ];
    for (const [body, expected] of cases) {
      const res = await worker.fetch(await authed('/api/auto-trade/sell', 'POST', body), env);
      assert.equal(res.status, 400, JSON.stringify(body));
      assert.equal((await res.json()).error, expected, JSON.stringify(body));
    }
    assert.equal(calls.length, 0, '입력 검증 실패는 KIS를 호출하지 않는다');
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// 4. dryRun — 실전/모의 페이로드
// ─────────────────────────────────────────────────────────────────────────────
test('dryRun(실전): TTTC0801U 실전 서버 페이로드(호가 보정·계좌 마스킹)만 반환하고 주문 POST는 없다', async () => {
  const store = kv({});
  const env = makeEnv(store, { mode: 'live' });
  const { mock, calls } = kisMock({ holdings: [SAMSUNG] });
  await withFetch(mock, async () => {
    const res = await worker.fetch(await authed('/api/auto-trade/sell', 'POST', { code: '005930', quantity: 2, orderType: '00', price: 66510, dryRun: true }), env);
    assert.equal(res.status, 200);
    const data = await res.json();
    assert.equal(data.ok, true);
    assert.equal(data.dryRun, true);
    assert.equal(data.sell.trId, 'TTTC0801U');
    assert.equal(data.sell.isLive, true);
    assert.equal(data.sell.endpoint, '/uapi/domestic-stock/v1/trading/order-cash');
    assert.equal(data.sell.mode, 'live');
    assert.equal(data.sell.orderType, '00');
    assert.equal(data.sell.price, 66500, 'KRX 호가단위(100원) 내림 보정');
    assert.equal(data.sell.quantity, 2);
    assert.equal(data.sell.estimatedAmountKrw, 133000);
    assert.equal(data.sell.holdingQty, 10);
    assert.equal(data.sell.sellableQty, 8);
    assert.deepEqual(data.sell.payload, { CANO: '********', ACNT_PRDT_CD: '01', PDNO: '005930', ORD_DVSN: '00', ORD_QTY: '2', ORD_UNPR: '66500' });
    assertNoSecrets(data);

    // 실전 잔고 엔드포인트로 보유수량만 읽고 주문 POST는 없다.
    const bals = balanceCalls(calls);
    assert.equal(bals.length, 1);
    assert.equal(new URL(bals[0].url).hostname, 'openapi.koreainvestment.com');
    assert.equal(new URL(bals[0].url).port, '9443');
    assert.equal(bals[0].init.headers.tr_id, 'TTTC8434R');
    assert.equal(orderCalls(calls).length, 0);

    const audit = store.readJson('trade_audit_log');
    assert.equal(audit[0].type, 'ORDER_SELL_DRYRUN');
  });
});

test('dryRun(모의): VTTC0801U 모의 서버 시장가 페이로드(ORD_DVSN 01 · ORD_UNPR 0)를 반환한다', async () => {
  const store = kv({});
  const env = makeEnv(store, { mode: 'paper' });
  const { mock, calls } = kisMock({ holdings: [SAMSUNG] });
  await withFetch(mock, async () => {
    const res = await worker.fetch(await authed('/api/auto-trade/sell', 'POST', { code: '005930.KS', quantity: 3, orderType: '01', dryRun: true }), env);
    assert.equal(res.status, 200);
    const data = await res.json();
    assert.equal(data.dryRun, true);
    assert.equal(data.sell.trId, 'VTTC0801U');
    assert.equal(data.sell.isLive, false);
    assert.equal(data.sell.orderType, '01');
    assert.equal(data.sell.orderTypeLabel, '시장가');
    assert.equal(data.sell.price, null);
    assert.equal(data.sell.estimatedAmountKrw, null);
    assert.deepEqual(data.sell.payload, { CANO: '********', ACNT_PRDT_CD: '01', PDNO: '005930', ORD_DVSN: '01', ORD_QTY: '3', ORD_UNPR: '0' });
    assertNoSecrets(data);

    const bals = balanceCalls(calls);
    assert.equal(bals.length, 1);
    assert.equal(new URL(bals[0].url).hostname, 'openapivts.koreainvestment.com');
    assert.equal(new URL(bals[0].url).port, '29443');
    assert.equal(bals[0].init.headers.tr_id, 'VTTC8434R');
    assert.equal(orderCalls(calls).length, 0);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// 5. 실전 매도 성공 · 2단계 확인 · DO 원자 락
// ─────────────────────────────────────────────────────────────────────────────
test('실전 매도: 확인문 누락 400 → 확인 후 TTTC0801U 전송·ORDER_SELL_SUBMITTED·직후 중복 매도 409 차단', async () => {
  const store = kv({});
  const coordinator = createCoordinator();
  const env = makeEnv(store, { mode: 'live', coordinator });
  const { mock, calls } = kisMock({ holdings: [SAMSUNG] });
  const body = { code: '005930', quantity: 2, orderType: '00', price: 66500 };

  await withFetch(mock, async () => {
    // 2단계 최종 확인 누락
    const noConfirm = await worker.fetch(await authed('/api/auto-trade/sell', 'POST', body), env);
    assert.equal(noConfirm.status, 400);
    assert.equal((await noConfirm.json()).error, 'live_confirm_required');
    assert.equal(orderCalls(calls).length, 0);
    assert.equal(store.readJson('trade_audit_log').some((a) => a.type === 'ORDER_SELL_BLOCKED' && a.status === 'LIVE_CONFIRM_REQUIRED'), true);

    // 정상 실전 매도
    const ok = await worker.fetch(await authed('/api/auto-trade/sell', 'POST', { ...body, confirmLive: 'LIVE_ORDER_CONFIRMED' }), env);
    assert.equal(ok.status, 200);
    const data = await ok.json();
    assert.equal(data.ok, true);
    assert.equal(data.order.orderId, '0000117057');
    assert.equal(data.order.trId, 'TTTC0801U');
    assert.equal(data.order.side, 'SELL');
    assert.equal(data.order.mode, 'live');
    assert.equal(data.order.lockBackend, 'durable-object');
    assert.equal(data.order.quantity, 2);
    assert.equal(data.order.price, 66500);
    assertNoSecrets(data);

    const posts = orderCalls(calls);
    assert.equal(posts.length, 1);
    assert.equal(posts[0].method, 'POST');
    assert.equal(posts[0].url, 'https://openapi.koreainvestment.com:9443/uapi/domestic-stock/v1/trading/order-cash');
    assert.equal(posts[0].init.headers.tr_id, 'TTTC0801U');
    assert.equal(posts[0].init.headers.authorization, 'Bearer ' + FIXTURE_TOKEN);
    assert.equal(posts[0].init.headers.appkey, KIS_KEYS.KIS_APP_KEY);
    assert.equal(posts[0].init.headers.appsecret, KIS_KEYS.KIS_APP_SECRET);
    assert.deepEqual(JSON.parse(posts[0].init.body), { CANO: '12345678', ACNT_PRDT_CD: '01', PDNO: '005930', ORD_DVSN: '00', ORD_QTY: '2', ORD_UNPR: '66500' });

    const audit = store.readJson('trade_audit_log');
    assert.equal(audit[0].type, 'ORDER_SELL_SUBMITTED');
    assert.equal(audit[0].status, 'LIVE');
    assert.match(audit[0].message, /0000117057/);

    // 직후 같은 종목 재요청 → DO 원자 락이 중복 매도 차단
    const dup = await worker.fetch(await authed('/api/auto-trade/sell', 'POST', { ...body, confirmLive: 'LIVE_ORDER_CONFIRMED' }), env);
    assert.equal(dup.status, 409);
    assert.equal((await dup.json()).error, 'duplicate_sell_blocked');
    assert.equal(orderCalls(calls).length, 1, '중복 요청은 KIS로 전송되지 않는다');
    assert.equal(store.readJson('trade_audit_log')[0].type, 'ORDER_SELL_BLOCKED');
    assert.equal(store.readJson('trade_audit_log')[0].status, 'DUPLICATE_SELL');
  });
});

test('실전 매도는 DO 원자 락 바인딩이 없으면 503으로 차단된다', async () => {
  const store = kv({});
  const env = makeEnv(store, { mode: 'live' }); // coordinator 없음
  const { mock, calls } = kisMock({ holdings: [SAMSUNG] });
  await withFetch(mock, async () => {
    const res = await worker.fetch(await authed('/api/auto-trade/sell', 'POST', { code: '005930', quantity: 1, orderType: '00', price: 66500, confirmLive: 'LIVE_ORDER_CONFIRMED' }), env);
    assert.equal(res.status, 503);
    assert.equal((await res.json()).error, 'atomic_guard_unavailable');
    assert.equal(orderCalls(calls).length, 0);
    assert.equal(store.readJson('trade_audit_log')[0].status, 'ATOMIC_GUARD_UNAVAILABLE');
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// 6. 모의 성공 · 거절 · 응답 불명
// ─────────────────────────────────────────────────────────────────────────────
test('모의 매도: VTTC0801U 성공 시 ORDER_SELL_SUBMITTED(PAPER) — 거절은 ORDER_SELL_FAILED 후 재시도 허용', async () => {
  const store = kv({});
  const env = makeEnv(store, { mode: 'paper' });
  const success = kisMock({ holdings: [SAMSUNG], orderResponse: { rt_cd: '0', output: { ODNO: '0000999999' } } });
  await withFetch(success.mock, async () => {
    const res = await worker.fetch(await authed('/api/auto-trade/sell', 'POST', { code: '005930', quantity: 1, orderType: '00', price: 66500 }), env);
    assert.equal(res.status, 200);
    const data = await res.json();
    assert.equal(data.order.orderId, '0000999999');
    assert.equal(data.order.trId, 'VTTC0801U');
    assert.equal(data.order.mode, 'paper');
    assertNoSecrets(data);
    const posts = orderCalls(success.calls);
    assert.equal(posts.length, 1);
    assert.equal(posts[0].url, 'https://openapivts.koreainvestment.com:29443/uapi/domestic-stock/v1/trading/order-cash');
    assert.equal(posts[0].init.headers.tr_id, 'VTTC0801U');
    const audit = store.readJson('trade_audit_log');
    assert.equal(audit[0].type, 'ORDER_SELL_SUBMITTED');
    assert.equal(audit[0].status, 'PAPER');
  });

  // KIS 확정 거절 → ORDER_SELL_FAILED, 락 해제되어 재시도 가능
  const rejStore = kv({});
  const rejEnv = makeEnv(rejStore, { mode: 'paper' });
  const rejected = kisMock({ holdings: [SAMSUNG], orderResponse: { rt_cd: '1', msg1: '주문가능수량 부족' } });
  await withFetch(rejected.mock, async () => {
    const body = { code: '005930', quantity: 1, orderType: '00', price: 66500 };
    const first = await worker.fetch(await authed('/api/auto-trade/sell', 'POST', body), rejEnv);
    assert.equal(first.status, 502);
    assert.equal((await first.json()).error, 'kis_sell_order_failed');
    const audit = rejStore.readJson('trade_audit_log');
    assert.equal(audit[0].type, 'ORDER_SELL_FAILED');
    assert.equal(audit[0].status, 'FAILED');
    // 락이 풀렸으므로 즉시 재시도해도 duplicate(409)가 아니라 다시 KIS로 전송된다
    const second = await worker.fetch(await authed('/api/auto-trade/sell', 'POST', body), rejEnv);
    assert.equal(second.status, 502);
    assert.equal((await second.json()).error, 'kis_sell_order_failed');
    assert.equal(orderCalls(rejected.calls).length, 2);
  });
});

test('매도 응답 불명(네트워크 오류)은 502 kis_sell_order_unknown + ORDER_SELL_FAILED(UNKNOWN_ORDER) + 락 유지(재전송 금지)', async () => {
  const store = kv({});
  const env = makeEnv(store, { mode: 'paper' });
  const { mock, calls } = kisMock({ holdings: [SAMSUNG], orderThrows: true });
  await withFetch(mock, async () => {
    const body = { code: '005930', quantity: 1, orderType: '00', price: 66500 };
    const first = await worker.fetch(await authed('/api/auto-trade/sell', 'POST', body), env);
    assert.equal(first.status, 502);
    assert.equal((await first.json()).error, 'kis_sell_order_unknown');
    const audit = store.readJson('trade_audit_log');
    assert.equal(audit[0].type, 'ORDER_SELL_FAILED');
    assert.equal(audit[0].status, 'UNKNOWN_ORDER');
    // 락 유지 → 즉시 재시도는 duplicate_sell_blocked(409)로 막히고 KIS로 다시 보내지 않는다
    const second = await worker.fetch(await authed('/api/auto-trade/sell', 'POST', body), env);
    assert.equal(second.status, 409);
    assert.equal((await second.json()).error, 'duplicate_sell_blocked');
    assert.equal(orderCalls(calls).length, 1);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// 7. 보유종목 조회 (읽기 전용) + 손절/익절/장마감 기준
// ─────────────────────────────────────────────────────────────────────────────
test('/api/auto-trade/positions: output1 파싱·손절/익절/장마감 기준 점검(읽기 전용, 주문 없음)', async () => {
  const store = kv({});
  const env = makeEnv(store, { mode: 'paper' });
  const { mock, calls } = kisMock({ holdings: [SAMSUNG, HYNIX] });
  await withFetch(mock, async () => {
    const res = await worker.fetch(await authed('/api/auto-trade/positions?stopLossPct=5&takeProfitPct=10&closeCutoffKst=00:00', 'GET'), env);
    assert.equal(res.status, 200);
    const data = await res.json();
    assert.equal(data.ok, true);
    assert.equal(data.kis.mode, 'paper');
    assert.equal(data.policy.stopLossPct, 5);
    assert.equal(data.policy.takeProfitPct, 10);
    assert.equal(data.policy.closeCutoffKst, '00:00');
    assertNoSecrets(data);

    assert.equal(data.positions.length, 2);
    const sam = data.positions.find((p) => p.code === '005930');
    assert.equal(sam.name, '삼성전자');
    assert.equal(sam.holdingQty, 10);
    assert.equal(sam.sellableQty, 8);
    assert.equal(sam.avgPrice, 70000);
    assert.equal(sam.pnlPct, -5);
    assert.equal(sam.exitCheck.stopLossTriggered, true);
    assert.equal(sam.exitCheck.takeProfitTriggered, false);
    assert.equal(sam.exitCheck.closeCutoffReached, true);
    assert.equal(sam.exitCheck.exitSignal, 'STOP_LOSS');
    assert.deepEqual(sam.exitCheck.exitReasons, ['STOP_LOSS', 'CLOSE_CUTOFF']);

    const hynix = data.positions.find((p) => p.code === '000660');
    assert.equal(hynix.pnlPct, 15);
    assert.equal(hynix.exitCheck.takeProfitTriggered, true);
    assert.equal(hynix.exitCheck.exitSignal, 'TAKE_PROFIT');

    assert.equal(data.summary.count, 2);
    assert.equal(data.summary.exitCandidateCount, 2);
    assert.equal(data.summary.totalEvalAmountKrw, 1585000);
    assert.equal(data.summary.totalPnlAmountKrw, 85000);

    // POST 도 같은 읽기 전용 조회를 허용한다(본문 파라미터).
    const nowM = kstNowMinute();
    const later = nowM <= 1437 ? hhmm(nowM + 2) : (nowM === 1438 ? '23:59' : null);
    const body = { stopLossPct: 6, takeProfitPct: 20, ...(later ? { closeCutoffKst: later } : {}) };
    const post = await worker.fetch(await authed('/api/auto-trade/positions', 'POST', body), env);
    assert.equal(post.status, 200);
    const postData = await post.json();
    const sam2 = postData.positions.find((p) => p.code === '005930');
    assert.equal(sam2.exitCheck.stopLossTriggered, false, '-5% 는 -6% 기준 미달');
    assert.equal(sam2.exitCheck.takeProfitTriggered, false);
    if (later) {
      assert.equal(sam2.exitCheck.closeCutoffReached, false, `${later} 이전에는 장마감 기준 미도달`);
      assert.equal(sam2.exitCheck.exitSignal, 'HOLD');
      assert.equal(postData.summary.exitCandidateCount, 0);
    }
    assert.equal(orderCalls(calls).length, 0, '보유종목 조회는 주문을 전송하지 않는다');
  });
});

test('/api/auto-trade/positions: 인증·정책 검증 — 무인증 401 · PIN 미설정 428 · 잘못된 기준 400', async () => {
  const { mock, calls } = kisMock({ holdings: [SAMSUNG] });
  await withFetch(mock, async () => {
    const noPin = kv({});
    const envNoPin = makeEnv(noPin, { pin: false });
    // PIN 미설정 env 에서는 자격증명 상태를 통과해 핸들러의 PIN 가드(428)로 떨어진다.
    const r428 = await worker.fetch(req('/api/auto-trade/positions', 'GET'), envNoPin);
    assert.equal(r428.status, 428);
    assert.equal((await r428.json()).error, 'pin_setup_required');

    const store = kv({});
    const env = makeEnv(store);
    const r401 = await worker.fetch(req('/api/auto-trade/positions', 'GET'), env);
    assert.equal(r401.status, 401);

    const bad1 = await worker.fetch(await authed('/api/auto-trade/positions?stopLossPct=0', 'GET'), env);
    assert.equal(bad1.status, 400);
    assert.equal((await bad1.json()).error, 'invalid_exit_policy');
    const bad2 = await worker.fetch(await authed('/api/auto-trade/positions?closeCutoffKst=25:00', 'GET'), env);
    assert.equal(bad2.status, 400);
    assert.equal((await bad2.json()).error, 'invalid_exit_policy');

    const r405 = await worker.fetch(await authed('/api/auto-trade/positions', 'DELETE'), env);
    assert.equal(r405.status, 405);
    assert.equal(calls.length, 0);
  });
});
