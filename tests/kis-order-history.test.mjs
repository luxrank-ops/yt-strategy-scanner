// tests/kis-order-history.test.mjs — v22.17 📜 체결·손익 내역 (GET /api/auto-trade/history) 회귀 테스트
//  1) PIN 미설정 428 · 무토큰 401 · DELETE 405 · days 검증 400 (KIS 호출 0건)
//  2) KIS 실전 TTTC8001R / 모의 VTTC8001R 조회 파라미터 · 체결(output1)만 정규화 · 주문번호 마스킹 · 실현손익 추정
//  3) 연속조회(tr_cont='M') 페이지 결합 · 같은 컨텍스트 반복 시 무한루프 차단
//  4) KIS 실패·네트워크 오류·output1 스키마 오류 → 200 ok:true, source:'audit_fallback' + 사유 투명 표시
//  5) simulation 모드 → audit_fallback(미연동, fetch 0건) · 빈 output1 → source:'kis', items:[]
//  6) 순수 함수: maskKisOrderNo · parseKisOrderHistory(avg 프리필 계산·PARTIAL) · estimateRealizedPnl(unknownBasisQty) · mapAuditLogToHistoryItems
import test from 'node:test';
import assert from 'node:assert/strict';
import worker from '../workers/yt-strategy-extractor/src/index.js';
import {
  maskKisOrderNo,
  parseKisOrderHistory,
  estimateRealizedPnl,
  mapAuditLogToHistoryItems,
} from '../workers/yt-strategy-extractor/src/trade-engine.js';

const originalFetch = globalThis.fetch;
const TEST_AUTH_SECRET = 'unit-test-app-auth-secret-0123456789abcdef';
const KIS_KEYS = { KIS_APP_KEY: 'fixture-app-key-xyz', KIS_APP_SECRET: 'fixture-app-secret-xyz', KIS_ACCOUNT_NO: '12345678-01' };
const FIXTURE_TOKEN = 'fixture-token';

function json(value, status = 200, headers = {}) {
  return new Response(JSON.stringify(value), { status, headers: { 'Content-Type': 'application/json', ...headers } });
}

function kv(initial = {}) {
  const data = new Map(Object.entries(initial).map(([k, v]) => [k, JSON.stringify(v)]));
  return {
    data,
    async get(k) { return data.has(k) ? data.get(k) : null; },
    async put(k, v) { data.set(k, v); },
    readJson(k) { return data.has(k) ? JSON.parse(data.get(k)) : null; },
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

async function authed(path, method = 'GET', body, headers = {}) {
  return req(path, method, body, { Authorization: 'Bearer ' + (await adminToken()), ...headers });
}

function makeEnv(store, opts = {}) {
  const mode = opts.mode || 'live';
  if (opts.pin !== false) {
    store.data.set('auth_config_v1', JSON.stringify({ enabled: true, version: 1, updatedAt: '2026-12-27T00:00:00.000Z' }));
  }
  if (!store.data.has(`kis_token_${mode}`)) {
    store.data.set(`kis_token_${mode}`, JSON.stringify({ token: FIXTURE_TOKEN, expiresAt: Date.now() + 3600000 }));
  }
  return {
    ...KIS_KEYS,
    KIS_MODE: mode,
    LEARNING_KV: store,
    APP_AUTH_SECRET: TEST_AUTH_SECRET,
    ...(opts.extra || {}),
  };
}

async function withFetch(mock, fn) {
  globalThis.fetch = mock;
  try { return await fn(); } finally { globalThis.fetch = originalFetch; }
}

function assertNoSecrets(data) {
  const text = JSON.stringify(data);
  assert.doesNotMatch(text, /fixture-app-key-xyz|fixture-app-secret-xyz|12345678|fixture-token/);
}

/** KST 기준 YYYYMMDD (offsetDays 만큼 이동). */
function kstYmd(offsetDays = 0) {
  const d = new Date(Date.now() + offsetDays * 24 * 3600 * 1000 + 9 * 3600 * 1000);
  return `${d.getUTCFullYear()}${String(d.getUTCMonth() + 1).padStart(2, '0')}${String(d.getUTCDate()).padStart(2, '0')}`;
}

const BUY_ROW = {
  ord_dt: '20261229', ord_tmd: '091530', pdno: '347850', prdt_name: '디앤디파마텍',
  sll_buy_dvsn_cd: '02', sll_buy_dvsn_cd_name: '매수', ord_qty: '10', ord_unpr: '45200',
  tot_ccld_qty: '10', avg_prvs: '45200', tot_ccld_amt: '452000', rmn_qty: '0', cncl_yn: 'N',
  odno: '0000117057', ord_gno_brno: '06010', cncl_cfrm_qty: '0',
};
const SELL_ROW = {
  ord_dt: '20261229', ord_tmd: '141000', pdno: '347850', prdt_name: '디앤디파마텍',
  sll_buy_dvsn_cd: '01', sll_buy_dvsn_cd_name: '매도', ord_qty: '4', ord_unpr: '46000',
  tot_ccld_qty: '4', avg_prvs: '46000', tot_ccld_amt: '184000', rmn_qty: '0', cncl_yn: 'N',
  odno: '0000117099', ord_gno_brno: '06010', cncl_cfrm_qty: '0',
};
const UNFILLED_ROW = {
  ord_dt: '20261229', ord_tmd: '100000', pdno: '005930', prdt_name: '삼성전자',
  sll_buy_dvsn_cd: '02', sll_buy_dvsn_cd_name: '매수', ord_qty: '1', ord_unpr: '70000',
  tot_ccld_qty: '0', avg_prvs: '0', tot_ccld_amt: '0', rmn_qty: '1', cncl_yn: 'N',
  odno: '0000117058', ord_gno_brno: '06010', cncl_cfrm_qty: '0',
};

function historyMock(opts = {}) {
  const calls = [];
  let pageNo = 0;
  const mock = async (input, init = {}) => {
    const urlStr = String(typeof input === 'string' ? input : input.url);
    const method = String(init.method || 'GET').toUpperCase();
    calls.push({ url: urlStr, method, headers: init.headers || {} });
    if (urlStr.includes('/trading/inquire-daily-ccld')) {
      if (opts.throws) throw new TypeError('fetch failed');
      if (opts.pages) {
        const page = opts.pages[Math.min(pageNo, opts.pages.length - 1)];
        pageNo += 1;
        const headers = page.trCont ? { tr_cont: page.trCont } : {};
        return json({ rt_cd: '0', output1: page.rows ?? [], ctx_area_fk100: page.fk || '', ctx_area_nk100: page.nk || '' }, 200, headers);
      }
      if (opts.fail) return json({ rt_cd: '1', msg_cd: 'OPSQ0002', msg1: opts.failMsg || '조회 가능한 기간이 아닙니다.' });
      if (opts.missingOutput1) return json({ rt_cd: '0', output2: {} });
      return json({ rt_cd: '0', output1: opts.rows || [] });
    }
    throw new Error('unexpected fetch ' + urlStr);
  };
  return { mock, calls };
}

// ─────────────────────────────────────────────────────────────────────────────
// 1. 인증·입력 가드
// ─────────────────────────────────────────────────────────────────────────────
test('/api/auto-trade/history: PIN 미설정 428 · 무토큰 401 · DELETE 405 · 잘못된 days 400 (KIS 호출 0건)', async () => {
  const { mock, calls } = historyMock({ rows: [] });
  await withFetch(mock, async () => {
    const noPin = kv({});
    const r428 = await worker.fetch(req('/api/auto-trade/history?days=7', 'GET'), makeEnv(noPin, { pin: false }));
    assert.equal(r428.status, 428);
    assert.equal((await r428.json()).error, 'pin_setup_required');

    const store = kv({});
    const env = makeEnv(store);
    const r401 = await worker.fetch(req('/api/auto-trade/history?days=7', 'GET'), env);
    assert.equal(r401.status, 401);
    assert.equal((await r401.json()).error, 'auth_required');

    for (const bad of ['0', '91', 'abc', '1.5', '-1']) {
      const r = await worker.fetch(await authed('/api/auto-trade/history?days=' + encodeURIComponent(bad), 'GET'), env);
      assert.equal(r.status, 400, `days=${bad} 는 400 이어야 한다`);
      assert.equal((await r.json()).error, 'invalid_days');
    }
    const r405 = await worker.fetch(await authed('/api/auto-trade/history', 'DELETE'), env);
    assert.equal(r405.status, 405);
    assert.equal(calls.length, 0);
  });
});

test('GET /: endpoints 목록에 GET /api/auto-trade/history 가 노출된다', async () => {
  const res = await worker.fetch(req('/', 'GET'), {});
  const data = await res.json();
  assert.ok(data.endpoints.includes('GET /api/auto-trade/history'));
});

// ─────────────────────────────────────────────────────────────────────────────
// 2. KIS 실전/모의 체결 조회
// ─────────────────────────────────────────────────────────────────────────────
test('GET /api/auto-trade/history: KIS 실전(TTTC8001R) 체결만 정규화 — 종목·구분·수량·체결가·체결시각·주문번호 마스킹·실현손익 추정', async () => {
  const today = kstYmd(0);
  const rows = [
    { ...BUY_ROW, ord_dt: today, ord_tmd: '091530' },
    { ...SELL_ROW, ord_dt: today, ord_tmd: '141000' },
    { ...UNFILLED_ROW, ord_dt: today },
  ];
  const { mock, calls } = historyMock({ rows });
  const store = kv({});
  const env = makeEnv(store, { mode: 'live' });
  await withFetch(mock, async () => {
    const res = await worker.fetch(await authed('/api/auto-trade/history?days=7', 'GET'), env);
    assert.equal(res.status, 200);
    const data = await res.json();
    assert.equal(data.ok, true);
    assert.equal(data.source, 'kis');
    assert.equal(data.kis.mode, 'live');
    assert.deepEqual(data.range.days, 7);
    assert.match(data.range.startDate, /^\d{4}-\d{2}-\d{2}$/);
    assert.match(data.range.endDate, /^\d{4}-\d{2}-\d{2}$/);

    // KIS 호출 1회 · GET · 실전 tr_id · 공식 inquire-daily-ccld 경로 · 체결(01)만 요청
    assert.equal(calls.length, 1);
    const call = calls[0];
    assert.equal(call.method, 'GET');
    assert.equal(call.headers.tr_id, 'TTTC8001R');
    assert.match(call.url, /^https:\/\/openapi\.koreainvestment\.com:9443\/uapi\/domestic-stock\/v1\/trading\/inquire-daily-ccld\?/);
    const u = new URL(call.url);
    assert.equal(u.searchParams.get('CANO'), '12345678');
    assert.equal(u.searchParams.get('ACNT_PRDT_CD'), '01');
    assert.equal(u.searchParams.get('CCLD_DVSN'), '01');
    assert.equal(u.searchParams.get('SLL_BUY_DVSN_CD'), '00');
    assert.equal(u.searchParams.get('INQR_DVSN'), '00');
    assert.equal(u.searchParams.get('INQR_END_DT'), today);
    assert.equal(u.searchParams.get('INQR_STRT_DT'), kstYmd(-6));

    // 미체결(총체결수량 0) 행은 제외 — 최신 순 정렬(매도 14:10 → 매수 09:15)
    assert.equal(data.items.length, 2);
    const [sell, buy] = data.items;
    assert.equal(sell.side, 'SELL');
    assert.equal(sell.sideLabel, '매도');
    assert.equal(sell.code, '347850');
    assert.equal(sell.name, '디앤디파마텍');
    assert.equal(sell.filledQty, 4);
    assert.equal(sell.avgPrice, 46000);
    assert.equal(sell.filledAmountKrw, 184000);
    assert.equal(sell.orderedAtKst, `${today.slice(0, 4)}-${today.slice(4, 6)}-${today.slice(6, 8)} 14:10:00`);
    assert.equal(sell.status, 'FILLED');
    assert.equal(sell.source, 'kis');
    assert.equal(buy.side, 'BUY');
    assert.equal(buy.filledQty, 10);
    assert.equal(buy.avgPrice, 45200);
    assert.equal(buy.orderPrice, 45200);

    // 주문번호는 마스킹만 — 원문 odno 는 응답 어디에도 없다
    assert.equal(buy.orderNoMasked, '00******57');
    assert.equal(sell.orderNoMasked, '00******99');
    const text = JSON.stringify(data);
    assert.equal(text.includes('0000117057'), false, '원문 주문번호가 노출되면 안 된다');
    assert.equal(text.includes('0000117099'), false, '원문 주문번호가 노출되면 안 된다');
    assert.equal(text.includes('0000117058'), false);

    // 요약 KPI + 실현손익 추정: 매수 10@45200 → 매도 4@46000 = (46000-45200)*4 = 3200
    assert.equal(data.summary.count, 2);
    assert.equal(data.summary.todayCount, 2);
    assert.equal(data.summary.buyCount, 1);
    assert.equal(data.summary.sellCount, 1);
    assert.equal(data.summary.totalFilledAmountKrw, 452000 + 184000);
    assert.equal(data.summary.realizedPnlEstimate.todayKrw, 3200);
    assert.equal(data.summary.realizedPnlEstimate.windowKrw, 3200);
    assert.equal(data.summary.realizedPnlEstimate.unknownBasisQty, 0);
    assert.equal(data.summary.realizedPnlEstimate.excludesFeesTaxes, true);

    assertNoSecrets(data);
  });
});

test('GET /api/auto-trade/history: 모의투자 모드(paper)는 VTTC8001R · openapivts 서버로 조회한다', async () => {
  const { mock, calls } = historyMock({ rows: [{ ...BUY_ROW, ord_dt: kstYmd(0) }] });
  const store = kv({});
  const env = makeEnv(store, { mode: 'paper' });
  await withFetch(mock, async () => {
    const res = await worker.fetch(await authed('/api/auto-trade/history?days=30', 'GET'), env);
    assert.equal(res.status, 200);
    const data = await res.json();
    assert.equal(data.source, 'kis');
    assert.equal(data.kis.mode, 'paper');
    assert.equal(calls.length, 1);
    assert.equal(calls[0].headers.tr_id, 'VTTC8001R');
    assert.match(calls[0].url, /^https:\/\/openapivts\.koreainvestment\.com:29443\/uapi\/domestic-stock\/v1\/trading\/inquire-daily-ccld\?/);
    assert.equal(data.items.length, 1);
    assert.equal(data.items[0].filledQty, 10);
    assertNoSecrets(data);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// 3. 연속조회 페이지 결합 · 반복 컨텍스트 가드
// ─────────────────────────────────────────────────────────────────────────────
test('연속조회: tr_cont=M 이면 ctx_area 로 다음 페이지를 이어 붙이고, 같은 컨텍스트가 반복되면 멈춘다', async () => {
  const today = kstYmd(0);
  const page1 = { rows: [{ ...BUY_ROW, ord_dt: today, ord_tmd: '091530', odno: '0000111001' }], trCont: 'M', fk: 'FK1', nk: 'NK1' };
  const page2 = { rows: [{ ...SELL_ROW, ord_dt: today, ord_tmd: '141000', odno: '0000111002' }] };
  const { mock, calls } = historyMock({ pages: [page1, page2] });
  const env = makeEnv(kv({}), { mode: 'live' });
  await withFetch(mock, async () => {
    const res = await worker.fetch(await authed('/api/auto-trade/history?days=7', 'GET'), env);
    assert.equal(res.status, 200);
    const data = await res.json();
    assert.equal(data.source, 'kis');
    assert.equal(calls.length, 2);
    const u2 = new URL(calls[1].url);
    assert.equal(u2.searchParams.get('CTX_AREA_FK100'), 'FK1');
    assert.equal(u2.searchParams.get('CTX_AREA_NK100'), 'NK1');
    assert.equal(data.items.length, 2);
    assert.equal(data.items[0].side, 'SELL');
    assert.equal(data.items[1].side, 'BUY');
    assert.equal(data.truncated, false);
  });

  // 같은 컨텍스트를 계속 돌려주면 2번째 페이지에서 멈춘다(무한루프 차단)
  const loopPages = [
    { rows: [{ ...BUY_ROW, ord_dt: today, odno: '0000111001' }], trCont: 'M', fk: 'FK1', nk: 'NK1' },
    { rows: [{ ...BUY_ROW, ord_dt: today, odno: '0000111002' }], trCont: 'M', fk: 'FK1', nk: 'NK1' },
  ];
  const loopMock = historyMock({ pages: loopPages });
  await withFetch(loopMock.mock, async () => {
    const res = await worker.fetch(await authed('/api/auto-trade/history?days=7', 'GET'), env);
    assert.equal(res.status, 200);
    const data = await res.json();
    assert.equal(loopMock.calls.length, 2, '같은 컨텍스트 반복 시 더 요청하지 않는다');
    assert.equal(data.truncated, true);
    assert.equal(data.source, 'kis');
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// 4. KIS 실패 → audit_fallback (500 대신 구조화 JSON + 사유 투명 표시)
// ─────────────────────────────────────────────────────────────────────────────
test('KIS rt_cd 실패 → 200 ok:true source:audit_fallback · 감사 로그의 주문 접수만 폴백 · 사유 표시', async () => {
  const nowIso = new Date().toISOString();
  const store = kv({
    trade_audit_log: [
      { id: 'aud1', ts: nowIso, type: 'KIS_ORDER', status: 'LIVE', message: '✅ [KIS 실전 주문 접수] 디앤디파마텍(347850) 10주 (주문번호 0000117057)' },
      { id: 'aud2', ts: nowIso, type: 'ORDER_SELL_BLOCKED', status: 'KILL_SWITCH', message: '차단' },
      { id: 'aud3', ts: nowIso, type: 'PAPER_BUY', status: 'FILLED', message: '[가상 매수] 삼성전자(005930) 1주 @ 70000' },
      { id: 'aud4', ts: nowIso, type: 'ORDER_SELL_SUBMITTED', status: 'LIVE', message: '✅ [KIS 실전 매도 주문 접수] 디앤디파마텍(347850) 4주 @ 46000원 (주문번호 0000117099)' },
    ],
  });
  const env = makeEnv(store, { mode: 'live' });
  const { mock, calls } = historyMock({ fail: true, failMsg: '조회 가능한 기간이 아닙니다.' });
  await withFetch(mock, async () => {
    const res = await worker.fetch(await authed('/api/auto-trade/history?days=7', 'GET'), env);
    assert.equal(res.status, 200);
    const data = await res.json();
    assert.equal(data.ok, true);
    assert.equal(data.source, 'audit_fallback');
    assert.equal(data.reason, 'kis_history_unavailable');
    assert.match(data.message, /조회 가능한 기간이 아닙니다/);
    assert.equal(calls.length, 1, 'KIS 호출은 1회만 시도한다');
    assert.equal(data.items.length, 2);
    const sell = data.items.find((x) => x.side === 'SELL');
    const buy = data.items.find((x) => x.side === 'BUY');
    assert.equal(buy.code, '347850');
    assert.equal(buy.name, '디앤디파마텍');
    assert.equal(buy.status, 'ORDER_ACCEPTED');
    assert.equal(buy.source, 'audit');
    assert.equal(buy.orderNoMasked, '00******57');
    assert.equal(sell.side, 'SELL');
    assert.equal(sell.orderPrice, 46000);
    assert.equal(sell.orderQty, 4);
    assert.equal(data.summary.count, 2);
    assert.equal(data.summary.realizedPnlEstimate, null, '폴백(주문 접수)은 실현손익을 추정하지 않는다');
    assert.equal(data.items.some((x) => x.code === '005930'), false, '가상(PAPER) 감사 로그는 섞지 않는다');
    const text = JSON.stringify(data);
    assert.equal(text.includes('0000117057'), false, '폴백에서도 주문번호 원문은 노출하지 않는다');
    assertNoSecrets(data);
  });
});

test('KIS 네트워크 예외 · output1 스키마 오류도 500 이 아닌 audit_fallback 으로 응답한다', async () => {
  const env = makeEnv(kv({}), { mode: 'live' });
  const throwing = historyMock({ throws: true });
  await withFetch(throwing.mock, async () => {
    const res = await worker.fetch(await authed('/api/auto-trade/history?days=7', 'GET'), env);
    assert.equal(res.status, 200);
    const data = await res.json();
    assert.equal(data.ok, true);
    assert.equal(data.source, 'audit_fallback');
    assert.equal(data.reason, 'kis_history_unavailable');
    assert.deepEqual(data.items, []);
    assert.equal(data.summary.realizedPnlEstimate, null);
  });
  const schemaBroken = historyMock({ missingOutput1: true });
  await withFetch(schemaBroken.mock, async () => {
    const res = await worker.fetch(await authed('/api/auto-trade/history?days=7', 'GET'), env);
    assert.equal(res.status, 200);
    const data = await res.json();
    assert.equal(data.source, 'audit_fallback');
    assert.equal(data.reason, 'kis_history_unavailable');
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// 5. simulation 모드 · 빈 결과
// ─────────────────────────────────────────────────────────────────────────────
test('simulation 모드(계좌 미연동) → audit_fallback(미연동) · KIS fetch 0건 · 빈 output1 은 source:kis items:[]', async () => {
  const simStore = kv({ auth_config_v1: { enabled: true, version: 1, updatedAt: '2026-12-27T00:00:00.000Z' } });
  const simEnv = {
    LEARNING_KV: simStore,
    APP_AUTH_SECRET: TEST_AUTH_SECRET,
  };
  const { mock, calls } = historyMock({ rows: [] });
  await withFetch(mock, async () => {
    const res = await worker.fetch(await authed('/api/auto-trade/history?days=7', 'GET'), simEnv);
    assert.equal(res.status, 200);
    const data = await res.json();
    assert.equal(data.ok, true);
    assert.equal(data.source, 'audit_fallback');
    assert.equal(data.reason, 'kis_not_configured');
    assert.equal(calls.length, 0, '미연동 상태에서는 KIS 를 호출하지 않는다');
    assert.deepEqual(data.items, []);
  });

  const emptyMock = historyMock({ rows: [] });
  const env = makeEnv(kv({}), { mode: 'live' });
  await withFetch(emptyMock.mock, async () => {
    const res = await worker.fetch(await authed('/api/auto-trade/history?days=7', 'GET'), env);
    assert.equal(res.status, 200);
    const data = await res.json();
    assert.equal(data.ok, true);
    assert.equal(data.source, 'kis');
    assert.equal(data.reason, null);
    assert.deepEqual(data.items, []);
    assert.equal(data.message, '조회 기간 내 체결 내역이 없습니다.');
    assert.equal(data.summary.count, 0);
    assert.equal(data.summary.realizedPnlEstimate.todayKrw, 0);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// 6. 순수 함수
// ─────────────────────────────────────────────────────────────────────────────
test('순수 함수: 주문번호 마스킹 · 평균체결가 계산 · PARTIAL 상태 · 매수 근거 없는 매도(unknownBasisQty)', () => {
  assert.equal(maskKisOrderNo('0000117057'), '00******57');
  assert.equal(maskKisOrderNo('1234'), '****');
  assert.equal(maskKisOrderNo(''), '');
  assert.equal(maskKisOrderNo(null), '');

  const items = parseKisOrderHistory({
    output1: [
      // 평균체결가가 0 이면 총체결금액/총체결수량으로 계산
      { ord_dt: '20261229', ord_tmd: '090001', pdno: '005930', prdt_name: '삼성전자', sll_buy_dvsn_cd: '02', sll_buy_dvsn_cd_name: '매수', ord_qty: '10', ord_unpr: '0', tot_ccld_qty: '4', avg_prvs: '0', tot_ccld_amt: '30000', rmn_qty: '6', cncl_yn: 'N', odno: '0000110001' },
      // 부분체결 + 취소
      { ord_dt: '20261229', ord_tmd: '100002', pdno: '000660', prdt_name: 'SK하이닉스', sll_buy_dvsn_cd: '01', sll_buy_dvsn_cd_name: '매도', ord_qty: '10', ord_unpr: '200000', tot_ccld_qty: '3', avg_prvs: '201000', tot_ccld_amt: '603000', rmn_qty: '7', cncl_yn: 'Y', odno: '0000110002' },
      // 미체결 행 → 제외
      { ord_dt: '20261229', ord_tmd: '110000', pdno: '035420', prdt_name: 'NAVER', sll_buy_dvsn_cd: '02', ord_qty: '1', tot_ccld_qty: '0', odno: '0000110003' },
    ],
  });
  assert.equal(items.length, 2);
  assert.equal(items[0].code, '000660', '최신 순 정렬');
  assert.equal(items[0].status, 'PARTIAL_CANCELED');
  assert.equal(items[0].canceled, true);
  assert.equal(items[0].filledQty, 3);
  assert.equal(items[0].orderedAtKst, '2026-12-29 10:00:02');
  assert.equal(items[1].avgPrice, 7500, '30000 / 4 = 7500');
  assert.equal(items[1].status, 'PARTIAL');
  assert.equal(items[1].orderNoMasked, '00******01');

  // 매수 근거 없는 매도 3주 → unknownBasisQty=3, 실현손익 0
  const est = estimateRealizedPnl([
    { ordDt: '20261229', ordTmd: '100002', code: '000660', side: 'SELL', filledQty: 3, avgPrice: 201000, filledAmountKrw: 603000 },
  ], '20261229');
  assert.equal(est.windowKrw, 0);
  assert.equal(est.todayKrw, 0);
  assert.equal(est.unknownBasisQty, 3);
  assert.equal(est.basisSellQty, 0);

  // 감사 로그 매핑: 허용 타입만 · 기간 밖 제외
  const mapped = mapAuditLogToHistoryItems([
    { ts: '2026-12-28T01:00:00.000Z', type: 'KIS_ORDER', message: '✅ [KIS 실전 주문 접수] 디앤디파마텍(347850) 1주 (주문번호 0000117057)' },
    { ts: '2026-11-01T01:00:00.000Z', type: 'KIS_ORDER', message: '✅ [KIS 실전 주문 접수] 삼성전자(005930) 1주 (주문번호 0000110001)' },
    { ts: '2026-12-28T02:00:00.000Z', type: 'ORDER_BLOCKED', message: '차단' },
  ], '2026-12-20', '2026-12-29');
  assert.equal(mapped.length, 1);
  assert.equal(mapped[0].ordDt, '20261228');
  assert.equal(mapped[0].code, '347850');
  assert.equal(mapped[0].side, 'BUY');
  assert.equal(mapped[0].status, 'ORDER_ACCEPTED');
});
