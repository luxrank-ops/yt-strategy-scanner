// v22.11 KIS 모의·실전 토글 — 앱 내 확인 모달(미니앱 WebView confirm 차단 대응) 390px Playwright 검증
// 브라우저의 Extractor Worker 요청은 실제 Worker 코드(worker.fetch) + 인메모리 KV로 처리한다(라이브 KV·Worker 무변경).
// 실주문·실계좌 호출 없음: GET /api/auto-trade/balance 만 모드별 고정 잔고로 응답한다.
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import worker from '../workers/yt-strategy-extractor/src/index.js';

const ROOT = process.cwd();
const SHOT_DIR = process.env.KIS_MODE_TOGGLE_SHOT_DIR || '/workspace/reports/kis-mode-toggle-2026-12-29';
const AUTH_SECRET = 'kis-mode-toggle-test-secret-0123456789abcdef';
const TEST_PIN = '2468';
const TOKEN_KEY = 'yt_scanner_auth_jwt_v14';

const STOCK = {
  code: '005930', symbol: '005930', name: '삼성전자', market: 'KR', exchange: 'KOSPI',
  price: 74200, buyLow: 72500, buyHigh: 73800, sellTarget: 78000, takeProfit: 82000, stopLoss: 70800,
  tossUrl: '', strategyName: '박스권 저점 분할 매수',
};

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

function kisStatus(mode) {
  return {
    hasKisCredentials: true, hasPaperCredentials: true, hasLiveCredentials: true,
    credentialSource: mode === 'live' ? 'dedicated_live' : 'dedicated_paper', credentialsWarning: null,
    mode, modeLabel: mode === 'live' ? 'KIS 실전 계좌' : 'KIS 모의투자 계좌',
    maskedAccount: mode === 'live' ? '****-0-01' : '****-2-01',
  };
}

function balanceResponse(mode) {
  const live = mode === 'live';
  const available = live ? 20 : 10000000;
  const cash = live ? 20 : 10000000;
  return {
    ok: true,
    kis: kisStatus(mode),
    balance: {
      market: 'KR', currency: 'KRW', mode, modeLabel: live ? 'KIS 실전 계좌' : 'KIS 모의투자 계좌',
      maskedAccount: live ? '****-0-01' : '****-2-01',
      available, cash, netAssets: live ? 20 : 10000000, availableKrw: available, cashKrw: cash, netAssetsKrw: live ? 20 : 10000000,
      fxRate: 1, fxSource: 'native', checkedAt: new Date().toISOString(),
    },
  };
}

function readMode(store) {
  const raw = store.data.get('kis_mode_override');
  if (!raw) return 'paper';
  try { return JSON.parse(raw); } catch { return 'paper'; }
}

async function routeWorkers(page, { env, store, calls }) {
  await page.route('**/*', async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.hostname === '127.0.0.1') return route.continue();
    if (url.hostname.endsWith('.workers.dev')) {
      const headers = { 'access-control-allow-origin': '*', 'access-control-allow-methods': 'GET, POST, PATCH, DELETE, OPTIONS', 'access-control-allow-headers': 'Content-Type, Authorization', 'content-type': 'application/json' };
      const method = request.method();
      if (method === 'OPTIONS') return route.fulfill({ status: 204, headers });
      if (url.hostname.startsWith('toss-strategy-scanner')) {
        return route.fulfill({ status: 200, headers, body: JSON.stringify({ ok: true, results: [] }) });
      }
      if (url.pathname === '/api/trade/mode' && method === 'POST') {
        calls.modePost.push({ authorization: request.headers()['authorization'] || '', body: request.postData() || '' });
      }
      if (url.pathname === '/api/auto-trade/balance' && method === 'GET') {
        calls.balance.push(url.search);
        // 실제 Worker 와 같이 PIN 잠금(JWT) 없는 요청은 401 로 응답한다(실계좌 KIS 호출은 하지 않는다).
        if (!request.headers()['authorization']) {
          return route.fulfill({ status: 401, headers, body: JSON.stringify({ error: 'auth_required', message: '🔐 개인 보안 잠금이 활성화되어 있습니다. PIN을 입력해 잠금을 해제해 주세요.' }) });
        }
        return route.fulfill({ status: 200, headers, body: JSON.stringify(balanceResponse(readMode(store))) });
      }
      const reqHeaders = new Headers();
      if (request.headers()['content-type']) reqHeaders.set('content-type', request.headers()['content-type']);
      if (request.headers()['authorization']) reqHeaders.set('authorization', request.headers()['authorization']);
      const init = { method, headers: reqHeaders };
      if (method !== 'GET' && method !== 'HEAD') init.body = request.postData() || undefined;
      const out = await worker.fetch(new Request(url.href, init), env);
      const text = await out.text();
      return route.fulfill({ status: out.status, headers, body: text });
    }
    if (request.resourceType() === 'script') return route.fulfill({ status: 200, contentType: 'application/javascript', body: '' });
    if (request.resourceType() === 'stylesheet') return route.fulfill({ status: 200, contentType: 'text/css', body: '' });
    return route.fulfill({ status: 204, body: '' });
  });
}

async function waitFor(fn, label, timeout = 12000) {
  const start = Date.now();
  while (Date.now() - start < timeout) {
    if (await fn()) return;
    await new Promise((r) => setTimeout(r, 60));
  }
  throw new Error('waitFor timeout: ' + label);
}

async function assertNoOverflow(page, label) {
  const info = await page.evaluate(() => ({ doc: document.documentElement.scrollWidth <= window.innerWidth + 2 }));
  assert.equal(info.doc, true, label + ' — horizontal overflow');
}

async function mintToken(store) {
  const setupEnv = { LEARNING_KV: store, APP_AUTH_SECRET: AUTH_SECRET };
  const res = await worker.fetch(new Request('https://yt-strategy-extractor.luxrank.workers.dev/api/auth/setup', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ pin: TEST_PIN }),
  }), setupEnv);
  const data = await res.json();
  assert.equal(res.status, 200, 'PIN setup');
  assert.ok(data.token, 'token minted');
  return data.token;
}

async function openC(payload) {
  await waitFor(async () => await this.evaluate(() => Boolean(window.__ytSynergyBridge) && typeof document.getElementById('btnThModeLive') !== 'undefined'), 'bridge ready');
  await this.evaluate((p) => window.__ytSynergyBridge.openTradeHub(p, 'C'), payload);
  await waitFor(async () => await this.evaluate(() => {
    const bd = document.getElementById('tradeHubBackdrop');
    const pane = document.getElementById('thPaneC');
    return Boolean(bd && !bd.classList.contains('hidden') && pane && !pane.classList.contains('hidden'));
  }), 'trade hub C pane open');
}

function baseEnv(store) {
  return {
    LEARNING_KV: store,
    APP_AUTH_SECRET: AUTH_SECRET,
    KIS_MODE: 'paper',
    // v22.10 모드별 전용 자격증명(가짜 값 — 네트워크 KIS 호출 없음)
    KIS_PAPER_APP_KEY: 'fixture-paper-key', KIS_PAPER_APP_SECRET: 'fixture-paper-secret', KIS_PAPER_ACCOUNT_NO: '11112222-01',
    KIS_LIVE_APP_KEY: 'fixture-live-key', KIS_LIVE_APP_SECRET: 'fixture-live-secret', KIS_LIVE_ACCOUNT_NO: '12345678-01',
  };
}

test('390px: [모의투자]/[실전투자] 토글 → 앱 내 확인 모달(취소/전환) → 모드·토글·잔고 즉시 갱신 → 모의 복귀(모달 없음)', { timeout: 120000 }, async () => {
  fs.mkdirSync(SHOT_DIR, { recursive: true });
  const server = await startServer();
  const browser = await launchBrowser();
  const store = createKv({ saved_strategies: [] });
  const env = baseEnv(store);
  const token = await mintToken(store);
  const calls = { modePost: [], balance: [] };
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, serviceWorkers: 'block' });
  await context.addInitScript(({ key, value }) => {
    try { localStorage.setItem(key, value); } catch (e) {}
  }, { key: TOKEN_KEY, value: token });
  const page = await context.newPage();
  const pageErrors = []; const consoleErrors = []; const dialogs = [];
  page.on('pageerror', (e) => pageErrors.push(String(e)));
  page.on('console', (m) => { if (m.type() === 'error') consoleErrors.push(m.text()); });
  page.on('dialog', (d) => { dialogs.push(d.type()); d.dismiss().catch(() => {}); });
  try {
    await routeWorkers(page, { env, store, calls });
    await page.goto(`http://127.0.0.1:${server.address().port}/`, { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => Boolean(window.__ytSecurity) && Boolean(window.__ytSynergyBridge) && Boolean(window.YTStrategyDuplicates));
    await waitFor(async () => await page.evaluate(() => document.getElementById('securityModalBackdrop').classList.contains('hidden')), 'security modal stays closed with valid JWT');

    await openC.call(page, STOCK);

    // 1) 토글 버튼 2개가 보이고 클릭 가능(disabled 아님)
    const paperBtn = page.locator('#btnThModePaper');
    const liveBtn = page.locator('#btnThModeLive');
    assert.equal(await paperBtn.isVisible(), true, '[🧪 모의투자] 버튼 표시');
    assert.equal(await liveBtn.isVisible(), true, '[⚡ 실전투자] 버튼 표시');
    assert.equal(await paperBtn.isDisabled(), false);
    assert.equal(await liveBtn.isDisabled(), false);
    assert.match(await paperBtn.textContent(), /모의투자/);
    assert.match(await liveBtn.textContent(), /실전투자/);
    const cardBox = await page.locator('.kis-mode-toggle-card').boundingBox();
    assert.ok(cardBox && cardBox.width > 280 && cardBox.height >= 44, 'toggle card visible at 390px');
    await assertNoOverflow(page, 'C안 토글 카드 390px');
    await page.locator('.kis-mode-toggle-card').scrollIntoViewIfNeeded();
    await page.screenshot({ path: path.join(SHOT_DIR, '01-toggle-paper.png') });

    // 2) [실전투자] 탭 → window.confirm 대신 앱 내 확인 모달
    await liveBtn.click();
    await waitFor(async () => await page.evaluate(() => !document.getElementById('kisModeConfirmBackdrop').classList.contains('hidden')), 'in-app confirm modal opens');
    assert.match(await page.locator('#kisModeConfirmTitle').textContent(), /실전투자/);
    assert.equal(readMode(store), 'paper', '취소 전에는 서버 모드가 바뀌지 않는다');
    await page.screenshot({ path: path.join(SHOT_DIR, '02-confirm-modal.png') });

    // 3) 취소 → 모달 닫힘, 모드 그대로
    await page.locator('#btnKisModeConfirmCancel').click();
    await waitFor(async () => await page.evaluate(() => document.getElementById('kisModeConfirmBackdrop').classList.contains('hidden')), 'modal closed on cancel');
    assert.equal(readMode(store), 'paper');
    assert.equal(await page.locator('#thKisModeBadgeIcon').textContent(), '🧪');

    // 4) [실전투자] → [⚡ 실전투자로 전환] → Authorization Bearer + confirm LIVE_MODE_CONFIRMED 로 POST → live
    await liveBtn.click();
    await waitFor(async () => await page.evaluate(() => !document.getElementById('kisModeConfirmBackdrop').classList.contains('hidden')), 'confirm modal reopens');
    await page.locator('#btnKisModeConfirmOk').click();
    await waitFor(async () => await page.evaluate(() => document.getElementById('thKisModeBadgeIcon').textContent === '⚡'), 'toggle switches to live');
    assert.equal(readMode(store), 'live', 'KV kis_mode_override = live');
    assert.equal(await page.locator('#kisModePill').textContent(), 'KIS 실전 계좌');
    assert.match(await page.locator('#thKisModeDesc').textContent(), /실전 계좌 모드 가동 중/);
    assert.equal(await page.evaluate(() => document.getElementById('kisModeConfirmBackdrop').classList.contains('hidden')), true, 'modal closes on success');
    assert.equal(calls.modePost.length, 1, 'POST /api/trade/mode 1회');
    assert.equal(calls.modePost[0].authorization, 'Bearer ' + token, 'PIN 로그인 JWT 가 Authorization 헤더로 전달된다');
    const posted = JSON.parse(calls.modePost[0].body);
    assert.equal(posted.mode, 'live');
    assert.equal(posted.confirm, 'LIVE_MODE_CONFIRMED');
    // 전환 직후 잔고 영역이 실전 잔고로 즉시 갱신
    await waitFor(async () => await page.evaluate(() => (document.getElementById('thKisBalanceValue').textContent || '').trim() === '20원'), 'balance refreshed to live 20원');
    const lastBal = calls.balance[calls.balance.length - 1];
    assert.ok(lastBal.includes('code=005930'), 'balance refetch uses active stock');
    assert.match(await page.locator('#thKisBalanceMeta').textContent(), /실전 계좌 잔고/);
    await page.screenshot({ path: path.join(SHOT_DIR, '03-toggle-live.png') });

    // 5) [모의투자] 복귀는 확인 모달 없이 즉시 전환 + 잔고 즉시 재조회
    await page.locator('#btnThModePaper').click();
    await waitFor(async () => await page.evaluate(() => document.getElementById('thKisModeBadgeIcon').textContent === '🧪'), 'toggle switches back to paper');
    assert.equal(await page.evaluate(() => document.getElementById('kisModeConfirmBackdrop').classList.contains('hidden')), true, 'paper 전환에는 확인 모달을 띄우지 않는다');
    assert.equal(readMode(store), 'paper');
    await waitFor(async () => await page.evaluate(() => (document.getElementById('thKisBalanceValue').textContent || '').trim() === '10,000,000원'), 'balance refreshed back to paper');
    assert.match(await page.locator('#thKisBalanceMeta').textContent(), /모의투자 잔고/);

    assert.deepEqual(dialogs, [], 'window.confirm/prompt/alert 대화상자를 사용하지 않는다');
    assert.deepEqual(pageErrors, [], 'page errors');
    assert.deepEqual(consoleErrors, [], 'console errors');
  } finally {
    await context.close(); await browser.close(); server.close();
  }
});

test('390px: PIN 미잠금 상태에서 [실전투자] → 401 감지 → "먼저 PIN 잠금 해제 필요" 안내 + 잠금 해제 창 연결 → 해제 후 전환 성공', { timeout: 120000 }, async () => {
  fs.mkdirSync(SHOT_DIR, { recursive: true });
  const server = await startServer();
  const browser = await launchBrowser();
  const store = createKv({ saved_strategies: [] });
  const env = baseEnv(store);
  await mintToken(store);
  const calls = { modePost: [], balance: [] };
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, serviceWorkers: 'block' });
  const page = await context.newPage();
  const pageErrors = []; const consoleErrors = []; const dialogs = [];
  page.on('pageerror', (e) => pageErrors.push(String(e)));
  page.on('console', (m) => { if (m.type() === 'error') consoleErrors.push(m.text()); });
  page.on('dialog', (d) => { dialogs.push(d.type()); d.dismiss().catch(() => {}); });
  try {
    await routeWorkers(page, { env, store, calls });
    await page.goto(`http://127.0.0.1:${server.address().port}/`, { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => Boolean(window.__ytSecurity) && Boolean(window.__ytSynergyBridge) && Boolean(window.YTStrategyDuplicates));
    // 토큰 없음 → 보안 잠금 모달이 자동으로 뜬다(잠금 해제 창). 로그인 전 다른 401 도착을 기다린 뒤 닫는다.
    await waitFor(async () => await page.evaluate(() => !document.getElementById('securityModalBackdrop').classList.contains('hidden')), 'PIN unlock modal auto-opens');
    await new Promise((r) => setTimeout(r, 700));
    if (await page.locator('#btnCloseSecModal').isVisible()) await page.locator('#btnCloseSecModal').click();

    await openC.call(page, STOCK);
    // 잠금 상태에서는 잔고 조회도 401 → 보안 잠금 모달이 자동으로 뜨고 잔고는 ‘🔒 PIN 잠금 해제 필요’로 표시된다. [v22.12]
    await waitFor(async () => await page.evaluate(() => !document.getElementById('securityModalBackdrop').classList.contains('hidden')), '401 balance opens PIN unlock modal');
    await waitFor(async () => await page.evaluate(() => document.getElementById('thKisBalanceValue').textContent === '🔒 PIN 잠금 해제 필요'), 'locked balance state');
    await page.locator('#btnCloseSecModal').click();
    await waitFor(async () => await page.evaluate(() => document.getElementById('securityModalBackdrop').classList.contains('hidden')), 'unlock modal closed before toggle test');

    // [실전투자] → 앱 내 모달 → 전환 시도 → 401 → 안내 + 잠금 해제 모달 연결
    await page.locator('#btnThModeLive').click();
    await waitFor(async () => await page.evaluate(() => !document.getElementById('kisModeConfirmBackdrop').classList.contains('hidden')), 'confirm modal opens');
    await page.locator('#btnKisModeConfirmOk').click();
    await waitFor(async () => await page.evaluate(() => !document.getElementById('securityModalBackdrop').classList.contains('hidden')), 'PIN unlock modal opens on 401');
    assert.equal(await page.evaluate(() => document.getElementById('kisModeConfirmBackdrop').classList.contains('hidden')), true, 'confirm modal closed when handing over to PIN unlock');
    assert.equal(await page.evaluate(() => !document.getElementById('secUnlockPane').classList.contains('hidden')), true, 'PIN unlock pane visible');
    assert.match(await page.locator('#thStatus').textContent(), /먼저 PIN 잠금 해제가 필요합니다/);
    assert.equal(readMode(store), 'paper', '401 이면 모드가 바뀌지 않는다');
    await page.screenshot({ path: path.join(SHOT_DIR, '04-pin-required.png') });

    // PIN 입력 → 잠금 해제 → 다시 [실전투자] → 성공
    await page.locator('#secUnlockPin').fill(TEST_PIN);
    await page.locator('#btnSecUnlockConfirm').click();
    await waitFor(async () => await page.evaluate((k) => Boolean(localStorage.getItem(k)), TOKEN_KEY), 'JWT stored after PIN unlock');
    await waitFor(async () => await page.evaluate(() => document.getElementById('securityModalBackdrop').classList.contains('hidden')), 'security modal closes after unlock');
    await waitFor(async () => await page.evaluate(() => document.getElementById('thKisBalanceValue').textContent !== '🔒 PIN 잠금 해제 필요'), 'balance reloads after unlock');

    await page.locator('#btnThModeLive').click();
    await waitFor(async () => await page.evaluate(() => !document.getElementById('kisModeConfirmBackdrop').classList.contains('hidden')), 'confirm modal reopens');
    await page.locator('#btnKisModeConfirmOk').click();
    await waitFor(async () => await page.evaluate(() => document.getElementById('thKisModeBadgeIcon').textContent === '⚡'), 'live mode after PIN unlock');
    assert.equal(readMode(store), 'live');
    assert.equal(calls.modePost.length, 2, '401 시도 1회 + 성공 1회');
    assert.equal(calls.modePost[0].authorization, '', '잠금 상태 요청에는 토큰이 없다');
    assert.match(calls.modePost[1].authorization, /^Bearer /, '잠금 해제 후 요청에는 JWT 가 붙는다');

    assert.deepEqual(dialogs, [], 'window.confirm/prompt/alert 대화상자를 사용하지 않는다');
    assert.deepEqual(pageErrors, [], 'page errors');
    // 잠금 상태 401 응답은 브라우저가 콘솔에 남기는 네트워크 오류만 허용한다(앱 예외 없음).
    assert.deepEqual(consoleErrors.filter((t) => !/Failed to load resource: the server responded with a status of 401/.test(t)), [], 'console errors');
  } finally {
    await context.close(); await browser.close(); server.close();
  }
});
