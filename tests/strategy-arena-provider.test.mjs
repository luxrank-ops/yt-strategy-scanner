import test from 'node:test';
import assert from 'node:assert/strict';
import worker from '../workers/yt-strategy-extractor/src/index.js';
import { geminiBodyToChat, chatToGeminiBody, arenaModel, ARENA_DEFAULT_MODEL } from '../workers/yt-strategy-extractor/src/arena-provider.js';

const originalFetch = globalThis.fetch;

function json(value, status = 200) { return new Response(JSON.stringify(value), { status, headers: { 'Content-Type': 'application/json' } }); }

function openaiChat(content, model = 'accounts/fireworks/models/glm-5p3-flash') {
  return json({
    id: 'chatcmpl-test',
    object: 'chat.completion',
    model,
    choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content } }],
    usage: { prompt_tokens: 120, completion_tokens: 80, total_tokens: 200, cost: 0.00012 },
  });
}

function request(path, body) {
  return new Request('https://worker.test' + path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
}

const SAMPLE_MEMO = '[20일선 눌림목 전략]\n20일 이동평균선 부근까지 눌린 뒤 거래량이 줄면 분할 매수, RSI 40~62 구간에서 진입, 손절 -5%, 목표 +12% 분할 익절.';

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
    if (url.hostname === 'generativelanguage.googleapis.com') {
      calls.push({ url: raw, kind: 'gemini' });
      const body = JSON.parse(init.body || '{}');
      const prompt = body.contents?.[0]?.parts?.[0]?.text || '';
      const out = prompt.includes('Pass 2') ? { qualityAudit: { checkedItems: [] } } : { name: 'Gemini 전략', summary: '기본 경로', market: 'KR', maRule: 'PRICE_NEAR_MA20', rsiMin: 40, rsiMax: 62, notes: [] };
      return json({ candidates: [{ content: { parts: [{ text: JSON.stringify(out) }] } }] });
    }
    return new Response('', { status: 404 });
  };
  try { return await fn(calls); } finally { globalThis.fetch = originalFetch; }
}

test('geminiBodyToChat converts text, images and JSON response mode for Arena chat completions', () => {
  const out = geminiBodyToChat({
    systemInstruction: { parts: [{ text: 'system rule' }] },
    contents: [{
      role: 'user',
      parts: [
        { text: 'describe this' },
        { inlineData: { mimeType: 'image/png', data: 'AAAA' } },
      ],
    }],
    generationConfig: { temperature: 0.2, responseMimeType: 'application/json', maxOutputTokens: 3072 },
  }, 'arena-auto');

  assert.equal(out.model, 'arena-auto');
  assert.equal(out.max_tokens, 3072);
  assert.equal(out.temperature, 0.2);
  assert.deepEqual(out.response_format, { type: 'json_object' });
  assert.equal(out.messages[0].role, 'system');
  assert.equal(out.messages[1].role, 'user');
  assert.equal(out.messages[1].content[0].text, 'describe this');
  assert.equal(out.messages[1].content[1].image_url.url, 'data:image/png;base64,AAAA');
});

test('geminiBodyToChat always caps max_tokens (Arena rejects unbounded cost requests)', () => {
  const out = geminiBodyToChat({ contents: [{ role: 'user', parts: [{ text: 'hi' }] }] }, 'arena-auto');
  assert.ok(out.max_tokens > 0);
});

test('chatToGeminiBody maps OpenAI chat completion into Gemini candidates shape', () => {
  const body = chatToGeminiBody({
    model: 'x/y',
    choices: [{ finish_reason: 'stop', message: { content: '{"ok":true}' } }],
    usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15, cost: 0.001 },
  });
  assert.equal(body.candidates[0].content.parts[0].text, '{"ok":true}');
  assert.equal(body.candidates[0].finishReason, 'stop');
  assert.equal(body.usageMetadata.totalTokenCount, 15);
  assert.equal(body.arena.costUsd, 0.001);
});

test('arena model defaults to arena-auto and can be overridden with ARENA_MODEL', () => {
  assert.equal(arenaModel({}), ARENA_DEFAULT_MODEL);
  assert.equal(arenaModel({ ARENA_MODEL: 'gemini-3.8-flash' }), 'gemini-3.8-flash');
});

test('/api/extract-strategy-arena returns 503 when ARENA_API_KEY is missing', async () => {
  await withArenaMock(() => json({ error: { code: 'unexpected' } }, 500), async (calls) => {
    const res = await worker.fetch(request('/api/extract-strategy-arena', { manualTranscript: SAMPLE_MEMO }), { GEMINI_API_KEY: 'test' });
    const data = await res.json();
    assert.equal(res.status, 503);
    assert.equal(data.error, 'missing_arena_key');
    assert.equal(calls.length, 0);
  });
});

test('/api/extract-strategy-arena calls api.arena.ai/v1/chat/completions with bearer auth and returns a strategy', async () => {
  const strategy = {
    name: '20일선 눌림목 전략', summary: '20일선 눌림 + 거래량 감소 분할매수', market: 'KR', maRule: 'PRICE_NEAR_MA20',
    rsiMin: 40, rsiMax: 62, volumeRatio: 1.2, buyBandPct: 3, stopLossPct: 5, sellTargetPct: 8, takeProfitPct: 12,
    coreLogic: '20일선까지 눌린 뒤 반등을 노린다.', entryConditions: ['20일선 근접'], exitConditions: ['+12% 익절'], avoidConditions: [],
    positionSizing: '3회 분할', confidenceScore: 70, conflicts: [], missingInfo: [],
    notes: [{ level: '확정', text: '손절 -5%' }],
  };
  await withArenaMock((body) => {
    const prompt = Array.isArray(body.messages) ? (body.messages[0].content || '') : '';
    return openaiChat(JSON.stringify(String(prompt).includes('Pass 2') ? { qualityAudit: { checkedItems: ['진입 조건 확인'] } } : strategy));
  }, async (calls) => {
    const res = await worker.fetch(request('/api/extract-strategy-arena', { manualTranscript: SAMPLE_MEMO }), { ARENA_API_KEY: 'test-arena-key', ARENA_MODEL: 'gemini-3.8-flash' });
    const data = await res.json();
    assert.equal(res.status, 200, JSON.stringify(data).slice(0, 400));
    assert.equal(data.provider, 'arena');
    assert.equal(data.strategy.name, '20일선 눌림목 전략');
    assert.equal(data.strategy.stopLossPct, 5);
    assert.equal(data.model, 'gemini-3.8-flash');
    assert.ok(calls.length >= 1);
    const first = calls[0];
    assert.equal(first.url, 'https://api.arena.ai/v1/chat/completions');
    assert.equal(first.method, 'POST');
    assert.equal(first.headers.Authorization, 'Bearer test-arena-key');
    assert.equal(first.body.model, 'gemini-3.8-flash');
    assert.ok(first.body.max_tokens > 0);
    assert.deepEqual(first.body.response_format, { type: 'json_object' });
    assert.match(first.body.messages[0].content, /20일선 눌림목 전략/);
    assert.equal(calls.filter((c) => c.kind === 'gemini').length, 0);
  });
});

test('/api/extract-strategy-arena retries once without response_format when Anthropic-family model rejects it (400)', async () => {
  const strategy = { name: '재시도 전략', summary: '요약', market: 'KR', maRule: 'PRICE_NEAR_MA20', rsiMin: 40, rsiMax: 62, notes: [] };
  const bodies = [];
  await withArenaMock((body) => {
    bodies.push(body);
    if (body.response_format) {
      return json({ error: { code: 'upstream_error', message: "output_config.format.schema: For 'object' type, 'additionalProperties' must be explicitly set to false" } }, 400);
    }
    const prompt = Array.isArray(body.messages) ? (body.messages[0].content || '') : '';
    return openaiChat(JSON.stringify(String(prompt).includes('Pass 2') ? { qualityAudit: { checkedItems: [] } } : strategy), 'anthropic/claude-haiku-5-5');
  }, async (calls) => {
    const res = await worker.fetch(request('/api/extract-strategy-arena', { manualTranscript: SAMPLE_MEMO }), { ARENA_API_KEY: 'test-arena-key', ARENA_MODEL: 'claude-haiku-5-5' });
    const data = await res.json();
    assert.equal(res.status, 200, JSON.stringify(data).slice(0, 400));
    assert.equal(data.provider, 'arena');
    assert.equal(data.strategy.name, '재시도 전략');
    assert.equal(bodies[0].response_format.type, 'json_object');
    assert.equal(bodies[1].response_format, undefined);
    assert.ok(calls.filter((c) => c.kind === 'gemini').length === 0);
  });
});

test('/api/extract-strategy-arena maps Arena 402 out-of-credits to arena_credits_exhausted without retrying forever', async () => {
  await withArenaMock(() => json({ error: { code: 'insufficient_credits', message: 'out of credits', type: 'invalid_request_error' } }, 402), async (calls) => {
    const res = await worker.fetch(request('/api/extract-strategy-arena', { manualTranscript: SAMPLE_MEMO }), { ARENA_API_KEY: 'test-arena-key' });
    const data = await res.json();
    assert.equal(res.status, 502);
    assert.equal(data.error, 'arena_failed');
    assert.equal(data.reason, 'arena_credits_exhausted');
    assert.equal(data.lastStatus, 402);
    assert.equal(calls.length, 1, '402 must not be retried');
  });
});

test('default /api/extract-strategy keeps using Gemini even when ARENA_API_KEY is set', async () => {
  await withArenaMock(() => json({ error: { code: 'should_not_be_called' } }, 500), async (calls) => {
    const res = await worker.fetch(request('/api/extract-strategy', { manualTranscript: SAMPLE_MEMO }), { GEMINI_API_KEY: 'test', ARENA_API_KEY: 'test-arena-key' });
    const data = await res.json();
    assert.equal(res.status, 200, JSON.stringify(data).slice(0, 300));
    assert.equal(data.provider, 'gemini');
    assert.equal(data.strategy.name, 'Gemini 전략');
    assert.equal(calls.filter((c) => c.url.includes('api.arena.ai')).length, 0);
    assert.ok(calls.filter((c) => c.kind === 'gemini').length >= 1);
  });
});
