// v22.6 보관함 동기화 정본화 — 서버 목록을 단일 정본으로 반영(유령 캐시 제거 + 로컬 미업로드분 보존)
// 390px 실제 앱 + 인메모리 KV/Worker 경로로 검증한다(라이브 KV·Worker 무변경).
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import worker from '../workers/yt-strategy-extractor/src/index.js';

const ROOT = process.cwd();

function makeStrategyItem(id, name, overrides = {}) {
  return {
    id,
    name,
    title: name,
    category: overrides.category || '눌림목/스윙',
    memo: '테스트 매매법 ' + id,
    note: '테스트 매매법 ' + id,
    strategy: {
      name,
      summary: '테스트용 매매법 요약',
      market: 'KR',
      maRule: 'PRICE_NEAR_MA20',
      rsiMin: 35,
      rsiMax: 58,
      volumeRatio: 1.6,
      buyBandPct: 1.4,
      stopLossPct: 5.2,
      sellTargetPct: 8.8,
      takeProfitPct: 17.5,
    },
    updatedAt: overrides.updatedAt || new Date(Date.UTC(2026, 11, 27, 10, 0, 0) - 1000).toISOString(),
    ...overrides,
  };
}

const SERVER_STRATEGIES = Array.from({ length: 26 }, (_, i) => makeStrategyItem(
  `srv_${String(i + 1).padStart(2, '0')}`,
  `서버 전략 ${String(i + 1).padStart(2, '0')}`,
  {
    category: ['⚡ 단타 매매법', '눌림목/스윙', 'RSI/과매도', '추세/이평선', '기타'][i % 5],
    updatedAt: new Date(Date.UTC(2026, 11, 27, 10, 0, 0) - i * 60000).toISOString(),
  }
));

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

async function waitFor(fn, label, timeout = 12000) {
  const start = Date.now();
  while (Date.now() - start < timeout) {
    if (await fn()) return;
    await new Promise((r) => setTimeout(r, 60));
  }
  throw new Error('waitFor timeout: ' + label);
}

async function installRoutes(page, env, state) {
  await page.route('**/*', async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.hostname === '127.0.0.1') return route.continue();
    if (url.hostname.endsWith('.workers.dev')) {
      const headers = { 'access-control-allow-origin': '*', 'access-control-allow-methods': 'GET, POST, PATCH, DELETE, OPTIONS', 'access-control-allow-headers': 'Content-Type, Authorization', 'content-type': 'application/json' };
      const method = request.method();
      if (method === 'OPTIONS') return route.fulfill({ status: 204, headers });
      if (url.hostname.startsWith('toss-strategy-scanner')) {
        return route.fulfill({ status: 200, headers, body: JSON.stringify({ results: [] }) });
      }
      if (url.pathname === '/api/strategies' && method === 'GET') {
        state.strategyGets += 1;
        return route.fulfill({ status: 200, headers, body: JSON.stringify({ ok: true, persisted: true, unlimited: true, strategies: state.strategies, health: { total: state.strategies.length, executable: state.strategies.length, needs_params: 0 }, duplicates: { groups: 0, duplicateCount: 0 } }) });
      }
      if (url.pathname === '/api/strategies/preflight' && method === 'POST') {
        return route.fulfill({ status: 200, headers, body: JSON.stringify({ ok: true, blocked: false, isDeadSignal: false, repaired: false, recommendedAction: 'REGISTER', duplicates: [], issues: [], remainingIssues: [], qualityReport: { grade: 'B', validationStatus: 'STATIC_VALID_NEEDS_OOS' } }) });
      }
      if (url.pathname === '/api/strategies' && method === 'POST') {
        const body = request.postDataJSON() || {};
        state.postCount += 1;
        if (state.postResponse.status >= 400) {
          return route.fulfill({ status: state.postResponse.status, headers, body: JSON.stringify(state.postResponse.body) });
        }
        const item = Object.assign({}, body, { _localPending: undefined });
        delete item._localPending;
        delete item.forceRegister;
        return route.fulfill({ status: 200, headers, body: JSON.stringify({ ok: true, id: body.id, item: { id: body.id, strategy: body.strategy, qualityReport: { grade: 'B', validationStatus: 'STATIC_VALID_NEEDS_OOS' } } }) });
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

async function readLocal(page) {
  return page.evaluate(() => JSON.parse(localStorage.getItem('scanner_saved_strategies') || '[]'));
}

async function openApp(page, base) {
  await page.goto(base, { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => Boolean(window.__ytStrategyBridge) && Boolean(window.__ytAlertNavBridge));
  const securityClose = page.locator('#btnCloseSecModal');
  if (await securityClose.isVisible().catch(() => false)) await securityClose.click();
}

test('390px: 로컬 유령 172개(서버 26개+삭제 146개) → 서버 정본 26개로 교체 + localStorage·IndexedDB 백업 갱신', { timeout: 60000 }, async () => {
  const server = await startServer();
  const browser = await launchBrowser();
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, serviceWorkers: 'block' });
  const local172 = [];
  for (let i = 0; i < 26; i++) {
    local172.push(Object.assign({}, SERVER_STRATEGIES[i], { name: '로컬 구본 ' + SERVER_STRATEGIES[i].id, title: '로컬 구본 ' + SERVER_STRATEGIES[i].id, updatedAt: '2026-01-01T00:00:00.000Z' }));
  }
  for (let i = 0; i < 146; i++) {
    local172.push(makeStrategyItem('stale_' + i, '삭제된 유령 전략 ' + i, { category: '옛 카테고리', updatedAt: '2026-01-02T00:00:00.000Z' }));
  }
  await context.addInitScript(([items]) => {
    try {
      localStorage.setItem('scanner_saved_strategies', JSON.stringify(items));
      localStorage.setItem('scanner_categories', JSON.stringify(['옛 카테고리']));
    } catch (e) {}
  }, [local172]);
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(String(e)));
  const store = createKv({ saved_strategies: SERVER_STRATEGIES });
  const env = { LEARNING_KV: store };
  const state = { strategies: SERVER_STRATEGIES, strategyGets: 0, postCount: 0, postResponse: { status: 200, body: {} } };
  try {
    await installRoutes(page, env, state);
    await openApp(page, `http://127.0.0.1:${server.address().port}/`);
    // 초기 localStorage 에 172건이 들어 있고, 동기화가 끝나면 26건으로 줄어야 한다.
    await waitFor(() => page.evaluate(() => window.__ytStrategyBridge.getSavedStrategies().length === 26), 'authoritative 26 strategies synced');
    const stateNow = await page.evaluate(() => window.__ytStrategyBridge.getSavedStrategies().map((x) => ({ id: x.id, name: x.name })));
    assert.equal(stateNow.length, 26);
    assert.deepEqual(new Set(stateNow.map((x) => x.id)), new Set(SERVER_STRATEGIES.map((x) => x.id)));
    assert.equal(stateNow.some((x) => String(x.id).startsWith('stale_')), false, '유령 146건 제거');
    assert.equal(stateNow.every((x) => x.name.startsWith('서버 전략 ')), true, '서버 정본 이름으로 교체');

    const local = await readLocal(page);
    assert.equal(local.length, 26, 'localStorage 도 26건으로 갱신');
    assert.equal(local.some((x) => String(x.id).startsWith('stale_')), false);
    await waitFor(() => page.locator('#libList .lib-item').count().then((n) => n === 26), 'rendered 26 library cards');
    const cards = await page.locator('#libList .lib-item').evaluateAll((els) => els.map((el) => el.textContent));
    assert.equal(cards.some((t) => t.includes('삭제된 유령 전략')), false);
    const cats = await page.evaluate(() => JSON.parse(localStorage.getItem('scanner_categories') || '[]'));
    assert.equal(cats.includes('옛 카테고리'), false, '삭제된 카테고리 제거');
    // IndexedDB 백업도 26건으로 갱신돼 야령 캐시가 되살아나지 않는다.
    await waitFor(async () => {
      const n = await page.evaluate(() => new Promise((resolve) => {
        try {
          const req = indexedDB.open('yt-strategy-scanner-idb', 1);
          req.onerror = () => resolve(-1);
          req.onsuccess = () => {
            try {
              const tx = req.result.transaction('kv', 'readonly');
              const get = tx.objectStore('kv').get('saved_strategies_backup');
              get.onerror = () => resolve(-2);
              get.onsuccess = () => { try { resolve(JSON.parse(get.result || '[]').length); } catch (e) { resolve(-3); } };
            } catch (e) { resolve(-4); }
          };
        } catch (e) { resolve(-5); }
      }));
      return n === 26;
    }, 'IndexedDB backup updated to 26');
    assert.deepEqual(errors, []);
  } finally {
    await context.close();
    await browser.close();
    server.close();
  }
});

test('390px: _localPending 신규 항목은 동기화에서 보존 + POST 실패 시 유지·성공 시 플래그 해제', { timeout: 60000 }, async () => {
  const server = await startServer();
  const browser = await launchBrowser();
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, serviceWorkers: 'block' });
  const pendingItem = makeStrategyItem('st_local_pending_1', '오프라인 신규 전략', { category: '기타', _localPending: true, updatedAt: '2026-12-28T04:00:00.000Z' });
  const staleItems = Array.from({ length: 3 }, (_, i) => makeStrategyItem('stale_local_' + i, '로컬 잔재 ' + i, { updatedAt: '2026-01-01T00:00:00.000Z' }));
  await context.addInitScript(([items]) => {
    try { localStorage.setItem('scanner_saved_strategies', JSON.stringify(items)); } catch (e) {}
  }, [[pendingItem, ...staleItems]]);
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(String(e)));
  const store = createKv({ saved_strategies: SERVER_STRATEGIES });
  const env = { LEARNING_KV: store };
  const state = { strategies: SERVER_STRATEGIES, strategyGets: 0, postCount: 0, postResponse: { status: 200, body: {} } };
  try {
    await installRoutes(page, env, state);
    await openApp(page, `http://127.0.0.1:${server.address().port}/`);
    await waitFor(() => page.evaluate(() => window.__ytStrategyBridge.getSavedStrategies().length === 27), '26 server + 1 pending preserved');
    const afterSync = await readLocal(page);
    assert.equal(afterSync.length, 27);
    const keptPending = afterSync.find((x) => x.id === 'st_local_pending_1');
    assert.ok(keptPending, 'pending 항목 보존');
    assert.equal(keptPending._localPending, true);
    assert.equal(afterSync.some((x) => String(x.id).startsWith('stale_local_')), false, '유령 잔재 제거');

    // POST 실패(500) → 로컬 임시 항목으로 남고 _localPending=true 유지 → 다음 동기화에서도 보존
    state.postResponse = { status: 500, body: { ok: false, error: 'server_error' } };
    await page.locator('#openSaveBtn').click();
    await page.locator('#saveNameInput').fill('실패 저장 전략');
    const dupVisible = await page.locator('#saveDuplicatePanel').isVisible().catch(() => false);
    if (dupVisible) await page.locator('#saveAnywayBtn').click();
    else await page.locator('#confirmSaveBtn').click();
    await waitFor(() => page.locator('#saveStatus').textContent().then((t) => /임시 저장|실패|HTTP 500/.test(t)), 'save failure status shown');
    const afterFail = await readLocal(page);
    const failedItem = afterFail.find((x) => x.name === '실패 저장 전략');
    assert.ok(failedItem, '실패 저장 항목 로컬 보존');
    assert.equal(failedItem._localPending, true, 'POST 실패 → _localPending=true');
    assert.equal(afterFail.length, 28);

    await page.locator('#libRefreshBtn').click();
    await waitFor(() => page.evaluate(() => window.__ytAlertNavBridge && window.__ytStrategyBridge.getSavedStrategies().length === 28), 'pending survives re-sync');
    const resynced = await readLocal(page);
    assert.equal(resynced.find((x) => x.name === '실패 저장 전략')?._localPending, true, '재동기화 후에도 실패 항목 보존');

    // POST 성공(200) → _localPending 플래그 해제 후 저장
    state.postResponse = { status: 200, body: { ok: true } };
    await page.locator('#openSaveBtn').click();
    await page.locator('#saveNameInput').fill('성공 저장 전략');
    const dupVisible2 = await page.locator('#saveDuplicatePanel').isVisible().catch(() => false);
    if (dupVisible2) await page.locator('#saveAnywayBtn').click();
    else await page.locator('#confirmSaveBtn').click();
    await waitFor(() => page.locator('#saveStatus').textContent().then((t) => /저장됨/.test(t)), 'save success status shown');
    const afterOk = await readLocal(page);
    const savedOk = afterOk.find((x) => x.name === '성공 저장 전략');
    assert.ok(savedOk, '성공 저장 항목 로컬 존재');
    assert.equal(Object.prototype.hasOwnProperty.call(savedOk, '_localPending'), false, 'POST 성공 → _localPending 해제');
    assert.equal(state.postCount >= 2, true, 'POST 요청 2회 이상 발생');
    assert.deepEqual(errors, []);
  } finally {
    await context.close();
    await browser.close();
    server.close();
  }
});
