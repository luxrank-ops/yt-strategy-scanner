import test from 'node:test';
import assert from 'node:assert/strict';
import worker from '../workers/yt-strategy-extractor/src/index.js';

const originalFetch = globalThis.fetch;
const fakeKey = 'fixture-key';
const fakeSecret = 'fixture-secret';
const account = '12345678-01';

function json(value, status = 200) { return new Response(JSON.stringify(value), { status, headers: { 'Content-Type': 'application/json' } }); }
function kv(initial = {}) {
  const data = new Map(Object.entries(initial).map(([key, value]) => [key, JSON.stringify(value)]));
  return { async get(key) { return data.get(key) || null; }, async put(key, value) { data.set(key, value); } };
}
function env(mode = 'paper', initial = {}) {
  return { KIS_APP_KEY: fakeKey, KIS_APP_SECRET: fakeSecret, KIS_ACCOUNT_NO: account, KIS_MODE: mode, LEARNING_KV: kv({ ['kis_token_' + mode]: { token: 'fixture-token', expiresAt: Date.now() + 3600000 }, ...initial }) };
}
// [v22.3] 실주문·민감 거래 API 는 PIN 보안 잠금 활성 + JWT 인증이 필수다.
const TEST_AUTH_SECRET = 'unit-test-app-auth-secret-0123456789abcdef';
let cachedAdminToken = null;
async function adminToken() {
  if (cachedAdminToken) return cachedAdminToken;
  const tmp = kv({});
  const res = await worker.fetch(request('/api/auth/setup', 'POST', { pin: '1234' }), { LEARNING_KV: tmp, APP_AUTH_SECRET: TEST_AUTH_SECRET });
  const data = await res.json();
  if (res.status !== 200 || !data.token) throw new Error('failed to mint admin token');
  cachedAdminToken = data.token;
  return cachedAdminToken;
}
function pinnedEnv(mode = 'paper', initial = {}) {
  const e = env(mode, { auth_config_v1: { enabled: true, version: 1, updatedAt: '2026-12-27T00:00:00.000Z' }, ...initial });
  e.APP_AUTH_SECRET = TEST_AUTH_SECRET;
  return e;
}
function request(path, method = 'GET', body, headers = {}) {
  return new Request('https://worker.test' + path, { method, ...(body || headers.Authorization ? { headers: { ...(body ? { 'Content-Type': 'application/json' } : {}), ...headers }, ...(body ? { body: JSON.stringify(body) } : {}) } : {}) });
}
async function call(path = '/api/auto-trade/balance', environment = pinnedEnv(), method = 'GET', body) {
  const headers = environment && environment.APP_AUTH_SECRET === TEST_AUTH_SECRET
    ? { Authorization: 'Bearer ' + (await adminToken()) }
    : {};
  const response = await worker.fetch(request(path, method, body, headers), environment);
  return { response, data: await response.json() };
}
async function withFetch(mock, fn) {
  globalThis.fetch = mock;
  try { return await fn(); } finally { globalThis.fetch = originalFetch; }
}

function assertPrivate(data) {
  const text = JSON.stringify(data);
  assert.doesNotMatch(text, new RegExp(fakeKey + '|' + fakeSecret + '|12345678|fixture-token'));
}

test('KIS balance route is read-only, protected by PIN, and does not fetch when unconfigured', async () => {
  let calls = 0;
  await withFetch(async () => { calls++; return json({}); }, async () => {
    const missing = await call('/api/auto-trade/balance', {});
    assert.equal(missing.response.status, 503);
    assert.equal(missing.data.error, 'kis_not_configured');
    assert.equal(missing.data.balance, undefined);
    const locked = await call('/api/auto-trade/balance', env('paper', { auth_config_v1: { enabled: true, version: 1 } }));
    assert.equal(locked.response.status, 401);
    assert.equal(locked.data.error, 'auth_required');
    const method = await call('/api/auto-trade/balance', env(), 'POST');
    assert.equal(method.response.status, 405);
    assert.equal(calls, 0);
  });
});

test('live domestic balance uses official KIS endpoints and returns only safe account amounts', async () => {
  const calls = [];
  await withFetch(async (input, init) => {
    const url = new URL(input);
    calls.push({ url, init });
    assert.equal(url.hostname, 'openapi.koreainvestment.com');
    assert.equal(url.port, '9443');
    assert.equal(init.method, 'GET');
    assert.equal(init.headers.authorization, 'Bearer fixture-token');
    assert.equal(init.headers.appkey, fakeKey);
    assert.equal(url.searchParams.get('CANO'), '12345678');
    assert.equal(url.searchParams.get('ACNT_PRDT_CD'), '01');
    if (url.pathname.endsWith('/inquire-balance')) {
      assert.equal(init.headers.tr_id, 'TTTC8434R');
      assert.equal(url.searchParams.get('INQR_DVSN'), '02');
      return json({ rt_cd: '0', output1: [{ pdno: '005930', hldg_qty: '99' }], output2: [{ dnca_tot_amt: '1,234,567', nass_amt: '5,000,000' }] });
    }
    assert.equal(url.pathname, '/uapi/domestic-stock/v1/trading/inquire-psbl-order');
    assert.equal(init.headers.tr_id, 'TTTC8908R');
    assert.equal(url.searchParams.get('PDNO'), '066570');
    assert.equal(url.searchParams.get('ORD_UNPR'), '177600');
    assert.equal(url.searchParams.get('ORD_DVSN'), '01');
    assert.equal(url.searchParams.get('CMA_EVLU_AMT_ICLD_YN'), 'N');
    return json({ rt_cd: '0', output: { nrcvb_buy_amt: '900,000', ord_psbl_cash: '950,000' } });
  }, async () => {
    const { response, data } = await call('/api/auto-trade/balance?market=KR&code=066570.KS&price=177600', pinnedEnv('live'));
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('Cache-Control'), 'no-store');
    assert.equal(data.ok, true);
    assert.equal(data.kis.mode, 'live');
    assert.equal(data.balance.currency, 'KRW');
    assert.equal(data.balance.available, 900000);
    assert.equal(data.balance.availableKrw, 900000);
    assert.equal(data.balance.cash, 1234567);
    assert.equal(data.balance.netAssets, 5000000);
    assert.equal(data.balance.fxRate, 1);
    assert.ok(!Number.isNaN(Date.parse(data.balance.checkedAt)));
    assert.equal(data.balance.output1, undefined);
    assertPrivate(data);
    assert.equal(calls.length, 2);
  });
});

test('paper balance preserves zero and distinguishes cash from unavailable buying power', async () => {
  let buyingFails = false;
  await withFetch(async (input, init) => {
    const url = new URL(input);
    assert.equal(url.hostname, 'openapivts.koreainvestment.com');
    assert.equal(url.port, '29443');
    if (url.pathname.endsWith('/inquire-balance')) {
      assert.equal(init.headers.tr_id, 'VTTC8434R');
      return json({ rt_cd: '0', output2: { dnca_tot_amt: '123456' } });
    }
    assert.equal(init.headers.tr_id, 'VTTC8908R');
    return buyingFails ? json({ rt_cd: '1', msg1: 'not available' }) : json({ rt_cd: '0', output: { nrcvb_buy_amt: '0', ord_psbl_cash: '123456' } });
  }, async () => {
    const zero = await call('/api/auto-trade/balance', pinnedEnv());
    assert.equal(zero.response.status, 200);
    assert.equal(zero.data.balance.mode, 'paper');
    assert.equal(zero.data.balance.available, 0);
    assert.equal(zero.data.balance.availableKrw, 0);
    assert.equal(zero.data.balance.cash, 123456);
    buyingFails = true;
    const partial = await call('/api/auto-trade/balance', pinnedEnv());
    assert.equal(partial.response.status, 200);
    assert.equal(partial.data.balance.available, null);
    assert.equal(partial.data.balance.availableKrw, null);
    assert.equal(partial.data.balance.cash, 123456);
  });
});

test('KIS balance and rule mode follow the persisted paper/live toggle', async () => {
  const environment = pinnedEnv('paper', { kis_token_live: { token: 'fixture-token', expiresAt: Date.now() + 3600000 } });
  const hosts = [];
  await withFetch(async (input, init) => {
    const url = new URL(input);
    hosts.push(url.hostname);
    if (url.pathname.endsWith('/inquire-balance')) return json({ rt_cd: '0', output2: { dnca_tot_amt: '100' } });
    assert.equal(url.pathname, '/uapi/domestic-stock/v1/trading/inquire-psbl-order');
    assert.equal(init.headers.tr_id, url.hostname === 'openapi.koreainvestment.com' ? 'TTTC8908R' : 'VTTC8908R');
    return json({ rt_cd: '0', output: { nrcvb_buy_amt: '100' } });
  }, async () => {
    const switched = await call('/api/trade/mode', environment, 'POST', { mode: 'live', confirm: 'LIVE_MODE_CONFIRMED' });
    assert.equal(switched.response.status, 200);
    assert.equal(switched.data.kis.mode, 'live');
    const live = await call('/api/auto-trade/balance', environment);
    assert.equal(live.data.balance.mode, 'live');
    assert.equal(live.data.balance.available, 100);
    const rule = await call('/api/auto-trade/rules', environment, 'POST', { code: '005930', budgetKrw: 100000 });
    assert.equal(rule.data.rule.mode, 'live');
    const paper = await call('/api/trade/mode', environment, 'POST', { mode: 'paper' });
    assert.equal(paper.data.kis.mode, 'paper');
    const paperBalance = await call('/api/auto-trade/balance', environment);
    assert.equal(paperBalance.data.balance.mode, 'paper');
    assert.deepEqual(hosts, ['openapi.koreainvestment.com', 'openapi.koreainvestment.com', 'openapivts.koreainvestment.com', 'openapivts.koreainvestment.com']);
  });
});

test('KIS balance does not invent zero when upstream returns no amounts', async () => {
  await withFetch(async () => json({ rt_cd: '0', output: {}, output2: [] }), async () => {
    const { response, data } = await call();
    assert.equal(response.status, 502);
    assert.equal(data.error, 'kis_balance_unavailable');
    assert.equal(data.balance, undefined);
    assertPrivate(data);
  });
});

test('US balance selects USD and converts KIS buying power to KRW', async () => {
  await withFetch(async (input, init) => {
    const url = new URL(input);
    if (url.pathname.endsWith('/inquire-present-balance')) {
      assert.equal(init.headers.tr_id, 'VTRP6504R');
      assert.equal(url.searchParams.get('WCRC_FRCR_DVSN_CD'), '02');
      assert.equal(url.searchParams.get('NATN_CD'), '840');
      return json({ rt_cd: '0', output2: [{ crcy_cd: 'HKD', frcr_dncl_amt_2: '999' }, { crcy_cd: 'USD', frcr_dncl_amt_2: '300.75' }] });
    }
    assert.equal(url.pathname, '/uapi/overseas-stock/v1/trading/inquire-psamount');
    assert.equal(init.headers.tr_id, 'VTTS3007R');
    assert.equal(url.searchParams.get('OVRS_EXCG_CD'), 'NYSE');
    assert.equal(url.searchParams.get('ITEM_CD'), 'IBM');
    assert.equal(url.searchParams.get('OVRS_ORD_UNPR'), '210.5');
    return json({ rt_cd: '0', output: { ovrs_ord_psbl_amt: '250.50', ord_psbl_frcr_amt: '260', exrt: '1400.5' } });
  }, async () => {
    const { response, data } = await call('/api/auto-trade/balance?market=US&code=IBM&price=210.5&exchange=NYSE');
    assert.equal(response.status, 200);
    assert.equal(data.balance.currency, 'USD');
    assert.equal(data.balance.available, 250.5);
    assert.equal(data.balance.cash, 300.75);
    assert.equal(data.balance.availableKrw, 350825);
    assert.equal(data.balance.fxSource, 'kis');
  });
});

test('explicit investment budget is enforced on immediate orders without changing legacy callers', async () => {
  await withFetch(async (input) => {
    assert.match(String(input), /query1\.finance\.yahoo\.com/);
    return json({ chart: { result: [{ meta: { regularMarketPrice: 1450 } }] } });
  }, async () => {
    const body = { code: '005930', name: '삼성전자', market: 'KR', price: 10000, quantity: 2, maxOrderKrw: 1000000 };
    const blocked = await call('/api/auto-trade/execute', {}, 'POST', { ...body, budgetKrw: 15000 });
    assert.equal(blocked.response.status, 400);
    assert.equal(blocked.data.error, 'budget_exceeded');
    const allowed = await call('/api/auto-trade/execute', {}, 'POST', { ...body, budgetKrw: 20000 });
    assert.equal(allowed.response.status, 200);
    assert.equal(allowed.data.order.mode, 'simulation');
    const legacy = await call('/api/auto-trade/execute', {}, 'POST', body);
    assert.equal(legacy.response.status, 200);
  });
});
