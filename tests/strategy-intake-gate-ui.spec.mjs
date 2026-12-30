// v22.4 매매법 등록 입구 게이트 — 390px 모바일 Playwright UI 테스트
// 브라우저의 Worker 요청은 실제 Worker 코드(worker.fetch) + 인메모리 KV 로 그대로 처리한다
// (라이브 KV·라이브 Worker에는 아무것도 쓰지 않는다).
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import worker from '../workers/yt-strategy-extractor/src/index.js';

const ROOT = process.cwd();
const VIDEO_A = 'AAAAAAAAAAA';
const VIDEO_B = 'BBBBBBBBBBB';

function startServer() {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      const clean = (req.url || '/').split('?')[0];
      const rel = clean === '/' ? 'index.html' : clean.replace(/^\/+/, '');
      const full = path.resolve(ROOT, rel);
      if (!full.startsWith(ROOT) || !fs.existsSync(full) || fs.statSync(full).isDirectory()) { res.writeHead(404); res.end('Not Found'); return; }
      const ext = path.extname(full);
      res.writeHead(200, { 'Content-Type': ext === '.html' ? 'text/html; charset=utf-8' : (ext === '.js' ? 'application/javascript; charset=utf-8' : (ext === '.json' ? 'application/json' : 'application/octet-stream')) });
      fs.createReadStream(full).pipe(res);
    });
    server.listen(0, '127.0.0.1', () => resolve(server));
  });
}

async function launchBrowser() {
  if (process.env.CHROMIUM_EXECUTABLE) return chromium.launch({ executablePath: process.env.CHROMIUM_EXECUTABLE, headless: true });
  try {
    const sparticuz = await import('@sparticuz/chromium');
    const binary = await sparticuz.default.executablePath();
    const packageDir = path.dirname(fileURLToPath(import.meta.resolve('@sparticuz/chromium')));
    const libs = await sparticuz.inflate(path.resolve(packageDir, '../bin/al2023.tar.br'));
    process.env.LD_LIBRARY_PATH = [path.join(libs, 'lib'), process.env.LD_LIBRARY_PATH].filter(Boolean).join(':');
    return chromium.launch({ executablePath: binary, args: sparticuz.default.args, headless: true });
  } catch (error) {
    if (error && error.code !== 'ERR_MODULE_NOT_FOUND') throw error;
    return chromium.launch({ headless: true });
  }
}

function createKv(initial = {}) {
  const data = new Map(Object.entries(initial).map(([k, v]) => [k, typeof v === 'string' ? v : JSON.stringify(v)]));
  return {
    data,
    async get(k) { return data.has(k) ? data.get(k) : null; },
    async put(k, v) { data.set(k, v); },
  };
}

function healthyStrategy(overrides = {}) {
  return {
    name: '20일선 눌림목 스윙',
    market: 'KR',
    maRule: 'PRICE_NEAR_MA20',
    rsiMin: 40,
    rsiMax: 62,
    volumeRatio: 1.8,
    buyBandPct: 1.5,
    stopLossPct: 4,
    sellTargetPct: 8.5,
    takeProfitPct: 16,
    timeframe: '일봉 스윙',
    entryConditions: ['20일선 지지와 거래량 1.8배 증가를 확인한다.'],
    exitConditions: ['손절 -4%', '1차 목표 +8.5%에서 절반 익절'],
    coreLogic: '상승 추세 20일선 눌림목에서 거래량 동반 반등을 매수한다.',
    ...overrides,
  };
}

/** 브라우저의 workers.dev 요청을 실제 Worker 코드 + 인메모리 KV 로 처리한다. */
async function routeWorkers(page, { env, extractStrategy, log, oosBacktest }) {
  await page.route('**/*', async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.hostname === '127.0.0.1') return route.continue();
    if (url.hostname.endsWith('.workers.dev')) {
      const headers = { 'access-control-allow-origin': '*', 'access-control-allow-methods': 'GET, POST, PATCH, DELETE, OPTIONS', 'access-control-allow-headers': 'Content-Type, Authorization', 'content-type': 'application/json' };
      if (request.method() === 'OPTIONS') return route.fulfill({ status: 204, headers });
      if (url.hostname.startsWith('toss-strategy-scanner')) {
        if (url.pathname === '/api/scan') return route.fulfill({ status: 200, headers, body: JSON.stringify({ results: [] }) });
        if (url.pathname === '/api/backtest') {
          // [v22.19] 저장 전 OOS 백테스트(mode:'oos') — 기본은 기준 통과(ADOPT) 응답, 테스트별 덮어쓰기 가능
          const body = request.postDataJSON ? (request.postDataJSON() || {}) : {};
          if (log) log.push({ path: url.pathname, method: request.method(), body: { mode: body.mode } });
          const payload = body.mode === 'oos'
            ? (oosBacktest || { ok: true, mode: 'oos', trades: 32, entryDays: 24, winRate: 54.5, pf: 1.42, pf2x: 1.18, expectancyR: 0.21, mdd: -9.8, foldsPositive: 3, verdict: 'ADOPT' })
            : { ok: true, status: 'ok' };
          return route.fulfill({ status: oosBacktest && oosBacktest.__status ? oosBacktest.__status : 200, headers, body: JSON.stringify(payload) });
        }
        return route.fulfill({ status: 200, headers, body: JSON.stringify({ ok: true, status: 'ok' }) });
      }
      if (url.pathname === '/api/extract-strategy' && extractStrategy) {
        const body = request.postDataJSON();
        if (log) log.push({ path: url.pathname, method: request.method(), body });
        return route.fulfill({ status: 200, headers, body: JSON.stringify(extractStrategy(body)) });
      }
      const reqHeaders = new Headers();
      if (request.headers()['content-type']) reqHeaders.set('content-type', request.headers()['content-type']);
      if (request.headers()['authorization']) reqHeaders.set('authorization', request.headers()['authorization']);
      const method = request.method();
      const init = { method, headers: reqHeaders };
      if (method !== 'GET' && method !== 'HEAD') init.body = request.postData() || undefined;
      const out = await worker.fetch(new Request(url.href, init), env);
      const text = await out.text();
      if (log) log.push({ path: url.pathname, method, status: out.status, body: text.slice(0, 600) });
      return route.fulfill({ status: out.status, headers, body: text });
    }
    if (request.resourceType() === 'script') return route.fulfill({ status: 200, contentType: 'application/javascript', body: '' });
    if (request.resourceType() === 'stylesheet') return route.fulfill({ status: 200, contentType: 'text/css', body: '' });
    return route.fulfill({ status: 204, body: '' });
  });
}

async function openApp(page, base) {
  await page.goto(base, { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => Boolean(window.YTStrategyDuplicates) && Boolean(window.__ytStrategyBridge) && Boolean(window.YTStrategyInputs));
  const securityClose = page.locator('#btnCloseSecModal');
  if (await securityClose.isVisible().catch(() => false)) await securityClose.click();
}

async function analyze(page) {
  await page.locator('#analyzeBtn').evaluate((button) => { button.click(); return button.disabled; });
  await page.waitForFunction(() => document.querySelector('#analyzeBtn')?.disabled === false && document.querySelector('#analyzeStatus')?.textContent.trim() !== '');
}

async function waitFor(fn, label, timeout = 8000) {
  const start = Date.now();
  while (Date.now() - start < timeout) {
    if (await fn()) return;
    await new Promise((r) => setTimeout(r, 60));
  }
  throw new Error('waitFor timeout: ' + label);
}

async function assertNoOverflow(page, label) {
  const fits = await page.evaluate(() => {
    const modal = document.querySelector('#intakeGateBackdrop .install-modal');
    return {
      document: document.documentElement.scrollWidth <= window.innerWidth + 2,
      modal: !modal || modal.scrollWidth <= modal.clientWidth + 2,
    };
  });
  assert.deepEqual(fits, { document: true, modal: true }, label);
}

function savedFromLocal(page) {
  return page.evaluate(() => JSON.parse(localStorage.getItem('scanner_saved_strategies') || '[]'));
}

// ─────────────────────────────────────────────────────────────────────────────
test('390px: 분석 직후 자동 등록이 입구 게이트를 거쳐 자동 업그레이드(3라운드)되고 검증 배지가 표시된다', { timeout: 60000 }, async () => {
  const server = await startServer();
  const browser = await launchBrowser();
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, serviceWorkers: 'block' });
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', (error) => errors.push(String(error)));
  const store = createKv({});
  const env = { LEARNING_KV: store };
  const log = [];
  const deadStrategy = healthyStrategy({
    name: 'RSI 과매도 평균회귀', rsiMin: 5, rsiMax: 10, volumeRatio: 0.5, buyBandPct: 0.5,
    stopLossPct: 1, sellTargetPct: 1, takeProfitPct: 2,
    entryConditions: ['RSI 30 이하 과매도 구간에서 양봉 반전을 확인한다.'], exitConditions: ['손절 -1%', '1차 +1% 익절'], coreLogic: 'RSI 과매도 평균회귀 전략',
  });
  await routeWorkers(page, {
    env,
    log,
    extractStrategy: (body) => ({ version: 'test', strategy: { ...deadStrategy }, video: { videoId: VIDEO_A, title: '테스트 영상', url: 'https://youtu.be/' + VIDEO_A, inputUrl: body.url }, analysis_status: { notes: [] } }),
  });
  try {
    await openApp(page, `http://127.0.0.1:${server.address().port}/`);
    await page.locator('#ytUrl').fill('https://youtu.be/' + VIDEO_A);
    await analyze(page);
    // 자동 저장 → preflight → 자동 복원 → POST 저장까지 완료되길 기다린다.
    await waitFor(() => store.data.has('saved_strategies'), 'worker KV에 저장');
    await waitFor(async () => (await savedFromLocal(page))[0]?.qualityReport?.validationStatus === 'STATIC_REPAIRED_NEEDS_OOS', '로컬 항목 검증 메타');
    await waitFor(async () => (await page.locator('#stopLossPct').inputValue()) === '5', '폼에 복원된 손절 반영');

    assert.equal(await page.locator('#intakeGateBackdrop').evaluate((el) => el.classList.contains('hidden')), true, '차단이 아니므로 알림 모달이 뜨지 않는다');
    const saved = await savedFromLocal(page);
    assert.equal(saved.length, 1);
    assert.equal(saved[0].strategy.stopLossPct, 5);
    assert.equal(saved[0].strategy.sellTargetPct, 8.5);
    assert.equal(saved[0].strategy.takeProfitPct, 16);
    assert.equal(saved[0].strategy.rsiMin, 40);
    assert.equal(saved[0].strategy.rsiMax, 65);
    assert.equal(saved[0].qualityReport.originalParams.stopLossPct, 1);
    assert.equal(saved[0].qualityReport.validationStatus, 'STATIC_REPAIRED_NEEDS_OOS');
    assert.equal(saved[0].qualityReport.grade, 'B');
    assert.equal(saved[0].intakeGate.repaired, true);
    assert.equal(saved[0].intakeGate.action, 'REPAIR_AND_REGISTER');

    const stored = JSON.parse(store.data.get('saved_strategies'));
    assert.equal(stored.length, 1);
    assert.equal(stored[0].strategy.stopLossPct, 5);
    assert.equal(stored[0].qualityReport.validationStatus, 'STATIC_REPAIRED_NEEDS_OOS');
    assert.ok(stored[0].qualityReport.repairs.length >= 6);
    assert.equal(log.some((x) => x.path === '/api/strategies/preflight' && x.method === 'POST'), true, 'preflight 를 먼저 호출');
    assert.equal(log.some((x) => x.path === '/api/strategies' && x.method === 'POST' && x.status === 200), true, '게이트 통과 후 저장');
    const preflightIdx = log.findIndex((x) => x.path === '/api/strategies/preflight');
    const saveIdx = log.findIndex((x) => x.path === '/api/strategies' && x.method === 'POST');
    assert.ok(preflightIdx >= 0 && saveIdx > preflightIdx, 'preflight → 저장 순서');

    // 목록 카드 배지: 규칙 복원됨 · OOS 검증 필요
    const cardText = await page.locator('#libList .lib-item').first().textContent();
    assert.match(cardText, /규칙 복원됨/);
    assert.match(cardText, /OOS 검증 필요/);
    await assertNoOverflow(page, 'auto-upgrade mobile');
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
    server.close();
  }
});

// ─────────────────────────────────────────────────────────────────────────────
test('390px: 중복 모달 — 사유 표시 → 재검증(여전히 막힘) → 기존 중복 건 삭제 → 자동 재점검 후 등록', { timeout: 60000 }, async () => {
  const server = await startServer();
  const browser = await launchBrowser();
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, serviceWorkers: 'block' });
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', (error) => errors.push(String(error)));
  const existing = {
    id: 'existing_dup', name: '기존 눌림목 전략', category: '기타', memo: '',
    strategy: healthyStrategy({ name: '기존 눌림목 전략', sourceUrl: 'https://youtu.be/' + VIDEO_A }),
    createdAt: '2026-12-26T00:00:00.000Z', updatedAt: '2026-12-26T00:00:00.000Z',
  };
  const store = createKv({ saved_strategies: [existing] });
  const env = { LEARNING_KV: store };
  const log = [];
  // 다른 영상(B)·다른 제목/로직이지만 숫자 파라미터는 기존과 동일 → 클라이언트 유사 경고 → 자동 저장 보류 → 저장 패널 → 서버 지문 중복
  const similarB = healthyStrategy({
    name: '완전히 다른 이름의 전략', coreLogic: '다른 설명 다른 설명 다른 설명 다른 설명',
    entryConditions: ['다른 진입 조건 설명입니다.'], exitConditions: ['다른 청산 조건 설명입니다.'],
  });
  await routeWorkers(page, {
    env,
    log,
    extractStrategy: (body) => ({ version: 'test', strategy: { ...similarB }, video: { videoId: VIDEO_B, title: '다른 영상', url: 'https://youtu.be/' + VIDEO_B, inputUrl: body.url }, analysis_status: { notes: [] } }),
  });
  try {
    await openApp(page, `http://127.0.0.1:${server.address().port}/`);
    await waitFor(() => log.some((x) => x.path === '/api/strategies' && x.method === 'GET'), '초기 보관함 동기화');
    await page.locator('#ytUrl').fill('https://youtu.be/' + VIDEO_B);
    await analyze(page);
    // 클라이언트 유사 경고로 자동 저장이 보류되어 보관함에는 기존 1건만 남는다.
    assert.equal(JSON.parse(store.data.get('saved_strategies')).length, 1);

    await page.locator('#openSaveBtn').click();
    await page.locator('#saveNameInput').fill('새 눌림목');
    assert.equal(await page.locator('#saveDuplicatePanel').isVisible(), true, '클라이언트 유사 패널이 먼저 보인다');
    // 시장을 미국으로 바꿔 클라이언트 유사 패널을 해제한다(서버는 시장 무관 파라미터 지문으로 중복 판정).
    await page.locator('#marketSelect').selectOption('US');
    assert.equal(await page.locator('#saveDuplicatePanel').isVisible(), false);

    await page.locator('#confirmSaveBtn').click();
    await page.waitForFunction(() => !document.querySelector('#intakeGateBackdrop')?.classList.contains('hidden'));
    assert.match(await page.locator('#intakeGateTitle').textContent(), /중복/);
    const dupText = await page.locator('#intakeGateDuplicates').textContent();
    assert.match(dupText, /기존 눌림목 전략/);
    assert.match(dupText, /파라미터 지문 동일/);
    assert.equal(await page.locator('#intakeDeleteDupBtn').isVisible(), true);
    assert.equal(await page.locator('#intakeRepairBtn').isVisible(), true);
    assert.equal(await page.locator('#intakeDeleteBtn').isVisible(), true);
    // 아직 저장되지 않았다
    assert.equal(JSON.parse(store.data.get('saved_strategies')).length, 1);
    assert.equal(log.some((x) => x.path === '/api/strategies' && x.method === 'POST'), false);
    const badges = await page.locator('#intakeGateBadges').textContent();
    assert.match(badges, /등급/);
    assert.match(badges, /OOS 검증 필요/);
    await assertNoOverflow(page, 'duplicate modal mobile');

    // [자동 복원 후 재검증·등록] → 고칠 규칙이 없고 중복이 남아 있어 모달이 유지되고 안내가 뜬다.
    await page.locator('#intakeRepairBtn').click();
    await page.waitForFunction(() => (document.querySelector('#intakeGateNote')?.textContent || '').includes('재검증: 기존 중복 1건이 남아'));
    assert.equal(await page.locator('#intakeGateBackdrop').evaluate((el) => el.classList.contains('hidden')), false);
    assert.equal(await page.locator('#intakeGateNote').isVisible(), true);

    // [기존 중복 건 삭제] → DELETE → 재점검 통과 → 자동 등록
    await page.locator('#intakeDeleteDupBtn').click();
    await page.waitForFunction(() => document.querySelector('#intakeGateBackdrop')?.classList.contains('hidden'));
    await waitFor(() => log.some((x) => x.path === '/api/strategies/existing_dup' && x.method === 'DELETE' && x.status === 200), '중복 삭제 DELETE');
    await waitFor(() => log.some((x) => x.path === '/api/strategies' && x.method === 'POST' && x.status === 200), '재점검 후 저장 POST');
    await page.waitForFunction(() => (document.querySelector('#saveStatus')?.textContent || '').includes('저장됨'));
    const status = await page.locator('#saveStatus').textContent();
    assert.match(status, /검증 완료/);
    assert.match(status, /OOS 검증 필요/);

    const stored = JSON.parse(store.data.get('saved_strategies'));
    assert.equal(stored.length, 1);
    assert.notEqual(stored[0].id, 'existing_dup');
    assert.equal(stored[0].name, '새 눌림목');
    assert.equal(stored[0].intakeGate.action, 'REGISTER');
    assert.equal(stored[0].qualityReport.validationStatus, 'STATIC_VALID_NEEDS_OOS');
    const local = await savedFromLocal(page);
    assert.equal(local.length, 1);
    assert.equal(local[0].name, '새 눌림목');

    const cardText = await page.locator('#libList .lib-item').first().textContent();
    assert.match(cardText, /검증 완료/);
    assert.match(cardText, /OOS 검증 필요/);
    await assertNoOverflow(page, 'after duplicate modal');
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
    server.close();
  }
});

// ─────────────────────────────────────────────────────────────────────────────
test('390px: 죽은 신호 모달 — 원인 1줄 안내 → 이 전략 삭제/취소 → 복원 제안(before→after) → 재검증 → 강제 등록', { timeout: 60000 }, async () => {
  const server = await startServer();
  const browser = await launchBrowser();
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, serviceWorkers: 'block' });
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', (error) => errors.push(String(error)));
  const store = createKv({});
  const env = { LEARNING_KV: store };
  const log = [];
  await routeWorkers(page, { env, log });
  try {
    await openApp(page, `http://127.0.0.1:${server.address().port}/`);

    // 1) 기본 폼(진입·청산 규칙 없음) → 복원 불가 죽은 신호(EMPTY_RULE) 차단 모달
    await page.locator('#openSaveBtn').click();
    await page.locator('#saveNameInput').fill('규칙 없는 전략');
    await page.locator('#confirmSaveBtn').click();
    await page.waitForFunction(() => !document.querySelector('#intakeGateBackdrop')?.classList.contains('hidden'));
    assert.match(await page.locator('#intakeGateTitle').textContent(), /죽은 신호/);
    const issueText = await page.locator('#intakeGateIssues').textContent();
    assert.match(issueText, /EMPTY_RULE/);
    assert.match(issueText, /진입 조건이 비어/);
    assert.equal(await page.locator('#intakeDeleteDupBtn').isVisible(), false, '중복이 없으면 중복 삭제 버튼은 숨김');
    assert.equal(await page.locator('#intakeGateUpgradeSection').isVisible(), false, '고칠 규칙이 없으면 복원 제안 섹션 숨김');
    await assertNoOverflow(page, 'dead signal modal mobile');
    assert.equal(log.some((x) => x.path === '/api/strategies' && x.method === 'POST'), false, '차단 시 저장 요청 없음');
    assert.equal(store.data.has('saved_strategies'), false, '차단 시 KV 쓰기 0건');

    // [이 전략 삭제/취소] → 모달·저장 패널 닫힘, 저장 안 함
    await page.locator('#intakeDeleteBtn').click();
    assert.equal(await page.locator('#intakeGateBackdrop').evaluate((el) => el.classList.contains('hidden')), true);
    assert.equal(await page.locator('#savePanel').evaluate((el) => el.classList.contains('hidden')), true);
    assert.match(await page.locator('#saveStatus').textContent(), /취소/);
    assert.equal(store.data.has('saved_strategies'), false);
    assert.equal((await savedFromLocal(page)).length, 0);

    // 2) 하한 붕괴 파라미터로 바꿔 다시 시도 → 죽은 신호 + 자동 복원 제안(before → after) 표시
    await page.locator('#openSaveBtn').click();
    await page.locator('#rsiMin').fill('5');
    await page.locator('#rsiMax').fill('10');
    await page.locator('#volumeRatio').fill('0.5');
    await page.locator('#buyBandPct').fill('0.5');
    await page.locator('#stopLossPct').fill('1');
    await page.locator('#sellTargetPct').fill('1');
    await page.locator('#takeProfitPct').fill('2');
    await page.locator('#saveNameInput').fill('무너진 파라미터 전략');
    await page.locator('#confirmSaveBtn').click();
    await page.waitForFunction(() => !document.querySelector('#intakeGateBackdrop')?.classList.contains('hidden'));
    const issues2 = await page.locator('#intakeGateIssues').textContent();
    assert.match(issues2, /RSI_BAND_IMPOSSIBLE/);
    assert.match(issues2, /STOP_LOSS_EQ_1/);
    assert.match(issues2, /COLLAPSED_LOWER_BOUND/);
    assert.equal(await page.locator('#intakeGateUpgradeSection').isVisible(), true);
    const upgradeText = await page.locator('#intakeGateUpgrade').textContent();
    assert.match(upgradeText, /손절 -1% → -5%/);
    assert.match(upgradeText, /라운드 1/);
    assert.match(upgradeText, /1차 목표 \+1% → \+8\.5%/);
    assert.match(upgradeText, /최종 익절 \+2% → \+16%/);
    assert.match(upgradeText, /손익분기 승률/);
    assert.match(upgradeText, /실측 OOS 검증 필요/);
    await assertNoOverflow(page, 'dead signal upgrade modal mobile');

    // [자동 복원 후 재검증·등록] → 복원된 규칙으로 재검증, 그래도 막히는 복원 불가 사유가 남으면 안내
    await page.locator('#intakeRepairBtn').click();
    await page.waitForFunction(() => (document.querySelector('#intakeGateNote')?.textContent || '').includes('재검증: 자동 복원으로 해결되지 않는'));
    assert.equal(await page.locator('#intakeGateBackdrop').evaluate((el) => el.classList.contains('hidden')), false);
    assert.equal(log.some((x) => x.path === '/api/strategies' && x.method === 'POST'), false);

    // [그래도 등록 (강제)] → forceRegister:true 로 저장, 강제 등록 배지 표시
    await page.locator('#intakeForceBtn').click();
    await page.waitForFunction(() => document.querySelector('#intakeGateBackdrop')?.classList.contains('hidden'));
    await waitFor(() => log.some((x) => x.path === '/api/strategies' && x.method === 'POST' && x.status === 200), '강제 등록 POST');
    await page.waitForFunction(() => (document.querySelector('#saveStatus')?.textContent || '').includes('저장됨'));
    const status = await page.locator('#saveStatus').textContent();
    assert.match(status, /강제 등록/);
    const stored = JSON.parse(store.data.get('saved_strategies'));
    assert.equal(stored.length, 1);
    assert.equal(stored[0].intakeGate.forced, true);
    assert.equal(stored[0].qualityReport.validationStatus, 'BLOCKED_UNREPAIRABLE');
    assert.equal(stored[0].strategy.stopLossPct, 5, '복원 제안값으로 저장');
    assert.equal(stored[0].qualityReport.originalParams.stopLossPct, 1, '원본 보존');
    const cardText = await page.locator('#libList .lib-item').first().textContent();
    assert.match(cardText, /강제 등록/);
    assert.match(cardText, /복원 불가/);
    await assertNoOverflow(page, 'after force register');
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
    server.close();
  }
});

// ─────────────────────────────────────────────────────────────────────────────
test('390px: 복원 가능한 죽은 신호 — 알림 모달 → [자동 복원 후 재검증·등록] → 서버가 복원·원본 보존해 등록', { timeout: 60000 }, async () => {
  const server = await startServer();
  const browser = await launchBrowser();
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, serviceWorkers: 'block' });
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', (error) => errors.push(String(error)));
  const store = createKv({});
  const env = { LEARNING_KV: store };
  const log = [];
  await routeWorkers(page, { env, log });
  try {
    await openApp(page, `http://127.0.0.1:${server.address().port}/`);
    const cand = healthyStrategy({
      name: '업그레이드 대상 전략', market: 'KR', rsiMin: 5, rsiMax: 10, volumeRatio: 0.5, buyBandPct: 0.5,
      stopLossPct: 1, sellTargetPct: 1, takeProfitPct: 2,
      entryConditions: ['RSI 과매도 구간에서 반전 양봉을 확인하고 매수한다.'], exitConditions: ['손절 -1%', '1차 +1% 익절'], coreLogic: 'RSI 과매도 반전 매매',
    });
    const res = await page.evaluate((strategy) => window.__ytStrategyBridge.saveUpgradedToLibrary(strategy, '자동 복원 테스트'), cand);
    assert.equal(res.ok, false);
    assert.equal(res.blocked, true);
    await page.waitForFunction(() => !document.querySelector('#intakeGateBackdrop')?.classList.contains('hidden'));
    assert.match(await page.locator('#intakeGateSummary').textContent(), /자동 업그레이드\(규칙 복원\) 제안/);
    const issues = await page.locator('#intakeGateIssues').textContent();
    assert.match(issues, /RSI_BAND_IMPOSSIBLE/);
    assert.match(issues, /STOP_LOSS_EQ_1/);
    assert.match(await page.locator('#intakeGateUpgrade').textContent(), /손절 -1% → -5%/);
    assert.equal(log.some((x) => x.path === '/api/strategies' && x.method === 'POST'), false, '모달 확인 전에는 저장하지 않는다');

    await page.locator('#intakeRepairBtn').click();
    await page.waitForFunction(() => document.querySelector('#intakeGateBackdrop')?.classList.contains('hidden'));
    await waitFor(() => log.some((x) => x.path === '/api/strategies' && x.method === 'POST' && x.status === 200), '복원 후 등록 POST');
    await page.waitForFunction(() => (document.querySelector('#saveStatus')?.textContent || '').includes('저장됨'));
    const status = await page.locator('#saveStatus').textContent();
    assert.match(status, /규칙 복원됨/);
    assert.match(status, /OOS 검증 필요/);
    const stored = JSON.parse(store.data.get('saved_strategies'));
    assert.equal(stored.length, 1);
    assert.equal(stored[0].strategy.stopLossPct, 5);
    assert.equal(stored[0].strategy.rsiMin, 40);
    assert.equal(stored[0].strategy.rsiMax, 65);
    assert.equal(stored[0].qualityReport.validationStatus, 'STATIC_REPAIRED_NEEDS_OOS');
    assert.equal(stored[0].qualityReport.originalParams.stopLossPct, 1, '원본 파라미터 보존');
    assert.equal(stored[0].intakeGate.repaired, true);
    assert.ok(stored[0].qualityReport.repairs.some((r) => r.field === 'stopLossPct' && r.from === 1 && r.to === 5));
    const cardText = await page.locator('#libList .lib-item').first().textContent();
    assert.match(cardText, /규칙 복원됨/);
    await assertNoOverflow(page, 'repair-and-register mobile');
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
    server.close();
  }
});

// ─────────────────────────────────────────────────────────────────────────────
// [v22.19] 저장 전 OOS 게이트 UI — 실패 시 [HOLD·관찰] 격리 + 안내 문구
// ─────────────────────────────────────────────────────────────────────────────
test('390px: [v22.19] OOS 백테스트 실패(2배 비용 PF≤1.0) → [HOLD·관찰] 격리 저장 · 안내 문구 · 관찰 전용 플래그', { timeout: 60000 }, async () => {
  const server = await startServer();
  const browser = await launchBrowser();
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, serviceWorkers: 'block' });
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', (error) => errors.push(String(error)));
  const store = createKv({});
  const env = { LEARNING_KV: store };
  const log = [];
  const oosFail = { ok: true, mode: 'oos', trades: 30, entryDays: 20, winRate: 52, pf: 1.30, pf2x: 0.92, expectancyR: 0.1, mdd: -12, foldsPositive: 2, verdict: 'FAIL' };
  await routeWorkers(page, {
    env,
    log,
    oosBacktest: oosFail,
    extractStrategy: (body) => ({ version: 'test', strategy: { ...healthyStrategy({ name: 'OOS 실패 전략' }) }, video: { videoId: VIDEO_A, title: '테스트 영상', url: 'https://youtu.be/' + VIDEO_A, inputUrl: body.url }, analysis_status: { notes: [] } }),
  });
  try {
    await openApp(page, `http://127.0.0.1:${server.address().port}/`);
    await page.locator('#ytUrl').fill('https://youtu.be/' + VIDEO_A);
    await analyze(page);
    await waitFor(() => log.some((x) => x.path === '/api/backtest' && x.body && x.body.mode === 'oos'), '/api/backtest mode:oos 호출');
    await waitFor(() => store.data.has('saved_strategies'), 'OOS 실패 후 격리 저장');
    await waitFor(async () => (await savedFromLocal(page))[0]?.category === 'HOLD·관찰', '로컬 항목 HOLD·관찰 격리');

    const stored = JSON.parse(store.data.get('saved_strategies'));
    assert.equal(stored.length, 1);
    assert.equal(stored[0].name, '[HOLD·관찰] OOS 실패 전략');
    assert.equal(stored[0].category, 'HOLD·관찰');
    assert.equal(stored[0].observationOnly, true);
    assert.equal(stored[0].executionPolicy.observationOnly, true);
    assert.equal(stored[0].intakeGate.observationOnly, true);
    assert.equal(stored[0].intakeGate.intakeGateVerdict, 'FAIL');
    assert.ok(stored[0].oosGate.reasonCodes.includes('OOS_PF2X_NOT_ABOVE_1'));

    const local = await savedFromLocal(page);
    assert.equal(local[0].name, '[HOLD·관찰] OOS 실패 전략');
    assert.equal(local[0].category, 'HOLD·관찰');
    assert.equal(local[0].observationOnly, true);
    const notice = await page.locator('#analyzeStatus').textContent();
    assert.match(notice, /HOLD·관찰/);
    assert.match(notice, /OOS 검증 실패/);
    const cardText = await page.locator('#libList .lib-item').first().textContent();
    assert.match(cardText, /HOLD·관찰/);
    await assertNoOverflow(page, 'OOS fail quarantine mobile');
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
    server.close();
  }
});

test('390px: [v22.19] 자동 저장 카테고리·memo 수리 — TD 9(RSI 기본값 30/70)가 RSI/과매도로 가지 않고 객체 메모가 [object Object] 가 아니다', { timeout: 60000 }, async () => {
  const server = await startServer();
  const browser = await launchBrowser();
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, serviceWorkers: 'block' });
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', (error) => errors.push(String(error)));
  const store = createKv({});
  const env = { LEARNING_KV: store };
  const log = [];
  await routeWorkers(page, { env, log });
  try {
    await openApp(page, `http://127.0.0.1:${server.address().port}/`);
    await waitFor(() => log.some((x) => x.path === '/api/strategies' && x.method === 'GET'), '초기 보관함 동기화');

    const cats = await page.evaluate(() => {
      const c = window.YTStrategyCategory;
      return {
        td9: c.determineAutoCategory({
          name: '톰 디마크 TD 9 주식 일봉 스윙 전략',
          summary: '오늘 종가가 4봉 전 종가보다 낮은 상태가 9번 이어지면 TD 9로 인식하고 완성된 캔들 종가에 매수하여 10일선 위 마감 시 청산하는 톰 디마크 매매전략.',
          maRule: 'PRICE_NEAR_MA20', rsiMin: 30, rsiMax: 70, timeframe: '일봉 스윙',
          coreLogic: '주가가 연속적으로 하락해 변곡점에 도달했을 때 매수하고 10일선 회복 또는 10봉 경과 시 청산하는 전략입니다.',
          entryConditions: ['오늘 종가가 4봉 전 종가보다 낮게 마감하는 카운트가 9번 연속으로 이어져 TD 9가 완성될 것'],
          exitConditions: ['종가가 10일 이동평균선 위로 마감하면 해당 종가에 청산할 것'],
        }, '차트 위에 9뜰때 다 매수했더니 43전 43승', [{ id: 'n1', title: '메모', text: '9번 연속 하락 카운트' }]),
        livermore: c.determineAutoCategory({
          name: '제시 리버모어 피라미딩 전략',
          summary: '박스권 돌파 시 자산의 10%를 먼저 매수하고 수익이 날 때마다 20%, 30%, 40%를 추가 매수(불타기)하는 추세추종 매매법입니다.',
          maRule: 'PRICE_NEAR_MA20', rsiMin: 30, rsiMax: 70, timeframe: '일봉 스윙',
          coreLogic: '보조지표 없이 가격과 거래량만 활용하여, 박스권을 큰 거래량과 함께 돌파하는 순간 초기 진입 후 상승 추세에 따라 비중을 늘려가는 불타기(피라미딩) 전략입니다.',
        }, '소액으로도 가능한 피라미딩 매매법', []),
      };
    });
    assert.equal(cats.td9, '눌림목/스윙');
    assert.equal(cats.livermore, '추세/이평선');

    const auto = await page.evaluate((vid) => window.__ytStrategyBridge.autoSaveJobStrategyToLibrary({
      videoId: vid,
      title: '차트 위에 9뜰때 다 매수했더니 43전 43승',
      notes: [{ id: 'n1', title: '영상 메모', text: '9연속 하락 카운트에서 매수', method: 'title' }],
      data: { video: { videoId: vid, title: '차트 위에 9뜰때 다 매수했더니 43전 43승', url: 'https://youtu.be/' + vid }, analysis_status: { notes: [] }, strategy: {} },
      strategy: {
        name: '톰 디마크 TD 9 주식 일봉 스윙 전략', market: 'KR', maRule: 'PRICE_NEAR_MA20', rsiMin: 30, rsiMax: 70,
        volumeRatio: 1, buyBandPct: 2, stopLossPct: 5, sellTargetPct: 8.5, takeProfitPct: 16, timeframe: '일봉 스윙',
        summary: '오늘 종가가 4봉 전 종가보다 낮은 상태가 9번 이어지면 TD 9로 인식하고 10일선 위 마감 시 청산하는 매매전략.',
        coreLogic: '주가가 연속적으로 하락해 변곡점에 도달했을 때 매수하고 10일선 회복 시 청산하는 전략입니다.',
        entryConditions: ['오늘 종가가 4봉 전 종가보다 낮게 마감하는 카운트가 9번 연속으로 이어져 TD 9가 완성될 것'],
        exitConditions: ['손절 -5%', '1차 목표 +8.5%에서 절반 익절'],
        sourceUrl: 'https://youtu.be/' + vid,
      },
    }), VIDEO_A);
    assert.equal(auto && auto.success, true);
    await waitFor(() => store.data.has('saved_strategies'), '자동 저장 완료');
    await waitFor(() => log.some((x) => x.path === '/api/strategies' && x.method === 'POST' && x.status === 200), '자동 저장 POST');
    const stored = JSON.parse(store.data.get('saved_strategies'));
    assert.equal(stored.length, 1);
    assert.equal(stored[0].category, '눌림목/스윙', 'TD 9 일봉 스윙은 RSI/과매도가 아니다');
    assert.equal(stored[0].memo.includes('[object Object]'), false, 'memo 가 객체 때문에 [object Object] 가 되지 않는다');
    assert.match(stored[0].memo, /9연속 하락 카운트에서 매수/);
    assert.equal(stored[0].name.indexOf('[HOLD·관찰]'), -1, 'OOS ADOPT 통과 시 격리 접두가 붙지 않는다');
    assert.equal(stored[0].observationOnly, undefined);
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
    server.close();
  }
});
