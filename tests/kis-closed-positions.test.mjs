// tests/kis-closed-positions.test.mjs — v22.18 KIS 보유 0주 종료 종목 분리 회귀 테스트
//  · holdingQty <= 0 && sellableQty <= 0 인 종목은 action: 'CLOSED' · exitSignal: 'CLOSED' (거짓 CLOSE_CUTOFF 금지)
//  · summary.holdingCount / exitSignalCount / exitCandidateCount / count 에서 종료 종목 제외 (기존 필드 호환 유지)
//  · 실보유 종목은 기존 손절/익절/장마감 신호 그대로
//  · 프런트 정적 가드: 종료 1줄 + [삭제] + [숨긴 종료 N건 복원] + localStorage 영구 저장 + confirm() 미사용
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import worker from '../workers/yt-strategy-extractor/src/index.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const originalFetch = globalThis.fetch;
const TEST_AUTH_SECRET = 'unit-test-app-auth-secret-0123456789abcdef';
const KIS_KEYS = { KIS_APP_KEY: 'fixture-app-key-xyz', KIS_APP_SECRET: 'fixture-app-secret-xyz', KIS_ACCOUNT_NO: '12345678-01' };
const FIXTURE_TOKEN = 'fixture-token';

function json(value, status = 200) {
  return new Response(JSON.stringify(value), { status, headers: { 'Content-Type': 'application/json' } });
}

function kv(initial = {}) {
  const data = new Map(Object.entries(initial).map(([k, v]) => [k, JSON.stringify(v)]));
  return {
    data,
    async get(k) { return data.has(k) ? data.get(k) : null; },
    async put(k, v) { data.set(k, v); },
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
async function authed(path, method = 'GET', body) {
  return req(path, method, body, { Authorization: 'Bearer ' + (await adminToken()) });
}

function makeEnv(store) {
  store.data.set('auth_config_v1', JSON.stringify({ enabled: true, version: 1, updatedAt: '2026-12-29T00:00:00.000Z' }));
  if (!store.data.has('kis_token_paper')) {
    store.data.set('kis_token_paper', JSON.stringify({ token: FIXTURE_TOKEN, expiresAt: Date.now() + 3600000 }));
  }
  return { ...KIS_KEYS, KIS_MODE: 'paper', LEARNING_KV: store, APP_AUTH_SECRET: TEST_AUTH_SECRET };
}

const OPEN_SAMSUNG = { pdno: '005930', prdt_name: '삼성전자', hldg_qty: '10', ord_psbl_qty: '8', pchs_avg_pric: '70000', prpr: '66500', evlu_amt: '665000', evlu_pfls_amt: '-35000', evlu_pfls_rt: '-5.00' };
const OPEN_HYNIX = { pdno: '000660', prdt_name: 'SK하이닉스', hldg_qty: '4', ord_psbl_qty: '4', pchs_avg_pric: '200000', prpr: '230000', evlu_amt: '920000', evlu_pfls_amt: '120000', evlu_pfls_rt: '15.00' };
// 디앤디파마텍 — 매도 완료 후 KIS output1 에 0주로 남아 있는 종료 종목(스크린샷 재현)
const CLOSED_DNDP = { pdno: '347850', prdt_name: '디앤디파마텍', hldg_qty: '0', ord_psbl_qty: '0', pchs_avg_pric: '37100', prpr: '37400', evlu_amt: '0', evlu_pfls_amt: '0', evlu_pfls_rt: '0.00' };

function kisMock(holdings) {
  const calls = [];
  const mock = async (input, init = {}) => {
    const url = String(typeof input === 'string' ? input : input.url);
    calls.push({ url, method: String(init.method || 'GET').toUpperCase() });
    if (url.includes('/trading/inquire-balance')) return json({ rt_cd: '0', output1: holdings, output2: [{ dnca_tot_amt: '1000000' }] });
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

test('보유 0주 종료 종목은 action CLOSED · exitSignal CLOSED — 거짓 CLOSE_CUTOFF 금지, summary 보유·청산 카운트에서 제외', async () => {
  const store = kv({});
  const env = makeEnv(store);
  // closeCutoffKst=00:00 → 장마감 시각을 항상 지난 상태로 만들어 거짓 청산 신호가 붙는지 확인
  const { mock, calls } = kisMock([CLOSED_DNDP, OPEN_SAMSUNG]);
  await withFetch(mock, async () => {
    const res = await worker.fetch(await authed('/api/auto-trade/positions?closeCutoffKst=00:00'), env);
    assert.equal(res.status, 200);
    const data = await res.json();
    assert.equal(data.ok, true);
    assertNoSecrets(data);
    assert.equal(calls.length, 1);

    assert.equal(data.positions.length, 2, '기존 API 호환: positions 배열에는 종료 종목도 CLOSED 로 포함');
    assert.equal(data.closedPositions.length, 1);

    const closed = data.positions.find((p) => p.code === '347850');
    assert.equal(closed.holdingQty, 0);
    assert.equal(closed.sellableQty, 0);
    assert.equal(closed.action, 'CLOSED');
    assert.equal(closed.closed, true);
    assert.equal(closed.exitCheck.exitSignal, 'CLOSED');
    assert.equal(closed.exitCheck.exitRecommended, false);
    assert.deepEqual(closed.exitCheck.exitReasons, []);
    assert.equal(closed.exitCheck.closeCutoffReached, false, '종료 종목에는 장마감 청산 시각 신호를 붙이지 않는다');
    assert.equal(closed.exitCheck.stopLossTriggered, false);
    assert.equal(closed.exitCheck.takeProfitTriggered, false);

    const open = data.positions.find((p) => p.code === '005930');
    assert.equal(open.action, 'STOP_LOSS');
    assert.equal(open.closed, false);
    assert.deepEqual(open.exitCheck.exitReasons, ['STOP_LOSS', 'CLOSE_CUTOFF']);

    assert.equal(data.summary.holdingCount, 1, '보유 0주 종료 종목은 보유 종목 수에서 제외');
    assert.equal(data.summary.count, 1, '기존 summary.count 도 실보유 기준');
    assert.equal(data.summary.closedCount, 1);
    assert.equal(data.summary.exitSignalCount, 1, '청산 신호는 실보유 1건만');
    assert.equal(data.summary.exitCandidateCount, 1);
    assert.equal(data.summary.totalEvalAmountKrw, 665000);
    assert.equal(data.summary.totalPnlAmountKrw, -35000);
  });
});

test('종료 종목만 남은 계좌: holdingCount 0 · exitSignalCount 0 (CLOSE_CUTOFF 신호 0건)', async () => {
  const store = kv({});
  const env = makeEnv(store);
  const { mock } = kisMock([CLOSED_DNDP]);
  await withFetch(mock, async () => {
    const res = await worker.fetch(await authed('/api/auto-trade/positions?closeCutoffKst=00:00'), env);
    assert.equal(res.status, 200);
    const data = await res.json();
    assert.equal(data.summary.holdingCount, 0);
    assert.equal(data.summary.count, 0);
    assert.equal(data.summary.closedCount, 1);
    assert.equal(data.summary.exitSignalCount, 0);
    assert.equal(data.summary.exitCandidateCount, 0);
    assert.equal(data.summary.totalPnlAmountKrw, 0);
    const closed = data.positions.find((p) => p.code === '347850');
    assert.equal(closed.action, 'CLOSED');
    assert.equal(closed.exitCheck.exitSignal, 'CLOSED');
    assert.equal(closed.exitCheck.exitReasons.includes('CLOSE_CUTOFF'), false);
  });
});

test('실보유 종목만 있으면 기존 응답 의미 유지 (HOLD·TAKE_PROFIT·STOP_LOSS, count=총 보유)', async () => {
  const store = kv({});
  const env = makeEnv(store);
  const { mock } = kisMock([OPEN_SAMSUNG, OPEN_HYNIX]);
  await withFetch(mock, async () => {
    const res = await worker.fetch(await authed('/api/auto-trade/positions?closeCutoffKst=23:59'), env);
    assert.equal(res.status, 200);
    const data = await res.json();
    const sam = data.positions.find((p) => p.code === '005930');
    const hynix = data.positions.find((p) => p.code === '000660');
    assert.equal(sam.action, 'STOP_LOSS');
    assert.equal(hynix.action, 'TAKE_PROFIT');
    assert.equal(hynix.exitCheck.exitSignal, 'TAKE_PROFIT');
    assert.equal(data.summary.count, 2);
    assert.equal(data.summary.holdingCount, 2);
    assert.equal(data.summary.closedCount, 0);
    assert.equal(data.summary.exitSignalCount, 2);
    assert.equal(data.summary.exitCandidateCount, 2);
    assert.equal(data.closedPositions.length, 0);
  });
});

test('프런트 정적 가드: 0주 종료 1줄 카드 · 터치 44px [삭제] · 숨긴 종료 복원 · localStorage · window.confirm 미사용', () => {
  const html = readFileSync(join(ROOT, 'index.html'), 'utf8');
  assert.match(html, /id="kisLivePositionsRestore"/);
  assert.match(html, /id="kisLivePositionsSummary"/);
  assert.match(html, /보유 0종목 · 현금 대기 중/);
  assert.match(html, /var KIS_CLOSED_HIDDEN_LS_KEY = 'yt_scanner_kis_closed_hidden_v1'/);
  assert.match(html, /function kisLivePosIsClosed\(/);
  assert.match(html, /function hideKisClosedPosition\(/);
  assert.match(html, /function restoreKisClosedPositions\(/);
  assert.match(html, /function pruneKisClosedHidden\(/);
  assert.match(html, /'숨긴 종료 ' \+ hiddenCount \+ '건 복원'/);
  // 종료 1줄 카드 + 삭제 버튼(터치 44px 이상)
  assert.match(html, /\.kis-pos-del-btn\s*\{[^}]*min-height:\s*44px/s);
  assert.match(html, /\.kis-pos-closed-info\s*\{[^}]*white-space|\.kis-pos-closed-name\s*\{[^}]*white-space:\s*nowrap/s);
  // 거짓 CLOSE_CUTOFF 방지: 서버 exitCheck 를 그대로 신뢰하고 종료 종목은 별도 렌더
  assert.match(html, /data-kis-closed-code/);
  // 메타 1줄 압축 + 헤더 인라인 새로고침
  assert.match(html, /\.kis-pos-meta\s*\{[^}]*white-space:\s*nowrap/s);
  assert.match(html, /#btnKisLivePositionsRefresh\s*\{[^}]*flex:\s*0 0 auto/s);
  // 미니앱 WebView 에서 항상 '취소'로 응답하는 confirm 금지
  assert.equal(/window\.confirm\s*\(/.test(html), false);
  // 캐시 버전 범프
  const sw = readFileSync(join(ROOT, 'sw.js'), 'utf8');
  assert.match(sw, /CACHE_NAME = 'yt-strategy-scanner-v22\.19'/);
});
