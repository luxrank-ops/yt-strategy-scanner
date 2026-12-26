// tests/security-guard.test.mjs — v22.1 Loop 4 보안·저장소 안전 회귀 테스트
// (인증 fail-closed, PIN 브루트포스 잠금 공통화, 시크릿 회전 방지, 보관함 strict read·락·쓰기 실패,
//  병합 미리보기 누락 ID, Pass 2 비정상 응답, paramQuotes 인용 대조)
import test from 'node:test';
import assert from 'node:assert/strict';
import worker from '../workers/yt-strategy-extractor/src/index.js';

const originalFetch = globalThis.fetch;
function json(value, status = 200) { return new Response(JSON.stringify(value), { status, headers: { 'Content-Type': 'application/json' } }); }

function kv(initial = {}, opts = {}) {
  const data = new Map(Object.entries(initial));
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
async function call(env, path, method = 'GET', body) {
  const response = await worker.fetch(req(path, method, body), env);
  return { response, data: await response.json() };
}

test('인증 가드: 인증 설정 KV 조회 실패 시 fail-closed(503)로 통과시키지 않는다', async () => {
  const store = kv({}, { getFailKeys: ['auth_config_v1'] });
  const { response, data } = await call({ LEARNING_KV: store }, '/api/auto-trade/rules', 'GET');
  assert.equal(response.status, 503);
  assert.equal(data.error, 'auth_config_unavailable');
});

test('보안 잠금: disable 경로도 PIN 5회 실패 시 429로 잠기고 잠금 상태가 유지된다', async () => {
  const store = kv({});
  const env = { LEARNING_KV: store };
  const setup = await call(env, '/api/auth/setup', 'POST', { pin: '1234' });
  assert.equal(setup.response.status, 200);
  for (let i = 0; i < 5; i++) {
    const r = await call(env, '/api/auth/disable', 'POST', { currentPin: '0000' });
    assert.ok([401, 429].includes(r.response.status));
    if (i < 4) assert.equal(r.response.status, 401);
    else assert.equal(r.response.status, 429);
  }
  const locked = await call(env, '/api/auth/disable', 'POST', { currentPin: '1234' });
  assert.equal(locked.response.status, 429, '잠금 중에는 올바른 PIN도 거부');
  assert.equal(JSON.parse(store.data.get('auth_config_v1')).enabled, true);
});

test('보안 잠금: setup의 currentPin 검증도 같은 실패 잠금을 공유한다', async () => {
  const store = kv({});
  const env = { LEARNING_KV: store };
  await call(env, '/api/auth/setup', 'POST', { pin: '1234' });
  for (let i = 0; i < 5; i++) await call(env, '/api/auth/setup', 'POST', { pin: '9999', currentPin: '0000' });
  const r = await call(env, '/api/auth/setup', 'POST', { pin: '9999', currentPin: '1234' });
  assert.equal(r.response.status, 429);
});

test('보안 잠금: 설정 저장 실패 시 성공·토큰을 발급하지 않는다(503)', async () => {
  const store = kv({}, { putFailKeys: ['auth_config_v1'] });
  const { response, data } = await call({ LEARNING_KV: store }, '/api/auth/setup', 'POST', { pin: '1234' });
  assert.equal(response.status, 503);
  assert.equal(data.error, 'auth_store_failed');
  assert.equal(data.token, undefined);
});

test('보안 잠금: 시크릿 KV 조회 실패 시 새 시크릿으로 교체하지 않고 503', async () => {
  const store = kv({});
  const env = { LEARNING_KV: store };
  await call(env, '/api/auth/setup', 'POST', { pin: '1234' });
  const before = store.data.get('auth_jwt_secret_v1');
  assert.ok(before);
  const originalGet = store.get;
  store.get = async (k) => { if (k === 'auth_jwt_secret_v1') throw new Error('kv unavailable'); return originalGet(k); };
  const { response, data } = await call(env, '/api/auth/login', 'POST', { pin: '1234' });
  assert.equal(response.status, 503);
  assert.equal(data.error, 'auth_secret_unavailable');
  assert.equal(store.data.get('auth_jwt_secret_v1'), before, '기존 시크릿 보존');
});

test('보호 라우트: PIN 잠금 활성 시 evolution 쓰기·feedback 쓰기도 401로 차단한다', async () => {
  const store = kv({});
  const env = { LEARNING_KV: store };
  await call(env, '/api/auth/setup', 'POST', { pin: '1234' });
  const evo = await call(env, '/api/evolution/promote', 'POST', { ruleText: '손절은 항상 30%로 작성' });
  assert.equal(evo.response.status, 401);
  assert.equal(evo.data.error, 'auth_required');
  const fb = await call(env, '/api/feedback', 'POST', { videoId: 'AAAAAAAAAAA', vote: 'up' });
  assert.equal(fb.response.status, 401);
});

test('보관함 저장: KV 조회 실패 시 기존 보관함을 덮어쓰지 않는다(503)', async () => {
  const seed = [{ id: 'keep', name: '기존', strategy: { name: '기존' } }];
  const store = kv({ saved_strategies: JSON.stringify(seed) }, { getFailKeys: ['saved_strategies'] });
  const { response, data } = await call({ LEARNING_KV: store }, '/api/strategies', 'POST', { id: 'new1', name: '새 전략', strategy: { name: '새 전략' } });
  assert.equal(response.status, 503);
  assert.equal(data.error, 'library_read_failed');
  assert.equal(JSON.parse(store.data.get('saved_strategies'))[0].id, 'keep');
});

test('보관함 삭제: 쓰기 실패를 성공으로 응답하지 않는다(503)', async () => {
  const seed = [{ id: 'keep', name: '기존', strategy: { name: '기존' } }];
  const store = kv({ saved_strategies: JSON.stringify(seed) }, { putFailKeys: ['saved_strategies'] });
  const { response, data } = await call({ LEARNING_KV: store }, '/api/strategies/keep', 'DELETE');
  assert.equal(response.status, 503);
  assert.equal(data.error, 'storage_write_failed');
  assert.equal(JSON.parse(store.data.get('saved_strategies')).length, 1);
});

test('보관함 저장: 명시한 ID가 허용 형식이 아니면 변환해 저장하지 않고 400', async () => {
  const store = kv({});
  const { response, data } = await call({ LEARNING_KV: store }, '/api/strategies', 'POST', { id: 'bad id!', name: '전략', strategy: { name: '전략' } });
  assert.equal(response.status, 400);
  assert.equal(data.error, 'invalid_id');
});

test('병합 미리보기: 일부 ID가 없으면 남은 항목만으로 성공 처리하지 않고 404 + missingIds', async () => {
  const seed = [{ id: 'a', name: 'A', strategy: { name: 'A', entryConditions: ['조건 하나 입니다'], exitConditions: ['손절'] } }, { id: 'b', name: 'B', strategy: { name: 'B', entryConditions: ['조건 둘 입니다'], exitConditions: ['익절'] } }];
  const store = kv({ saved_strategies: JSON.stringify(seed) });
  const { response, data } = await call({ LEARNING_KV: store }, '/api/strategies/merge', 'POST', { ids: ['a', 'b', 'gone'] });
  assert.equal(response.status, 404);
  assert.deepEqual(data.missingIds, ['gone']);
});

function geminiMock(pass1, pass2) {
  return async (input, init = {}) => {
    const url = new URL(typeof input === 'string' ? input : (input.url || String(input)));
    if (url.hostname === 'generativelanguage.googleapis.com') {
      const body = JSON.parse(init.body || '{}');
      const prompt = body.contents?.[0]?.parts?.[0]?.text || '';
      if (prompt.includes('Pass 2')) return json({ candidates: [{ content: { parts: [{ text: JSON.stringify(pass2) }] } }] });
      return json({ candidates: [{ content: { parts: [{ text: JSON.stringify(pass1) }] } }] });
    }
    if (url.hostname === 'www.youtube.com' && url.pathname === '/oembed') return json({ title: '테스트 영상', author_name: '테스트 채널', thumbnail_url: '' });
    if (url.hostname === 'www.youtube.com') return new Response('', { status: 404 });
    if (url.hostname === 'www.googleapis.com') return json({ items: [] });
    return new Response('', { status: 404 });
  };
}

const pass1Base = { name: '20일선 눌림목 스윙', summary: '눌림목 매수', market: 'KR', maRule: 'PRICE_NEAR_MA20', rsiMin: 40, rsiMax: 62, timeframe: '일봉 스윙', entryConditions: ['20일선 지지 확인 후 분할 매수', '거래량 1.5배 증가'], exitConditions: ['+12% 익절'], stopLossPct: 4 };

test('Pass 2: refinedStrategy가 빈 객체·배열이면 검수 완료로 표시하지 않고 로컬 검수(failed)로 폴백한다', async () => {
  globalThis.fetch = geminiMock(pass1Base, { refinedStrategy: {}, qualityAudit: { checkedItems: ['검수'] } });
  try {
    const res = await worker.fetch(req('/api/extract-strategy', 'POST', { url: 'https://youtu.be/CCCCCCCCCCC', manualTranscript: '20일선 지지에서 분할 매수, 손절 -4%, 거래량 1.5배 확인' }), { GEMINI_API_KEY: 'test' });
    const data = await res.json();
    assert.equal(res.status, 200);
    assert.equal(data.reviewStatus, 'failed');
    assert.equal(data.qualityAudit.mode, 'local');
    assert.equal(data.qualityAudit.pass1Preserved, true);
    assert.equal(data.strategy.stopLossPct, 4, 'Pass 1 값 보존');
  } finally { globalThis.fetch = originalFetch; }
});

test('paramQuotes: 원문과 일치하는 인용만 source로 인정하고 지어낸 인용은 거부한다', async () => {
  const memo = '20일선 지지에서 분할 매수하고, 손절은 -4%, 거래량 1.5배 확인 시 진입합니다.';
  // 1) 원문 그대로 복사한 인용 → source
  globalThis.fetch = geminiMock({ ...pass1Base, paramQuotes: { stopLossPct: '손절은 -4%' } }, { qualityAudit: { checkedItems: [] } });
  try {
    const res = await worker.fetch(req('/api/extract-strategy', 'POST', { url: 'https://youtu.be/CCCCCCCCCCC', manualTranscript: memo }), { GEMINI_API_KEY: 'test' });
    const data = await res.json();
    assert.equal(data.strategy.paramMeta.stopLossPct.origin, 'source');
    assert.equal(data.strategy.paramMeta.stopLossPct.quote, '손절은 -4%');
  } finally { globalThis.fetch = originalFetch; }
  // 2) 원문에 없는 인용 → 인정하지 않음(llm)
  globalThis.fetch = geminiMock({ ...pass1Base, stopLossPct: 7, paramQuotes: { stopLossPct: '손절은 -7%' } }, { qualityAudit: { checkedItems: [] } });
  try {
    const res = await worker.fetch(req('/api/extract-strategy', 'POST', { url: 'https://youtu.be/CCCCCCCCCCC', manualTranscript: memo }), { GEMINI_API_KEY: 'test' });
    const data = await res.json();
    assert.equal(data.strategy.stopLossPct, 7);
    assert.equal(data.strategy.paramMeta.stopLossPct.origin, 'llm');
    assert.equal(data.strategy.paramMeta.stopLossPct.quote, undefined);
  } finally { globalThis.fetch = originalFetch; }
});

test('인증 가드(v22.2): auth_config_v1이 null 등 손상된 형식이면 fail-closed(503)', async () => {
  const store = kv({ auth_config_v1: 'null' });
  const { response, data } = await call({ LEARNING_KV: store }, '/api/auto-trade/rules', 'GET');
  assert.equal(response.status, 503);
  assert.equal(data.error, 'auth_config_invalid');
});
