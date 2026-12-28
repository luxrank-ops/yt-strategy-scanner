// tests/kis-live-readiness.test.mjs — v22.10 KIS 모의·실전 키 분리 & 실전 전환 안전가드 회귀 테스트
//  1) KIS_PAPER_* / KIS_LIVE_* 전용 슬롯 라우팅 + 레거시(KIS_APP_KEY/…) 폴백(전용 슬롯이 없을 때만)
//  2) GET /api/trade/status 진단 불리언(hasPaperCredentials·hasLiveCredentials·credentialSource) + liveReadyCheck
//  3) 실전 전환 게이트: PIN(428) 유지, 실전 키 없이 live 전환 409 live_credentials_missing, 킬스위치·MAX_ORDER_KRW 유지
//  4) 관찰 전용(observationOnly)·[HOLD·관찰]·HOLD·QUARANTINE 매매법 자동매매/실주문 하드 차단(409 observation_only_blocked)
//  5) traderKeyOf/중복 그룹: '[HOLD·관찰]' 앞 배지가 'hold' 한 그룹으로 오탐되던 문제 수정
//  · 테스트 어디에서도 비밀값(키·시크릿·계좌·토큰)이 응답에 실리지 않음을 함께 검증한다.
import test from 'node:test';
import assert from 'node:assert/strict';
import worker from '../workers/yt-strategy-extractor/src/index.js';
import { AnalyzerMemory } from '../workers/yt-strategy-extractor/index.js';
import {
  resolveKisCredentials,
  getKisConfigStatus,
  evaluateStrategyOrderPolicy,
  KIS_CREDENTIAL_SOURCE,
} from '../workers/yt-strategy-extractor/src/trade-engine.js';
import { detectStrategyObservation, isAdoptStrategy, stripNameBadges } from '../workers/yt-strategy-extractor/src/strategy-policy.js';
import { traderKeyOf, groupDuplicateStrategies } from '../workers/yt-strategy-extractor/src/strategy-guard.js';

const originalFetch = globalThis.fetch;
const TEST_AUTH_SECRET = 'unit-test-app-auth-secret-0123456789abcdef';

function json(value, status = 200) {
  return new Response(JSON.stringify(value), { status, headers: { 'Content-Type': 'application/json' } });
}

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

function enablePin(store) {
  store.data.set('auth_config_v1', JSON.stringify({ enabled: true, version: 1, updatedAt: '2026-12-29T00:00:00.000Z' }));
  return store;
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
async function authed(path, method = 'POST', body) {
  return req(path, method, body, { Authorization: 'Bearer ' + (await adminToken()) });
}

const PAPER_KEYS = { KIS_PAPER_APP_KEY: 'paper-key-AAAA', KIS_PAPER_APP_SECRET: 'paper-secret-BBBB', KIS_PAPER_ACCOUNT_NO: '11111111-01' };
const LIVE_KEYS = { KIS_LIVE_APP_KEY: 'live-key-CCCC', KIS_LIVE_APP_SECRET: 'live-secret-DDDD', KIS_LIVE_ACCOUNT_NO: '22222222-01' };
const LEGACY_KEYS = { KIS_APP_KEY: 'legacy-key-EEEE', KIS_APP_SECRET: 'legacy-secret-FFFF', KIS_ACCOUNT_NO: '33333333-01' };
const ALL_SECRETS = ['paper-key-AAAA', 'paper-secret-BBBB', '11111111', 'live-key-CCCC', 'live-secret-DDDD', '22222222', 'legacy-key-EEEE', 'legacy-secret-FFFF', '33333333', 'fixture-token'];

function assertNoSecrets(data) {
  const text = JSON.stringify(data);
  for (const s of ALL_SECRETS) assert.equal(text.includes(s), false, `비밀값 노출: ${s}`);
}

function kisSeed(mode, extra = {}) {
  return {
    [`kis_token_${mode}`]: { token: 'fixture-token', expiresAt: Date.now() + 3600000 },
    ...extra,
  };
}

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

function mockKis(onOrder) {
  const calls = [];
  const mock = async (input, init = {}) => {
    const raw = String(typeof input === 'string' ? input : input.url);
    calls.push({ url: raw, init, body: init && init.body ? String(init.body) : '' });
    if (raw.includes('KRW=X')) return json({ chart: { result: [{ meta: { regularMarketPrice: 1450 } }] } });
    if (raw.includes('/oauth2/tokenP')) return json({ access_token: 'fixture-token', expires_in: 86400 });
    if (onOrder) return onOrder(raw, init, calls);
    if (raw.includes('/trading/order')) return json({ rt_cd: '0', output: { ODNO: 'OD-1' } });
    return new Response('', { status: 404 });
  };
  return { mock, calls };
}

async function withFetch(mock, fn) {
  globalThis.fetch = mock;
  try { return await fn(); } finally { globalThis.fetch = originalFetch; }
}

// ─────────────────────────────────────────────────────────────────────────────
// 1. 자격증명 슬롯 해석 (순수 함수)
// ─────────────────────────────────────────────────────────────────────────────
test('resolveKisCredentials: 모의 전용 슬롯만 있으면 paper=dedicated_paper, live=없음 (레거시 없음)', () => {
  const env = { ...PAPER_KEYS };
  const paper = resolveKisCredentials(env, 'paper');
  assert.equal(paper.credentialSource, KIS_CREDENTIAL_SOURCE.DEDICATED_PAPER);
  assert.equal(paper.hasCredentials, true);
  assert.equal(paper.appKey, 'paper-key-AAAA');
  assert.equal(paper.accountNo, '11111111-01');
  assert.equal(paper.hasPaperCredentials, true);
  assert.equal(paper.hasLiveCredentials, false);

  const live = resolveKisCredentials(env, 'live');
  assert.equal(live.credentialSource, KIS_CREDENTIAL_SOURCE.NONE);
  assert.equal(live.hasCredentials, false);
  assert.equal(live.appKey, '');
});

test('resolveKisCredentials: 실전 전용 슬롯은 live만 채우고 paper로 새지 않는다', () => {
  const env = { ...LIVE_KEYS };
  const live = resolveKisCredentials(env, 'live');
  assert.equal(live.credentialSource, KIS_CREDENTIAL_SOURCE.DEDICATED_LIVE);
  assert.equal(live.appKey, 'live-key-CCCC');
  assert.equal(live.hasLiveCredentials, true);
  assert.equal(live.hasPaperCredentials, false);

  const paper = resolveKisCredentials(env, 'paper');
  assert.equal(paper.credentialSource, KIS_CREDENTIAL_SOURCE.NONE);
  assert.equal(paper.hasCredentials, false);
});

test('resolveKisCredentials: 레거시 KIS_* 만 있으면 두 모드 모두 legacy_fallback (하위 호환)', () => {
  const env = { ...LEGACY_KEYS };
  const paper = resolveKisCredentials(env, 'paper');
  const live = resolveKisCredentials(env, 'live');
  assert.equal(paper.credentialSource, KIS_CREDENTIAL_SOURCE.LEGACY_FALLBACK);
  assert.equal(live.credentialSource, KIS_CREDENTIAL_SOURCE.LEGACY_FALLBACK);
  assert.equal(paper.hasPaperCredentials, true);
  assert.equal(live.hasLiveCredentials, true);
  assert.equal(live.appKey, 'legacy-key-EEEE');
});

test('resolveKisCredentials: 전용 슬롯이 있으면 레거시를 섞지 않는다', () => {
  const env = { ...PAPER_KEYS, ...LIVE_KEYS, ...LEGACY_KEYS };
  const paper = resolveKisCredentials(env, 'paper');
  const live = resolveKisCredentials(env, 'live');
  assert.equal(paper.credentialSource, KIS_CREDENTIAL_SOURCE.DEDICATED_PAPER);
  assert.equal(paper.appKey, 'paper-key-AAAA');
  assert.equal(live.credentialSource, KIS_CREDENTIAL_SOURCE.DEDICATED_LIVE);
  assert.equal(live.appKey, 'live-key-CCCC');

  // 모의 전용만 있고 레거시도 있으면: paper=dedicated, live=legacy_fallback (실전 슬롯이 없으므로만)
  const mixed = { ...PAPER_KEYS, ...LEGACY_KEYS };
  assert.equal(resolveKisCredentials(mixed, 'paper').credentialSource, KIS_CREDENTIAL_SOURCE.DEDICATED_PAPER);
  assert.equal(resolveKisCredentials(mixed, 'live').credentialSource, KIS_CREDENTIAL_SOURCE.LEGACY_FALLBACK);
});

test('resolveKisCredentials: 전용 슬롯이 일부만 설정(incomplete)되면 레거시로 폴백하지 않는다(fail-closed)', () => {
  const env = { KIS_PAPER_APP_KEY: 'only-key', ...LEGACY_KEYS };
  const paper = resolveKisCredentials(env, 'paper');
  assert.equal(paper.credentialSource, KIS_CREDENTIAL_SOURCE.NONE);
  assert.equal(paper.hasCredentials, false);
  assert.equal(paper.warning, 'paper_slot_incomplete');
  // 실전 슬롯은 비어 있으므로 레거시 폴백 가능
  assert.equal(resolveKisCredentials(env, 'live').credentialSource, KIS_CREDENTIAL_SOURCE.LEGACY_FALLBACK);
});

test('getKisConfigStatus: 진단 불리언·출처·마스킹 계좌만 노출하고 비밀값은 없다', () => {
  const paperStatus = getKisConfigStatus({ ...PAPER_KEYS, KIS_MODE: 'paper' });
  assert.equal(paperStatus.mode, 'paper');
  assert.equal(paperStatus.credentialSource, 'dedicated_paper');
  assert.equal(paperStatus.hasPaperCredentials, true);
  assert.equal(paperStatus.hasLiveCredentials, false);
  assert.equal(paperStatus.hasKisCredentials, true);
  assert.equal(paperStatus.maskedAccount, '****-1-01');
  assertNoSecrets(paperStatus);

  const liveStatus = getKisConfigStatus({ ...LIVE_KEYS, KIS_MODE: 'live' });
  assert.equal(liveStatus.mode, 'live');
  assert.equal(liveStatus.credentialSource, 'dedicated_live');
  assert.equal(liveStatus.hasLiveCredentials, true);
  assert.equal(liveStatus.hasPaperCredentials, false);
  assertNoSecrets(liveStatus);

  const legacyStatus = getKisConfigStatus({ ...LEGACY_KEYS, KIS_MODE: 'live' });
  assert.equal(legacyStatus.credentialSource, 'legacy_fallback');
  assert.equal(legacyStatus.hasLiveCredentials, true);
  assertNoSecrets(legacyStatus);

  const sim = getKisConfigStatus({ KIS_MODE: 'live' });
  assert.equal(sim.mode, 'simulation');
  assert.equal(sim.credentialSource, 'none');
  assert.equal(sim.hasKisCredentials, false);
  assert.equal(sim.hasPaperCredentials, false);
  assert.equal(sim.hasLiveCredentials, false);
});

// ─────────────────────────────────────────────────────────────────────────────
// 2. GET /api/trade/status — 진단 필드 + liveReadyCheck
// ─────────────────────────────────────────────────────────────────────────────
test('GET /api/trade/status: hasPaperCredentials·hasLiveCredentials·credentialSource·liveReadyCheck 노출(비밀값 0)', async () => {
  const store = kv(kisSeed('paper'));
  const env = { ...PAPER_KEYS, KIS_MODE: 'paper', LEARNING_KV: store };
  const { mock } = mockKis();
  await withFetch(mock, async () => {
    const res = await worker.fetch(req('/api/trade/status'), env);
    const data = await res.json();
    assert.equal(res.status, 200);
    assert.equal(data.lockedView, false);
    assert.equal(data.kis.hasPaperCredentials, true);
    assert.equal(data.kis.hasLiveCredentials, false);
    assert.equal(data.kis.credentialSource, 'dedicated_paper');
    assert.equal(data.kis.mode, 'paper');
    assert.ok(data.liveReadyCheck && typeof data.liveReadyCheck === 'object');
    assert.equal(data.liveReadyCheck.pinConfigured, false);
    assert.equal(data.liveReadyCheck.hasLiveCredentials, false);
    assert.equal(data.liveReadyCheck.killSwitchInactive, true);
    assert.equal(data.liveReadyCheck.adoptStrategyAvailable, false);
    assert.equal(data.liveReadyCheck.ready, false);
    assert.ok(data.liveReadyCheck.blockingReasons.includes('pin_not_configured'));
    assert.ok(data.liveReadyCheck.blockingReasons.includes('live_credentials_missing'));
    assert.ok(data.liveReadyCheck.blockingReasons.includes('adopt_strategy_unavailable'));
    assertNoSecrets(data);
  });
});

test('liveReadyCheck: PIN·실전키·킬스위치 해제·ADOPT 전략이 모두 갖춰지면 ready=true', async () => {
  const store = enablePin(kv(kisSeed('live', {
    saved_strategies: [
      { id: 's_hold', name: '[HOLD·관찰] 관찰 후보', strategy: { name: '[HOLD·관찰] 관찰 후보' } },
      { id: 's_adopt', name: '정식 채택 전략', status: 'ADOPT', strategy: { name: '정식 채택 전략' } },
    ],
  })));
  const env = { ...LIVE_KEYS, KIS_MODE: 'live', LEARNING_KV: store };
  const { mock } = mockKis();
  await withFetch(mock, async () => {
    const res = await worker.fetch(req('/api/trade/status'), env);
    const data = await res.json();
    assert.equal(res.status, 200);
    assert.equal(data.lockedView, true, '토큰 없는 상태라도 상태 조회는 잠금 뷰(비민감 요약)로 응답');
    assert.equal(data.liveReadyCheck.pinConfigured, true);
    assert.equal(data.liveReadyCheck.hasLiveCredentials, true);
    assert.equal(data.liveReadyCheck.killSwitchInactive, true);
    assert.equal(data.liveReadyCheck.adoptStrategyAvailable, true);
    assert.equal(data.liveReadyCheck.adoptStrategyCount, 1);
    assert.equal(data.liveReadyCheck.ready, true);
    assert.deepEqual(data.liveReadyCheck.blockingReasons, []);
    assert.equal(data.kis.hasLiveCredentials, true);
    assert.equal(data.kis.credentialSource, 'dedicated_live');
    assertNoSecrets(data);
  });
});

test('liveReadyCheck: 킬스위치 활성·관찰전용 ADOPT 오표기·PIN 없음은 각각 게이트를 닫는다', async () => {
  const activeKs = enablePin(kv(kisSeed('live', {
    trade_kill_switch: { active: true, reason: '긴급' },
    saved_strategies: [{ id: 'x', name: '가짜 ADOPT', status: 'ADOPT', observationOnly: true }],
  })));
  const { mock } = mockKis();
  await withFetch(mock, async () => {
    const res = await worker.fetch(req('/api/trade/status'), { ...LIVE_KEYS, KIS_MODE: 'live', LEARNING_KV: activeKs });
    const data = await res.json();
    assert.equal(data.liveReadyCheck.killSwitchInactive, false);
    assert.equal(data.liveReadyCheck.adoptStrategyAvailable, false, 'observationOnly 항목은 ADOPT 로 세지 않는다');
    assert.equal(data.liveReadyCheck.adoptStrategyCount, 0);
    assert.ok(data.liveReadyCheck.blockingReasons.includes('kill_switch_active'));
    assert.ok(data.liveReadyCheck.blockingReasons.includes('adopt_strategy_unavailable'));
    assert.equal(data.liveReadyCheck.ready, false);
  });
});

test('GET /api/trade/status: 보관함 조회 실패 시에도 adoptStrategyAvailable=false 로 fail-closed', async () => {
  const store = enablePin(kv(kisSeed('live'), { getFailKeys: ['saved_strategies'] }));
  const { mock } = mockKis();
  await withFetch(mock, async () => {
    const res = await worker.fetch(req('/api/trade/status'), { ...LIVE_KEYS, KIS_MODE: 'live', LEARNING_KV: store });
    const data = await res.json();
    assert.equal(res.status, 200);
    assert.equal(data.liveReadyCheck.adoptStrategyAvailable, false);
    assert.ok(data.liveReadyCheck.blockingReasons.includes('adopt_strategy_unavailable'));
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// 3. 실전 전환 게이트 (PIN 428 유지 · 자격증명 확인 · 킬스위치/상한 유지)
// ─────────────────────────────────────────────────────────────────────────────
test('POST /api/trade/mode live: 모의 전용 키만 있으면 409 live_credentials_missing 으로 전환을 거부하고 저장하지 않는다', async () => {
  const store = enablePin(kv({}));
  const env = { ...PAPER_KEYS, KIS_MODE: 'paper', LEARNING_KV: store, APP_AUTH_SECRET: TEST_AUTH_SECRET };
  const res = await worker.fetch(await authed('/api/trade/mode', 'POST', { mode: 'live', confirm: 'LIVE_MODE_CONFIRMED' }), env);
  const data = await res.json();
  assert.equal(res.status, 409);
  assert.equal(data.error, 'live_credentials_missing');
  assert.equal(data.kis.hasLiveCredentials, false);
  assert.equal(data.kis.hasPaperCredentials, true);
  assert.equal(store.data.has('kis_mode_override'), false, '거부된 전환은 모드 오버라이드를 저장하지 않는다');
  assertNoSecrets(data);
});

test('POST /api/trade/mode live: PIN 미설정이면 자격증명이 있어도 428 pin_setup_required (절대 우회 없음)', async () => {
  const store = kv({});
  const env = { ...LIVE_KEYS, KIS_MODE: 'paper', LEARNING_KV: store, APP_AUTH_SECRET: TEST_AUTH_SECRET };
  const res = await worker.fetch(req('/api/trade/mode', 'POST', { mode: 'live', confirm: 'LIVE_MODE_CONFIRMED' }), env);
  const data = await res.json();
  assert.equal(res.status, 428);
  assert.equal(data.error, 'pin_setup_required');
  assert.equal(store.data.has('kis_mode_override'), false);
});

test('POST /api/trade/mode live: confirm 누락 400, 실전 전용 키가 있으면 200 + dedicated_live 로 전환', async () => {
  const store = enablePin(kv(kisSeed('live')));
  const env = { ...LIVE_KEYS, ...LEGACY_KEYS, KIS_MODE: 'paper', LEARNING_KV: store, APP_AUTH_SECRET: TEST_AUTH_SECRET };
  const noConfirm = await worker.fetch(await authed('/api/trade/mode', 'POST', { mode: 'live' }), env);
  assert.equal(noConfirm.status, 400);
  assert.equal((await noConfirm.json()).error, 'confirm_required');

  const ok = await worker.fetch(await authed('/api/trade/mode', 'POST', { mode: 'live', confirm: 'LIVE_MODE_CONFIRMED' }), env);
  const data = await ok.json();
  assert.equal(ok.status, 200, JSON.stringify(data));
  assert.equal(data.kis.mode, 'live');
  assert.equal(data.kis.credentialSource, 'dedicated_live');
  assert.equal(JSON.parse(store.data.get('kis_mode_override')), 'live');
  assertNoSecrets(data);
});

test('POST /api/trade/mode live: 레거시 키만 있으면 하위 호환으로 전환 허용(legacy_fallback)', async () => {
  const store = enablePin(kv(kisSeed('live')));
  const env = { ...LEGACY_KEYS, KIS_MODE: 'paper', LEARNING_KV: store, APP_AUTH_SECRET: TEST_AUTH_SECRET };
  const ok = await worker.fetch(await authed('/api/trade/mode', 'POST', { mode: 'live', confirm: 'LIVE_MODE_CONFIRMED' }), env);
  const data = await ok.json();
  assert.equal(ok.status, 200, JSON.stringify(data));
  assert.equal(data.kis.credentialSource, 'legacy_fallback');
  assert.equal(data.kis.hasLiveCredentials, true);
});

test('execute: 실전 모드인데 실전 자격증명이 없으면 409 live_credentials_missing 으로 막고 외부 호출 0회', async () => {
  const store = enablePin(kv(kisSeed('paper')));
  const env = { ...PAPER_KEYS, KIS_MODE: 'live', LEARNING_KV: store, APP_AUTH_SECRET: TEST_AUTH_SECRET };
  let orderCalls = 0;
  const { mock, calls } = mockKis(async (url) => {
    if (url.includes('/trading/order')) { orderCalls++; return json({ rt_cd: '0', output: { ODNO: 'X' } }); }
    return new Response('', { status: 404 });
  });
  await withFetch(mock, async () => {
    const res = await worker.fetch(await authed('/api/auto-trade/execute', 'POST', { code: '005930', price: 10000, quantity: 1, confirmLive: 'LIVE_ORDER_CONFIRMED' }), env);
    const data = await res.json();
    assert.equal(res.status, 409);
    assert.equal(data.error, 'live_credentials_missing');
    assert.equal(orderCalls, 0);
    assert.equal(calls.some((c) => c.url.includes('openapi.koreainvestment.com')), false, '모의 키로 실전 URL을 호출하지 않는다');
    assertNoSecrets(data);
  });
});

test('execute: 모의 모드인데 모의 자격증명이 없으면(실전 키만) 409 paper_credentials_missing', async () => {
  const store = enablePin(kv(kisSeed('live')));
  const env = { ...LIVE_KEYS, KIS_MODE: 'paper', LEARNING_KV: store, APP_AUTH_SECRET: TEST_AUTH_SECRET };
  const { mock } = mockKis();
  await withFetch(mock, async () => {
    const res = await worker.fetch(await authed('/api/auto-trade/execute', 'POST', { code: '005930', price: 10000, quantity: 1 }), env);
    const data = await res.json();
    assert.equal(res.status, 409);
    assert.equal(data.error, 'paper_credentials_missing');
    assert.equal(data.credentialSource, 'none');
  });
});

test('실전 주문: KIS_LIVE_* 키·계좌로 프로덕션 URL 호출(레거시·모의 키보다 우선) + 킬스위치·MAX_ORDER_KRW 유지', async () => {
  const co = createCoordinator();
  const store = enablePin(kv(kisSeed('live')));
  const env = { ...PAPER_KEYS, ...LIVE_KEYS, ...LEGACY_KEYS, KIS_MODE: 'live', MAX_ORDER_KRW: 100000, LEARNING_KV: store, ANALYZER_MEMORY: co.binding, APP_AUTH_SECRET: TEST_AUTH_SECRET };
  let sent = null;
  const { mock } = mockKis(async (url, init) => {
    if (url.includes('/trading/order-cash')) { sent = { url, init, body: JSON.parse(init.body) }; return json({ rt_cd: '0', output: { ODNO: 'OD-LIVE-77' } }); }
    return new Response('', { status: 404 });
  });
  await withFetch(mock, async () => {
    // 상한 초과 → 400 max_order_exceeded (KIS 전송 0)
    const tooBig = await worker.fetch(await authed('/api/auto-trade/execute', 'POST', { code: '005930', price: 10000, quantity: 11, confirmLive: 'LIVE_ORDER_CONFIRMED', idempotencyKey: 'idem-live-cap-001' }), env);
    assert.equal(tooBig.status, 400);
    assert.equal((await tooBig.json()).error, 'max_order_exceeded');
    assert.equal(sent, null);

    const ok = await worker.fetch(await authed('/api/auto-trade/execute', 'POST', { code: '005930', price: 10000, quantity: 1, confirmLive: 'LIVE_ORDER_CONFIRMED', idempotencyKey: 'idem-live-split-001' }), env);
    const data = await ok.json();
    assert.equal(ok.status, 200, JSON.stringify(data));
    assert.equal(new URL(sent.url).hostname, 'openapi.koreainvestment.com');
    assert.equal(sent.init.headers.appkey, 'live-key-CCCC');
    assert.equal(sent.init.headers.appsecret, 'live-secret-DDDD');
    assert.equal(sent.body.CANO, '22222222');
    assert.equal(sent.body.ACNT_PRDT_CD, '01');
    assertNoSecrets(data);
  });

  // 킬스위치 활성 시 423 (자격증명이 있어도 차단)
  const ksStore = enablePin(kv(kisSeed('live', { trade_kill_switch: { active: true, reason: '긴급' } })));
  const ksEnv = { ...LIVE_KEYS, KIS_MODE: 'live', MAX_ORDER_KRW: 100000, LEARNING_KV: ksStore, ANALYZER_MEMORY: createCoordinator().binding, APP_AUTH_SECRET: TEST_AUTH_SECRET };
  const { mock: m2 } = mockKis();
  await withFetch(m2, async () => {
    const res = await worker.fetch(await authed('/api/auto-trade/execute', 'POST', { code: '005930', price: 10000, quantity: 1, confirmLive: 'LIVE_ORDER_CONFIRMED', idempotencyKey: 'idem-live-ks-001' }), ksEnv);
    assert.equal(res.status, 423);
    assert.equal((await res.json()).error, 'kill_switch_active');
  });
});

test('모의 주문: KIS_PAPER_* 키·계좌로 VTS URL 호출(레거시 키보다 우선)', async () => {
  const store = enablePin(kv(kisSeed('paper')));
  const env = { ...PAPER_KEYS, ...LEGACY_KEYS, KIS_MODE: 'paper', MAX_ORDER_KRW: 100000, LEARNING_KV: store, APP_AUTH_SECRET: TEST_AUTH_SECRET };
  let sent = null;
  const { mock } = mockKis(async (url, init) => {
    if (url.includes('/trading/order-cash')) { sent = { url, init, body: JSON.parse(init.body) }; return json({ rt_cd: '0', output: { ODNO: 'OD-PAPER-1' } }); }
    return new Response('', { status: 404 });
  });
  await withFetch(mock, async () => {
    const res = await worker.fetch(await authed('/api/auto-trade/execute', 'POST', { code: '005930', price: 10000, quantity: 1, idempotencyKey: 'idem-paper-split-001' }), env);
    const data = await res.json();
    assert.equal(res.status, 200, JSON.stringify(data));
    assert.equal(new URL(sent.url).hostname, 'openapivts.koreainvestment.com');
    assert.equal(sent.init.headers.appkey, 'paper-key-AAAA');
    assert.equal(sent.body.CANO, '11111111');
    assertNoSecrets(data);
  });
});

test('KIS 잔고: 모드별 전용 키·계좌를 사용하고, 토큰 캐시가 없으면 전용 키로 /oauth2/tokenP 를 호출한다', async () => {
  const store = enablePin(kv({})); // 토큰 캐시 없음
  const env = { ...PAPER_KEYS, ...LEGACY_KEYS, KIS_MODE: 'paper', LEARNING_KV: store, APP_AUTH_SECRET: TEST_AUTH_SECRET };
  let tokenBody = null;
  const calls = [];
  const mock = async (input, init = {}) => {
    const url = String(typeof input === 'string' ? input : input.url);
    calls.push({ url, init });
    if (url.includes('KRW=X')) return json({ chart: { result: [{ meta: { regularMarketPrice: 1450 } }] } });
    if (url.includes('/oauth2/tokenP')) { tokenBody = JSON.parse(init.body); return json({ access_token: 'fixture-token' }); }
    if (url.includes('/trading/inquire-balance')) return json({ rt_cd: '0', output2: { dnca_tot_amt: '100' } });
    if (url.includes('/trading/inquire-psbl-order')) return json({ rt_cd: '0', output: { nrcvb_buy_amt: '100' } });
    return new Response('', { status: 404 });
  };
  await withFetch(mock, async () => {
    const res = await worker.fetch(await authed('/api/auto-trade/balance?market=KR&code=005930', 'GET'), env);
    const data = await res.json();
    assert.equal(res.status, 200, JSON.stringify(data));
    assert.equal(tokenBody.appkey, 'paper-key-AAAA');
    assert.equal(tokenBody.appsecret, 'paper-secret-BBBB');
    const balanceCall = calls.find((c) => c.url.includes('inquire-balance'));
    assert.equal(new URL(balanceCall.url).hostname, 'openapivts.koreainvestment.com');
    assert.equal(balanceCall.init.headers.appkey, 'paper-key-AAAA');
    assert.equal(new URL(balanceCall.url).searchParams.get('CANO'), '11111111');
    assert.equal(data.kis.credentialSource, 'dedicated_paper');
    assertNoSecrets(data);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// 4. 관찰 전용(observationOnly)·HOLD·QUARANTINE 매매법 주문 하드 차단
// ─────────────────────────────────────────────────────────────────────────────
test('관찰 전용 차단: strategyName 이 [HOLD·관찰] 로 시작하면 409 observation_only_blocked (KIS 호출 0)', async () => {
  const store = enablePin(kv(kisSeed('paper')));
  const env = { ...LEGACY_KEYS, KIS_MODE: 'paper', MAX_ORDER_KRW: 100000, LEARNING_KV: store, APP_AUTH_SECRET: TEST_AUTH_SECRET };
  let orderCalls = 0;
  const { mock } = mockKis(async (url) => {
    if (url.includes('/trading/order')) { orderCalls++; return json({ rt_cd: '0', output: { ODNO: 'X' } }); }
    return new Response('', { status: 404 });
  });
  await withFetch(mock, async () => {
    const res = await worker.fetch(await authed('/api/auto-trade/execute', 'POST', {
      code: '005930', price: 10000, quantity: 1, idempotencyKey: 'idem-obs-name-001',
      strategyName: '[HOLD·관찰] 120일 신고가 장기 추세 돌파',
    }), env);
    const data = await res.json();
    assert.equal(res.status, 409);
    assert.equal(data.error, 'observation_only_blocked');
    assert.equal(data.reason, 'observation_only_blocked');
    assert.ok(data.reasons.includes('name_badge'));
    assert.equal(orderCalls, 0, '관찰 전용 매매법은 KIS 주문을 보내지 않는다');
  });
});

test('관찰 전용 차단: 매칭된 저장 규칙의 strategyName 이 관찰 전용이면 본문에 없어도 409', async () => {
  const store = enablePin(kv(kisSeed('paper', {
    auto_trade_rules_v1: [{ id: 'r_obs', code: '005930', market: 'KR', enabled: true, maxOrderKrw: 100000, entryPrice: 10000, strategyName: '[HOLD·관찰] 알파 관찰 전략' }],
  })));
  const env = { ...LEGACY_KEYS, KIS_MODE: 'paper', MAX_ORDER_KRW: 100000, LEARNING_KV: store, APP_AUTH_SECRET: TEST_AUTH_SECRET };
  const { mock } = mockKis();
  await withFetch(mock, async () => {
    const res = await worker.fetch(await authed('/api/auto-trade/execute', 'POST', { code: '005930', price: 10000, quantity: 1, idempotencyKey: 'idem-obs-rule-001' }), env);
    const data = await res.json();
    assert.equal(res.status, 409);
    assert.equal(data.error, 'observation_only_blocked');
    assert.equal(data.strategyName, '[HOLD·관찰] 알파 관찰 전략');
  });
});

test('관찰 전용 차단: 보관함 항목의 observationOnly·status HOLD·grade QUARANTINE 을 strategyId 로 참조하면 각각 409', async () => {
  const library = [
    { id: 'obs_flag', name: '이름은 평범', observationOnly: true, strategy: { name: '이름은 평범' } },
    { id: 'obs_status', name: '보류 상태 전략', status: 'HOLD', strategy: { name: '보류 상태 전략' } },
    { id: 'obs_grade', name: '격리 등급 전략', strategy: { name: '격리 등급 전략', grade: 'QUARANTINE' } },
    { id: 'clean_ok', name: '정식 채택 전략', status: 'ADOPT', strategy: { name: '정식 채택 전략' } },
  ];
  for (const [id, expectedReason] of [['obs_flag', 'item.observationOnly'], ['obs_status', 'item.status=HOLD'], ['obs_grade', 'strategy.grade=QUARANTINE']]) {
    const store = enablePin(kv(kisSeed('paper', { saved_strategies: library })));
    const env = { ...LEGACY_KEYS, KIS_MODE: 'paper', MAX_ORDER_KRW: 100000, LEARNING_KV: store, APP_AUTH_SECRET: TEST_AUTH_SECRET };
    let orderCalls = 0;
    const { mock } = mockKis(async (url) => {
      if (url.includes('/trading/order')) { orderCalls++; return json({ rt_cd: '0', output: { ODNO: 'X' } }); }
      return new Response('', { status: 404 });
    });
    await withFetch(mock, async () => {
      const res = await worker.fetch(await authed('/api/auto-trade/execute', 'POST', { code: '005930', price: 10000, quantity: 1, strategyId: id, idempotencyKey: `idem-obs-${id}` }), env);
      const data = await res.json();
      assert.equal(res.status, 409, `${id}: ${JSON.stringify(data)}`);
      assert.equal(data.error, 'observation_only_blocked');
      assert.ok(data.reasons.includes(expectedReason), `${id} reasons=${JSON.stringify(data.reasons)}`);
      assert.equal(orderCalls, 0);
    });
  }

  // 반대로 ADOPT 로 명시된(관찰 표시 없는) 매매법은 정상 주문 허용
  const okStore = enablePin(kv(kisSeed('paper', { saved_strategies: library })));
  const okEnv = { ...LEGACY_KEYS, KIS_MODE: 'paper', MAX_ORDER_KRW: 100000, LEARNING_KV: okStore, APP_AUTH_SECRET: TEST_AUTH_SECRET };
  const { mock: okMock } = mockKis();
  await withFetch(okMock, async () => {
    const res = await worker.fetch(await authed('/api/auto-trade/execute', 'POST', { code: '005930', price: 10000, quantity: 1, strategyId: 'clean_ok', idempotencyKey: 'idem-obs-clean' }), okEnv);
    const data = await res.json();
    assert.equal(res.status, 200, JSON.stringify(data));
    assert.equal(data.order.orderId, 'OD-1');
  });
});

test('관찰 전용 차단: 보관함 조회 실패 시 매매법을 참조한 주문은 503 strategy_policy_unavailable (fail-closed)', async () => {
  const store = enablePin(kv(kisSeed('paper'), { getFailKeys: ['saved_strategies'] }));
  const env = { ...LEGACY_KEYS, KIS_MODE: 'paper', MAX_ORDER_KRW: 100000, LEARNING_KV: store, APP_AUTH_SECRET: TEST_AUTH_SECRET };
  const { mock } = mockKis();
  await withFetch(mock, async () => {
    const res = await worker.fetch(await authed('/api/auto-trade/execute', 'POST', { code: '005930', price: 10000, quantity: 1, strategyName: '내전략', idempotencyKey: 'idem-obs-unavail' }), env);
    const data = await res.json();
    assert.equal(res.status, 503);
    assert.equal(data.error, 'strategy_policy_unavailable');
    // 매매법을 참조하지 않는 일반 주문은 보관함 조회 없이 통과한다
    const ok = await worker.fetch(await authed('/api/auto-trade/execute', 'POST', { code: '005930', price: 10000, quantity: 1, idempotencyKey: 'idem-obs-unavail-2' }), env);
    assert.equal(ok.status, 200);
  });
});

test('자동매매 규칙 저장: 관찰 전용 전략명은 409 observation_only_blocked, 일반 전략은 strategyId 와 함께 저장된다', async () => {
  const store = enablePin(kv(kisSeed('paper', {
    saved_strategies: [
      { id: 's_hold', name: '[HOLD·관찰] 보류 전략', strategy: { name: '[HOLD·관찰] 보류 전략' } },
      { id: 's_good', name: '추세 추종 전략', status: 'ADOPT', strategy: { name: '추세 추종 전략' } },
    ],
  })));
  const env = { ...LEGACY_KEYS, KIS_MODE: 'paper', LEARNING_KV: store, APP_AUTH_SECRET: TEST_AUTH_SECRET };
  const blocked = await worker.fetch(await authed('/api/auto-trade/rules', 'POST', { code: '005930', strategyName: '[HOLD·관찰] 보류 전략' }), env);
  const bd = await blocked.json();
  assert.equal(blocked.status, 409);
  assert.equal(bd.error, 'observation_only_blocked');

  const byId = await worker.fetch(await authed('/api/auto-trade/rules', 'POST', { code: '005930', strategyId: 's_hold', strategyName: '겉이름' }), env);
  assert.equal(byId.status, 409);
  assert.equal((await byId.json()).error, 'observation_only_blocked');

  const saved = await worker.fetch(await authed('/api/auto-trade/rules', 'POST', { code: '005930', strategyId: 's_good', strategyName: '추세 추종 전략' }), env);
  const sd = await saved.json();
  assert.equal(saved.status, 200, JSON.stringify(sd));
  assert.equal(sd.rule.strategyId, 's_good');
  assert.equal(sd.rule.strategyName, '추세 추종 전략');
});

test('evaluateStrategyOrderPolicy: 참조 없음·보관함 미일치·ADOPT 는 허용, 관찰 표시는 차단', async () => {
  const lib = [
    { id: 'ok1', name: '정식 전략', status: 'ADOPT', strategy: { name: '정식 전략' } },
    { id: 'q1', name: '격리됨', strategy: { name: '격리됨', grade: 'QUARANTINE' } },
  ];
  const env = { LEARNING_KV: kv({ saved_strategies: lib }) };
  assert.equal((await evaluateStrategyOrderPolicy(env, {})).blocked, false);
  assert.equal((await evaluateStrategyOrderPolicy(env, { strategyName: '스캔 매매법' })).blocked, false);
  assert.equal((await evaluateStrategyOrderPolicy(env, { strategyId: 'ok1' })).blocked, false);
  assert.equal((await evaluateStrategyOrderPolicy(env, { strategyId: 'q1' })).blocked, true);
  assert.equal((await evaluateStrategyOrderPolicy(env, { strategyName: '[HOLD·관찰] 무엇이든' })).error, 'observation_only_blocked');
  assert.equal((await evaluateStrategyOrderPolicy(env, { strategyName: '[관찰] 배지' })).error, 'observation_only_blocked');
});

// ─────────────────────────────────────────────────────────────────────────────
// 5. 보관함 열람 유지 + 관찰 전용 표시
// ─────────────────────────────────────────────────────────────────────────────
test('GET /api/strategies: 관찰 전용 항목도 보관함에 그대로 보이고 executionPolicy.observationOnly 와 health.observationOnly 를 덧붙인다', async () => {
  const store = kv({
    saved_strategies: [
      { id: 'h1', name: '[HOLD·관찰] 관찰 후보', category: '기타', strategy: { name: '[HOLD·관찰] 관찰 후보' } },
      { id: 'n1', name: '일반 전략', category: '기타', strategy: { name: '일반 전략' } },
    ],
  });
  const res = await worker.fetch(req('/api/strategies'), { LEARNING_KV: store });
  const data = await res.json();
  assert.equal(res.status, 200);
  assert.equal(data.strategies.length, 2, '관찰 전용 전략도 열람은 그대로 허용');
  const h1 = data.strategies.find((x) => x.id === 'h1');
  const n1 = data.strategies.find((x) => x.id === 'n1');
  assert.equal(h1.executionPolicy.observationOnly, true);
  assert.equal(h1.executionPolicy.blockReason, 'observation_only_blocked');
  assert.equal(n1.executionPolicy.observationOnly, false);
  assert.equal(data.health.observationOnly, 1);
});

// ─────────────────────────────────────────────────────────────────────────────
// 6. traderKeyOf · 중복 그룹 — '[HOLD·관찰]' 배지 'hold' 오탐 수정
// ─────────────────────────────────────────────────────────────────────────────
test('traderKeyOf: [HOLD·관찰] 앞 배지를 떼고 핵심 이름으로 키를 만든다(hold 오탐 없음)', () => {
  assert.equal(traderKeyOf({ name: '[HOLD·관찰] 120일 신고가 장기 추세 돌파' }), '120일');
  assert.equal(traderKeyOf({ name: '[HOLD·관찰] 워런 버핏 평균회귀' }), '워런');
  assert.notEqual(traderKeyOf({ name: '[HOLD·관찰] 알파 전략' }), traderKeyOf({ name: '[HOLD·관찰] 베타 전략' }));
  assert.notEqual(traderKeyOf({ name: '[HOLD·관찰] 알파 전략' }), 'hold');
  assert.equal(stripNameBadges('[HOLD·관찰] 알파 전략'), '알파 전략');
  assert.equal(stripNameBadges('[관찰][단타] 이름'), '이름');
});

test('groupDuplicateStrategies: 서로 다른 [HOLD·관찰] 전략을 hold 한 그룹으로 묶지 않는다', () => {
  const items = [
    { id: 'a', name: '[HOLD·관찰] 알파 전략', strategy: { name: '[HOLD·관찰] 알파 전략', maRule: 'PRICE_NEAR_MA20', rsiMin: 40, rsiMax: 62 } },
    { id: 'b', name: '[HOLD·관찰] 베타 전략', strategy: { name: '[HOLD·관찰] 베타 전략', maRule: 'PRICE_NEAR_MA60', rsiMin: 45, rsiMax: 70 } },
  ];
  const groups = groupDuplicateStrategies(items);
  assert.equal(groups.length, 0, JSON.stringify(groups));

  // 배지만 다르고 같은 트레이더(존 볼린저)면 여전히 같은 계열로 묶는다
  const sameTrader = groupDuplicateStrategies([
    { id: 'c', name: '[HOLD·관찰] 존 볼린저 밴드 반등', strategy: { name: '[HOLD·관찰] 존 볼린저 밴드 반등', maRule: 'BB_LOWER', rsiMin: 30, rsiMax: 50 } },
    { id: 'd', name: '존 볼린저 밴드 눌림', strategy: { name: '존 볼린저 밴드 눌림', maRule: 'BB_LOWER', rsiMin: 30, rsiMax: 50 } },
  ]);
  assert.equal(sameTrader.length, 1);
  assert.equal(sameTrader[0].kind, 'trader');
  assert.ok(sameTrader[0].ids.includes('c') && sameTrader[0].ids.includes('d'));
});

test('detectStrategyObservation / isAdoptStrategy: 플래그·상태·등급·배지 판정과 ADOPT fail-closed', () => {
  assert.equal(detectStrategyObservation({ observationOnly: true }).observationOnly, true);
  assert.equal(detectStrategyObservation({ name: '[HOLD·관찰] X' }).observationOnly, true);
  assert.equal(detectStrategyObservation({ name: 'X', status: 'HOLD' }).observationOnly, true);
  assert.equal(detectStrategyObservation({ name: 'X', strategy: { grade: 'QUARANTINE' } }).observationOnly, true);
  assert.equal(detectStrategyObservation({ name: 'X', badges: ['HOLD·관찰'] }).observationOnly, true);
  assert.equal(detectStrategyObservation({ name: 'X', status: 'ADOPT', strategy: { name: 'X' } }).observationOnly, false);

  assert.equal(isAdoptStrategy({ name: 'X', status: 'ADOPT' }), true);
  assert.equal(isAdoptStrategy({ name: 'X' }), false, '상태 미표기는 ADOPT 가 아니다');
  assert.equal(isAdoptStrategy({ name: 'X', status: 'ADOPT', observationOnly: true }), false, 'observationOnly 가 있으면 ADOPT 로 보지 않는다');
  assert.equal(isAdoptStrategy({ name: 'X', status: 'ADOPT', grade: 'QUARANTINE' }), false);
});
