import test from 'node:test';
import assert from 'node:assert/strict';
import worker from '../workers/yt-strategy-extractor/src/index.js';

// 보관함 상한 해제(무제한 누적) 회귀 테스트 — 실제 라이브 KV에는 아무것도 쓰지 않고
// 인메모리 KV 모의 객체로만 검증한다.

function kv(initial = {}) {
  const data = new Map(Object.entries(initial));
  return {
    data,
    async get(key) { return data.has(key) ? data.get(key) : null; },
    async put(key, value) { data.set(key, value); },
  };
}

function makeItem(i) {
  return {
    id: 'st_test_' + i,
    name: '테스트 매매법 ' + i,
    category: '기타',
    memo: '메모 ' + i,
    strategy: {
      name: '테스트 매매법 ' + i,
      summary: '요약 ' + i,
      market: 'ALL',
      maRule: 'PRICE_NEAR_MA20',
      rsiMin: 30,
      rsiMax: 70,
      volumeRatio: 1.2,
      buyBandPct: 2,
      stopLossPct: 5,
      sellTargetPct: 8,
      takeProfitPct: 16,
    },
    createdAt: '2026-12-26T00:00:00.000Z',
    // v22.4 입구 게이트 도입 후에도 이 테스트는 보관함 상한 해제(무제한 누적)만 검증하므로 게이트를 우회한다.
    skipIntakeGate: true,
  };
}

function request(path, method = 'GET', body) {
  return new Request('https://worker.test' + path, {
    method,
    ...(body ? { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) } : {}),
  });
}

async function call(env, path, method = 'GET', body) {
  const response = await worker.fetch(request(path, method, body), env);
  return { response, data: await response.json() };
}

test('보관함은 100건을 넘어도 오래된 전략을 자르지 않고 누적 보관한다', async () => {
  const seed = Array.from({ length: 100 }, (_, i) => makeItem(i));
  const store = kv({ saved_strategies: JSON.stringify(seed) });
  const env = { LEARNING_KV: store };

  // 101번째 저장 — 예전에는 list.slice(0, 100) 으로 마지막(가장 오래된) 1건이 잘려 나갔다.
  const { response, data } = await call(env, '/api/strategies', 'POST', makeItem(101));
  assert.equal(response.status, 200);
  assert.equal(data.ok, true);
  assert.equal(data.count, 101);
  assert.equal(data.storage.unlimited, true);
  assert.equal(data.storage.count, 101);
  assert.equal(data.storage.limitBytes, 25 * 1024 * 1024);
  assert.equal(data.storage.warn, false);

  const stored = JSON.parse(store.data.get('saved_strategies'));
  assert.equal(stored.length, 101);
  assert.equal(stored[0].id, 'st_test_101');
  // 기존 100건이 순서·id 그대로 보존된다.
  assert.deepEqual(stored.slice(1).map((x) => x.id), seed.map((x) => x.id));

  // 130건까지 이어 저장해도 계속 누적되고, 맨 처음 항목도 남아 있다.
  for (let i = 102; i <= 130; i += 1) {
    const r = await call(env, '/api/strategies', 'POST', makeItem(i));
    assert.equal(r.response.status, 200);
    assert.equal(r.data.count, i);
  }
  const after = JSON.parse(store.data.get('saved_strategies'));
  assert.equal(after.length, 130);
  assert.equal(after[after.length - 1].id, 'st_test_99');

  // 목록 조회도 130건 전부를 돌려준다.
  const list = await call(env, '/api/strategies', 'GET');
  assert.equal(list.response.status, 200);
  assert.equal(list.data.strategies.length, 130);
  assert.equal(list.data.unlimited, true);
  assert.equal(list.data.storage.count, 130);
  assert.equal(list.data.storage.unlimited, true);
});

test('같은 id 로 다시 저장하면 중복 없이 갱신하고 건수는 늘지 않는다', async () => {
  const seed = Array.from({ length: 100 }, (_, i) => makeItem(i));
  const store = kv({ saved_strategies: JSON.stringify(seed) });
  const env = { LEARNING_KV: store };

  const update = { ...makeItem(50), name: '갱신된 매매법 50', memo: '갱신 메모' };
  const { response, data } = await call(env, '/api/strategies', 'POST', update);
  assert.equal(response.status, 200);
  assert.equal(data.count, 100);

  const stored = JSON.parse(store.data.get('saved_strategies'));
  assert.equal(stored.length, 100);
  assert.equal(stored.filter((x) => x.id === 'st_test_50').length, 1);
  const updated = stored.find((x) => x.id === 'st_test_50');
  assert.equal(updated.name, '갱신된 매매법 50');
  assert.equal(updated.memo, '갱신 메모');
  assert.equal(updated.createdAt, '2026-12-26T00:00:00.000Z');
  // 다른 99건은 그대로 남아 있다.
  assert.equal(stored.filter((x) => x.id !== 'st_test_50').length, 99);
});

test('20MB 안전 임계값을 넘으면 경고 메타만 주고 저장은 계속 허용한다', async () => {
  const big = {
    ...makeItem('big'),
    strategy: { ...makeItem('big').strategy, manualTranscript: 'x'.repeat(20 * 1024 * 1024 + 2048) },
  };
  const store = kv({ saved_strategies: JSON.stringify([big]) });
  const env = { LEARNING_KV: store };

  const list = await call(env, '/api/strategies', 'GET');
  assert.equal(list.response.status, 200);
  assert.equal(list.data.storage.unlimited, true);
  assert.equal(list.data.storage.warn, true);
  assert.equal(list.data.storage.nearLimit, false);
  assert.ok(list.data.storage.bytes >= 20 * 1024 * 1024);
  assert.ok(list.data.storage.remainingBytes > 0);

  const save = await call(env, '/api/strategies', 'POST', makeItem(1));
  assert.equal(save.response.status, 200);
  assert.equal(save.data.ok, true);
  assert.equal(save.data.count, 2);
  assert.equal(save.data.storage.warn, true);
  const stored = JSON.parse(store.data.get('saved_strategies'));
  assert.equal(stored.length, 2);
});

test('KV 25MiB 한도 근처(24MB 초과)에서는 기존 보관함을 보존하고 새 저장을 507 로 거부한다', async () => {
  const big = {
    ...makeItem('huge'),
    strategy: { ...makeItem('huge').strategy, manualTranscript: 'y'.repeat(24 * 1024 * 1024 + 4096) },
  };
  const seedJson = JSON.stringify([big]);
  const store = kv({ saved_strategies: seedJson });
  const env = { LEARNING_KV: store };

  const save = await call(env, '/api/strategies', 'POST', makeItem(999));
  assert.equal(save.response.status, 507);
  assert.equal(save.data.ok, false);
  assert.equal(save.data.error, 'storage_limit_reached');
  assert.equal(save.data.count, 1);
  assert.equal(save.data.storage.nearLimit, true);
  // 저장소 내용은 글자 하나 바뀌지 않고 그대로다(기존 보관함 무손실).
  assert.equal(store.data.get('saved_strategies'), seedJson);

  const list = await call(env, '/api/strategies', 'GET');
  assert.equal(list.data.strategies.length, 1);
  assert.equal(list.data.storage.nearLimit, true);
});
