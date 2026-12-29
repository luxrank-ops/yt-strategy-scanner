// tests/kis-sell-order.test.mjs — v22.14 KIS 국내주식 매도(TTTC0801U / VTTC0801U) · 보유종목(positions) 안전 가드 회귀 테스트
//  1) 무인증 401 · PIN 미설정 428 · 킬스위치 423 · dryRun 타입 fail-closed
//  2) 보유수량 초과·미보유·매도가능수량 0(공매도) 차단 + ord_psbl_qty 누락 시 fail-closed
//  3) 입력 검증(수량·orderType·지정가 필수·호가단위 정확 일치·국내 전용·maxOrderKrw)
//  4) MAX_ORDER_KRW 상한(서버 env·규칙) 매도에도 적용 · 전략 관찰전용 게이트
//  5) dryRun 실전(TTTC0801U)/모의(VTTC0801U) 페이로드 — 주문 POST 없음
//  6) 실전 성공: ORDER_SELL_SUBMITTED · 2단계 확인 · DO 원자 락 · 멱등성 저널(재응답/충돌/중복)
//  7) 모의 성공 · 거절(락·저널 해제 후 재시도) · 응답 불명(24h UNKNOWN 저널·락 유지)
//  8) 잔고 연속조회(tr_cont) · output1 스키마 오류 · positions 읽기 전용 + 손절/익절/장마감 기준
import test from 'node:test';
import assert from 'node:assert/strict';
import worker from '../workers/yt-strategy-extractor/src/index.js';
import { AnalyzerMemory } from '../workers/yt-strategy-extractor/index.js';

const originalFetch = globalThis.fetch;
const TEST_AUTH_SECRET = 'unit-test-app-auth-secret-0123456789abcdef';
const KIS_KEYS = { KIS_APP_KEY: 'fixture-app-key-xyz', KIS_APP_SECRET: 'fixture-app-secret-xyz', KIS_ACCOUNT_NO: '12345678-01' };
const FIXTURE_TOKEN = 'fixture-token';

function json(value, status = 200, headers = {}) {
  return new Response(JSON.stringify(value), { status, headers: { 'Content-Type': 'application/json', ...headers } });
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

async function authed(path, method = 'POST', body, headers = {}) {
  return req(path, method, body, { Authorization: 'Bearer ' + (await adminToken()), ...headers });
}

/** env 생성 — 기본은 PIN 활성 + 해당 모드 토큰 캐시. */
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
  const calls = [];
  let balanceNo = 0;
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
      if (opts.pages) {
        const page = opts.pages[Math.min(balanceNo, opts.pages.length - 1)];
        balanceNo += 1;
        const headers = {};
        if (page.trCont) headers.tr_cont = page.trCont;
        return json({ rt_cd: '0', output1: page.rows, ctx_area_fk100: page.fk || '', ctx_area_nk100: page.nk || '' }, 200, headers);
      }
      if (opts.missingOutput1) return json({ rt_cd: '0', output2: [{ dnca_tot_amt: '1000000' }] });
      return json({ rt_cd: '0', output1: opts.holdings || [SAMSUNG], output2: [{ dnca_tot_amt: '1000000' }] });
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

const SELL_BASE = { code: '005930', quantity: 1, orderType: '00', price: 66500 };

// ─────────────────────────────────────────────────────────────────────────────
// 1. 인증·킬스위치 가드
// ─────────────────────────────────────────────────────────────────────────────
test('매도 라우트: PIN 미설정 428 · 무인증 401 · GET 405 (KIS 호출 0건)', async () => {
  const { mock, calls } = kisMock();
  await withFetch(mock, async () => {
    const nopin = kv({});
    const r428 = await worker.fetch(req('/api/auto-trade/sell', 'POST', SELL_BASE), makeEnv(nopin, { pin: false }));
    assert.equal(r428.status, 428);
    assert.equal((await r428.json()).error, 'pin_setup_required');

    const store = kv({});
    const env = makeEnv(store);
    const r401 = await worker.fetch(req('/api/auto-trade/sell', 'POST', SELL_BASE), env);
    assert.equal(r401.status, 401);
    assert.equal((await r401.json()).error, 'auth_required');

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
    const res = await worker.fetch(await authed('/api/auto-trade/sell', 'POST', SELL_BASE), env);
    assert.equal(res.status, 423);
    assert.equal((await res.json()).error, 'kill_switch_active');
    assert.equal(calls.length, 0, '킬스위치 중에는 KIS 호출 자체가 없어야 한다');
    const audit = store.readJson('trade_audit_log');
    assert.equal(audit[0].type, 'ORDER_SELL_BLOCKED');
    assert.equal(audit[0].status, 'KILL_SWITCH');
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// 2. 보유수량(공매도) 차단 · ord_psbl_qty fail-closed
// ─────────────────────────────────────────────────────────────────────────────
test('보유수량 초과·미보유 종목 매도는 공매도 차단(400)되고 주문은 전송되지 않는다', async () => {
  const store = kv({});
  const coordinator = createCoordinator();
  const env = makeEnv(store, { coordinator });
  const { mock, calls } = kisMock({ holdings: [SAMSUNG] }); // 보유 10주, 주문가능 8주
  await withFetch(mock, async () => {
    const over = await worker.fetch(await authed('/api/auto-trade/sell', 'POST', { ...SELL_BASE, quantity: 9 }), env);
    assert.equal(over.status, 400);
    const overData = await over.json();
    assert.equal(overData.error, 'insufficient_holdings');
    assert.equal(overData.reason, 'short_sell_blocked');
    assert.equal(overData.holdingQty, 10);
    assert.equal(overData.sellableQty, 8);
    assert.equal(overData.requestedQty, 9);
    assert.equal(orderCalls(calls).length, 0);

    const none = await worker.fetch(await authed('/api/auto-trade/sell', 'POST', { code: '000660', quantity: 1, orderType: '01' }), env);
    assert.equal(none.status, 400);
    const noneData = await none.json();
    assert.equal(noneData.error, 'insufficient_holdings');
    assert.equal(noneData.holdingQty, 0);
    assert.equal(noneData.sellableQty, 0);
    assert.equal(orderCalls(calls).length, 0);

    const audit = store.readJson('trade_audit_log');
    assert.ok(audit.some((a) => a.type === 'ORDER_SELL_BLOCKED' && a.status === 'SHORT_SELL_BLOCKED'));

    // 경계값: 주문가능 수량과 정확히 같은 8주는 dryRun 통과
    const edge = await worker.fetch(await authed('/api/auto-trade/sell', 'POST', { ...SELL_BASE, quantity: 8, dryRun: true }), env);
    assert.equal(edge.status, 200);
    const edgeData = await edge.json();
    assert.equal(edgeData.dryRun, true);
    assert.equal(edgeData.sell.remainingSellableQty, 0);
    assert.equal(orderCalls(calls).length, 0);
  });
});

test('보유는 있으나 매도가능수량 0(미체결 매도 묶임)은 별도 메시지로 차단한다', async () => {
  const store = kv({});
  const env = makeEnv(store, { coordinator: createCoordinator() });
  const locked = { ...SAMSUNG, hldg_qty: '5', ord_psbl_qty: '0' };
  const { mock, calls } = kisMock({ holdings: [locked] });
  await withFetch(mock, async () => {
    const res = await worker.fetch(await authed('/api/auto-trade/sell', 'POST', { ...SELL_BASE, quantity: 1, dryRun: true }), env);
    assert.equal(res.status, 400);
    const data = await res.json();
    assert.equal(data.error, 'insufficient_holdings');
    assert.equal(data.holdingQty, 5);
    assert.equal(data.sellableQty, 0);
    assert.match(data.message, /매도가능수량이 0주/);
    assert.equal(orderCalls(calls).length, 0);
  });
});

test('ord_psbl_qty 누락·파싱 불가는 보유수량으로 대체(fail-open)하지 않고 502로 차단한다', async () => {
  const store = kv({});
  const env = makeEnv(store, { coordinator: createCoordinator() });
  const broken = { ...SAMSUNG, ord_psbl_qty: '' };
  const { mock, calls } = kisMock({ holdings: [broken] });
  await withFetch(mock, async () => {
    const res = await worker.fetch(await authed('/api/auto-trade/sell', 'POST', { ...SELL_BASE, dryRun: true }), env);
    assert.equal(res.status, 502);
    const data = await res.json();
    assert.equal(data.error, 'kis_holdings_unavailable');
    assert.equal(data.reason, 'sellable_qty_unverifiable');
    assert.equal(orderCalls(calls).length, 0);
    const audit = store.readJson('trade_audit_log');
    assert.equal(audit[0].type, 'ORDER_SELL_BLOCKED');
    assert.equal(audit[0].status, 'HOLDINGS_UNVERIFIABLE');
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// 3. 입력 검증
// ─────────────────────────────────────────────────────────────────────────────
test('매도 입력 검증: 수량·orderType·지정가·호가단위·dryRun 타입·국내 전용·maxOrderKrw — 거부 시 KIS 호출 없음', async () => {
  const store = kv({});
  const env = makeEnv(store);
  const { mock, calls } = kisMock();
  await withFetch(mock, async () => {
    const cases = [
      [{ ...SELL_BASE, quantity: 0 }, 'invalid_order'],
      [{ ...SELL_BASE, quantity: -2 }, 'invalid_order'],
      [{ ...SELL_BASE, quantity: 1.5 }, 'invalid_order'],
      [{ ...SELL_BASE, quantity: 'abc' }, 'invalid_order'],
      [{ ...SELL_BASE, orderType: '99' }, 'invalid_order_type'],
      [{ ...SELL_BASE, orderType: undefined }, 'invalid_order_type'],
      [{ ...SELL_BASE, price: 0 }, 'invalid_price'],
      [{ ...SELL_BASE, price: undefined }, 'invalid_price'],
      [{ ...SELL_BASE, price: 66510 }, 'invalid_price'], // KRX 호가단위(100원) 불일치 — 내림하지 않고 거부
      [{ ...SELL_BASE, price: 10001 }, 'invalid_price'], // 호가단위 10원 불일치
      [{ ...SELL_BASE, market: 'US' }, 'unsupported_market'],
      [{ ...SELL_BASE, code: 'ABC' }, 'invalid_order'],
      [{ ...SELL_BASE, symbol: '000660' }, 'symbol_mismatch'],
      [{ ...SELL_BASE, maxOrderKrw: -1 }, 'invalid_budget'],
      [{ ...SELL_BASE, dryRun: 'true' }, 'invalid_dry_run'],
      [{ ...SELL_BASE, dryRun: 1 }, 'invalid_dry_run'],
    ];
    for (const [body, expected] of cases) {
      const res = await worker.fetch(await authed('/api/auto-trade/sell', 'POST', body), env);
      assert.equal(res.status, 400, JSON.stringify(body));
      assert.equal((await res.json()).error, expected, JSON.stringify(body));
    }
    assert.equal(calls.length, 0, '입력 검증 실패는 KIS를 호출하지 않는다');
    const audit = store.readJson('trade_audit_log');
    assert.ok(audit.some((a) => a.type === 'ORDER_SELL_BLOCKED' && a.status === 'INVALID_PRICE'));
    assert.ok(audit.some((a) => a.type === 'ORDER_SELL_BLOCKED' && a.status === 'INVALID_DRY_RUN'));
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// 4. MAX_ORDER_KRW 상한 · 전략 관찰전용 게이트
// ─────────────────────────────────────────────────────────────────────────────
test('MAX_ORDER_KRW 상한은 매도에도 적용된다(env·규칙·dryRun 포함)', async () => {
  const { mock, calls } = kisMock({ holdings: [SAMSUNG] });
  await withFetch(mock, async () => {
    // env 상한 100,000원 < 2주×66,500원=133,000원
    const store = kv({});
    const env = makeEnv(store, { coordinator: createCoordinator(), extra: { MAX_ORDER_KRW: '100000' } });
    const blockedRes = await worker.fetch(await authed('/api/auto-trade/sell', 'POST', { ...SELL_BASE, quantity: 2 }), env);
    assert.equal(blockedRes.status, 400);
    const bd = await blockedRes.json();
    assert.equal(bd.error, 'max_order_exceeded');
    assert.equal(bd.maxOrderKrw, 100000);
    assert.equal(bd.estimatedAmountKrw, 133000);
    assert.equal(orderCalls(calls).length, 0);
    const audit = store.readJson('trade_audit_log');
    assert.ok(audit.some((a) => a.type === 'ORDER_SELL_BLOCKED' && a.status === 'LIMIT_EXCEEDED'));

    // dryRun 에도 동일 상한 검증
    const dry = await worker.fetch(await authed('/api/auto-trade/sell', 'POST', { ...SELL_BASE, quantity: 2, dryRun: true }), env);
    assert.equal(dry.status, 400);
    assert.equal((await dry.json()).error, 'max_order_exceeded');

    // 상한 이내 1주는 통과
    const ok = await worker.fetch(await authed('/api/auto-trade/sell', 'POST', { ...SELL_BASE, quantity: 1, dryRun: true }), env);
    assert.equal(ok.status, 200);

    // 저장 규칙의 maxOrderKrw 도 서버 상한으로 적용된다
    const store2 = kv({ auto_trade_rules_v1: [{ id: 'r1', code: '005930', market: 'KR', enabled: true, maxOrderKrw: 100000 }] });
    const env2 = makeEnv(store2, { coordinator: createCoordinator(), extra: { MAX_ORDER_KRW: '5000000' } });
    const ruled = await worker.fetch(await authed('/api/auto-trade/sell', 'POST', { ...SELL_BASE, quantity: 2, dryRun: true }), env2);
    assert.equal(ruled.status, 400);
    assert.equal((await ruled.json()).error, 'max_order_exceeded');
    assert.equal(orderCalls(calls).length, 0);
  });
});

test('전략 참조가 있는 매도는 관찰전용(HOLD·관찰) 매매법이면 409로 차단된다', async () => {
  const store = kv({});
  const env = makeEnv(store, { coordinator: createCoordinator() });
  const { mock, calls } = kisMock({ holdings: [SAMSUNG] });
  await withFetch(mock, async () => {
    const res = await worker.fetch(await authed('/api/auto-trade/sell', 'POST', { ...SELL_BASE, strategyName: '[HOLD·관찰] 120일 신고가 돌파' }), env);
    assert.equal(res.status, 409);
    const data = await res.json();
    assert.equal(data.error, 'observation_only_blocked');
    assert.equal(calls.length, 0, '정책 차단은 KIS 호출 전에 이루어진다');
    const audit = store.readJson('trade_audit_log');
    assert.equal(audit[0].type, 'ORDER_SELL_BLOCKED');
    assert.equal(audit[0].status, 'OBSERVATION_ONLY');

    // 전략 참조가 없는 수동 청산은 정상 통과(dryRun)
    const manual = await worker.fetch(await authed('/api/auto-trade/sell', 'POST', { ...SELL_BASE, dryRun: true }), env);
    assert.equal(manual.status, 200);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// 5. dryRun — 실전/모의 페이로드
// ─────────────────────────────────────────────────────────────────────────────
test('dryRun(실전): TTTC0801U 실전 서버 페이로드(계좌 마스킹)만 반환하고 주문 POST는 없다', async () => {
  const store = kv({});
  const env = makeEnv(store, { mode: 'live' });
  const { mock, calls } = kisMock({ holdings: [SAMSUNG] });
  await withFetch(mock, async () => {
    const res = await worker.fetch(await authed('/api/auto-trade/sell', 'POST', { code: '005930', quantity: 2, orderType: '00', price: 66500, dryRun: true }), env);
    assert.equal(res.status, 200);
    const data = await res.json();
    assert.equal(data.ok, true);
    assert.equal(data.dryRun, true);
    assert.equal(data.sell.trId, 'TTTC0801U');
    assert.equal(data.sell.isLive, true);
    assert.equal(data.sell.endpoint, '/uapi/domestic-stock/v1/trading/order-cash');
    assert.equal(data.sell.mode, 'live');
    assert.equal(data.sell.orderType, '00');
    assert.equal(data.sell.price, 66500);
    assert.equal(data.sell.quantity, 2);
    assert.equal(data.sell.estimatedAmountKrw, 133000);
    assert.equal(data.sell.holdingQty, 10);
    assert.equal(data.sell.sellableQty, 8);
    assert.deepEqual(data.sell.payload, { CANO: '********', ACNT_PRDT_CD: '01', PDNO: '005930', ORD_DVSN: '00', ORD_QTY: '2', ORD_UNPR: '66500' });
    assertNoSecrets(data);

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
    assert.equal(data.sell.estimatedAmountKrw, 199500, '시장가 예상금액 = 현재가 66,500 × 3주 추정');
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
// 6. 실전 매도 성공 · 2단계 확인 · DO 원자 락 · 멱등성 저널
// ─────────────────────────────────────────────────────────────────────────────
test('실전 매도: 확인문 누락 400 → 확인 후 TTTC0801U 전송·ORDER_SELL_SUBMITTED·같은 요청은 멱등 재응답·다른 수량은 409 중복 차단', async () => {
  const store = kv({});
  const coordinator = createCoordinator();
  const env = makeEnv(store, { mode: 'live', coordinator });
  const { mock, calls } = kisMock({ holdings: [SAMSUNG] });
  const body = { code: '005930', quantity: 2, orderType: '00', price: 66500 };

  await withFetch(mock, async () => {
    const noConfirm = await worker.fetch(await authed('/api/auto-trade/sell', 'POST', body), env);
    assert.equal(noConfirm.status, 400);
    assert.equal((await noConfirm.json()).error, 'live_confirm_required');
    assert.equal(orderCalls(calls).length, 0);
    assert.equal(store.readJson('trade_audit_log').some((a) => a.type === 'ORDER_SELL_BLOCKED' && a.status === 'LIVE_CONFIRM_REQUIRED'), true);

    const ok = await worker.fetch(await authed('/api/auto-trade/sell', 'POST', { ...body, confirmLive: 'LIVE_ORDER_CONFIRMED' }), env);
    assert.equal(ok.status, 200);
    const data = await ok.json();
    assert.equal(data.ok, true);
    assert.ok(typeof data.idempotencyKey === 'string' && data.idempotencyKey.length > 0);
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
    assert.ok(posts[0].init.signal, '매도 주문 fetch 에는 타임아웃 AbortSignal 이 걸린다');

    const audit = store.readJson('trade_audit_log');
    assert.equal(audit[0].type, 'ORDER_SELL_SUBMITTED');
    assert.equal(audit[0].status, 'LIVE');
    assert.match(audit[0].message, /0000117057/);

    // 같은 요청 재시도 → 멱등성 저널이 기존 접수 결과를 그대로 반환(재전송 없음)
    const replay = await worker.fetch(await authed('/api/auto-trade/sell', 'POST', { ...body, confirmLive: 'LIVE_ORDER_CONFIRMED' }), env);
    assert.equal(replay.status, 200);
    const replayData = await replay.json();
    assert.equal(replayData.idempotentReplay, true);
    assert.equal(replayData.order.orderId, '0000117057');
    assert.equal(orderCalls(calls).length, 1, '멱등 재응답은 KIS로 다시 보내지 않는다');

    // 다른 수량(1주)으로 직후 재요청 → DO 원자 락이 중복 매도 차단
    const dup = await worker.fetch(await authed('/api/auto-trade/sell', 'POST', { ...body, quantity: 1, confirmLive: 'LIVE_ORDER_CONFIRMED' }), env);
    assert.equal(dup.status, 409);
    assert.equal((await dup.json()).error, 'duplicate_sell_blocked');
    assert.equal(orderCalls(calls).length, 1, '중복 요청은 KIS로 전송되지 않는다');
    assert.equal(store.readJson('trade_audit_log')[0].type, 'ORDER_SELL_BLOCKED');
    assert.equal(store.readJson('trade_audit_log')[0].status, 'DUPLICATE_SELL');
  });
});

test('모의·실전 모두 DO 원자 락 바인딩이 없으면 503 atomic_guard_unavailable 로 차단된다', async () => {
  const { mock, calls } = kisMock({ holdings: [SAMSUNG] });
  await withFetch(mock, async () => {
    const liveStore = kv({});
    const liveEnv = makeEnv(liveStore, { mode: 'live' });
    const live = await worker.fetch(await authed('/api/auto-trade/sell', 'POST', { ...SELL_BASE, confirmLive: 'LIVE_ORDER_CONFIRMED' }), liveEnv);
    assert.equal(live.status, 503);
    assert.equal((await live.json()).error, 'atomic_guard_unavailable');
    assert.equal(liveStore.readJson('trade_audit_log')[0].status, 'ATOMIC_GUARD_UNAVAILABLE');

    const paperStore = kv({});
    const paperEnv = makeEnv(paperStore, { mode: 'paper' });
    const paper = await worker.fetch(await authed('/api/auto-trade/sell', 'POST', SELL_BASE), paperEnv);
    assert.equal(paper.status, 503);
    assert.equal((await paper.json()).error, 'atomic_guard_unavailable');
    assert.equal(paperStore.readJson('trade_audit_log')[0].status, 'ATOMIC_GUARD_UNAVAILABLE');
    assert.equal(orderCalls(calls).length, 0);
  });
});

test('실전 매도: Idempotency-Key 가 다른 주문 내용에 이미 쓰이면 409 idempotency_key_conflict', async () => {
  const store = kv({});
  const env = makeEnv(store, { mode: 'live', coordinator: createCoordinator() });
  const { mock, calls } = kisMock({ holdings: [SAMSUNG] });
  await withFetch(mock, async () => {
    const key = 'sell-key-0001-aaaa';
    const first = await worker.fetch(await authed('/api/auto-trade/sell', 'POST', { ...SELL_BASE, quantity: 1, confirmLive: 'LIVE_ORDER_CONFIRMED', idempotencyKey: key }), env);
    assert.equal(first.status, 200);
    const firstData = await first.json();
    assert.equal(firstData.idempotencyKey, key);
    // 같은 키 + 다른 수량 → 충돌(재전송 금지)
    const conflict = await worker.fetch(await authed('/api/auto-trade/sell', 'POST', { ...SELL_BASE, quantity: 2, confirmLive: 'LIVE_ORDER_CONFIRMED', idempotencyKey: key }), env);
    assert.equal(conflict.status, 409);
    assert.equal((await conflict.json()).error, 'idempotency_key_conflict');
    assert.equal(orderCalls(calls).length, 1);
    // 형식 오류 키
    const bad = await worker.fetch(await authed('/api/auto-trade/sell', 'POST', { ...SELL_BASE, confirmLive: 'LIVE_ORDER_CONFIRMED', idempotencyKey: 'short' }), env);
    assert.equal(bad.status, 400);
    assert.equal((await bad.json()).error, 'invalid_idempotency_key');
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// 7. 모의 성공 · 거절 · 응답 불명
// ─────────────────────────────────────────────────────────────────────────────
test('모의 매도: VTTC0801U 성공 시 ORDER_SELL_SUBMITTED(PAPER) — 거절은 ORDER_SELL_FAILED 후 저널·락 해제로 재시도 허용', async () => {
  const store = kv({});
  const env = makeEnv(store, { mode: 'paper', coordinator: createCoordinator() });
  const success = kisMock({ holdings: [SAMSUNG], orderResponse: { rt_cd: '0', output: { ODNO: '0000999999' } } });
  await withFetch(success.mock, async () => {
    const res = await worker.fetch(await authed('/api/auto-trade/sell', 'POST', SELL_BASE), env);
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

  // KIS 확정 거절 → ORDER_SELL_FAILED, 락·저널 해제되어 재시도 가능
  const rejStore = kv({});
  const rejEnv = makeEnv(rejStore, { mode: 'paper', coordinator: createCoordinator() });
  const rejected = kisMock({ holdings: [SAMSUNG], orderResponse: { rt_cd: '1', msg1: '주문가능수량 부족' } });
  await withFetch(rejected.mock, async () => {
    const first = await worker.fetch(await authed('/api/auto-trade/sell', 'POST', SELL_BASE), rejEnv);
    assert.equal(first.status, 502);
    assert.equal((await first.json()).error, 'kis_sell_order_failed');
    const audit = rejStore.readJson('trade_audit_log');
    assert.equal(audit[0].type, 'ORDER_SELL_FAILED');
    assert.equal(audit[0].status, 'FAILED');
    const second = await worker.fetch(await authed('/api/auto-trade/sell', 'POST', SELL_BASE), rejEnv);
    assert.equal(second.status, 502);
    assert.equal((await second.json()).error, 'kis_sell_order_failed');
    assert.equal(orderCalls(rejected.calls).length, 2, '확정 거절 후에는 같은 요청을 다시 KIS로 보낼 수 있다');
  });
});

test('매도 응답 불명(네트워크 오류)은 502 kis_sell_order_unknown + UNKNOWN 저널(24h)·락 유지 — 같은 요청 재전송 금지', async () => {
  const store = kv({});
  const env = makeEnv(store, { mode: 'paper', coordinator: createCoordinator() });
  const { mock, calls } = kisMock({ holdings: [SAMSUNG], orderThrows: true });
  await withFetch(mock, async () => {
    const first = await worker.fetch(await authed('/api/auto-trade/sell', 'POST', SELL_BASE), env);
    assert.equal(first.status, 502);
    assert.equal((await first.json()).error, 'kis_sell_order_unknown');
    const audit = store.readJson('trade_audit_log');
    assert.equal(audit[0].type, 'ORDER_SELL_FAILED');
    assert.equal(audit[0].status, 'UNKNOWN_ORDER');

    // 같은 요청 재시도 → UNKNOWN 저널 replay(재전송 없음)
    const same = await worker.fetch(await authed('/api/auto-trade/sell', 'POST', SELL_BASE), env);
    assert.equal(same.status, 502);
    const sameData = await same.json();
    assert.equal(sameData.error, 'kis_sell_order_unknown');
    assert.equal(sameData.idempotentReplay, true);
    assert.equal(orderCalls(calls).length, 1);

    // 다른 수량으로 우회 재시도 → 락이 중복 차단
    const other = await worker.fetch(await authed('/api/auto-trade/sell', 'POST', { ...SELL_BASE, quantity: 2 }), env);
    assert.equal(other.status, 409);
    assert.equal((await other.json()).error, 'duplicate_sell_blocked');
    assert.equal(orderCalls(calls).length, 1);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// 8. 잔고 연속조회 · 스키마 오류
// ─────────────────────────────────────────────────────────────────────────────
test('잔고 연속조회(tr_cont=M): 전체 페이지를 합쳐 보유종목·매도 검증에 사용한다', async () => {
  const store = kv({});
  const env = makeEnv(store, { mode: 'paper', coordinator: createCoordinator() });
  const pages = [
    { rows: [SAMSUNG], trCont: 'M', fk: 'F1', nk: 'N1' },
    { rows: [HYNIX], trCont: 'D' },
  ];
  const { mock, calls } = kisMock({ pages });
  await withFetch(mock, async () => {
    const pos = await worker.fetch(await authed('/api/auto-trade/positions', 'GET'), env);
    assert.equal(pos.status, 200);
    const posData = await pos.json();
    assert.deepEqual(posData.positions.map((p) => p.code).sort(), ['000660', '005930']);
    assert.equal(posData.summary.count, 2);
    const bals = balanceCalls(calls);
    assert.equal(bals.length, 2);
    assert.equal(new URL(bals[0].url).searchParams.get('CTX_AREA_FK100'), '');
    assert.equal(new URL(bals[1].url).searchParams.get('CTX_AREA_FK100'), 'F1');
    assert.equal(new URL(bals[1].url).searchParams.get('CTX_AREA_NK100'), 'N1');

    // 2페이지에만 있는 종목(000660) 매도 dryRun 통과 → 실제로 보유 검증에 쓰인다
    const sell = await worker.fetch(await authed('/api/auto-trade/sell', 'POST', { code: '000660', quantity: 1, orderType: '01', dryRun: true }), env);
    assert.equal(sell.status, 200);
    const sellData = await sell.json();
    assert.equal(sellData.sell.holdingQty, 4);
  });
});

test('잔고 응답 이상(tr_cont=M 인데 컨텍스트 없음 · output1 누락)은 부분/빈 잔고로 쓰지 않고 502로 차단한다', async () => {
  await withFetch(kisMock({ pages: [{ rows: [SAMSUNG], trCont: 'M' }] }).mock, async () => {
    const store = kv({});
    const env = makeEnv(store, { mode: 'paper', coordinator: createCoordinator() });
    const res = await worker.fetch(await authed('/api/auto-trade/sell', 'POST', { ...SELL_BASE, dryRun: true }), env);
    assert.equal(res.status, 502);
    assert.equal((await res.json()).error, 'kis_holdings_unavailable');
  });
  await withFetch(kisMock({ missingOutput1: true }).mock, async () => {
    const store = kv({});
    const env = makeEnv(store, { mode: 'paper', coordinator: createCoordinator() });
    const pos = await worker.fetch(await authed('/api/auto-trade/positions', 'GET'), env);
    assert.equal(pos.status, 502);
    assert.equal((await pos.json()).error, 'kis_holdings_unavailable');
    const sell = await worker.fetch(await authed('/api/auto-trade/sell', 'POST', { ...SELL_BASE, dryRun: true }), env);
    assert.equal(sell.status, 502);
    assert.equal((await sell.json()).error, 'kis_holdings_unavailable');
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// 9. 보유종목 조회 (읽기 전용) + 손절/익절/장마감 기준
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
