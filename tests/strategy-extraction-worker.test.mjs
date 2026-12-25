import test from 'node:test';
import assert from 'node:assert/strict';
import worker from '../workers/yt-strategy-extractor/src/index.js';

const A = 'AAAAAAAAAAA';
const B = 'BBBBBBBBBBB';
const C = 'CCCCCCCCCCC';
const titles = { [A]: '20일선 눌림목 전략', [B]: 'RSI 과매도 매매법', [C]: '거래량 돌파 단타' };
const originalFetch = globalThis.fetch;

function json(value, status = 200) { return new Response(JSON.stringify(value), { status, headers: { 'Content-Type': 'application/json' } }); }
function gemini(value) { return json({ candidates: [{ content: { parts: [{ text: JSON.stringify(value) }] } }] }); }
function idFromUrl(raw) { const u = new URL(raw); if (u.pathname === '/oembed') return new URL(u.searchParams.get('url')).searchParams.get('v'); return u.searchParams.get('v') || ''; }

async function withMock(fn, options = {}) {
  const prompts = [];
  globalThis.fetch = async (input, init = {}) => {
    const raw = typeof input === 'string' ? input : (input.url || String(input));
    const url = new URL(raw);
    if (url.hostname === 'generativelanguage.googleapis.com') {
      const body = JSON.parse(init.body || '{}');
      const prompt = body.contents?.[0]?.parts?.[0]?.text || '';
      const match = prompt.match(/URL: https:\/\/www\.youtube\.com\/watch\?v=([A-Za-z0-9_-]+)/);
      const id = match?.[1] || '';
      if (prompt.includes('Pass 2')) return gemini({ qualityAudit: { checkedItems: [] } });
      prompts.push({ id, prompt });
      if (options.fail === id) return json({ error: { message: 'INVALID_ARGUMENT' } }, 400);
      return gemini({ name: titles[id] || '수동 전략', summary: '개별 추출', market: 'ALL', maRule: 'PRICE_NEAR_MA20', rsiMin: 40, rsiMax: 62, notes: [], ...(options.strategy || {}) });
    }
    if (url.hostname === 'www.youtube.com' && url.pathname === '/oembed') {
      const id = idFromUrl(raw);
      return options.noTitles ? new Response('', { status: 404 }) : json({ title: titles[id] || '', author_name: '테스트 채널', thumbnail_url: '' });
    }
    if (url.hostname === 'www.youtube.com' && url.pathname.includes('/youtubei/')) {
      const body = JSON.parse(init.body || '{}');
      const id = body.videoId || '';
      if (!titles[id]) return json({ playabilityStatus: { status: 'ERROR' } });
      return json({ videoDetails: { title: titles[id], author: '테스트 채널', shortDescription: '테스트 설명' } });
    }
    if (url.hostname === 'www.youtube.com' && url.pathname === '/watch') return new Response('', { status: 404 });
    if (url.hostname === 'www.googleapis.com') return json({ items: [] });
    return new Response('', { status: 404 });
  };
  try { return await fn(prompts); } finally { globalThis.fetch = originalFetch; }
}

function request(path, body) { return new Request('https://worker.test' + path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }); }

async function extract(body) { const response = await worker.fetch(request('/api/extract-strategy', body), { GEMINI_API_KEY: 'test' }); return { response, data: await response.json() }; }

test('batch API isolates memos, deduplicates URLs and retains each source', async () => {
  await withMock(async (prompts) => {
    const { response, data } = await extract({ url: `https://youtu.be/${A}, https://www.youtube.com/shorts/${B}\nhttps://youtube.com/live/${A}`, manualTranscript: `[${titles[A]}]\nA 전용 진입\n\n[${titles[B]}]\nB 전용 진입` });
    assert.equal(response.status, 200);
    assert.equal(data.batch, true);
    assert.equal(data.results.length, 2);
    assert.equal(data.summary.succeeded, 2);
    assert.equal(data.duplicates.length, 1);
    assert.equal(data.results[0].strategy.sourceVideoTitle, titles[A]);
    assert.equal(data.results[0].strategy.sourceUrl, `https://youtu.be/${A}`);
    assert.equal(data.results[1].strategy.sourceVideoTitle, titles[B]);
    assert.match(data.results[0].matchedMemos[0].text, /A 전용/);
    assert.match(data.results[1].matchedMemos[0].text, /B 전용/);
    const a = prompts.find((p) => p.id === A).prompt;
    const b = prompts.find((p) => p.id === B).prompt;
    assert.match(a, /A 전용/); assert.doesNotMatch(a, /B 전용/);
    assert.match(b, /B 전용/); assert.doesNotMatch(b, /A 전용/);
  });
});

test('one failed video and invalid URL do not stop other videos', async () => {
  await withMock(async () => {
    const { response, data } = await extract({ urls: [`https://youtu.be/${A}`, 'not-a-url', `https://youtu.be/${B}`] });
    assert.equal(response.status, 200);
    assert.equal(data.results.length, 3);
    assert.equal(data.results[0].status, 'success');
    assert.equal(data.results[1].status, 'error');
    assert.equal(data.results[1].video.title, titles[B]);
    assert.equal(data.results[2].error, 'invalid_url');
    assert.equal(data.summary.failed, 2);
  }, { fail: B });
});

test('an unavailable video reports its URL and does not stop a valid video', async () => {
  await withMock(async () => {
    const missing = 'DDDDDDDDDDD';
    const { data } = await extract({ urls: [`https://youtu.be/${A}`, `https://youtu.be/${missing}`] });
    assert.equal(data.results[0].status, 'success');
    assert.equal(data.results[1].status, 'error');
    assert.equal(data.results[1].error, 'video_unavailable');
    assert.match(data.results[1].video.inputUrl, new RegExp(missing));
  });
});

test('ambiguous memos are reported and never sent to either video', async () => {
  await withMock(async (prompts) => {
    const { data } = await extract({ urls: [`https://youtu.be/${A}`, `https://youtu.be/${B}`], manualTranscript: '[매매법]\n공통으로 보이는 설명' });
    assert.equal(data.unmatchedMemos.length, 1);
    assert.equal(data.results[0].matchedMemos.length, 0);
    assert.equal(data.results[1].matchedMemos.length, 0);
    for (const prompt of prompts) assert.doesNotMatch(prompt.prompt, /공통으로 보이는 설명/);
  });
});

test('single URL and generic memo preserve the existing response and manual input', async () => {
  await withMock(async (prompts) => {
    const memo = '20일선 위에서 거래량이 1.8배 터질 때 분할 매수. 손절 -4%.';
    const { response, data } = await extract({ url: `https://youtu.be/${A}`, manualTranscript: memo });
    assert.equal(response.status, 200);
    assert.equal(data.batch, undefined);
    assert.equal(data.strategy.sourceVideoTitle, titles[A]);
    assert.equal(data.matchedMemos[0].method, 'single');
    assert.equal(data.strategy.conditionEvidence.rsiMin, true);
    assert.equal(data.strategy.conditionEvidence.stopLossPct, false);
    assert.equal(data.strategy.conditionEvidence.market, false);
    assert.match(prompts[0].prompt, /1\.8배/);
  });
});

test('strategy condition evidence distinguishes missing and explicitly stated values', async () => {
  await withMock(async () => {
    const { data } = await extract({ url: `https://youtu.be/${A}`, manualTranscript: '국내와 미국 전체 시장에 적용합니다.' });
    assert.equal(data.strategy.conditionEvidence.market, true);
    assert.equal(data.strategy.conditionEvidence.stopLossPct, false);
    assert.equal(data.strategy.conditionEvidence.timeframe, false);
  }, { strategy: { stopLossPct: 5, missingInfo: ['손절 수치 미확인'] } });
});

test('batch reconciles titles from extraction when lightweight metadata is unavailable', async () => {
  await withMock(async (prompts) => {
    const { data } = await extract({ urls: [`https://youtu.be/${A}`, `https://youtu.be/${B}`], manualTranscript: `[${titles[A]}]\nA 전용\n\n[${titles[B]}]\nB 전용` });
    assert.equal(data.results[0].matchedMemos.length, 1);
    assert.equal(data.results[1].matchedMemos.length, 1);
    assert.match(prompts.filter((p) => p.id === A).at(-1).prompt, /A 전용/);
    assert.match(prompts.filter((p) => p.id === B).at(-1).prompt, /B 전용/);
  }, { noTitles: true });
});

test('metadata endpoint resolves titles without Gemini and reports duplicates', async () => {
  await withMock(async () => {
    const response = await worker.fetch(request('/api/extract-video-metadata', { urls: [`https://youtu.be/${A}`, `https://www.youtube.com/watch?v=${A}`, `https://youtube.com/live/${B}`] }), {});
    const data = await response.json();
    assert.equal(response.status, 200);
    assert.deepEqual(data.videos.map((v) => v.title), [titles[A], titles[B]]);
    assert.equal(data.duplicates.length, 1);
  });
});

test('audio transcription is removed while other Hugging Face models and routes remain', async () => {
  const root = await worker.fetch(new Request('https://worker.test/'), {});
  const health = await root.json();
  assert.equal(root.status, 200);
  assert.equal(health.endpoints.some((route) => route.includes('/api/hf/transcribe')), false);
  assert.equal(health.endpoints.includes('POST /api/hf/sentiment'), true);
  assert.equal(health.endpoints.includes('POST /api/hf/forecast'), true);

  const configResponse = await worker.fetch(new Request('https://worker.test/api/hf/config'), {});
  const config = await configResponse.json();
  assert.equal(configResponse.status, 200);
  assert.deepEqual(Object.keys(config.models), ['sentimentKr', 'sentimentUs', 'forecast']);

  const removed = await worker.fetch(request('/api/hf/transcribe', { audioBase64: 'dGVzdA==' }), {});
  assert.equal(removed.status, 404);
  assert.deepEqual(await removed.json(), { error: 'not_found' });
});
