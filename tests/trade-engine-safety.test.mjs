// tests/trade-engine-safety.test.mjs — v22.0 매매 엔진 안전장치 회귀 테스트
// (Arena 리뷰 Critical/High: Zero-Overnight 키·필드 불일치, 킬스위치 fail-open, 서버 상한 무시,
//  비멱등 주문 pRetry 재전송, 시세 실패 시 평단가 대체, 31번째 포지션 소멸, simulation 강제 paper)
import test from 'node:test';
import assert from 'node:assert/strict';
import worker from '../workers/yt-strategy-extractor/src/index.js';

const originalFetch = globalThis.fetch;
function json(value, status = 200) { return new Response(JSON.stringify(value), { status, headers: { 'Content-Type': 'application/json' } }); }
function kv(initial = {}, opts = {}) {
  const data = new Map(Object.entries(initial).map(([k, v]) => [k, JSON.stringify(v)]));
  const failGet = new Set(opts.getFailKeys || []);
  const failPut = new Set(opts.putFailKeys || []);
  return {
    data,
    async get(k) {
      if (opts.getThrows || failGet.has(k)) throw new Error('kv unavailable');
      return data.has(k) ? data.get(k) : null;
    },
    async put(k, v) {
      if (opts.putThrows || failPut.has(k)) throw new Error('kv put failed');
      data.set(k, v);
    },
  };
}
function req(path, method = 'GET', body) {
  return new Request('https://worker.test' + path, { method, ...(body ? { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) } : {}) });
}
function fxMock(extra = {}) {
  const calls = [];
  const mock = async (input, init = {}) => {
    const url = String(typeof input === 'string' ? input : (input.url || input));
    calls.push(url);
    if (url.includes('finance.yahoo.com') && url.includes('KRW=X')) return json({ chart: { result: [{ meta: { regularMarketPrice: 1450 } }] } });
    if (extra[url]) return extra[url](url, init);
    if (url.includes('finance.yahoo.com')) return json({ chart: { result: [{ meta: {} }] } });
    return new Response('', { status: 404 });
  };
  return { mock, calls };
}
async function withFetch(mock, fn) {
  globalThis.fetch = mock;
  try { return await fn(); } finally { globalThis.fetch = originalFetch; }
}

// [v22.3] 실주문·민감 거래 API 는 PIN 보안 잠금 활성(enabled===true)과 JWT 인증이 필수다.
const TEST_AUTH_SECRET = 'unit-test-app-auth-secret-0123456789abcdef';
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
async function authReq(path, method = 'POST', body) {
  const token = await adminToken();
  return new Request('https://worker.test' + path, {
    method,
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
}

test('Zero-Overnight 청산: 실제 가상계좌(paper_account_v1)의 단타만 수량·현금·실현손익·이력까지 정산한다', async () => {
  const seed = {
    initialSeedKrw: 5000000, cashKrw: 2000000, realizedPnlKrw: 0, wins: 0, losses: 0, history: [],
    positions: [
      { id: 'p_day', code: '005930', name: '삼성전자', symbol: '005930.KS', market: 'KR', strategyType: 'DAY_TRADING', avgPrice: 100000, quantity: 10, costKrw: 1000000, currentPrice: 105000, stopLoss: 95000, sellTarget: 110000, targetPrice: 120000 },
      { id: 'p_swing', code: '000660', name: 'SK하이닉스', symbol: '000660.KS', market: 'KR', strategyType: 'SWING', avgPrice: 200000, quantity: 5, costKrw: 1000000, currentPrice: 210000, stopLoss: 190000, sellTarget: 220000, targetPrice: 240000 },
    ],
  };
  const store = kv({ paper_account_v1: seed });
  const { mock } = fxMock();
  await withFetch(mock, async () => {
    const res = await worker.fetch(req('/api/trade/zero-overnight', 'POST', {}), { LEARNING_KV: store });
    const data = await res.json();
    assert.equal(res.status, 200);
    assert.equal(data.ok, true);
    assert.equal(data.closedDayPositions.length, 1);
    assert.equal(data.closedDayPositions[0].id, 'p_day');
    assert.equal(data.closedDayPositions[0].qty, 10, 'positions[].quantity를 사용');
    assert.equal(data.closedDayPositions[0].proceedsKrw, 1050000);
    assert.equal(data.closedDayPositions[0].pnlKrw, 50000);
    assert.equal(data.preservedSwingPositions.length, 1);
    const saved = JSON.parse(store.data.get('paper_account_v1'));
    assert.equal(saved.positions.length, 1);
    assert.equal(saved.positions[0].id, 'p_swing');
    assert.equal(saved.cashKrw, 3050000);
    assert.equal(saved.realizedPnlKrw, 50000);
    assert.equal(saved.wins, 1);
    assert.equal(saved.history[0].action, 'AUTO_ZERO_OVERNIGHT');
    assert.equal(saved.history[0].quantity, 10);
    // 잘못된 레거시 키는 만들지 않는다
    assert.equal(store.data.has('paper_account'), false);
  });
});

test('안전장치: 킬스위치 KV 조회 실패는 fail-closed(503)로 주문을 차단한다', async () => {
  // v22.1: 전역 인증 가드도 fail-closed이므로 킬스위치 키만 실패하도록 지정한다.
  const store = kv({}, { getFailKeys: ['trade_kill_switch'] });
  const res = await worker.fetch(req('/api/auto-trade/execute', 'POST', { code: '005930', price: 10000, quantity: 1 }), { LEARNING_KV: store });
  const data = await res.json();
  assert.equal(res.status, 503);
  assert.equal(data.error, 'kill_switch_unavailable');
});

test('안전장치: 킬스위치 저장 실패를 성공으로 응답하지 않는다', async () => {
  const store = enablePin(kv({}, { putThrows: true }));
  const res = await worker.fetch(await authReq('/api/trade/kill-switch', 'POST', { active: true }), { LEARNING_KV: store, APP_AUTH_SECRET: TEST_AUTH_SECRET });
  const data = await res.json();
  assert.equal(res.status, 503);
  assert.equal(data.error, 'kill_switch_store_failed');
  assert.equal(data.ok, false);
});

test('안전장치: 클라이언트가 상한을 크게 보내도 서버 상한(MAX_ORDER_KRW/규칙)이 이긴다', async () => {
  const { mock } = fxMock();
  await withFetch(mock, async () => {
    const body = { code: '005930', name: '삼성전자', market: 'KR', price: 10000, quantity: 10, maxOrderKrw: 999999999 };
    const res = await worker.fetch(req('/api/auto-trade/execute', 'POST', body), { MAX_ORDER_KRW: 50000 });
    const data = await res.json();
    assert.equal(res.status, 400);
    assert.equal(data.error, 'max_order_exceeded');

    // 저장된 규칙의 상한이 더 작으면 규칙 상한을 쓴다
    const store = kv({ auto_trade_rules_v1: [{ id: 'r1', code: '005930', enabled: true, maxOrderKrw: 30000, entryPrice: 10000 }] });
    const res2 = await worker.fetch(req('/api/auto-trade/execute', 'POST', body), { LEARNING_KV: store });
    const data2 = await res2.json();
    assert.equal(res2.status, 400);
    assert.equal(data2.error, 'max_order_exceeded');
  });
});

test('안전장치: 요청에 기준가가 없으면 저장된 규칙의 entryPrice로 Fat-Finger를 검사한다', async () => {
  const { mock } = fxMock();
  const store = kv({ auto_trade_rules_v1: [{ id: 'r1', code: '005930', enabled: true, maxOrderKrw: 5000000, entryPrice: 10000 }] });
  await withFetch(mock, async () => {
    const res = await worker.fetch(req('/api/auto-trade/execute', 'POST', { code: '005930', price: 20000, quantity: 1 }), { LEARNING_KV: store });
    const data = await res.json();
    assert.equal(res.status, 400);
    assert.equal(data.error, 'fat_finger_blocked');
  });
});

test('주문 POST는 자동 재시도하지 않는다: 응답 불명 시 1회 호출 후 kis_order_unknown', async () => {
  let orderCalls = 0;
  const store = enablePin(kv({
    kis_token_paper: { token: 'fixture-token', expiresAt: Date.now() + 3600000 },
    auto_trade_rules_v1: [{ id: 'r1', code: '005930', enabled: true, maxOrderKrw: 5000000, entryPrice: 10000 }],
  }));
  const env = { KIS_APP_KEY: 'k', KIS_APP_SECRET: 's', KIS_ACCOUNT_NO: '12345678-01', KIS_MODE: 'paper', LEARNING_KV: store, APP_AUTH_SECRET: TEST_AUTH_SECRET };
  const mock = async (input) => {
    const url = String(typeof input === 'string' ? input : input.url);
    if (url.includes('KRW=X')) return json({ chart: { result: [{ meta: { regularMarketPrice: 1450 } }] } });
    if (url.includes('/trading/order-cash')) { orderCalls++; throw new TypeError('fetch failed'); }
    return new Response('', { status: 404 });
  };
  await withFetch(mock, async () => {
    const res = await worker.fetch(await authReq('/api/auto-trade/execute', 'POST', { code: '005930', name: '삼성전자', price: 10000, quantity: 1 }), env);
    const data = await res.json();
    assert.equal(orderCalls, 1, '비멱등 주문 POST를 재전송하지 않는다');
    assert.equal(res.status, 502);
    assert.equal(data.error, 'kis_order_unknown');
  });
  const audit = JSON.parse(store.data.get('trade_audit_log') || '[]');
  assert.equal(audit[0].status, 'UNKNOWN_ORDER');
  assert.equal(audit[0].type, 'KIS_ORDER_UNKNOWN');
});

test('가상계좌 평가: 시세 조회 실패 시 평단가로 손절·익절을 오발동하지 않고 포지션을 보존한다', async () => {
  const seed = {
    initialSeedKrw: 10000000, cashKrw: 9000000, realizedPnlKrw: 0, wins: 0, losses: 0, history: [],
    positions: [{ id: 'p1', code: '005930', name: '삼성전자', symbol: '005930.KS', market: 'KR', avgPrice: 10000, quantity: 10, costKrw: 100000, currentPrice: 10000, stopLoss: 10100, sellTarget: 50000, targetPrice: 60000 }],
  };
  const store = kv({ paper_account_v1: seed });
  const { mock } = fxMock(); // 종목 차트 응답에 regularMarketPrice 없음 → 시세 조회 실패
  await withFetch(mock, async () => {
    const res = await worker.fetch(req('/api/paper-trade/evaluate', 'POST', {}), { LEARNING_KV: store });
    const data = await res.json();
    assert.equal(res.status, 200);
    assert.deepEqual(data.autoExecutedEvents, [], '가짜 평단가로 칼손절이 발동하지 않는다');
    assert.equal(data.account.positions.length, 1);
    assert.equal(data.account.positions[0].quoteStale, true);
  });
});

test('가상계좌 매수: 최대 보유(30) 초과 시 기존 포지션을 지우지 않고 새 매수를 거부한다', async () => {
  const positions = Array.from({ length: 30 }, (_, i) => ({ id: 'p' + i, code: String(100000 + i), name: '종목' + i, market: 'KR', avgPrice: 1000, quantity: 1, costKrw: 1000, stopLoss: 900, sellTarget: 1100, targetPrice: 1200 }));
  const store = kv({ paper_account_v1: { initialSeedKrw: 10000000, cashKrw: 5000000, realizedPnlKrw: 0, wins: 0, losses: 0, history: [], positions } });
  const { mock } = fxMock();
  await withFetch(mock, async () => {
    const res = await worker.fetch(req('/api/paper-trade/buy', 'POST', { code: '005930', name: '삼성전자', price: 10000, quantity: 1 }), { LEARNING_KV: store });
    const data = await res.json();
    assert.equal(res.status, 400);
    assert.equal(data.error, 'max_positions_reached');
    assert.equal(JSON.parse(store.data.get('paper_account_v1')).positions.length, 30, '기존 30개 포지션·현금 보존');
  });
});

test('안전장치: 모드·규칙 KV 조회 실패도 fail-closed로 차단한다', async () => {
  const { mock } = fxMock();
  await withFetch(mock, async () => {
    const noMode = kv({}, { getFailKeys: ['kis_mode_override'] });
    const r1 = await worker.fetch(req('/api/auto-trade/execute', 'POST', { code: '005930', price: 10000, quantity: 1 }), { LEARNING_KV: noMode });
    assert.equal(r1.status, 503);
    assert.equal((await r1.json()).error, 'mode_unavailable');

    const noRules = kv({}, { getFailKeys: ['auto_trade_rules_v1'] });
    const r2 = await worker.fetch(req('/api/auto-trade/execute', 'POST', { code: '005930', price: 10000, quantity: 1 }), { LEARNING_KV: noRules });
    assert.equal(r2.status, 503);
    assert.equal((await r2.json()).error, 'rules_unavailable');
  });
});

test('안전장치: 중복 방지 락 저장 실패 시 주문을 진행하지 않는다', async () => {
  let orderCalls = 0;
  const { mock, calls } = fxMock();
  const wrapped = async (input, init) => { if (String(input).includes('/trading/order')) orderCalls++; return mock(input, init); };
  const store = enablePin(kv({ kis_token_paper: { token: 't', expiresAt: Date.now() + 3600000 } }, { putFailKeys: ['order_lock:005930:1'] }));
  const env = { KIS_APP_KEY: 'k', KIS_APP_SECRET: 's', KIS_ACCOUNT_NO: '12345678-01', KIS_MODE: 'paper', LEARNING_KV: store, APP_AUTH_SECRET: TEST_AUTH_SECRET };
  await withFetch(wrapped, async () => {
    const res = await worker.fetch(await authReq('/api/auto-trade/execute', 'POST', { code: '005930', name: '삼성전자', price: 10000, quantity: 1 }), env);
    assert.equal(res.status, 503);
    assert.equal((await res.json()).error, 'order_lock_unavailable');
    assert.equal(orderCalls, 0);
    assert.ok(calls.length >= 0);
  });
});

test('안전장치: 다른 종목의 규칙은 적용되지 않는다(symbol 빈 문자열 오매칭 방지)', async () => {
  const { mock } = fxMock();
  const store = kv({ auto_trade_rules_v1: [{ id: 'r1', code: '000660', symbol: '', enabled: true, maxOrderKrw: 30000, entryPrice: 50000 }] });
  await withFetch(mock, async () => {
    const res = await worker.fetch(req('/api/auto-trade/execute', 'POST', { code: '005930', name: '삼성전자', price: 10000, quantity: 5, maxOrderKrw: 500000 }), { LEARNING_KV: store });
    const data = await res.json();
    // 000660 규칙(상한 3만·기준가 5만)이 005930 주문에 적용되면 상한 초과/괴리 차단이 난다.
    assert.equal(res.status, 200, JSON.stringify(data));
    assert.equal(data.order.mode, 'simulation');
  });
});

test('Zero-Overnight: 가상계좌 KV 조회 실패 시 빈 계좌로 덮어쓰지 않는다(503)', async () => {
  const store = kv({}, { getFailKeys: ['paper_account_v1'] });
  const { mock } = fxMock();
  await withFetch(mock, async () => {
    const res = await worker.fetch(req('/api/trade/zero-overnight', 'POST', {}), { LEARNING_KV: store });
    assert.equal(res.status, 503);
    assert.equal((await res.json()).error, 'paper_store_unavailable');
    assert.equal(store.data.has('paper_account_v1'), false, '쓰기가 발생하지 않는다');
  });
});

test('가상계좌 평가: 시세가 회복되면 quoteStale 표시가 해제된다', async () => {
  const seed = {
    initialSeedKrw: 10000000, cashKrw: 9000000, realizedPnlKrw: 0, wins: 0, losses: 0, history: [],
    positions: [{ id: 'p1', code: '005930', name: '삼성전자', symbol: '005930.KS', market: 'KR', avgPrice: 10000, quantity: 10, costKrw: 100000, currentPrice: 10000, stopLoss: 9000, sellTarget: 20000, targetPrice: 30000, quoteStale: true }],
  };
  const store = kv({ paper_account_v1: seed });
  const mock = async (input) => {
    const url = String(typeof input === 'string' ? input : input.url);
    if (url.includes('KRW=X')) return json({ chart: { result: [{ meta: { regularMarketPrice: 1450 } }] } });
    return json({ chart: { result: [{ meta: { regularMarketPrice: 10500 } }] } });
  };
  await withFetch(mock, async () => {
    const res = await worker.fetch(req('/api/paper-trade/evaluate', 'POST', {}), { LEARNING_KV: store });
    const data = await res.json();
    assert.equal(data.account.positions[0].quoteStale, false);
    assert.equal(data.account.positions[0].currentPrice, 10500);
  });
});

test('KIS 키가 있어도 simulation 모드를 선택하면 외부 주문 없이 시뮬레이션으로 처리한다', async () => {
  const store = enablePin(kv({ kis_token_paper: { token: 'fixture-token', expiresAt: Date.now() + 3600000 } }));
  const env = { KIS_APP_KEY: 'k', KIS_APP_SECRET: 's', KIS_ACCOUNT_NO: '12345678-01', KIS_MODE: 'paper', LEARNING_KV: store, APP_AUTH_SECRET: TEST_AUTH_SECRET };
  let orderCalls = 0;
  const mock = async (input) => {
    const url = String(typeof input === 'string' ? input : input.url);
    if (url.includes('KRW=X')) return json({ chart: { result: [{ meta: { regularMarketPrice: 1450 } }] } });
    if (url.includes('/trading/order')) { orderCalls++; return json({ rt_cd: '0', output: { ODNO: '1' } }); }
    return new Response('', { status: 404 });
  };
  await withFetch(mock, async () => {
    const toggle = await worker.fetch(await authReq('/api/trade/mode', 'POST', { mode: 'simulation' }), env);
    const td = await toggle.json();
    assert.equal(toggle.status, 200);
    assert.equal(td.kis.mode, 'simulation');
    const exec = await worker.fetch(await authReq('/api/auto-trade/execute', 'POST', { code: '005930', name: '삼성전자', price: 10000, quantity: 1 }), env);
    const ed = await exec.json();
    assert.equal(exec.status, 200);
    assert.equal(ed.order.mode, 'simulation');
    assert.equal(orderCalls, 0, 'KIS 주문 API를 호출하지 않는다');
  });
});

// ── v22.1 Loop 1 하드닝 회귀 테스트 ────────────────────────────────────────────
test('킬스위치: active 누락·문자열 요청은 400으로 거부하고 상태를 유지한다', async () => {
  const store = kv({ trade_kill_switch: { active: true, reason: 'on', updatedAt: '2026-12-26T00:00:00.000Z' } });
  const res = await worker.fetch(req('/api/trade/kill-switch', 'POST', { reason: '상태 확인' }), { LEARNING_KV: store });
  assert.equal(res.status, 400);
  assert.equal((await res.json()).error, 'invalid_request');
  assert.equal(JSON.parse(store.data.get('trade_kill_switch')).active, true, '킬스위치가 해제되지 않는다');
  const res2 = await worker.fetch(req('/api/trade/kill-switch', 'POST', { active: 'false' }), { LEARNING_KV: store });
  assert.equal(res2.status, 400);
  assert.equal(JSON.parse(store.data.get('trade_kill_switch')).active, true);
});

test('킬스위치: KV 바인딩이 없으면 저장 성공을 응답하지 않는다(503)', async () => {
  const res = await worker.fetch(req('/api/trade/kill-switch', 'POST', { active: false }), {});
  assert.equal(res.status, 503);
  assert.equal((await res.json()).error, 'kill_switch_store_failed');
});

test('안전장치: 비시뮬레이션(paper/live) 주문은 KV 저장소가 없으면 차단한다', async () => {
  const { mock } = fxMock();
  await withFetch(mock, async () => {
    const env = { KIS_APP_KEY: 'k', KIS_APP_SECRET: 's', KIS_ACCOUNT_NO: '12345678-01', KIS_MODE: 'paper' };
    const res = await worker.fetch(req('/api/auto-trade/execute', 'POST', { code: '005930', price: 10000, quantity: 1 }), env);
    assert.equal(res.status, 503);
    assert.equal((await res.json()).error, 'kv_unavailable');
  });
});

test('안전장치: 중복 주문 락 조회 실패는 fail-closed(503)로 차단한다', async () => {
  const store = kv({}, { getFailKeys: ['order_lock:005930:1'] });
  const { mock } = fxMock();
  await withFetch(mock, async () => {
    const res = await worker.fetch(req('/api/auto-trade/execute', 'POST', { code: '005930', price: 10000, quantity: 1 }), { LEARNING_KV: store });
    assert.equal(res.status, 503);
    assert.equal((await res.json()).error, 'order_lock_unavailable');
  });
});

test('안전장치: 60초 내 같은 종목·수량 주문은 409로 차단한다', async () => {
  const store = kv({ 'order_lock:005930:1': { ts: Date.now(), code: '005930' } });
  const { mock } = fxMock();
  await withFetch(mock, async () => {
    const res = await worker.fetch(req('/api/auto-trade/execute', 'POST', { code: '005930', price: 10000, quantity: 1 }), { LEARNING_KV: store });
    assert.equal(res.status, 409);
    assert.equal((await res.json()).error, 'duplicate_order_blocked');
  });
});

test('종목코드 정규화: 005930.KS 요청도 005930 규칙의 상한을 적용한다', async () => {
  const store = kv({ auto_trade_rules_v1: [{ id: 'r1', code: '005930', market: 'KR', enabled: true, maxOrderKrw: 30000, entryPrice: 10000 }] });
  const { mock } = fxMock();
  await withFetch(mock, async () => {
    const res = await worker.fetch(req('/api/auto-trade/execute', 'POST', { code: '005930.KS', price: 10000, quantity: 5 }), { LEARNING_KV: store });
    assert.equal(res.status, 400);
    assert.equal((await res.json()).error, 'max_order_exceeded');
  });
});

test('호가단위: KRX 지정가는 틱으로 내림 보정되고 검증가·응답가가 같다', async () => {
  const { mock } = fxMock();
  await withFetch(mock, async () => {
    const res = await worker.fetch(req('/api/auto-trade/execute', 'POST', { code: '005930', name: '삼성전자', price: 70050, quantity: 10 }), { MAX_ORDER_KRW: 1000000 });
    const data = await res.json();
    assert.equal(res.status, 200, JSON.stringify(data));
    assert.equal(data.order.price, 70000);
    assert.equal(data.order.estimatedKrw, 700000);
  });
});

test('저장된 규칙의 투자 한도(budgetKrw)가 요청 예산 없이도 강제된다', async () => {
  const store = kv({ auto_trade_rules_v1: [{ id: 'r1', code: '005930', enabled: true, maxOrderKrw: 1000000, budgetKrw: 100000, entryPrice: 10000 }] });
  const { mock } = fxMock();
  await withFetch(mock, async () => {
    const res = await worker.fetch(req('/api/auto-trade/execute', 'POST', { code: '005930', price: 10000, quantity: 11 }), { LEARNING_KV: store });
    assert.equal(res.status, 400);
    assert.equal((await res.json()).error, 'budget_exceeded');
  });
});

test('모드 전환: KV 저장 실패를 성공으로 응답하지 않는다(503)', async () => {
  const store = enablePin(kv({}, { putFailKeys: ['kis_mode_override'] }));
  const env = { KIS_APP_KEY: 'k', KIS_APP_SECRET: 's', KIS_ACCOUNT_NO: '12345678-01', KIS_MODE: 'live', LEARNING_KV: store, APP_AUTH_SECRET: TEST_AUTH_SECRET };
  const res = await worker.fetch(await authReq('/api/trade/mode', 'POST', { mode: 'simulation' }), env);
  assert.equal(res.status, 503);
  assert.equal((await res.json()).error, 'mode_store_failed');
  assert.equal(store.data.has('kis_mode_override'), false, '실제 모드는 live로 유지');
});

test('규칙 저장: KV 조회 실패 시 기존 규칙을 덮어쓰지 않는다(503)', async () => {
  const store = enablePin(kv({ auto_trade_rules_v1: [{ id: 'old', code: '005930', enabled: true }] }, { getFailKeys: ['auto_trade_rules_v1'] }));
  const res = await worker.fetch(await authReq('/api/auto-trade/rules', 'POST', { code: '000660', name: 'SK하이닉스' }), { LEARNING_KV: store, APP_AUTH_SECRET: TEST_AUTH_SECRET });
  assert.equal(res.status, 503);
  assert.equal((await res.json()).error, 'rules_unavailable');
  assert.equal(JSON.parse(store.data.get('auto_trade_rules_v1'))[0].id, 'old');
});

test('가상계좌 평가: KV 조회 실패 시 기본 계좌로 덮어쓰지 않는다(503)', async () => {
  const store = kv({}, { getFailKeys: ['paper_account_v1'] });
  const { mock } = fxMock();
  await withFetch(mock, async () => {
    const res = await worker.fetch(req('/api/paper-trade/evaluate', 'POST', {}), { LEARNING_KV: store });
    assert.equal(res.status, 503);
    assert.equal((await res.json()).error, 'paper_store_unavailable');
    assert.equal(store.data.has('paper_account_v1'), false);
  });
});

test('주문 응답: KIS 5xx(비정상 JSON)는 확정 실패가 아니라 kis_order_unknown으로 분류한다', async () => {
  const store = enablePin(kv({
    kis_token_paper: { token: 'fixture-token', expiresAt: Date.now() + 3600000 },
    auto_trade_rules_v1: [{ id: 'r1', code: '005930', enabled: true, maxOrderKrw: 5000000, entryPrice: 10000 }],
  }));
  const env = { KIS_APP_KEY: 'k', KIS_APP_SECRET: 's', KIS_ACCOUNT_NO: '12345678-01', KIS_MODE: 'paper', LEARNING_KV: store, APP_AUTH_SECRET: TEST_AUTH_SECRET };
  const mock = async (input) => {
    const url = String(typeof input === 'string' ? input : input.url);
    if (url.includes('KRW=X')) return json({ chart: { result: [{ meta: { regularMarketPrice: 1450 } }] } });
    if (url.includes('/trading/order-cash')) return json({}, 502);
    return new Response('', { status: 404 });
  };
  await withFetch(mock, async () => {
    const res = await worker.fetch(await authReq('/api/auto-trade/execute', 'POST', { code: '005930', name: '삼성전자', price: 10000, quantity: 1 }), env);
    const data = await res.json();
    assert.equal(res.status, 502);
    assert.equal(data.error, 'kis_order_unknown');
  });
  const audit = JSON.parse(store.data.get('trade_audit_log') || '[]');
  assert.equal(audit[0].status, 'UNKNOWN_ORDER');
});

test('미국 주문: 요청 exchange(NYSE)를 OVRS_EXCG_CD로 전달한다', async () => {
  const store = enablePin(kv({ kis_token_paper: { token: 'fixture-token', expiresAt: Date.now() + 3600000 } }));
  const env = { KIS_APP_KEY: 'k', KIS_APP_SECRET: 's', KIS_ACCOUNT_NO: '12345678-01', KIS_MODE: 'paper', LEARNING_KV: store, APP_AUTH_SECRET: TEST_AUTH_SECRET };
  let sent = null;
  const mock = async (input, init = {}) => {
    const url = String(typeof input === 'string' ? input : input.url);
    if (url.includes('KRW=X')) return json({ chart: { result: [{ meta: { regularMarketPrice: 1450 } }] } });
    if (url.includes('/overseas-stock/v1/trading/order')) { sent = JSON.parse(init.body); return json({ rt_cd: '0', output: { ODNO: '9' } }); }
    return new Response('', { status: 404 });
  };
  await withFetch(mock, async () => {
    const res = await worker.fetch(await authReq('/api/auto-trade/execute', 'POST', { code: 'ko', name: 'Coca-Cola', market: 'US', price: 100.129, quantity: 1, exchange: 'NYSE' }), env);
    const data = await res.json();
    assert.equal(res.status, 200, JSON.stringify(data));
    assert.equal(sent.OVRS_EXCG_CD, 'NYSE');
    assert.equal(sent.PDNO, 'KO', '미국 종목은 대문자로 정규화');
    assert.equal(sent.OVRS_ORD_UNPR, '100.12', '미국 지정가는 소수 둘째 자리 내림');
  });
});

test('Zero-Overnight: 실시간 시세를 조회하고 실패 시 가격 출처를 표시한다', async () => {
  const seed = {
    initialSeedKrw: 5000000, cashKrw: 2000000, realizedPnlKrw: 0, wins: 0, losses: 0, history: [],
    positions: [
      { id: 'p_day', code: '005930', name: '삼성전자', symbol: '005930.KS', market: 'KR', strategyType: 'DAY_TRADING', avgPrice: 100000, quantity: 10, costKrw: 1000000, currentPrice: 105000 },
    ],
  };
  const store = kv({ paper_account_v1: seed });
  const mock = async (input) => {
    const url = String(typeof input === 'string' ? input : input.url);
    if (url.includes('KRW=X')) return json({ chart: { result: [{ meta: { regularMarketPrice: 1450 } }] } });
    if (url.includes('/v8/finance/chart/005930.KS')) return json({ chart: { result: [{ meta: { regularMarketPrice: 107000 } }] } });
    return new Response('', { status: 404 });
  };
  await withFetch(mock, async () => {
    const res = await worker.fetch(req('/api/trade/zero-overnight', 'POST', {}), { LEARNING_KV: store });
    const data = await res.json();
    assert.equal(res.status, 200);
    assert.equal(data.closedDayPositions[0].price, 107000, '실시간 시세로 정산');
    assert.equal(data.closedDayPositions[0].priceStale, false);
    assert.equal(data.closedDayPositions[0].priceSource, 'live');
  });
});

// ── v22.2 Loop 5: 종목 불일치 거부·KIS 응답 분류·거래소 검증 ──────────────────
test('안전장치(v22.2): code와 symbol이 다른 종목이면 400 symbol_mismatch로 거부한다', async () => {
  const store = kv({ auto_trade_rules_v1: [{ id: 'r1', code: '000660', enabled: true, maxOrderKrw: 10000, entryPrice: 50000 }] });
  const { mock } = fxMock();
  await withFetch(mock, async () => {
    const res = await worker.fetch(req('/api/auto-trade/execute', 'POST', { code: '005930', symbol: '000660', price: 10000, quantity: 1 }), { LEARNING_KV: store });
    assert.equal(res.status, 400);
    assert.equal((await res.json()).error, 'symbol_mismatch');
  });
});

test('안전장치(v22.2): code가 빈 규칙은 symbol이 정규화 code와 일치할 때만 적용된다', async () => {
  const store = kv({ auto_trade_rules_v1: [{ id: 'r1', code: '', symbol: '005930.KS', market: 'KR', enabled: true, maxOrderKrw: 30000, entryPrice: 10000 }] });
  const { mock } = fxMock();
  await withFetch(mock, async () => {
    const res = await worker.fetch(req('/api/auto-trade/execute', 'POST', { code: '005930', price: 10000, quantity: 5 }), { LEARNING_KV: store });
    assert.equal(res.status, 400);
    assert.equal((await res.json()).error, 'max_order_exceeded');
  });
});

test('주문 응답(v22.2): 2xx인데 rt_cd가 없는 응답은 확정 실패가 아니라 kis_order_unknown', async () => {
  const store = enablePin(kv({
    kis_token_paper: { token: 'fixture-token', expiresAt: Date.now() + 3600000 },
    auto_trade_rules_v1: [{ id: 'r1', code: '005930', enabled: true, maxOrderKrw: 5000000, entryPrice: 10000 }],
  }));
  const env = { KIS_APP_KEY: 'k', KIS_APP_SECRET: 's', KIS_ACCOUNT_NO: '12345678-01', KIS_MODE: 'paper', LEARNING_KV: store, APP_AUTH_SECRET: TEST_AUTH_SECRET };
  const mock = async (input) => {
    const url = String(typeof input === 'string' ? input : input.url);
    if (url.includes('KRW=X')) return json({ chart: { result: [{ meta: { regularMarketPrice: 1450 } }] } });
    if (url.includes('/trading/order-cash')) return json({ output: {} });
    return new Response('', { status: 404 });
  };
  await withFetch(mock, async () => {
    const res = await worker.fetch(await authReq('/api/auto-trade/execute', 'POST', { code: '005930', name: '삼성전자', price: 10000, quantity: 1 }), env);
    assert.equal(res.status, 502);
    assert.equal((await res.json()).error, 'kis_order_unknown');
  });
});

test('주문 응답(v22.2): rt_cd가 명시된 4xx 거절은 kis_order_failed로 구분한다', async () => {
  const store = enablePin(kv({
    kis_token_paper: { token: 'fixture-token', expiresAt: Date.now() + 3600000 },
    auto_trade_rules_v1: [{ id: 'r1', code: '005930', enabled: true, maxOrderKrw: 5000000, entryPrice: 10000 }],
  }));
  const env = { KIS_APP_KEY: 'k', KIS_APP_SECRET: 's', KIS_ACCOUNT_NO: '12345678-01', KIS_MODE: 'paper', LEARNING_KV: store, APP_AUTH_SECRET: TEST_AUTH_SECRET };
  const mock = async (input) => {
    const url = String(typeof input === 'string' ? input : input.url);
    if (url.includes('KRW=X')) return json({ chart: { result: [{ meta: { regularMarketPrice: 1450 } }] } });
    if (url.includes('/trading/order-cash')) return json({ rt_cd: '1', msg1: '주문가능금액 초과' }, 400);
    return new Response('', { status: 404 });
  };
  await withFetch(mock, async () => {
    const res = await worker.fetch(await authReq('/api/auto-trade/execute', 'POST', { code: '005930', name: '삼성전자', price: 10000, quantity: 1 }), env);
    assert.equal(res.status, 502);
    assert.equal((await res.json()).error, 'kis_order_failed');
  });
});

test('미국 주문(v22.2): 알 수 없는 exchange 값은 400 invalid_exchange로 거부한다', async () => {
  const { mock } = fxMock();
  await withFetch(mock, async () => {
    const res = await worker.fetch(req('/api/auto-trade/execute', 'POST', { code: 'KO', name: 'Coca-Cola', market: 'US', price: 100, quantity: 1, exchange: 'NYQ' }), { MAX_ORDER_KRW: 1000000 });
    assert.equal(res.status, 400);
    assert.equal((await res.json()).error, 'invalid_exchange');
  });
});
