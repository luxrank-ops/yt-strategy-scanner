// v22.8 보관함 ‘종목이동’ 버튼(반짝임) + 추천 종목 섹션 점프 — 390px 모바일 Playwright 검증
// 브라우저의 Extractor Worker 요청은 실제 Worker 코드(worker.fetch) + 인메모리 KV로 처리하고,
// Scanner Worker 의 /api/scan 만 결정론적 테스트 응답으로 대체한다(라이브 KV·Worker 무변경).
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import worker from '../workers/yt-strategy-extractor/src/index.js';

const ROOT = process.cwd();
const SHOT_DIR = process.env.LIBRARY_SCAN_JUMP_SHOT_DIR || '/workspace/reports/library-scan-jump-2026-12-28';

function makeStrategy(id, name, category, updatedAt) {
  return {
    id,
    name,
    title: name,
    category,
    memo: name + ' 테스트 설명',
    note: name + ' 테스트 설명',
    strategy: {
      name,
      summary: name + ' 요약',
      market: 'KR',
      maRule: 'MA5_ABOVE_MA20',
      rsiMin: 40,
      rsiMax: 65,
      volumeRatio: 1.4,
      buyBandPct: 1.2,
      stopLossPct: 3.1,
      sellTargetPct: 5.2,
      takeProfitPct: 9.4,
    },
    updatedAt,
  };
}

const SERVER_STRATEGIES = [
  makeStrategy('st_momentum_1', '시초가 및 단기 조건검색식', '⚡ 단타 매매법', '2026-12-28T05:03:00.000Z'),
  makeStrategy('st_zero_2', '보수적 0건 조건식', '눌림목/스윙', '2026-12-28T05:02:00.000Z'),
  makeStrategy('st_error_3', '오류 테스트 매매법', '기타', '2026-12-28T05:01:00.000Z'),
];

const STOCKS = [
  { code: '005930', symbol: '005930.KS', name: '삼성전자', market: 'KR', exchange: 'KOSPI', sector: '반도체', price: 74200, changePct: 1.8, score: 92, grade: 'S', rsi: 58.2, volRatio: 1.9, macd: '상승', rr: 1.9, buyLow: 73500, buyHigh: 74200, stopLoss: 71600, sellTarget: 78200, takeProfit: 81200, reasons: ['5일선 > 20일선 정배열', '거래량 1.9배 동반'], chart: [{ date: '2026-12-24', open: 73000, high: 74200, low: 72800, close: 73800 }, { date: '2026-12-26', open: 73800, high: 74500, low: 73600, close: 74200 }] },
  { code: '000660', symbol: '000660.KS', name: 'SK하이닉스', market: 'KR', exchange: 'KOSPI', sector: '반도체', price: 188500, changePct: 2.4, score: 90, grade: 'S', rsi: 60.1, volRatio: 1.7, macd: '상승', rr: 1.8, buyLow: 186000, buyHigh: 188500, stopLoss: 181000, sellTarget: 199000, takeProfit: 208000, reasons: ['시초가 돌파 후 눌림 지지'], chart: [{ date: '2026-12-24', open: 184000, high: 187000, low: 183000, close: 186000 }, { date: '2026-12-26', open: 186000, high: 190000, low: 185000, close: 188500 }] },
  { code: '035420', symbol: '035420.KS', name: 'NAVER', market: 'KR', exchange: 'KOSPI', sector: '인터넷', price: 221000, changePct: 1.1, score: 86, grade: 'A', rsi: 55.4, volRatio: 1.5, macd: '상승', rr: 1.7, buyLow: 218000, buyHigh: 221000, stopLoss: 212000, sellTarget: 232000, takeProfit: 240000, reasons: ['전일 고점 돌파'], chart: [{ date: '2026-12-24', open: 216000, high: 220000, low: 215000, close: 219000 }, { date: '2026-12-26', open: 219000, high: 222000, low: 218000, close: 221000 }] },
  { code: '035720', symbol: '035720.KS', name: '카카오', market: 'KR', exchange: 'KOSPI', sector: '플랫폼', price: 48200, changePct: 0.9, score: 83, grade: 'A', rsi: 52.8, volRatio: 1.4, macd: '상승', rr: 1.6, buyLow: 47600, buyHigh: 48200, stopLoss: 46200, sellTarget: 50800, takeProfit: 52400, reasons: ['20일선 지지 확인'], chart: [{ date: '2026-12-24', open: 47200, high: 48000, low: 47000, close: 47800 }, { date: '2026-12-26', open: 47800, high: 48500, low: 47600, close: 48200 }] },
  { code: '005380', symbol: '005380.KS', name: '현대차', market: 'KR', exchange: 'KOSPI', sector: '자동차', price: 254000, changePct: 0.6, score: 81, grade: 'A', rsi: 50.2, volRatio: 1.3, macd: '중립', rr: 1.5, buyLow: 250000, buyHigh: 254000, stopLoss: 243000, sellTarget: 268000, takeProfit: 276000, reasons: ['거래량 증가 동반'], chart: [{ date: '2026-12-24', open: 249000, high: 253000, low: 248000, close: 252000 }, { date: '2026-12-26', open: 252000, high: 255000, low: 251000, close: 254000 }] },
];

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

function staticOverrides(runtime) {
  const o = {
    'GET /api/portfolio': { ok: true, holdings: [] },
    'GET /api/strategies': { ok: true, persisted: true, unlimited: true, strategies: runtime.strategies, health: { total: runtime.strategies.length, executable: runtime.strategies.length, needs_params: 0 }, duplicates: { groups: 0, duplicateCount: 0 } },
    'GET /api/auto-trade/rules': { ok: true, kis: { mode: 'simulation', modeLabel: '안전 시뮬레이션 (계좌 미연동)', maskedAccount: '미연동' }, killSwitch: { active: false, reason: '' }, rules: [] },
    'GET /api/paper-trade': { ok: true, usdKrw: 1450, account: { initialSeedKrw: 10000000, cashKrw: 10000000, realizedPnlKrw: 0, wins: 0, losses: 0, positions: [], history: [] } },
    'GET /api/trade/status': { ok: true, usdKrw: 1450, usdKrwSource: 'fallback', kis: { mode: 'simulation', modeLabel: '안전 시뮬레이션 (계좌 미연동)', maskedAccount: '미연동' }, killSwitch: { active: false, reason: '' } },
    'GET /api/fvg-report/latest': { ok: true, hasReport: false, report: null, archive: [], config: { enableUs0630: false, scheduleLabel: '평일 매일 16:00 KST 자동 생성' } },
    'POST /api/hf/sentiment': { ok: false },
    'POST /api/hf/forecast': { ok: false },
  };
  runtime.strategies.forEach((s) => { o['DELETE /api/strategies/' + s.id] = { ok: true, deleted: true, persisted: true, id: s.id }; });
  return o;
}

async function routeWorkers(page, { env, runtime, scan }) {
  await page.route('**/*', async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.hostname === '127.0.0.1') return route.continue();
    if (url.hostname.endsWith('.workers.dev')) {
      const headers = { 'access-control-allow-origin': '*', 'access-control-allow-methods': 'GET, POST, PATCH, DELETE, OPTIONS', 'access-control-allow-headers': 'Content-Type, Authorization', 'content-type': 'application/json' };
      const method = request.method();
      if (method === 'OPTIONS') return route.fulfill({ status: 204, headers });
      if (url.hostname.startsWith('toss-strategy-scanner')) {
        if (url.pathname === '/api/scan' && method === 'POST') {
          let body = {};
          try { body = JSON.parse(request.postData() || '{}'); } catch (e) {}
          return scan(route, headers, body);
        }
        return route.fulfill({ status: 200, headers, body: JSON.stringify({ ok: true, status: 'ok' }) });
      }
      const overrides = staticOverrides(runtime);
      const key = method + ' ' + url.pathname;
      if (Object.prototype.hasOwnProperty.call(overrides, key)) {
        return route.fulfill({ status: 200, headers, body: JSON.stringify(overrides[key]) });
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

async function closeSecurityModal(page) {
  const securityClose = page.locator('#btnCloseSecModal');
  if (await securityClose.isVisible().catch(() => false)) await securityClose.click();
}

async function openVault(page, base) {
  await page.goto(base, { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => Boolean(window.__ytSecurity) && Boolean(window.__ytStrategyBridge) && Boolean(window.YTStrategyDuplicates));
  await closeSecurityModal(page);
  await page.evaluate(() => window.__applyAppTab('vault', false));
  await waitFor(() => page.locator('#libList .lib-item').count().then((n) => n === 3), '3 library cards rendered');
}

test('390px: 보관함 종목이동 — 버튼 순서·빈 토스트·⏳ 스캔 중·NEW 반짝임·추천 종목 점프/강조·0건·오류·새로고침 재스캔·삭제 정리', { timeout: 120000 }, async () => {
  fs.mkdirSync(SHOT_DIR, { recursive: true });
  const server = await startServer();
  const browser = await launchBrowser();
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, serviceWorkers: 'block' });
  await context.addInitScript(([items]) => {
    try {
      if (!localStorage.getItem('scanner_saved_strategies')) localStorage.setItem('scanner_saved_strategies', JSON.stringify(items));
    } catch (e) {}
  }, [SERVER_STRATEGIES]);
  const page = await context.newPage();
  const pageErrors = [];
  const consoleErrors = [];
  page.on('pageerror', (e) => pageErrors.push(String(e)));
  page.on('console', (msg) => { if (msg.type() === 'error') consoleErrors.push(msg.text()); });

  const runtime = { strategies: SERVER_STRATEGIES.map((s) => Object.assign({}, s)) };
  const scanState = { delayMs: 650, calls: [] };
  const scan = async (route, headers, body) => {
    const name = String((body && body.strategy && body.strategy.name) || '');
    scanState.calls.push(name);
    if (scanState.delayMs) await new Promise((r) => setTimeout(r, scanState.delayMs));
    if (/오류/.test(name)) {
      return route.fulfill({ status: 500, headers, body: JSON.stringify({ error: 'upstream_failed', message: 'Yahoo Finance에서 모든 종목 시세를 가져오지 못했습니다.' }) });
    }
    if (/0건/.test(name)) {
      return route.fulfill({ status: 200, headers, body: JSON.stringify({ service: 'toss-strategy-scanner', results: [], stocks: [], scannedAt: '2026-12-28T06:46:00.000Z', source: 'yahoo-finance-live', count: 0, failedCount: 0, strategy: body.strategy }) });
    }
    return route.fulfill({ status: 200, headers, body: JSON.stringify({ service: 'toss-strategy-scanner', results: STOCKS, stocks: STOCKS, scannedAt: '2026-12-28T06:45:00.000Z', source: 'yahoo-finance-live', count: STOCKS.length, failedCount: 0, strategy: body.strategy }) });
  };

  const store = createKv({ saved_strategies: SERVER_STRATEGIES });
  const env = { LEARNING_KV: store };
  try {
    await routeWorkers(page, { env, runtime, scan });
    await openVault(page, `http://127.0.0.1:${server.address().port}/`);

    const card1 = page.locator('#libList .lib-item[data-library-id="st_momentum_1"]');
    const card2 = page.locator('#libList .lib-item[data-library-id="st_zero_2"]');
    const card3 = page.locator('#libList .lib-item[data-library-id="st_error_3"]');
    const jump1 = card1.locator('.lib-jump-btn');

    // 1) 버튼 순서 [불러오기] [바로 스캔] [📈 종목이동] [삭제] + 빈 상태 + 390px 넘침 없음
    const btnTexts = (await card1.locator('.lib-item-actions .btn').allTextContents()).map((t) => t.trim());
    assert.deepEqual(btnTexts, ['불러오기', '바로 스캔', '📈 종목이동', '삭제']);
    const actions = (await card1.locator('.lib-item-actions .btn').evaluateAll((els) => els.map((el) => el.getAttribute('data-lib-action'))));
    assert.deepEqual(actions, ['load', 'scan', 'jump', 'delete']);
    assert.equal(await jump1.getAttribute('data-jump-state'), 'empty');
    assert.equal(await jump1.getAttribute('aria-disabled'), 'true');
    assert.ok((await jump1.getAttribute('class')).includes('is-empty'));
    await assertNoOverflow(page, '보관함 카드 390px');

    // 2) 빈 종목이동 탭 → dead click 없이 토스트 안내, 탭 유지
    await jump1.click({ force: true });
    await waitFor(() => page.evaluate(() => { const h = document.getElementById('libScanToastHost'); return Boolean(h && h.textContent.includes('먼저 ‘바로 스캔’을 실행해 주세요')); }), 'empty jump toast');
    assert.equal(await page.evaluate(() => document.body.getAttribute('data-active-tab')), 'vault', '빈 상태 탭은 보관함 탭 유지');

    // 3) [바로 스캔] → ⏳ 스캔 중… (disabled, 중복 탭 차단) → 완료 시 📈 종목이동 + 5종목 + NEW 반짝임
    scanState.delayMs = 750;
    await page.evaluate(() => { const h = document.getElementById('libScanToastHost'); if (h) h.innerHTML = ''; });
    await card1.locator('.lib-scan-now-btn').click();
    await page.waitForFunction(() => {
      const b = document.querySelector('#libList .lib-item[data-library-id="st_momentum_1"] .lib-scan-now-btn');
      return Boolean(b && /⏳ 스캔 중…/.test(b.textContent) && b.disabled);
    });
    assert.equal(await card1.getAttribute('data-scan-state'), 'running');
    assert.equal(await card1.locator('.lib-scan-now-btn').isDisabled(), true, '스캔 중 중복 탭 차단');
    assert.equal(await jump1.isDisabled(), true, '스캔 중 종목이동 잠금');
    assert.equal(await page.evaluate(() => document.body.getAttribute('data-active-tab')), 'vault', '스캔 중에는 보관함 탭 유지');
    assert.match(await page.locator('#libStatus').textContent(), /바로 스캔 중/);
    assert.match(await page.evaluate(() => { const h = document.getElementById('libScanToastHost'); return h ? h.textContent : ''; }), /바로 스캔 중/);

    await waitFor(() => card1.locator('.lib-jump-btn').getAttribute('data-jump-state').then((s) => s === 'new'), 'jump NEW state');
    assert.match(await jump1.textContent(), /📈 종목이동/);
    assert.match(await jump1.textContent(), /5종목/);
    assert.match(await jump1.textContent(), /NEW/);
    assert.ok((await jump1.getAttribute('class')).includes('is-new'), 'is-new 클래스');
    assert.equal(await jump1.getAttribute('aria-disabled'), null);
    assert.equal(await jump1.isDisabled(), false);
    assert.equal(await card1.getAttribute('data-scan-state'), 'new');
    assert.equal(await card1.evaluate((el) => el.classList.contains('is-scan-new')), true, '카드 강조');
    assert.equal(await card1.locator('.lib-scan-now-btn').textContent(), '바로 스캔');
    assert.equal(await card1.locator('.lib-scan-now-btn').isDisabled(), false);
    const animNew = await jump1.evaluate((el) => getComputedStyle(el).animationName);
    assert.ok(animNew.includes('resultSparkle'), 'resultSparkle 애니메이션 활성: ' + animNew);
    assert.ok(animNew.includes('resultShimmer'), 'resultShimmer 애니메이션 활성: ' + animNew);
    assert.match(await page.locator('#libStatus').textContent(), /스캔 완료/);

    const storedAfterScan = await page.evaluate(() => JSON.parse(localStorage.getItem('yt_lib_scan_results_v1') || '{}'));
    const rec1 = storedAfterScan.st_momentum_1;
    assert.ok(rec1, 'localStorage yt_lib_scan_results_v1 저장');
    assert.equal(rec1.strategyId, 'st_momentum_1');
    assert.equal(rec1.status, 'done');
    assert.equal(rec1.matchedCount, 5);
    assert.equal(rec1.isNew, true);
    assert.equal(rec1.scannedAt, '2026-12-28T06:45:00.000Z');
    assert.deepEqual(rec1.topTickers, ['005930', '000660', '035420', '035720', '005380']);
    assert.equal(rec1.error, '');

    // prefers-reduced-motion: reduce → 반짝임 정지
    await page.emulateMedia({ reducedMotion: 'reduce' });
    assert.equal(await jump1.evaluate((el) => getComputedStyle(el).animationName), 'none', 'reduced-motion에서 반짝임 정지');
    await page.emulateMedia({ reducedMotion: 'no-preference' });

    await card1.scrollIntoViewIfNeeded();
    await page.screenshot({ path: path.join(SHOT_DIR, '01-library-card-jump-sparkle-390.png'), fullPage: false });

    // 4) [📈 종목이동] 탭 → isNew 해제(반짝임 중지) + 스캐너 탭 추천 종목 섹션으로 이동·스크롤·펄스 강조 + 토스트
    await page.evaluate(() => { const h = document.getElementById('libScanToastHost'); if (h) h.innerHTML = ''; });
    await jump1.click();
    await waitFor(() => page.evaluate(() => document.body.getAttribute('data-active-tab') === 'scan'), 'scan tab active');
    assert.equal(await page.locator('#step3Card').evaluate((el) => el.classList.contains('lib-scan-jump-target')), true, '추천 종목 섹션 펄스 링 강조');
    await waitFor(() => page.locator('#resultList .stock-card').count().then((n) => n === 5), '5 recommended stock cards');
    await waitFor(() => page.evaluate(() => { const h = document.getElementById('libScanToastHost'); return Boolean(h && h.textContent.includes('‘시초가 및 단기 조건검색식’ 추천 5종목으로 이동했어요')); }), 'jump toast');
    assert.match(await page.locator('#resultList .stock-card').first().textContent(), /삼성전자/);
    assert.equal(await page.locator('#resultList .stock-card').first().evaluate((el) => el.classList.contains('lib-scan-jump-card')), true, '추천 카드 강조');
    assert.equal(await page.locator('#scanStrategyName').textContent(), '시초가 및 단기 조건검색식');
    await waitFor(() => page.evaluate(() => {
      const el = document.getElementById('step3Card');
      const rect = el.getBoundingClientRect();
      return rect.top >= 0 && rect.top < 220 && rect.bottom > 100;
    }), 'results panel scrolled into view');
    await assertNoOverflow(page, '추천 종목 섹션 390px');

    assert.equal(await jump1.getAttribute('data-jump-state'), 'ready', '열람 후 ready 상태');
    assert.equal(await jump1.isDisabled(), false, '열람 후에도 다시 이동 가능');
    assert.equal(await jump1.getAttribute('aria-disabled'), null);
    assert.ok((await jump1.getAttribute('class')).includes('is-ready'));
    assert.equal((await jump1.getAttribute('class')).includes('is-new'), false);
    assert.match(await jump1.textContent(), /5종목/);
    assert.equal(/NEW/.test(await jump1.textContent()), false, 'NEW 배지 제거');
    assert.equal(await jump1.evaluate((el) => getComputedStyle(el).animationName), 'none', '열람 후 반짝임 중지');
    assert.equal(await card1.evaluate((el) => el.classList.contains('is-scan-new')), false);
    const storedAfterOpen = await page.evaluate(() => JSON.parse(localStorage.getItem('yt_lib_scan_results_v1') || '{}'));
    assert.equal(storedAfterOpen.st_momentum_1.isNew, false, '열람 후 isNew=false 저장');
    assert.equal(storedAfterOpen.st_momentum_1.matchedCount, 5);

    await page.screenshot({ path: path.join(SHOT_DIR, '02-recommended-stocks-target-390.png'), fullPage: false });

    // 5) 0건: 반짝임 없는 앰버 0건 배지 + 탭 시 정직한 0건 안내, NEW/과장 없음
    await page.evaluate(() => window.__applyAppTab('vault', false));
    await page.evaluate(() => window.scrollTo(0, 0));
    scanState.delayMs = 200;
    await card2.locator('.lib-scan-now-btn').click();
    await waitFor(() => card2.locator('.lib-jump-btn').getAttribute('data-jump-state').then((s) => s === 'zero'), 'zero state');
    const jump2 = card2.locator('.lib-jump-btn');
    assert.match(await jump2.textContent(), /0건/);
    assert.equal(await jump2.getAttribute('aria-disabled'), null);
    assert.ok((await jump2.getAttribute('class')).includes('is-zero'));
    assert.equal((await jump2.getAttribute('class')).includes('is-new'), false, '0건은 NEW 반짝임 없음');
    assert.equal(await jump2.evaluate((el) => getComputedStyle(el).animationName), 'none', '0건은 애니메이션 없음');
    assert.equal(await card2.getAttribute('data-scan-state'), 'zero');
    const storedZero = await page.evaluate(() => JSON.parse(localStorage.getItem('yt_lib_scan_results_v1') || '{}'));
    assert.equal(storedZero.st_zero_2.status, 'done');
    assert.equal(storedZero.st_zero_2.matchedCount, 0);
    assert.equal(storedZero.st_zero_2.isNew, false);
    assert.deepEqual(storedZero.st_zero_2.topTickers, []);

    await page.evaluate(() => { const h = document.getElementById('libScanToastHost'); if (h) h.innerHTML = ''; });
    await jump2.click();
    await waitFor(() => page.evaluate(() => document.body.getAttribute('data-active-tab') === 'scan'), 'scan tab for zero jump');
    await waitFor(() => page.evaluate(() => { const h = document.getElementById('libScanToastHost'); return Boolean(h && h.textContent.includes('추천 0건')); }), 'zero jump toast');
    assert.equal(await page.locator('#resultList .stock-card').count(), 0);
    assert.equal(await page.locator('#resultEmpty').evaluate((el) => el.classList.contains('hidden')), false, '0건 빈 결과 안내 표시');
    assert.match(await page.locator('#scanStatus').textContent(), /0건/);
    assert.equal(await page.locator('#step3Card').evaluate((el) => el.classList.contains('lib-scan-jump-target')), true);
    assert.equal(await jump2.getAttribute('data-jump-state'), 'zero', '0건 상태 유지(재열람 가능)');

    // 6) 오류: ⚠️ 오류 배지 + 저장된 오류 사유, 탭 시 사유 토스트(성공을 속이지 않음, 잘못된 결과로 이동 안 함)
    await page.evaluate(() => window.__applyAppTab('vault', false));
    scanState.delayMs = 150;
    await card3.locator('.lib-scan-now-btn').click();
    await waitFor(() => card3.locator('.lib-jump-btn').getAttribute('data-jump-state').then((s) => s === 'error'), 'error state');
    const jump3 = card3.locator('.lib-jump-btn');
    assert.match(await jump3.textContent(), /⚠️ 오류/);
    assert.equal(await jump3.getAttribute('aria-disabled'), null);
    assert.ok((await jump3.getAttribute('class')).includes('is-error'));
    assert.equal((await jump3.getAttribute('class')).includes('is-new'), false, '오류는 NEW 반짝임 없음');
    assert.equal(await jump3.evaluate((el) => getComputedStyle(el).animationName), 'none', '오류는 애니메이션 없음');
    assert.match(await jump3.getAttribute('title'), /Yahoo Finance에서 모든 종목 시세를 가져오지 못했습니다\./);
    assert.equal(await card3.getAttribute('data-scan-state'), 'error');
    const storedErr = await page.evaluate(() => JSON.parse(localStorage.getItem('yt_lib_scan_results_v1') || '{}'));
    assert.equal(storedErr.st_error_3.status, 'error');
    assert.equal(storedErr.st_error_3.matchedCount, 0);
    assert.equal(storedErr.st_error_3.isNew, false);
    assert.match(storedErr.st_error_3.error, /Yahoo Finance에서 모든 종목 시세를 가져오지 못했습니다\./);
    assert.deepEqual(storedErr.st_error_3.topTickers, []);

    await page.evaluate(() => { const h = document.getElementById('libScanToastHost'); if (h) h.innerHTML = ''; });
    await jump3.click();
    await waitFor(() => page.evaluate(() => { const h = document.getElementById('libScanToastHost'); return Boolean(h && h.textContent.includes('⚠️ 스캔 오류:') && h.textContent.includes('Yahoo Finance')); }), 'error jump toast');
    assert.equal(await page.evaluate(() => document.body.getAttribute('data-active-tab')), 'vault', '오류 상태에서는 잘못된 결과로 이동하지 않음');

    // 7) 새로고침 후에도 저장된 상태 유지 + 이전 세션 캐시만 있을 때 종목이동 → 다시 불러와 재스캔 후 추천 종목으로 이동
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => Boolean(window.__ytSecurity) && Boolean(window.__ytStrategyBridge) && Boolean(window.YTStrategyDuplicates));
    await closeSecurityModal(page);
    await page.evaluate(() => window.__applyAppTab('vault', false));
    await waitFor(() => page.locator('#libList .lib-item').count().then((n) => n === 3), '3 cards after reload');
    const card1r = page.locator('#libList .lib-item[data-library-id="st_momentum_1"]');
    const jump1r = card1r.locator('.lib-jump-btn');
    assert.equal(await jump1r.getAttribute('data-jump-state'), 'ready', '새로고침 후 ready 유지');
    assert.match(await jump1r.textContent(), /5종목/);
    assert.equal(await jump1r.evaluate((el) => getComputedStyle(el).animationName), 'none');
    assert.equal(await page.locator('#libList .lib-item[data-library-id="st_error_3"] .lib-jump-btn').getAttribute('data-jump-state'), 'error', '오류 상태도 유지');
    assert.equal(await page.locator('#libList .lib-item[data-library-id="st_zero_2"] .lib-jump-btn').getAttribute('data-jump-state'), 'zero', '0건 상태도 유지');

    const callsBeforeReloadJump = scanState.calls.length;
    scanState.delayMs = 250;
    await page.evaluate(() => { const h = document.getElementById('libScanToastHost'); if (h) h.innerHTML = ''; });
    await jump1r.click();
    await waitFor(() => page.evaluate(() => document.body.getAttribute('data-active-tab') === 'scan'), 'scan tab after cached-only jump');
    await waitFor(() => page.locator('#resultList .stock-card').count().then((n) => n === 5), 'results after cached-only re-scan');
    await waitFor(() => page.evaluate(() => { const h = document.getElementById('libScanToastHost'); return Boolean(h && h.textContent.includes('‘시초가 및 단기 조건검색식’ 추천 5종목으로 이동했어요')); }), 'jump toast after re-scan');
    assert.equal(scanState.calls.length, callsBeforeReloadJump + 1, '이전 세션 캐시 점프는 해당 매매법을 다시 스캔');
    assert.equal(scanState.calls[scanState.calls.length - 1], '시초가 및 단기 조건검색식');
    assert.equal(await page.locator('#step3Card').evaluate((el) => el.classList.contains('lib-scan-jump-target')), true, '재스캔 후에도 펄스 강조');
    const storedAfterRejump = await page.evaluate(() => JSON.parse(localStorage.getItem('yt_lib_scan_results_v1') || '{}'));
    assert.equal(storedAfterRejump.st_momentum_1.isNew, false, '재스캔 자동 이동 후에도 isNew=false');
    assert.equal(storedAfterRejump.st_momentum_1.matchedCount, 5);
    assert.equal(await jump1r.getAttribute('data-jump-state'), 'ready');
    assert.equal(await jump1r.isDisabled(), false);

    // 8) 전략 삭제 시 해당 스캔 기록 정리(다른 전략 기록은 보존)
    await page.evaluate(() => window.__applyAppTab('vault', false));
    await card2.locator('.lib-del-btn').click();
    await waitFor(() => page.evaluate(() => {
      const m = JSON.parse(localStorage.getItem('yt_lib_scan_results_v1') || '{}');
      return !m.st_zero_2 && Boolean(m.st_momentum_1) && Boolean(m.st_error_3);
    }), 'deleted strategy scan record cleaned');
    await waitFor(() => page.locator('#libList .lib-item').count().then((n) => n === 2), 'card removed from list');

    await assertNoOverflow(page, '최종 390px');
    assert.deepEqual(pageErrors, [], 'page errors');
    const unexpectedConsole = consoleErrors.filter((t) => !/Failed to load resource: the server responded with a status of 500/.test(t));
    assert.deepEqual(unexpectedConsole, [], 'console errors (의도한 500 오류 응답 네트워크 로그 제외)');
  } finally {
    await context.close();
    await browser.close();
    server.close();
  }
});
