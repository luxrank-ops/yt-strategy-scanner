// tests/cors-x-yt-auth.test.mjs — v22.5.1 긴급 핫픽스 회귀 테스트
// 배경: PR #29(v22.12)에서 js/security-alerts.js 가 모든 yt-strategy-extractor 요청에
//       X-Yt-Auth 보조 헤더를 붙이도록 바뀌었는데, Worker 의 Access-Control-Allow-Headers 에
//       X-Yt-Auth 가 빠져 있어 브라우저(luxrank-ops.github.io)의 모든 CORS preflight 가 실패했다.
// 재발 방지: OPTIONS preflight 응답의 Access-Control-Allow-Headers 에 x-yt-auth 가 포함되는지
//            실제 Worker fetch 핸들러로 검증한다.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import worker from '../workers/yt-strategy-extractor/src/index.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const ORIGIN = 'https://luxrank-ops.github.io';
const REQUESTED_HEADERS = 'content-type, authorization, x-yt-auth';

function preflight(path, method = 'GET') {
  return new Request('https://yt-strategy-extractor.luxrank.workers.dev' + path, {
    method: 'OPTIONS',
    headers: {
      Origin: ORIGIN,
      'Access-Control-Request-Method': method,
      'Access-Control-Request-Headers': REQUESTED_HEADERS,
    },
  });
}

function allowedHeaderTokens(response) {
  const raw = response.headers.get('Access-Control-Allow-Headers') || '';
  return raw.split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
}

function assertPreflightAllowsXytAuth(path, method = 'GET') {
  return worker.fetch(preflight(path, method), {}).then((response) => {
    assert.equal(response.status, 204, `OPTIONS ${path} 응답 상태는 204여야 한다`);
    assert.equal(response.headers.get('Access-Control-Allow-Origin'), '*');
    const tokens = allowedHeaderTokens(response);
    assert.ok(tokens.includes('content-type'), `allow-headers 에 content-type 누락: ${tokens.join(', ')}`);
    assert.ok(tokens.includes('authorization'), `allow-headers 에 authorization 누락: ${tokens.join(', ')}`);
    assert.ok(tokens.includes('x-yt-auth'), `allow-headers 에 x-yt-auth 누락: ${tokens.join(', ')}`);
    assert.ok(
      (response.headers.get('Access-Control-Allow-Methods') || '').includes(method),
      `allow-methods 에 ${method} 누락`
    );
    return tokens;
  });
}

test('OPTIONS / preflight: Access-Control-Allow-Headers 에 x-yt-auth 가 포함된다', async () => {
  await assertPreflightAllowsXytAuth('/', 'GET');
});

test('OPTIONS /api/auto-trade/balance preflight: Access-Control-Allow-Headers 에 x-yt-auth 가 포함된다', async () => {
  await assertPreflightAllowsXytAuth('/api/auto-trade/balance', 'GET');
});

test('보호 API POST preflight(/api/extract-strategy)도 x-yt-auth 를 허용한다', async () => {
  await assertPreflightAllowsXytAuth('/api/extract-strategy', 'POST');
});

test('일반 JSON 응답도 동일한 CORS_HEADERS(x-yt-auth 포함)를 싣는다', async () => {
  const response = await worker.fetch(new Request('https://yt-strategy-extractor.luxrank.workers.dev/', {
    method: 'GET',
    headers: { Origin: ORIGIN },
  }), {});
  assert.equal(response.status, 200);
  const tokens = allowedHeaderTokens(response);
  assert.ok(tokens.includes('x-yt-auth'), `GET / 응답 allow-headers 에 x-yt-auth 누락: ${tokens.join(', ')}`);
});

test('정적 가드: 미니앱 인터셉터가 붙이는 X-Yt-Auth 가 Worker CORS 허용 목록에 있다', () => {
  const app = readFileSync(join(ROOT, 'js/security-alerts.js'), 'utf8');
  const workerSrc = readFileSync(join(ROOT, 'workers/yt-strategy-extractor/src/index.js'), 'utf8');
  assert.match(app, /['"]X-Yt-Auth['"]/, 'js/security-alerts.js 가 X-Yt-Auth 헤더를 더 이상 보내지 않는다면 이 테스트를 갱신하라');
  const m = workerSrc.match(/'Access-Control-Allow-Headers'\s*:\s*'([^']*)'/);
  assert.ok(m, 'Worker CORS_HEADERS 에 Access-Control-Allow-Headers 정의가 있어야 한다');
  const tokens = m[1].split(',').map((s) => s.trim().toLowerCase());
  assert.ok(tokens.includes('x-yt-auth'), `Worker Access-Control-Allow-Headers 에 X-Yt-Auth 누락: ${m[1]}`);
});
