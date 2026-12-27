// tests/trade-safety-guards.test.mjs — v22.3 실전 전환 전 안전장치 3건 회귀 테스트
//  1) Workers KV 원자성 부재 방어 — DO 코디네이터 원자 락, KV 최선노력 락(재조회 검증),
//     주문 멱등성 키 저널(재응답/재전송 금지/충돌), 상태 쓰기 낙관적 revision 재검증.
//  2) PIN 미설정 시 실주문·민감 거래 API fail-closed(428 pin_setup_required) 가드.
//  3) 미국 주문·규칙·잔고 조회의 거래소(exchange) 기본값 NASD 추정 제거 — 명시 필수 검증.
import test from 'node:test';
import assert from 'node:assert/strict';
import worker from '../workers/yt-strategy-extractor/src/index.js';
import { AnalyzerMemory } from '../workers/yt-strategy-extractor/index.js';
import { hashText, claimKvLock, withStateMutation } from '../workers/yt-strategy-extractor/src/kv-concurrency.js';

const originalFetch = globalThis.fetch;
const TEST_AUTH_SECRET = 'unit-test-app-auth-secret-0123456789abcdef';

function json(value, status = 200) {
  return new Response(JSON.stringify(value), { status, headers: { 'Content-Type': 'application/json' } });
}

/** 인메모리 KV 모의객체. getHook(key, callNo) 로 경쟁 상황(중간 수정)을 재현할 수 있다. */
function kv(initial = {}, opts = {}) {
  const data = new Map(Object.entries(initial).map(([k, v]) => [k, opts.raw ? v : JSON.stringify(v)]));
  const failGet = new Set(opts.getFailKeys || []);
  const failPut = new Set(opts.putFailKeys || []);
  const puts = [];
  const getCounts = new Map();
  return {
    data,
    puts,
    async get(k) {
      const n = (getCounts.get(k) || 0) + 1;
      getCounts.set(k, n);
      if (opts.getThrows || failGet.has(k)) throw new Error('kv unavailable');
      if (typeof opts.getHook === 'function') {
        const hooked = opts.getHook(k, n);
        if (hooked !== undefined) return hooked;
      }
      return data.has(k) ? data.get(k) : null;
    },
    async put(k, v) {
      puts.push({ key: k, value: v });
      if (opts.putThrows || failPut.has(k)) throw new Error('kv put failed');
      data.set(k, v);
    },
  };
}

function req(path, method = 'GET', body, headers = {}) {
  return new Request('https://worker.test' + path, {
    method,
    ...(body || Object.keys(headers).length ? { headers: { ...(body ? { 'Content-Type': 'application/json' } : {}), ...headers }, ...(body ? { body: JSON.stringify(body) } : {}) } : {}),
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
function enablePin(store) {
  store.data.set('auth_config_v1', JSON.stringify({ enabled: true, version: 1, updatedAt: '2026-12-27T00:00:00.000Z' }));
  return store;
}
async function authed(path, method, body) {
  return req(path, method, body, { Authorization: 'Bearer ' + (await adminToken()) });
}

const KIS_KEYS = { KIS_APP_KEY: 'k', KIS_APP_SECRET: 's', KIS_ACCOUNT_NO: '12345678-01' };
function kisEnv(store, mode, extra = {}) {
  return { ...KIS_KEYS, KIS_MODE: mode, LEARNING_KV: store, APP_AUTH_SECRET: TEST_AUTH_SECRET, KV_LOCK_VERIFY_MS: 0, ...extra };
}
function kisSeed(mode, extra = {}) {
  return {
    [`kis_token_${mode}`]: { token: 'fixture-token', expiresAt: Date.now() + 3600000 },
    auto_trade_rules_v1: [{ id: 'r1', code: '005930', market: 'KR', enabled: true, maxOrderKrw: 5000000, budgetKrw: 5000000, entryPrice: 10000 }],
    ...extra,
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
  return {
    store,
    binding: { idFromName: (name) => name, get: () => stub },
  };
}

function kisMock(handler) {
  const calls = [];
  const mock = async (input, init = {}) => {
    const url = String(typeof input === 'string' ? input : input.url);
    calls.push({ url, init });
    if (url.includes('KRW=X')) return json({ chart: { result: [{ meta: { regularMarketPrice: 1450 } }] } });
    return handler(url, init);
  };
  return { mock, calls };
}
async function withFetch(mock, fn) {
  globalThis.fetch = mock;
  try { return await fn(); } finally { globalThis.fetch = originalFetch; }
}

// ─────────────────────────────────────────────────────────────────────────────
// 1. KV 원자성 방어 — Durable Object 코디네이터
// ─────────────────────────────────────────────────────────────────────────────
test('DO 코디네이터: 같은 락에 동시 claim 이 몰려도 정확히 하나만 획득한다', async () => {
  const co = createCoordinator();
  const id = co.binding.idFromName('trade-coordinator-v1');
  const stub = co.binding.get(id);
  const results = await Promise.all(Array.from({ length: 5 }, (_, i) => stub.fetch('https://trade-coordinator.internal/coordinator/claim', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ key: 'order_lock:005930:1', owner: `owner-${i}`, ttlMs: 60000 }),
  }).then((r) => r.json())));
  const winners = results.filter((r) => r.acquired);
  assert.equal(winners.length, 1, '원자적 락은 단 1명만 통과시킨다');
  assert.equal(results.filter((r) => !r.acquired && r.existing).length, 4);
});

test('DO 코디네이터: 활성 락 거부 → 소유자만 해제 → 만료된 락 인수, 잘못된 키는 400', async () => {
  const co = createCoordinator();
  const stub = co.binding.get('trade-coordinator-v1');
  const call = (path, body) => stub.fetch('https://trade-coordinator.internal/coordinator/' + path, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  }).then(async (r) => ({ status: r.status, data: await r.json() }));

  assert.equal((await call('claim', { key: 'k1', owner: 'A', ttlMs: 60000 })).data.acquired, true);
  const denied = await call('claim', { key: 'k1', owner: 'B', ttlMs: 60000 });
  assert.equal(denied.data.acquired, false);
  assert.equal(denied.data.existing.owner, 'A');
  assert.equal((await call('release', { key: 'k1', owner: 'B' })).data.released, false, '소유자가 아니면 해제 불가');
  assert.equal((await call('peek', { key: 'k1' })).data.active, true);
  assert.equal((await call('release', { key: 'k1', owner: 'A' })).data.released, true);
  assert.equal((await call('claim', { key: 'k1', owner: 'B', ttlMs: 60000 })).data.acquired, true);
  // 만료된 락은 인수 가능
  co.store.set('coord:k2', { owner: 'old', expiresAt: Date.now() - 10 });
  assert.equal((await call('claim', { key: 'k2', owner: 'C', ttlMs: 60000 })).data.acquired, true);
  // 잘못된 키 형식
  assert.equal((await call('claim', { key: 'bad key with spaces', owner: 'C' })).status, 400);
});

test('KV 폴백 락: 쓰기 후 재조회에서 다른 소유자가 덮었으면 경쟁 패배로 차단한다(최선노력)', async () => {
  const contest = JSON.stringify({ owner: 'ownerB', ts: Date.now(), expiresAt: Date.now() + 60000 });
  const store = kv({}, {
    getHook: (key, n) => {
      if (key === 'order_lock:005930:1' && n >= 2) return contest; // verify 재조회 시점엔 다른 소유자가 기록됨
      return undefined;
    },
  });
  const r = await claimKvLock(store, 'order_lock:005930:1', 'ownerA', 60000, { verifyDelayMs: 0 });
  assert.equal(r.acquired, false);
  assert.equal(r.lostRace, true);
  assert.equal(r.backend, 'kv');
});

// ─────────────────────────────────────────────────────────────────────────────
// 1-2. KV 원자성 방어 — 멱등성 키 주문 저널
// ─────────────────────────────────────────────────────────────────────────────
test('주문 멱등성: 같은 멱등성 키 재요청은 KIS를 다시 호출하지 않고 같은 주문 결과를 재응답한다', async () => {
  const store = enablePin(kv(kisSeed('paper')));
  const env = kisEnv(store, 'paper');
  let orderCalls = 0;
  const { mock } = kisMock(async (url) => {
    if (url.includes('/trading/order-cash')) { orderCalls++; return json({ rt_cd: '0', output: { ODNO: 'OD-1001' } }); }
    return new Response('', { status: 404 });
  });
  await withFetch(mock, async () => {
    const body = { code: '005930', name: '삼성전자', price: 10000, quantity: 1, idempotencyKey: 'idem-order-0001' };
    const r1 = await worker.fetch(await authed('/api/auto-trade/execute', 'POST', body), env);
    const d1 = await r1.json();
    assert.equal(r1.status, 200, JSON.stringify(d1));
    assert.equal(orderCalls, 1);
    assert.equal(d1.order.orderId, 'OD-1001');
    assert.equal(d1.idempotencyKey, 'idem-order-0001');

    const r2 = await worker.fetch(await authed('/api/auto-trade/execute', 'POST', body), env);
    const d2 = await r2.json();
    assert.equal(r2.status, 200);
    assert.equal(d2.idempotentReplay, true);
    assert.equal(d2.order.orderId, 'OD-1001');
    assert.equal(orderCalls, 1, '같은 멱등성 키는 KIS 주문을 다시 보내지 않는다');

    // 헤더 Idempotency-Key 로도 동일하게 동작
    const r3 = await worker.fetch(req('/api/auto-trade/execute', 'POST', { code: '005930', name: '삼성전자', price: 10000, quantity: 1 }, {
      Authorization: 'Bearer ' + (await adminToken()), 'Idempotency-Key': 'idem-order-0001',
    }), env);
    assert.equal((await r3.json()).idempotentReplay, true);
    assert.equal(orderCalls, 1);
  });
  const journal = JSON.parse(store.data.get('order_idem:idem-order-0001'));
  assert.equal(journal.state, 'ACCEPTED');
});

test('주문 멱등성: 같은 키로 다른 주문 내용(수량 변경)을 보내면 409 idempotency_key_conflict', async () => {
  const store = enablePin(kv(kisSeed('paper')));
  const env = kisEnv(store, 'paper');
  let orderCalls = 0;
  const { mock } = kisMock(async (url) => {
    if (url.includes('/trading/order-cash')) { orderCalls++; return json({ rt_cd: '0', output: { ODNO: 'OD-1' } }); }
    return new Response('', { status: 404 });
  });
  await withFetch(mock, async () => {
    const first = await worker.fetch(await authed('/api/auto-trade/execute', 'POST', { code: '005930', price: 10000, quantity: 1, idempotencyKey: 'idem-conflict-1' }), env);
    assert.equal(first.status, 200);
    const second = await worker.fetch(await authed('/api/auto-trade/execute', 'POST', { code: '005930', price: 10000, quantity: 2, idempotencyKey: 'idem-conflict-1' }), env);
    const d2 = await second.json();
    assert.equal(second.status, 409);
    assert.equal(d2.error, 'idempotency_key_conflict');
    assert.equal(orderCalls, 1);
  });
});

test('주문 멱등성: 처리 중(PENDING)·응답 불명(UNKNOWN) 상태면 같은 키 재전송을 차단한다', async () => {
  const fingerprint = hashText(['KR', '', '005930', '1', '10000', 'paper'].join('|'));
  const pendingStore = enablePin(kv(kisSeed('paper', {
    'order_idem:idem-pending-1': { idemKey: 'idem-pending-1', fingerprint, state: 'PENDING', expiresAt: Date.now() + 60000 },
  })));
  let orderCalls = 0;
  const { mock } = kisMock(async (url) => {
    if (url.includes('/trading/order-cash')) { orderCalls++; throw new TypeError('fetch failed'); }
    return new Response('', { status: 404 });
  });
  await withFetch(mock, async () => {
    const pending = await worker.fetch(await authed('/api/auto-trade/execute', 'POST', { code: '005930', price: 10000, quantity: 1, idempotencyKey: 'idem-pending-1' }), kisEnv(pendingStore, 'paper'));
    const pd = await pending.json();
    assert.equal(pending.status, 409);
    assert.equal(pd.error, 'order_in_progress');
    assert.equal(orderCalls, 0, 'PENDING 인 주문은 다시 보내지 않는다');

    // 응답 불명(UNKNOWN) → 첫 요청은 1회 전송 후 kis_order_unknown, 같은 키 재요청은 재전송 없이 같은 오류
    const unknownStore = enablePin(kv(kisSeed('paper')));
    const env = kisEnv(unknownStore, 'paper');
    const body = { code: '005930', price: 10000, quantity: 1, idempotencyKey: 'idem-unknown-1' };
    const r1 = await worker.fetch(await authed('/api/auto-trade/execute', 'POST', body), env);
    assert.equal(r1.status, 502);
    assert.equal((await r1.json()).error, 'kis_order_unknown');
    assert.equal(orderCalls, 1);
    const r2 = await worker.fetch(await authed('/api/auto-trade/execute', 'POST', body), env);
    const d2 = await r2.json();
    assert.equal(r2.status, 502);
    assert.equal(d2.error, 'kis_order_unknown');
    assert.equal(d2.idempotentReplay, true);
    assert.equal(orderCalls, 1, 'UNKNOWN 주문은 같은 키로도 재전송하지 않는다');
    const unk = JSON.parse(unknownStore.data.get('order_idem:idem-unknown-1'));
    assert.equal(unk.state, 'UNKNOWN');
    assert.ok(unk.expiresAt - Date.now() > 23 * 3600 * 1000, 'UNKNOWN 은 자동 키여도 24시간 보존된다');
  });
});

test('주문 멱등성: 확정 미전송·확정 거절은 락을 풀고 저널을 만료시켜 같은 키 재시도를 허용한다', async () => {
  const store = enablePin(kv(kisSeed('paper')));
  const env = kisEnv(store, 'paper');
  let orderCalls = 0;
  let reject = true;
  const { mock } = kisMock(async (url) => {
    if (url.includes('/trading/order-cash')) {
      orderCalls++;
      return reject ? json({ rt_cd: '1', msg1: '주문가능금액 초과' }, 400) : json({ rt_cd: '0', output: { ODNO: 'OD-RETRY' } });
    }
    return new Response('', { status: 404 });
  });
  await withFetch(mock, async () => {
    const body = { code: '005930', price: 10000, quantity: 1, idempotencyKey: 'idem-retry-01' };
    const r1 = await worker.fetch(await authed('/api/auto-trade/execute', 'POST', body), env);
    assert.equal(r1.status, 502);
    assert.equal((await r1.json()).error, 'kis_order_failed');
    reject = false;
    const r2 = await worker.fetch(await authed('/api/auto-trade/execute', 'POST', body), env);
    const d2 = await r2.json();
    assert.equal(r2.status, 200, JSON.stringify(d2));
    assert.equal(d2.order.orderId, 'OD-RETRY');
    assert.equal(orderCalls, 2, '확정 거절 후에는 같은 키로 정상 재시도할 수 있다');
  });
});

test('주문 멱등성: 저널 저장 실패 시 주문을 차단하고 락을 해제 상태로 남긴다', async () => {
  const store = enablePin(kv(kisSeed('paper'), { putFailKeys: ['order_idem:idem-jfail-001'] }));
  const env = kisEnv(store, 'paper');
  let orderCalls = 0;
  const { mock } = kisMock(async (url) => {
    if (url.includes('/trading/order-cash')) { orderCalls++; return json({ rt_cd: '0', output: { ODNO: 'X' } }); }
    return new Response('', { status: 404 });
  });
  await withFetch(mock, async () => {
    const res = await worker.fetch(await authed('/api/auto-trade/execute', 'POST', { code: '005930', price: 10000, quantity: 1, idempotencyKey: 'idem-jfail-001' }), env);
    assert.equal(res.status, 503);
    assert.equal((await res.json()).error, 'order_guard_unavailable');
    assert.equal(orderCalls, 0);
  });
  const lock = JSON.parse(store.data.get('order_lock:005930:1'));
  assert.equal(lock.released, true, '저널 기록 실패 시 락을 풀어 재시도를 막지 않는다');
});

test('원자적 주문 락(DO): 동시에 들어온 같은 종목·수량 주문 2건 중 1건만 KIS로 전송된다', async () => {
  const co = createCoordinator();
  const store = enablePin(kv(kisSeed('paper')));
  const env = kisEnv(store, 'paper', { ANALYZER_MEMORY: co.binding });
  let orderCalls = 0;
  const { mock } = kisMock(async (url) => {
    if (url.includes('/trading/order-cash')) {
      orderCalls++;
      await new Promise((r) => setTimeout(r, 25));
      return json({ rt_cd: '0', output: { ODNO: 'OD-CONC-' + orderCalls } });
    }
    return new Response('', { status: 404 });
  });
  await withFetch(mock, async () => {
    const [r1, r2] = await Promise.all([
      worker.fetch(await authed('/api/auto-trade/execute', 'POST', { code: '005930', price: 10000, quantity: 1, idempotencyKey: 'idem-conc-A1' }), env),
      worker.fetch(await authed('/api/auto-trade/execute', 'POST', { code: '005930', price: 10000, quantity: 1, idempotencyKey: 'idem-conc-B2' }), env),
    ]);
    const d1 = await r1.json();
    const d2 = await r2.json();
    const statuses = [r1.status, r2.status].sort();
    assert.deepEqual(statuses, [200, 409], JSON.stringify([d1, d2]));
    const denied = r1.status === 409 ? d1 : d2;
    assert.equal(denied.error, 'duplicate_order_blocked');
    assert.equal(orderCalls, 1, 'DO 원자 락으로 중복 주문이 1건만 전송된다');
  });
});

test('실전 주문: 원자적 코디네이터(DO)가 바인딩되지 않았으면 fail-closed(503)로 차단한다', async () => {
  const store = enablePin(kv(kisSeed('live')));
  const env = kisEnv(store, 'live');
  let orderCalls = 0;
  const { mock } = kisMock(async (url) => {
    if (url.includes('/trading/order-cash')) { orderCalls++; return json({ rt_cd: '0', output: { ODNO: 'X' } }); }
    return new Response('', { status: 404 });
  });
  await withFetch(mock, async () => {
    const res = await worker.fetch(await authed('/api/auto-trade/execute', 'POST', { code: '005930', price: 10000, quantity: 1, confirmLive: 'LIVE_ORDER_CONFIRMED', idempotencyKey: 'idem-live-nodo-1' }), env);
    assert.equal(res.status, 503);
    assert.equal((await res.json()).error, 'atomic_guard_unavailable');
    assert.equal(orderCalls, 0);
  });
});

test('실전 주문: DO 코디네이터 + 멱등성 키가 있으면 1회만 전송하고 재요청은 재응답한다', async () => {
  const co = createCoordinator();
  const store = enablePin(kv(kisSeed('live')));
  const env = kisEnv(store, 'live', { ANALYZER_MEMORY: co.binding });
  let orderCalls = 0;
  const { mock } = kisMock(async (url) => {
    if (url.includes('/trading/order-cash')) { orderCalls++; return json({ rt_cd: '0', output: { ODNO: 'OD-LIVE-1' } }); }
    return new Response('', { status: 404 });
  });
  await withFetch(mock, async () => {
    const body = { code: '005930', price: 10000, quantity: 1, confirmLive: 'LIVE_ORDER_CONFIRMED', idempotencyKey: 'idem-live-do-001' };
    const r1 = await worker.fetch(await authed('/api/auto-trade/execute', 'POST', body), env);
    const d1 = await r1.json();
    assert.equal(r1.status, 200, JSON.stringify(d1));
    assert.equal(true, co.store.has('coord:order_lock:005930:1'), '실전 주문 락은 DO 코디네이터에 기록된다');
    const r2 = await worker.fetch(await authed('/api/auto-trade/execute', 'POST', body), env);
    assert.equal((await r2.json()).idempotentReplay, true);
    assert.equal(orderCalls, 1);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// 1-3. KV 원자성 방어 — 상태 쓰기 낙관적 가드 / DO 직렬화
// ─────────────────────────────────────────────────────────────────────────────
test('보관함 저장: 읽기와 쓰기 사이에 다른 요청이 먼저 수정했으면 409 library_conflict 로 덮어쓰지 않는다', async () => {
  const seed = [{ id: 'keep', name: '기존', strategy: { name: '기존' } }];
  const concurrent = [{ id: 'other', name: '동시에 저장된 항목', strategy: { name: '동시' } }];
  const store = kv({ saved_strategies: seed }, {
    getHook: (key, n) => (key === 'saved_strategies' && n >= 2 ? JSON.stringify(concurrent) : undefined),
  });
  const res = await worker.fetch(req('/api/strategies', 'POST', { id: 'mine', name: '내 항목', strategy: { name: '내 항목' }, skipIntakeGate: true }), { LEARNING_KV: store });
  const data = await res.json();
  assert.equal(res.status, 409);
  assert.equal(data.error, 'library_conflict');
  assert.equal(store.puts.filter((p) => p.key === 'saved_strategies').length, 0, '경쟁 중인 저장 내용을 덮어쓰지 않는다');
});

test('보관함 저장: DO 락이 있으면 동시 저장 2건이 유실 없이 모두 보존된다', async () => {
  const co = createCoordinator();
  const store = kv({});
  const env = { LEARNING_KV: store, ANALYZER_MEMORY: co.binding };
  const [r1, r2] = await Promise.all([
    worker.fetch(req('/api/strategies', 'POST', { id: 'item_a', name: 'A전략', strategy: { name: 'A전략' }, skipIntakeGate: true }), env),
    worker.fetch(req('/api/strategies', 'POST', { id: 'item_b', name: 'B전략', strategy: { name: 'B전략' }, skipIntakeGate: true }), env),
  ]);
  const d1 = await r1.json();
  const d2 = await r2.json();
  assert.equal(r1.status, 200, JSON.stringify(d1));
  assert.equal(r2.status, 200, JSON.stringify(d2));
  const stored = JSON.parse(store.data.get('saved_strategies'));
  assert.deepEqual(stored.map((x) => x.id).sort(), ['item_a', 'item_b'], '동시 저장 2건 모두 보존');
});

test('자동매매 규칙 저장: 경합으로 먼저 바뀌면 409 rules_conflict 로 기존 규칙을 보존한다', async () => {
  const seed = [{ id: 'old', code: '005930', market: 'KR', enabled: true }];
  const other = [{ id: 'old', code: '005930', market: 'KR', enabled: true }, { id: 'concurrent', code: '000660', market: 'KR', enabled: true }];
  const store = enablePin(kv({ auto_trade_rules_v1: seed }, {
    getHook: (key, n) => (key === 'auto_trade_rules_v1' && n >= 2 ? JSON.stringify(other) : undefined),
  }));
  const res = await worker.fetch(await authed('/api/auto-trade/rules', 'POST', { code: '035420', name: 'NAVER' }), { LEARNING_KV: store, APP_AUTH_SECRET: TEST_AUTH_SECRET });
  const data = await res.json();
  assert.equal(res.status, 409);
  assert.equal(data.error, 'rules_conflict');
  assert.equal(store.puts.filter((p) => p.key === 'auto_trade_rules_v1').length, 0);
});

test('가상계좌 매수: 경합으로 계좌가 먼저 바뀌면 409 paper_conflict 로 기존 상태를 보존한다', async () => {
  const seed = { initialSeedKrw: 10000000, cashKrw: 10000000, realizedPnlKrw: 0, wins: 0, losses: 0, positions: [], history: [] };
  const modified = { ...seed, cashKrw: 5000000, positions: [{ id: 'other', code: '000660', name: 'SK', market: 'KR', avgPrice: 100, quantity: 1, costKrw: 100 }] };
  const store = kv({ paper_account_v1: seed }, {
    getHook: (key, n) => (key === 'paper_account_v1' && n >= 2 ? JSON.stringify(modified) : undefined),
  });
  const { mock } = kisMock(async () => new Response('', { status: 404 }));
  await withFetch(mock, async () => {
    const res = await worker.fetch(req('/api/paper-trade/buy', 'POST', { code: '005930', name: '삼성전자', price: 10000, quantity: 1 }), { LEARNING_KV: store });
    const data = await res.json();
    assert.equal(res.status, 409);
    assert.equal(data.error, 'paper_conflict');
    assert.equal(store.puts.filter((p) => p.key === 'paper_account_v1').length, 0);
  });
});

test('가상계좌: DO 락이 있으면 동시 가상 매수 2건이 모두 반영된다(현금 이중 차감·유실 없음)', async () => {
  const co = createCoordinator();
  const seed = { initialSeedKrw: 10000000, cashKrw: 10000000, realizedPnlKrw: 0, wins: 0, losses: 0, positions: [], history: [] };
  const store = kv({ paper_account_v1: seed });
  const env = { LEARNING_KV: store, ANALYZER_MEMORY: co.binding };
  const { mock } = kisMock(async () => new Response('', { status: 404 }));
  await withFetch(mock, async () => {
    const [r1, r2] = await Promise.all([
      worker.fetch(req('/api/paper-trade/buy', 'POST', { code: '005930', name: '삼성전자', price: 10000, quantity: 1 }), env),
      worker.fetch(req('/api/paper-trade/buy', 'POST', { code: '000660', name: 'SK하이닉스', price: 10000, quantity: 1 }), env),
    ]);
    assert.equal(r1.status, 200, await r1.clone().text());
    assert.equal(r2.status, 200, await r2.clone().text());
    const saved = JSON.parse(store.data.get('paper_account_v1'));
    assert.equal(saved.positions.length, 2);
    assert.equal(saved.cashKrw, 10000000 - 20000, '두 매수 모두 반영되어 현금이 정확히 2번 차감된다');
  });
});

test('withStateMutation: 조회 실패·손상·쓰기 실패를 각각 fail-closed 오류로 구분한다', async () => {
  const readFail = await withStateMutation({ LEARNING_KV: kv({}, { getThrows: true }) }, 'k', [], async () => ({ write: true, value: [] }));
  assert.equal(readFail.ok, false);
  assert.equal(readFail.error, 'state_read_failed');

  let mutated = false;
  const corrupt = await withStateMutation({ LEARNING_KV: kv({ k: 'not json' }, { raw: true }) }, 'k', [], async () => { mutated = true; return { write: true, value: [] }; });
  assert.equal(corrupt.ok, false);
  assert.equal(corrupt.error, 'state_corrupt');
  assert.equal(mutated, false, '손상된 상태는 덮어쓰지 않는다');

  const writeFail = await withStateMutation({ LEARNING_KV: kv({}, { putThrows: true }) }, 'k', [], async () => ({ write: true, value: [] }));
  assert.equal(writeFail.ok, false);
  assert.equal(writeFail.error, 'state_write_failed');
});

// ─────────────────────────────────────────────────────────────────────────────
// 2. PIN 미설정 시 실주문·민감 API fail-closed
// ─────────────────────────────────────────────────────────────────────────────
test('PIN 가드: PIN 미설정이면 실주문(모의투자 KIS 주문)을 428 pin_setup_required 로 차단한다', async () => {
  const store = kv(kisSeed('paper'));
  const env = kisEnv(store, 'paper');
  let orderCalls = 0;
  const { mock } = kisMock(async (url) => {
    if (url.includes('/trading/order-cash')) { orderCalls++; return json({ rt_cd: '0', output: { ODNO: 'X' } }); }
    return new Response('', { status: 404 });
  });
  await withFetch(mock, async () => {
    const res = await worker.fetch(req('/api/auto-trade/execute', 'POST', { code: '005930', name: '삼성전자', price: 10000, quantity: 1 }), env);
    const data = await res.json();
    assert.equal(res.status, 428);
    assert.equal(data.error, 'pin_setup_required');
    assert.equal(data.setupEndpoint, '/api/auth/setup');
    assert.match(data.message, /PIN/);
    assert.equal(orderCalls, 0, 'PIN 미설정 시 KIS 주문을 전송하지 않는다');
  });
});

test('PIN 가드: PIN 미설정이면 민감 거래 API(rules·kill-switch·mode·balance)를 모두 428 로 차단한다', async () => {
  const store = kv(kisSeed('paper', { trade_kill_switch: { active: true, reason: '긴급', updatedAt: '2026-12-26T00:00:00Z' } }));
  const env = kisEnv(store, 'paper');
  const cases = [
    ['/api/auto-trade/rules', 'GET', null],
    ['/api/auto-trade/rules', 'POST', { code: '005930', name: '삼성전자' }],
    ['/api/auto-trade/rules/r1', 'PATCH', { enabled: false }],
    ['/api/auto-trade/rules/r1', 'DELETE', null],
    ['/api/trade/kill-switch', 'POST', { active: false }],
    ['/api/trade/mode', 'POST', { mode: 'paper' }],
    ['/api/auto-trade/balance', 'GET', null],
  ];
  for (const [path, method, body] of cases) {
    const res = await worker.fetch(req(path, method, body), env);
    const data = await res.json();
    assert.equal(res.status, 428, `${method} ${path} → ${res.status} ${JSON.stringify(data)}`);
    assert.equal(data.error, 'pin_setup_required', `${method} ${path}`);
  }
  assert.equal(JSON.parse(store.data.get('trade_kill_switch')).active, true, 'PIN 미설정 상태에서는 킬스위치 해제 불가');
});

test('PIN 가드: auth_config.enabled=false 로 저장돼 있어도 실주문은 428 로 차단한다', async () => {
  const store = kv(kisSeed('paper', { auth_config_v1: { enabled: false, version: 3, updatedAt: '2026-12-26T00:00:00Z' } }));
  const res = await worker.fetch(req('/api/auto-trade/execute', 'POST', { code: '005930', price: 10000, quantity: 1 }), kisEnv(store, 'paper'));
  assert.equal(res.status, 428);
  assert.equal((await res.json()).error, 'pin_setup_required');
});

test('PIN 가드: 안전 시뮬레이션 주문과 가상계좌(B안)는 PIN 미설정에서도 동작한다', async () => {
  const { mock } = kisMock(async () => new Response('', { status: 404 }));
  await withFetch(mock, async () => {
    const sim = await worker.fetch(req('/api/auto-trade/execute', 'POST', { code: '005930', name: '삼성전자', price: 10000, quantity: 1 }), { MAX_ORDER_KRW: 1000000 });
    const sd = await sim.json();
    assert.equal(sim.status, 200, JSON.stringify(sd));
    assert.equal(sd.order.mode, 'simulation');

    const store = kv({ paper_account_v1: { initialSeedKrw: 10000000, cashKrw: 10000000, realizedPnlKrw: 0, wins: 0, losses: 0, positions: [], history: [] } });
    const buy = await worker.fetch(req('/api/paper-trade/buy', 'POST', { code: '005930', name: '삼성전자', price: 10000, quantity: 1 }), { LEARNING_KV: store });
    assert.equal(buy.status, 200);
  });
});

test('PIN 가드: auth_config 조회 실패는 503 auth_config_unavailable, 손상(null)은 503 auth_config_invalid', async () => {
  const failing = await worker.fetch(req('/api/auto-trade/execute', 'POST', { code: '005930', price: 10000, quantity: 1 }), kisEnv(kv(kisSeed('paper'), { getFailKeys: ['auth_config_v1'] }), 'paper'));
  assert.equal(failing.status, 503);
  assert.equal((await failing.json()).error, 'auth_config_unavailable');

  const corrupt = await worker.fetch(req('/api/auto-trade/execute', 'POST', { code: '005930', price: 10000, quantity: 1 }), kisEnv(kv(kisSeed('paper', { auth_config_v1: null })), 'paper'));
  assert.equal(corrupt.status, 503);
  assert.equal((await corrupt.json()).error, 'auth_config_invalid');
});

test('PIN 가드: PIN 활성 상태에서 토큰 없이 요청하면 428 이 아니라 401 auth_required 로 차단한다', async () => {
  const store = enablePin(kv(kisSeed('paper')));
  const res = await worker.fetch(req('/api/auto-trade/execute', 'POST', { code: '005930', price: 10000, quantity: 1 }), kisEnv(store, 'paper'));
  assert.equal(res.status, 401);
  assert.equal((await res.json()).error, 'auth_required');
});

// ─────────────────────────────────────────────────────────────────────────────
// 3. 미국 주문 exchange 기본값 NASD 제거 — 명시 거래소 필수
// ─────────────────────────────────────────────────────────────────────────────
test('미국 주문: exchange 를 생략하면 기본값을 추정하지 않고 400 exchange_required 로 차단한다', async () => {
  const { mock } = kisMock(async (url) => {
    if (url.includes('/trading/order')) throw new Error('should not reach KIS');
    return new Response('', { status: 404 });
  });
  await withFetch(mock, async () => {
    // 시뮬레이션(계좌 미연동)
    const sim = await worker.fetch(req('/api/auto-trade/execute', 'POST', { code: 'AAPL', name: 'Apple', market: 'US', price: 200, quantity: 1 }), { MAX_ORDER_KRW: 1000000 });
    const sd = await sim.json();
    assert.equal(sim.status, 400);
    assert.equal(sd.error, 'exchange_required');
    assert.deepEqual(sd.allowedExchanges, ['NASD', 'NYSE', 'AMEX']);

    // 모의투자 KIS 주문(PIN 활성)
    const store = enablePin(kv(kisSeed('paper')));
    const paper = await worker.fetch(await authed('/api/auto-trade/execute', 'POST', { code: 'AAPL', name: 'Apple', market: 'US', price: 200, quantity: 1 }), kisEnv(store, 'paper'));
    assert.equal(paper.status, 400);
    assert.equal((await paper.json()).error, 'exchange_required');
  });
});

test('미국 주문: 저장 규칙의 exchange 로 전송하고, 요청-규칙 거래소가 다르면 400 exchange_mismatch', async () => {
  const rule = { id: 'r-us', code: 'KO', symbol: 'KO', market: 'US', exchange: 'NYSE', enabled: true, maxOrderKrw: 5000000, budgetKrw: 5000000, entryPrice: 60 };
  let sent = null;
  const { mock } = kisMock(async (url, init) => {
    if (url.includes('/overseas-stock/v1/trading/order')) { sent = JSON.parse(init.body); return json({ rt_cd: '0', output: { ODNO: 'US-1' } }); }
    return new Response('', { status: 404 });
  });
  await withFetch(mock, async () => {
    const store = enablePin(kv(kisSeed('paper', { auto_trade_rules_v1: [rule] })));
    const env = kisEnv(store, 'paper');
    const ok = await worker.fetch(await authed('/api/auto-trade/execute', 'POST', { code: 'KO', name: 'Coca-Cola', market: 'US', price: 60, quantity: 1 }), env);
    const okData = await ok.json();
    assert.equal(ok.status, 200, JSON.stringify(okData));
    assert.equal(sent.OVRS_EXCG_CD, 'NYSE');
    assert.equal(okData.order.exchange, 'NYSE');

    // 요청 거래소가 규칙과 불일치
    const store2 = enablePin(kv(kisSeed('paper', { auto_trade_rules_v1: [rule] })));
    const mismatch = await worker.fetch(await authed('/api/auto-trade/execute', 'POST', { code: 'KO', name: 'Coca-Cola', market: 'US', price: 60, quantity: 1, exchange: 'NASD' }), kisEnv(store2, 'paper'));
    assert.equal(mismatch.status, 400);
    assert.equal((await mismatch.json()).error, 'exchange_mismatch');
  });
});

test('미국 주문: 요청 exchange 별칭(NASDAQ·소문자)을 NASD 로 정규화해 전송한다', async () => {
  const store = enablePin(kv(kisSeed('paper')));
  let sent = null;
  const { mock } = kisMock(async (url, init) => {
    if (url.includes('/overseas-stock/v1/trading/order')) { sent = JSON.parse(init.body); return json({ rt_cd: '0', output: { ODNO: 'US-2' } }); }
    return new Response('', { status: 404 });
  });
  await withFetch(mock, async () => {
    const res = await worker.fetch(await authed('/api/auto-trade/execute', 'POST', { code: 'AAPL', name: 'Apple', market: 'US', price: 200, quantity: 1, exchange: 'nasdaq' }), kisEnv(store, 'paper'));
    assert.equal(res.status, 200, await res.clone().text());
    assert.equal(sent.OVRS_EXCG_CD, 'NASD');
  });
});

test('미국 규칙 저장: 거래소 누락·오염 값은 400, NASDAQ 은 NASD 로 정규화된다', async () => {
  const store = enablePin(kv(kisSeed('paper')));
  const env = { LEARNING_KV: store, APP_AUTH_SECRET: TEST_AUTH_SECRET };
  const missing = await worker.fetch(await authed('/api/auto-trade/rules', 'POST', { code: 'AAPL', name: 'Apple', market: 'US' }), env);
  assert.equal(missing.status, 400);
  assert.equal((await missing.json()).error, 'exchange_required');

  const bad = await worker.fetch(await authed('/api/auto-trade/rules', 'POST', { code: 'AAPL', name: 'Apple', market: 'US', exchange: 'US' }), env);
  assert.equal(bad.status, 400);
  assert.equal((await bad.json()).error, 'invalid_exchange');

  const ok = await worker.fetch(await authed('/api/auto-trade/rules', 'POST', { code: 'AAPL', name: 'Apple', market: 'US', exchange: 'NASDAQ' }), env);
  const okData = await ok.json();
  assert.equal(ok.status, 200, JSON.stringify(okData));
  assert.equal(okData.rule.exchange, 'NASD');

  const kr = await worker.fetch(await authed('/api/auto-trade/rules', 'POST', { code: '005930', name: '삼성전자', market: 'KR' }), env);
  assert.equal(kr.status, 200, '국내 규칙은 exchange 없이 저장 가능');
});

test('미국 잔고 조회: 거래소 미명시면 400 exchange_required, 별칭(NASDAQ)은 NASD 로 조회한다', async () => {
  const store = enablePin(kv(kisSeed('paper')));
  const env = kisEnv(store, 'paper');
  let exchSeen = null;
  const { mock } = kisMock(async (url) => {
    if (url.includes('/inquire-present-balance')) return json({ rt_cd: '0', output2: [{ crcy_cd: 'USD', frcr_dncl_amt_2: '300' }] });
    if (url.includes('/inquire-psamount')) {
      exchSeen = new URL(url).searchParams.get('OVRS_EXCG_CD');
      return json({ rt_cd: '0', output: { ovrs_ord_psbl_amt: '250', exrt: '1400' } });
    }
    return new Response('', { status: 404 });
  });
  await withFetch(mock, async () => {
    const missing = await worker.fetch(await authed('/api/auto-trade/balance?market=US&code=IBM&price=210.5'), env);
    assert.equal(missing.status, 400);
    assert.equal((await missing.json()).error, 'exchange_required');

    const ok = await worker.fetch(await authed('/api/auto-trade/balance?market=US&code=IBM&price=210.5&exchange=NASDAQ'), env);
    assert.equal(ok.status, 200, await ok.clone().text());
    assert.equal(exchSeen, 'NASD');
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// 4. Arena 사후 리뷰 반영 회귀 테스트 (DO 원자 멱등성·지연 읽기·fencing·전환기·손상 보존)
// ─────────────────────────────────────────────────────────────────────────────
test('DO 멱등성: 같은 멱등성 키로 서로 다른 주문이 동시에 와도 1건만 예약·전송된다(원자적 예약)', async () => {
  const co = createCoordinator();
  const store = enablePin(kv(kisSeed('paper')));
  const env = kisEnv(store, 'paper', { ANALYZER_MEMORY: co.binding });
  let orderCalls = 0;
  const { mock } = kisMock(async (url) => {
    if (url.includes('/trading/order-cash')) { orderCalls++; await new Promise((r) => setTimeout(r, 25)); return json({ rt_cd: '0', output: { ODNO: 'OD-IDEM-1' } }); }
    return new Response('', { status: 404 });
  });
  await withFetch(mock, async () => {
    const [r1, r2] = await Promise.all([
      worker.fetch(await authed('/api/auto-trade/execute', 'POST', { code: '005930', price: 10000, quantity: 1, idempotencyKey: 'idem-same-key-01' }), env),
      worker.fetch(await authed('/api/auto-trade/execute', 'POST', { code: '005930', price: 10000, quantity: 2, idempotencyKey: 'idem-same-key-01' }), env),
    ]);
    const d1 = await r1.json();
    const d2 = await r2.json();
    assert.deepEqual([r1.status, r2.status].sort(), [200, 409], JSON.stringify([d1, d2]));
    const denied = r1.status === 409 ? d1 : d2;
    assert.equal(denied.error, 'idempotency_key_conflict');
    assert.equal(orderCalls, 1, '같은 키의 경쟁 주문 중 1건만 KIS로 전송된다');
  });
});

test('주문 멱등성: 지문에 거래소가 포함되어 같은 키·다른 거래소 주문은 409 conflict 로 막힌다', async () => {
  const store = enablePin(kv(kisSeed('paper')));
  const env = kisEnv(store, 'paper');
  let orderCalls = 0;
  const { mock } = kisMock(async (url) => {
    if (url.includes('/overseas-stock/v1/trading/order')) { orderCalls++; return json({ rt_cd: '0', output: { ODNO: 'US-EX-1' } }); }
    return new Response('', { status: 404 });
  });
  await withFetch(mock, async () => {
    const first = await worker.fetch(await authed('/api/auto-trade/execute', 'POST', { code: 'KO', name: 'Coca-Cola', market: 'US', price: 60, quantity: 1, exchange: 'NYSE', idempotencyKey: 'idem-exch-0001' }), env);
    assert.equal(first.status, 200, await first.clone().text());
    const conflict = await worker.fetch(await authed('/api/auto-trade/execute', 'POST', { code: 'KO', name: 'Coca-Cola', market: 'US', price: 60, quantity: 1, exchange: 'NASD', idempotencyKey: 'idem-exch-0001' }), env);
    assert.equal(conflict.status, 409);
    assert.equal((await conflict.json()).error, 'idempotency_key_conflict');
    assert.equal(orderCalls, 1, '거래소만 다른 주문을 기존 주문의 재응답으로 오인하지 않는다');
  });
});

test('전환기 보호: DO 락이 비어 있어도 구버전 KV 중복 락이 활성이면 409로 차단하고 예약을 되돌린다', async () => {
  const co = createCoordinator();
  const store = enablePin(kv(kisSeed('paper', { 'order_lock:005930:1': { ts: Date.now(), code: '005930' } })));
  const env = kisEnv(store, 'paper', { ANALYZER_MEMORY: co.binding });
  let orderCalls = 0;
  const { mock } = kisMock(async (url) => {
    if (url.includes('/trading/order-cash')) { orderCalls++; return json({ rt_cd: '0', output: { ODNO: 'X' } }); }
    return new Response('', { status: 404 });
  });
  await withFetch(mock, async () => {
    const res = await worker.fetch(await authed('/api/auto-trade/execute', 'POST', { code: '005930', price: 10000, quantity: 1, idempotencyKey: 'idem-legacy-lock-1' }), env);
    assert.equal(res.status, 409);
    assert.equal((await res.json()).error, 'duplicate_order_blocked');
    assert.equal(orderCalls, 0);
  });
  assert.equal(co.store.has('coord:order_lock:005930:1'), false, 'DO 락은 해제된다');
  assert.equal(co.store.has('idem:idem-legacy-lock-1'), false, '멱등성 예약도 해제된다');
});

test('상태 가드(DO revision): 다른 지역의 지연된 KV 읽기(오래된 revision)로는 덮어쓰지 않는다', async () => {
  const co = createCoordinator();
  const store = kv({});
  const env = { LEARNING_KV: store, ANALYZER_MEMORY: co.binding };
  const first = await worker.fetch(req('/api/strategies', 'POST', { id: 'a', name: 'A', strategy: { name: 'A' }, skipIntakeGate: true }), env);
  assert.equal(first.status, 200);
  const committedRaw = store.data.get('saved_strategies');
  assert.equal(co.store.get('srev:saved_strategies').revision, hashText(committedRaw), '커밋 revision 이 DO 에 기록된다');
  // 이 워커가 다른 지역의 예전 KV 스냅샷(빈 목록)을 계속 읽는 상황을 흉내낸다.
  const staleRaw = JSON.stringify([]);
  const staleStore = {
    data: store.data,
    puts: store.puts,
    async get(k) { if (k === 'saved_strategies') return staleRaw; return store.data.has(k) ? store.data.get(k) : null; },
    async put(k, v) { store.puts.push({ key: k, value: v }); store.data.set(k, v); },
  };
  const before = store.puts.filter((p) => p.key === 'saved_strategies').length;
  const second = await worker.fetch(req('/api/strategies', 'POST', { id: 'b', name: 'B', strategy: { name: 'B' }, skipIntakeGate: true }), { LEARNING_KV: staleStore, ANALYZER_MEMORY: co.binding });
  const d2 = await second.json();
  assert.equal(second.status, 409, JSON.stringify(d2));
  assert.equal(d2.error, 'library_conflict');
  assert.equal(store.puts.filter((p) => p.key === 'saved_strategies').length, before, '지연 읽기 상태로 덮어쓰지 않는다');
});

test('상태 가드: DO 바인딩이 있는데 코디네이터 호출이 실패하면 fail-closed(503)로 차단한다', async () => {
  const brokenBinding = { idFromName: () => 'id', get: () => ({ fetch: async () => { throw new Error('do unavailable'); } }) };
  const store = kv({});
  const res = await worker.fetch(req('/api/strategies', 'POST', { id: 'x', name: 'X', strategy: { name: 'X' }, skipIntakeGate: true }), { LEARNING_KV: store, ANALYZER_MEMORY: brokenBinding });
  assert.equal(res.status, 503);
  assert.equal((await res.json()).error, 'library_guard_unavailable');
  assert.equal(store.puts.filter((p) => p.key === 'saved_strategies').length, 0);
});

test('상태 가드(fencing): 처리 중 DO 락 TTL 이 만료되면 다른 요청이 끼어들 수 있으므로 커밋을 거부한다', async () => {
  const co = createCoordinator();
  const store = kv({});
  const env = { LEARNING_KV: store, ANALYZER_MEMORY: co.binding };
  const result = await withStateMutation(env, 'fencing_key', [], async () => {
    const rec = co.store.get('coord:state:fencing_key');
    rec.expiresAt = Date.now() - 1; // 시세 조회가 오래 걸려 TTL 이 만료된 상황
    return { write: true, value: [1, 2, 3] };
  }, { lockTtlMs: 5000 });
  assert.equal(result.ok, false);
  assert.equal(result.error, 'state_lock_lost');
  assert.equal(store.puts.filter((p) => p.key === 'fencing_key').length, 0, '만료된 락 소유자는 커밋하지 못한다');
});

test('손상 상태 보존: JSON 은 유효하지만 기대 형식이 아닌 규칙·보유종목·가상계좌를 빈 값으로 덮어쓰지 않고 503', async () => {
  const rulesStore = enablePin(kv(kisSeed('paper', { auto_trade_rules_v1: { rules: [{ id: 'old' }] } })));
  const r1 = await worker.fetch(await authed('/api/auto-trade/rules', 'POST', { code: '005930', name: '삼성전자' }), { LEARNING_KV: rulesStore, APP_AUTH_SECRET: TEST_AUTH_SECRET });
  assert.equal(r1.status, 503);
  assert.equal((await r1.json()).error, 'rules_corrupt');
  assert.equal(rulesStore.puts.filter((p) => p.key === 'auto_trade_rules_v1').length, 0);

  const pfStore = kv({ portfolio_holdings: 'oops' });
  const r2 = await worker.fetch(req('/api/portfolio', 'POST', { code: '005930', name: '삼성전자' }), { LEARNING_KV: pfStore });
  assert.equal(r2.status, 503);
  assert.equal((await r2.json()).error, 'portfolio_corrupt');
  assert.equal(pfStore.puts.filter((p) => p.key === 'portfolio_holdings').length, 0);

  const { mock } = kisMock(async () => new Response('', { status: 404 }));
  await withFetch(mock, async () => {
    const paperStore = kv({ paper_account_v1: [1, 2, 3] });
    const r3 = await worker.fetch(req('/api/paper-trade/buy', 'POST', { code: '005930', name: '삼성전자', price: 10000, quantity: 1 }), { LEARNING_KV: paperStore });
    assert.equal(r3.status, 503);
    assert.equal((await r3.json()).error, 'paper_store_corrupt');
    assert.equal(paperStore.puts.filter((p) => p.key === 'paper_account_v1').length, 0);
  });
});

test('PIN 가드(이중 조회 경쟁): 라우터 조회는 비활성, 핸들러 재조회는 활성이면 JWT 없이 통과하지 못한다(401)', async () => {
  let authReads = 0;
  const store = kv(kisSeed('paper'), {
    getHook: (key) => {
      if (key !== 'auth_config_v1') return undefined;
      authReads += 1;
      return authReads === 1 ? JSON.stringify({ enabled: false, version: 1 }) : JSON.stringify({ enabled: true, version: 1 });
    },
  });
  const env = kisEnv(store, 'paper');
  let orderCalls = 0;
  const { mock } = kisMock(async (url) => {
    if (url.includes('/trading/order-cash')) { orderCalls++; return json({ rt_cd: '0', output: { ODNO: 'X' } }); }
    return new Response('', { status: 404 });
  });
  await withFetch(mock, async () => {
    const res = await worker.fetch(req('/api/auto-trade/execute', 'POST', { code: '005930', price: 10000, quantity: 1 }), env);
    assert.equal(res.status, 401);
    assert.equal((await res.json()).error, 'auth_required');
    assert.equal(orderCalls, 0);
  });
});

/** DO 코디네이터에 특정 경로 장애를 주입하는 가짜 바인딩 */
function createCoordinatorWithFaults() {
  const co = createCoordinator();
  let failPath = '';
  let failLeft = 0;
  const binding = {
    idFromName: (name) => co.binding.idFromName(name),
    get: (id) => {
      const stub = co.binding.get(id);
      return {
        fetch: async (url, init) => {
          if (failLeft > 0 && String(url).includes(failPath)) { failLeft -= 1; throw new Error('injected coordinator fault'); }
          return stub.fetch(url, init);
        },
      };
    },
  };
  return { co, binding, failNext: (path, n) => { failPath = path; failLeft = n; } };
}

test('revision 기록 실패 회복: state-record 가 계속 실패해도 pending 으로 다음 쓰기가 교착 없이 진행된다', async () => {
  const cf = createCoordinatorWithFaults();
  const store = kv({});
  const env = { LEARNING_KV: store, ANALYZER_MEMORY: cf.binding };
  cf.failNext('/coordinator/state-record', 5);
  const first = await worker.fetch(req('/api/strategies', 'POST', { id: 'a', name: 'A', strategy: { name: 'A' }, skipIntakeGate: true }), env);
  assert.equal(first.status, 200);
  assert.equal(Boolean(cf.co.store.get('spend:saved_strategies')), true, '쓰기 직전 커밋 의도(pending)가 남는다');
  cf.failNext('/coordinator/state-record', 0);
  const second = await worker.fetch(req('/api/strategies', 'POST', { id: 'b', name: 'B', strategy: { name: 'B' }, skipIntakeGate: true }), env);
  const d2 = await second.json();
  assert.equal(second.status, 200, JSON.stringify(d2));
  assert.deepEqual(JSON.parse(store.data.get('saved_strategies')).map((x) => x.id).sort(), ['a', 'b']);
  assert.equal(cf.co.store.get('srev:saved_strategies').revision, hashText(store.data.get('saved_strategies')));
  assert.equal(cf.co.store.has('spend:saved_strategies'), false, '승격 후 pending 이 정리된다');
});

test('전환기 호환 락(dual): DO 경로가 남긴 KV 락은 신버전을 막지 않고 구버전만 막는다 + 확정 거절 후 재시도 허용', async () => {
  const co = createCoordinator();
  const store = enablePin(kv(kisSeed('paper')));
  const env = kisEnv(store, 'paper', { ANALYZER_MEMORY: co.binding });
  let orderCalls = 0;
  let reject = true;
  const { mock } = kisMock(async (url) => {
    if (url.includes('/trading/order-cash')) {
      orderCalls++;
      return reject ? json({ rt_cd: '1', msg1: '주문가능금액 초과' }, 400) : json({ rt_cd: '0', output: { ODNO: 'OD-DUAL-1' } });
    }
    return new Response('', { status: 404 });
  });
  await withFetch(mock, async () => {
    const body = { code: '005930', price: 10000, quantity: 1, idempotencyKey: 'idem-dual-0001' };
    const r1 = await worker.fetch(await authed('/api/auto-trade/execute', 'POST', body), env);
    assert.equal(r1.status, 502);
    const legacyRecord = JSON.parse(store.data.get('order_lock:005930:1'));
    assert.equal(legacyRecord.dual, true, '구버전 호환용 KV 락(dual 표시)이 기록된다');
    reject = false;
    const r2 = await worker.fetch(await authed('/api/auto-trade/execute', 'POST', body), env);
    const d2 = await r2.json();
    assert.equal(r2.status, 200, JSON.stringify(d2));
    assert.equal(d2.order.orderId, 'OD-DUAL-1');
    assert.equal(orderCalls, 2, '확정 거절 후 같은 키 재시도가 dual 락 때문에 막히지 않는다');
  });
});

test('DO 저널 마감 실패 시 전송 전이면 주문을 보내지 않는다(PENDING 승격 실패 503)', async () => {
  const cf = createCoordinatorWithFaults();
  const store = enablePin(kv(kisSeed('paper')));
  const env = kisEnv(store, 'paper', { ANALYZER_MEMORY: cf.binding });
  let orderCalls = 0;
  const { mock } = kisMock(async (url) => {
    if (url.includes('/trading/order-cash')) { orderCalls++; return json({ rt_cd: '0', output: { ODNO: 'X' } }); }
    return new Response('', { status: 404 });
  });
  cf.failNext('/coordinator/idem-finish', 10);
  await withFetch(mock, async () => {
    const res = await worker.fetch(await authed('/api/auto-trade/execute', 'POST', { code: '005930', price: 10000, quantity: 1, idempotencyKey: 'idem-promote-fail-1' }), env);
    assert.equal(res.status, 503);
    assert.equal((await res.json()).error, 'order_guard_unavailable');
    assert.equal(orderCalls, 0, 'PENDING 승격 실패 시 KIS로 전송하지 않는다');
  });
});

test('자동매매 규칙 토글: 존재하지 않는 규칙 ID 는 404 not_found 를 돌려준다', async () => {
  const store = enablePin(kv(kisSeed('paper')));
  const res = await worker.fetch(await authed('/api/auto-trade/rules/missing', 'PATCH', { enabled: false }), { LEARNING_KV: store, APP_AUTH_SECRET: TEST_AUTH_SECRET });
  assert.equal(res.status, 404);
  assert.equal((await res.json()).error, 'not_found');
});

test('가상계좌 초기화: 기존 값이 손상된 JSON 이어도 명시적 초기화로 복구할 수 있다', async () => {
  const store = kv({ paper_account_v1: '{broken json' }, { raw: true });
  const res = await worker.fetch(req('/api/paper-trade/config', 'POST', { initialSeedKrw: 5000000 }), { LEARNING_KV: store });
  const data = await res.json();
  assert.equal(res.status, 200, JSON.stringify(data));
  assert.equal(data.account.initialSeedKrw, 5000000);
  assert.equal(JSON.parse(store.data.get('paper_account_v1')).cashKrw, 5000000);
});

test('최초 쓰기 실패 회복: srev 없는 키에서 put 실패 시 pending 이 정리되어 다음 요청이 교착 없이 진행된다', async () => {
  const co = createCoordinator();
  let failPut = true;
  const base = kv({});
  const store = {
    data: base.data,
    puts: base.puts,
    async get(k) { return base.get(k); },
    async put(k, v) {
      if (failPut && k === 'saved_strategies') { base.puts.push({ key: k, value: v }); throw new Error('kv put failed'); }
      return base.put(k, v);
    },
  };
  const env = { LEARNING_KV: store, ANALYZER_MEMORY: co.binding };
  const r1 = await worker.fetch(req('/api/strategies', 'POST', { id: 'a', name: 'A', strategy: { name: 'A' }, skipIntakeGate: true }), env);
  assert.equal(r1.status, 503);
  assert.equal((await r1.json()).error, 'storage_write_failed');
  assert.equal(co.store.has('spend:saved_strategies'), false, 'put 실패 시 pending(커밋 의도)이 정리된다');
  failPut = false;
  const r2 = await worker.fetch(req('/api/strategies', 'POST', { id: 'a', name: 'A', strategy: { name: 'A' }, skipIntakeGate: true }), env);
  assert.equal(r2.status, 200, await r2.clone().text());
});

test('pending 불일치: KV 가 최신 pending/커밋 revision 과 다르면 시간이 지나도 fail-closed(409)로 덮어쓰지 않는다', async () => {
  const co = createCoordinator();
  const store = kv({ state1: [1] });
  const env = { LEARNING_KV: store, ANALYZER_MEMORY: co.binding };
  co.store.set('spend:state1', { revision: 'deadbeefdeadbeef', owner: 'old', at: Date.now(), expiresAt: Date.now() + 600000 });
  const fresh = await withStateMutation(env, 'state1', [], async ({ value }) => ({ write: true, value: [...value, 2] }));
  assert.equal(fresh.ok, false);
  assert.equal(fresh.error, 'state_conflict');
  assert.equal(store.puts.filter((p) => p.key === 'state1').length, 0);
  // 오래된 pending 이어도(KV 일관성 지연) 시간 경과만으로 현재 KV 를 채택하지 않는다.
  co.store.set('spend:state1', { revision: 'deadbeefdeadbeef', owner: 'old', at: Date.now() - 200000, expiresAt: Date.now() + 600000 });
  const still = await withStateMutation(env, 'state1', [], async ({ value }) => ({ write: true, value: [...value, 2] }));
  assert.equal(still.ok, false);
  assert.equal(still.error, 'state_conflict');
  assert.equal(store.puts.filter((p) => p.key === 'state1').length, 0);
});

test('pending 승격: 이전 요청의 state-record 가 실패해 pending 이 남았어도, 그 KV 를 읽은 다음 쓰기가 pending 을 srev 로 승격한다', async () => {
  const co = createCoordinator();
  const bValue = [1, 2];
  const bRaw = JSON.stringify(bValue);
  const aRaw = JSON.stringify([1]);
  const store = kv({ state1: bValue });
  const env = { LEARNING_KV: store, ANALYZER_MEMORY: co.binding };
  // 이전 커밋 srev=A, 미확정 pending=B (B 쓰기는 성공했지만 state-record 실패한 상황)
  co.store.set('srev:state1', { revision: hashText(aRaw), at: Date.now() - 1000 });
  co.store.set('spend:state1', { revision: hashText(bRaw), owner: 'prev', at: Date.now(), expiresAt: Date.now() + 600000 });
  const r = await withStateMutation(env, 'state1', [], async ({ value }) => ({ write: true, value: [...value, 3] }));
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.deepEqual(r.value, [1, 2, 3]);
  assert.equal(co.store.get('srev:state1').revision, hashText(JSON.stringify([1, 2, 3])));
  assert.equal(co.store.has('spend:state1'), false);
  // 같은 상황에서 다른 지역이 오래된 A 를 읽는 경우: 이전 committed(A)가 아니라 pending(B)만 인정하므로 충돌한다.
  const staleStore = { data: new Map([['state1', aRaw]]), puts: [], async get(k) { return staleStore.data.has(k) ? staleStore.data.get(k) : null; }, async put(k, v) { staleStore.puts.push({ key: k, value: v }); staleStore.data.set(k, v); } };
  co.store.set('srev:state1', { revision: hashText(aRaw), at: Date.now() - 1000 });
  co.store.set('spend:state1', { revision: hashText(bRaw), owner: 'prev', at: Date.now(), expiresAt: Date.now() + 600000 });
  const stale = await withStateMutation({ LEARNING_KV: staleStore, ANALYZER_MEMORY: co.binding }, 'state1', [], async ({ value }) => ({ write: true, value: [...value, 9] }));
  assert.equal(stale.ok, false);
  assert.equal(stale.error, 'state_conflict');
  assert.equal(staleStore.puts.length, 0, '이전 committed(A)를 읽은 지연 워커가 최신 B 를 덮어쓰지 못한다');
});

test('손상 상태 보존: 저장된 JSON null 이나 잘못된 내부 구조도 빈 값으로 덮어쓰지 않는다', async () => {
  const rulesStore = enablePin(kv(kisSeed('paper', { auto_trade_rules_v1: null })));
  const r1 = await worker.fetch(await authed('/api/auto-trade/rules', 'POST', { code: '005930', name: '삼성전자' }), { LEARNING_KV: rulesStore, APP_AUTH_SECRET: TEST_AUTH_SECRET });
  assert.equal(r1.status, 503);
  assert.equal((await r1.json()).error, 'rules_corrupt');

  const pfStore = kv({ portfolio_holdings: null });
  const r2 = await worker.fetch(req('/api/portfolio', 'POST', { code: '005930', name: '삼성전자' }), { LEARNING_KV: pfStore });
  assert.equal(r2.status, 503);
  assert.equal((await r2.json()).error, 'portfolio_corrupt');

  const { mock } = kisMock(async () => new Response('', { status: 404 }));
  await withFetch(mock, async () => {
    const nullStore = kv({ paper_account_v1: null });
    const b1 = await worker.fetch(req('/api/paper-trade/buy', 'POST', { code: '005930', name: '삼성전자', price: 10000, quantity: 1 }), { LEARNING_KV: nullStore });
    assert.equal(b1.status, 503);
    assert.equal((await b1.json()).error, 'paper_store_corrupt');
    const badStructure = kv({ paper_account_v1: { initialSeedKrw: 100, cashKrw: 100, positions: { not: 'array' } } });
    const b2 = await worker.fetch(req('/api/paper-trade/buy', 'POST', { code: '005930', name: '삼성전자', price: 10000, quantity: 1 }), { LEARNING_KV: badStructure });
    assert.equal(b2.status, 503);
    assert.equal((await b2.json()).error, 'paper_store_corrupt');
  });
});
