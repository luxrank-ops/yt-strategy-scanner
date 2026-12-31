// v22.21 업그레이드 버튼 2종(⚡ 즉시 적용 & 재검증 · 💾 보관함 별도 저장) 회귀 테스트 — 390px 모바일 Playwright
// 수리 3종 검증:
//  1) ⚡ 클릭 시 버튼 로딩·비활성화 → 버튼 바로 아래 인라인 결과 → #btKpiWin/#btOptStatus 자동 스크롤·하이라이트·토스트
//  2) 💾 차단/실패 시 거짓 "저장 완료" 금지 — 빨간 경고 + 실제 사유 + [등록 전 점검] 모달 → 복원 등록 시 카드 갱신
//  3) PR #38 OOS 게이트 연결 — preflight 통과 후 oos 백테스트를 먼저 돌려 저장 payload 에 oosBacktest 첨부(미검증 시 격리)
// 브라우저의 extractor Worker 요청은 실제 Worker 코드(worker.fetch) + 인메모리 KV 로 처리한다(실 KV·실 Worker 쓰기 0).
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import worker from '../workers/yt-strategy-extractor/src/index.js';

const ROOT = process.cwd();

function upgradedStrategy(over = {}) {
  return {
    name: '업그레이드 테스트 매매법', market: 'KR', maRule: 'PRICE_NEAR_MA20',
    rsiMin: 40, rsiMax: 62, volumeRatio: 1.8, buyBandPct: 1.5,
    stopLossPct: 4, sellTargetPct: 8.5, takeProfitPct: 16, timeframe: '일봉 스윙',
    entryConditions: ['20일선 지지와 거래량 1.8배 증가를 확인한다.'],
    exitConditions: ['손절 -4%', '1차 목표 +8.5%에서 절반 익절'],
    coreLogic: '상승 추세 20일선 눌림목에서 거래량 동반 반등을 매수한다.',
    quantFilters: { regime60: true, bullCandle: true, atrDynamic: true },
    ...over,
  };
}

function candidate(rank, title, strategy, over = {}) {
  return {
    rank, title, archetypeTag: '레짐 필터형', allGatesPassed: true,
    metrics: { winRatePct: 55.5, profitFactor: 1.62, totalReturnPct: 20.1, maxDrawdownPct: -5.2 },
    delta: { winRatePct: 14.3 },
    walkForward: { outOfSample: { winRatePct: 52.1, profitFactor: 1.4, trades: 18 } },
    appliedBadges: ['60일선 상승 레짐', 'ATR 동적 손절'],
    explanation: '하락장 진입을 걸러 승률이 개선되었습니다.',
    changes: ['레짐 필터 추가', 'ATR 손절 적용'],
    upgradedStrategy: strategy,
    ...over,
  };
}

function optimizeResponse(cands) {
  return {
    baseline: { metrics: { winRatePct: 41.2, profitFactor: 0.95, stopLossRatePct: 72 }, diagnostics: ['하락장 진입 빈발', '고정 손절 털림'] },
    searchedCombinations: 36, elapsedMs: 850, passed4GateCount: cands.length,
    candidates: cands,
  };
}

const BACKTEST_RESPONSE = {
  metrics: {
    grade: 'A', verdict: '최근 1년 추세 순응 구간에서 우호적 성과', totalTrades: 12, wins: 7, losses: 5,
    winRatePct: 58.3, totalReturnPct: 14.2, maxDrawdownPct: -6.1, profitFactor: 1.72,
    sharpeRatio: 1.2, sortinoRatio: 1.6, calmarRatio: 1.1, avgReturnPct: 1.18,
  },
  testedStocksCount: 8,
  period: '2025-12-28 ~ 2026-12-27',
  confidence: { score: 71, label: '양호', validationStatus: 'VALID', meta: { oosTrades: 11, filterCoveragePct: 100, dataCompletenessPct: 98 }, invalidReasons: [] },
  activeQuantFilters: ['60일선 상승 레짐'],
  equityCurve: [{ date: '2026-01-02', equity: 100 }, { date: '2026-06-01', equity: 108.1 }, { date: '2026-12-24', equity: 114.2 }],
  recentTrades: [{ name: '삼성전자', entryDate: '2026-11-02', exitDate: '2026-11-18', holdDays: 12, netRetPct: 8.4, exitReason: '1차 목표' }],
};

const OOS_ADOPT = { ok: true, mode: 'oos', trades: 32, entryDays: 24, winRate: 54.5, pf: 1.42, pf2x: 1.18, expectancyR: 0.21, mdd: -9.8, foldsPositive: 3, verdict: 'ADOPT' };
const OOS_FAIL = { ok: true, mode: 'oos', trades: 22, entryDays: 16, winRate: 31.0, pf: 0.82, pf2x: 0.71, expectancyR: -0.12, mdd: -14.2, foldsPositive: 1, verdict: 'FAIL' };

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

/** 브라우저 요청 라우터 — 스캐너 호스트는 모의 응답, extractor 호스트는 실제 Worker 코드 + 인메모리 KV */
async function routeWorkers(page, { env, log, optimize, backtest = BACKTEST_RESPONSE, oos = OOS_ADOPT, oosStatus = 200 }) {
  await page.route('**/*', async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.hostname === '127.0.0.1') return route.continue();
    if (url.hostname.endsWith('.workers.dev')) {
      const headers = { 'access-control-allow-origin': '*', 'access-control-allow-methods': 'GET, POST, PATCH, DELETE, OPTIONS', 'access-control-allow-headers': 'Content-Type, Authorization, X-Yt-Auth', 'content-type': 'application/json' };
      if (request.method() === 'OPTIONS') return route.fulfill({ status: 204, headers });
      if (url.hostname.startsWith('toss-strategy-scanner')) {
        const body = request.postDataJSON ? (request.postDataJSON() || {}) : {};
        if (url.pathname === '/api/backtest/optimize') {
          if (log) log.push({ path: url.pathname, method: request.method(), status: 200, body: { query: body.query } });
          await new Promise((r) => setTimeout(r, 250));
          return route.fulfill({ status: 200, headers, body: JSON.stringify(optimize) });
        }
        if (url.pathname === '/api/backtest') {
          const isOos = body.mode === 'oos';
          if (log) log.push({ path: url.pathname, method: request.method(), status: 200, body: { mode: body.mode || null, strategyName: body.strategy && body.strategy.name } });
          await new Promise((r) => setTimeout(r, 250));
          if (isOos) return route.fulfill({ status: oosStatus, headers, body: JSON.stringify(oos) });
          return route.fulfill({ status: 200, headers, body: JSON.stringify(backtest) });
        }
        return route.fulfill({ status: 200, headers, body: JSON.stringify({ ok: true, status: 'ok' }) });
      }
      const reqHeaders = new Headers();
      if (request.headers()['content-type']) reqHeaders.set('content-type', request.headers()['content-type']);
      if (request.headers()['authorization']) reqHeaders.set('authorization', request.headers()['authorization']);
      if (request.headers()['x-yt-auth']) reqHeaders.set('x-yt-auth', request.headers()['x-yt-auth']);
      const method = request.method();
      const init = { method, headers: reqHeaders };
      if (method !== 'GET' && method !== 'HEAD') init.body = request.postData() || undefined;
      const out = await worker.fetch(new Request(url.href, init), env);
      const text = await out.text();
      if (log) log.push({ path: url.pathname, method, status: out.status, raw: method === 'POST' ? (request.postData() || '') : '', body: text.slice(0, 400) });
      return route.fulfill({ status: out.status, headers, body: text });
    }
    if (request.resourceType() === 'script') return route.fulfill({ status: 200, contentType: 'application/javascript', body: '' });
    if (request.resourceType() === 'stylesheet') return route.fulfill({ status: 200, contentType: 'text/css', body: '' });
    return route.fulfill({ status: 204, body: '' });
  });
}

async function waitFor(fn, label, timeout = 8000) {
  const start = Date.now();
  while (Date.now() - start < timeout) {
    if (await fn()) return;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error('waitFor timeout: ' + label);
}

async function openApp(page, base, log) {
  await page.goto(base, { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => Boolean(window.YTStrategyDuplicates) && Boolean(window.__ytStrategyBridge) && Boolean(window.YTStrategyInputs));
  const securityClose = page.locator('#btnCloseSecModal');
  if (await securityClose.isVisible().catch(() => false)) await securityClose.click();
  if (log) await waitFor(() => log.some((x) => x.path === '/api/strategies' && x.method === 'GET'), '초기 보관함 동기화');
}

async function openOptimizer(page, log) {
  await page.evaluate(() => window.__applyAppTab('scan', false));
  await page.locator('#btnOpenBacktest').click();
  await waitFor(() => page.locator('#backtestModalBackdrop').evaluate((el) => !el.classList.contains('hidden')), 'backtest modal open');
  await waitFor(() => page.evaluate(() => document.getElementById('btStatus').classList.contains('ok')), 'initial backtest done');
  await page.locator('#btnRunWinRateOpt').scrollIntoViewIfNeeded();
  await page.evaluate(() => document.getElementById('btnRunWinRateOpt').click());
  await waitFor(() => page.evaluate(() => !document.getElementById('btOptWrap').classList.contains('hidden') && document.querySelectorAll('#btOptCards .d-v3-box').length > 0), 'optimizer cards rendered');
  await waitFor(() => log.some((x) => x.path === '/api/backtest/optimize'), 'optimize request logged');
}

function cardInfo(page) {
  return page.evaluate(() => {
    const card = document.querySelector('#btOptCards .d-v3-box');
    if (!card) return null;
    const apply = card.querySelector('button.btn-primary');
    const save = card.querySelector('button.btn-ghost');
    const fb = card.querySelector('.bt-opt-feedback');
    return {
      applyText: apply ? apply.textContent : null,
      applyDisabled: apply ? apply.disabled : null,
      saveText: save ? save.textContent : null,
      saveDisabled: save ? save.disabled : null,
      fbText: fb ? fb.textContent : null,
      fbColor: fb ? fb.style.color : null,
    };
  });
}

// ─────────────────────────────────────────────────────────────────────────────
test('390px ⚡ 즉시 적용 & 재검증: 클릭 즉시 로딩·비활성화 → 인라인 결과 → KPI/상태 자동 스크롤·하이라이트·토스트', { timeout: 60000 }, async () => {
  const server = await startServer();
  const browser = await launchBrowser();
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, serviceWorkers: 'block' });
  await context.addInitScript(() => {
    window.__toasts = [];
    window.Notyf = function () {
      this.success = function (m) { window.__toasts.push({ type: 'success', text: String(m || '') }); };
      this.error = function (m) { window.__toasts.push({ type: 'error', text: String(m || '') }); };
      this.show = function (t, m) { window.__toasts.push({ type: t === 'error' ? 'error' : 'success', text: String(m || '') }); };
    };
  });
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', (error) => errors.push(String(error)));
  const env = { LEARNING_KV: createKv({}) };
  const log = [];
  const optimize = optimizeResponse([candidate(1, '60일선 상승 레짐 + ATR 손절', upgradedStrategy())]);
  await routeWorkers(page, { env, log, optimize });
  try {
    await openApp(page, `http://127.0.0.1:${server.address().port}/`, log);
    await openOptimizer(page, log);

    // 사용자가 카드 버튼을 화면 안에 두고 누르는 상황 — 클릭 직후(동기) 상태를 그대로 읽는다
    const applyBtn = page.locator('#btOptCards .d-v3-box button.btn-primary').first();
    await applyBtn.scrollIntoViewIfNeeded();
    const loading = await page.evaluate(() => {
      const card = document.querySelector('#btOptCards .d-v3-box');
      const apply = card.querySelector('button.btn-primary');
      apply.click();
      const fb = card.querySelector('.bt-opt-feedback');
      return { applyDisabled: apply.disabled, applyText: apply.textContent, fbText: fb ? fb.textContent : '', fbColor: fb ? fb.style.color : '' };
    });
    assert.equal(loading.applyDisabled, true, '클릭 즉시 버튼 비활성화');
    assert.match(loading.applyText, /⏳ 적용·재검증 중/, '클릭 즉시 버튼 로딩 문구');
    assert.match(loading.fbText, /재검증 중/, '버튼 바로 아래 인라인 대기 표시');

    // 완료 대기 → 버튼 복원 + 인라인 결과 + #btOptStatus + #btKpiWin 갱신
    await waitFor(async () => /적용·재검증 완료/.test((await cardInfo(page)).fbText || ''), 'apply done inline feedback', 8000);
    const done = await cardInfo(page);
    assert.equal(done.applyDisabled, false, '완료 후 버튼 복원');
    assert.equal(done.applyText, '⚡ 이 업그레이드 조건 즉시 적용 & 재검증');
    assert.match(done.fbText, /✅ #1 적용·재검증 완료! 승률 58\.3% \(7승 5패\) · PF 1\.72x · 거래 12회/);
    assert.deepEqual({ color: done.fbColor }, { color: 'var(--fg-green)' });
    const optStatus = await page.evaluate(() => { const el = document.getElementById('btOptStatus'); return { cls: el.className, text: el.textContent }; });
    assert.match(optStatus.cls, /\bok\b/);
    assert.match(optStatus.text, /✅ #1 적용·재검증 완료! 승률 58\.3%/);
    assert.equal(await page.locator('#btKpiWin').textContent(), '58.3% (7승 5패)');

    // 쿼리에 업그레이드 조건(quantFilters) 포함 전달
    const btAfter = log.filter((x) => x.path === '/api/backtest').pop();
    assert.equal(btAfter.body.strategyName, '업그레이드 테스트 매매법');

    // #btKpiWin · #btOptStatus 자동 스크롤(모달 뷰포트 안) + 하이라이트(.rj-flash)
    await waitFor(() => page.evaluate(() => {
      const modal = document.querySelector('#backtestModalBackdrop .install-modal');
      if (!modal) return false;
      const mr = modal.getBoundingClientRect();
      const inModal = (sel) => { const el = document.querySelector(sel); if (!el) return false; const r = el.getBoundingClientRect(); return r.top >= mr.top && r.bottom <= mr.bottom; };
      return inModal('#btKpiWin') && inModal('#btOptStatus');
    }), 'KPI + opt status visible inside modal viewport', 4000);
    const flash = await page.evaluate(() => ({
      kpi: Boolean(document.getElementById('btKpiWin').classList.contains('rj-flash') || document.getElementById('btKpiWin').closest('.sa-ind-item').classList.contains('rj-flash')),
      status: document.getElementById('btOptStatus').classList.contains('rj-flash'),
    }));
    assert.deepEqual(flash, { kpi: true, status: true }, 'KPI·상태 하이라이트');

    // 완료 토스트
    await waitFor(() => page.evaluate(() => (window.__toasts || []).some((t) => t.type === 'success' && /적용·재검증 완료/.test(t.text))), 'success toast');
    // 백그라운드 페이지 스크롤은 건드리지 않고 모달 안에서만 이동
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
    server.close();
  }
});

// ─────────────────────────────────────────────────────────────────────────────
test('390px 💾 별도 저장: 차단 시 거짓 성공 금지 — 빨간 경고·실제 사유·모달 → 복원 등록 시 카드 성공 갱신 + oosBacktest 첨부', { timeout: 60000 }, async () => {
  const server = await startServer();
  const browser = await launchBrowser();
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, serviceWorkers: 'block' });
  await context.addInitScript(() => {
    window.__toasts = [];
    window.Notyf = function () {
      this.success = function (m) { window.__toasts.push({ type: 'success', text: String(m || '') }); };
      this.error = function (m) { window.__toasts.push({ type: 'error', text: String(m || '') }); };
      this.show = function (t, m) { window.__toasts.push({ type: t === 'error' ? 'error' : 'success', text: String(m || '') }); };
    };
  });
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', (error) => errors.push(String(error)));
  const store = createKv({});
  const env = { LEARNING_KV: store };
  const log = [];
  const dead = upgradedStrategy({
    name: '죽은 신호 업그레이드', rsiMin: 5, rsiMax: 10, volumeRatio: 0.5, buyBandPct: 0.5,
    stopLossPct: 1, sellTargetPct: 1, takeProfitPct: 2,
    entryConditions: ['RSI 과매도 구간에서 반전 양봉을 확인하고 매수한다.'],
    exitConditions: ['손절 -1%', '1차 +1% 익절'],
    coreLogic: 'RSI 과매도 반전 매매',
  });
  const optimize = optimizeResponse([candidate(1, '죽은 신호 업그레이드', dead)]);
  await routeWorkers(page, { env, log, optimize });
  try {
    await openApp(page, `http://127.0.0.1:${server.address().port}/`, log);
    await openOptimizer(page, log);

    const saveBtn = page.locator('#btOptCards .d-v3-box button.btn-ghost').first();
    await saveBtn.scrollIntoViewIfNeeded();
    // 클릭 직후(동기) 로딩 표시
    const loading = await page.evaluate(() => {
      const card = document.querySelector('#btOptCards .d-v3-box');
      const save = card.querySelector('button.btn-ghost');
      save.click();
      const fb = card.querySelector('.bt-opt-feedback');
      return { saveDisabled: save.disabled, saveText: save.textContent, fbText: fb ? fb.textContent : '' };
    });
    assert.equal(loading.saveDisabled, true);
    assert.match(loading.saveText, /⏳ 등록 전 점검·OOS 검증 중/);
    assert.match(loading.fbText, /등록 전 점검/);

    // preflight 차단 → [등록 전 점검] 모달 표시 (저장 POST 는 아직 0건)
    await waitFor(() => page.evaluate(() => !document.getElementById('intakeGateBackdrop').classList.contains('hidden')), 'intake gate modal open');
    await waitFor(async () => /보관함에 저장되지 않았습니다/.test((await cardInfo(page)).fbText || ''), 'blocked inline feedback');
    const blocked = await cardInfo(page);
    assert.match(blocked.fbText, /^⛔ 보관함에 저장되지 않았습니다 — 사유: .*죽은 신호/, '실제 사유 표시: ' + blocked.fbText);
    assert.match(blocked.fbText, /\[자동 복원 후 재검증·등록\]/);
    assert.equal(blocked.fbColor, 'var(--fg-red)', '차단 시 빨간 경고색');
    assert.equal(blocked.saveText, '💾 업그레이드 매매법 보관함 별도 저장', '차단 시 버튼을 "저장 완료"로 바꾸지 않는다');
    assert.equal(blocked.saveDisabled, false, '차단 시 버튼 재활성화(다시 시도 가능)');
    const optStatus = await page.evaluate(() => { const el = document.getElementById('btOptStatus'); return { cls: el.className, text: el.textContent }; });
    assert.match(optStatus.cls, /\berr\b/);
    assert.match(optStatus.text, /⛔ 보관함 저장 보류 — 등록 전 점검 차단: .*죽은 신호/);
    assert.equal(log.some((x) => x.path === '/api/strategies' && x.method === 'POST'), false, '차단 시 저장 POST 0건');
    assert.equal(log.some((x) => x.path === '/api/backtest' && x.body && x.body.mode === 'oos'), false, '차단 시 OOS 백테스트도 호출하지 않는다');
    await waitFor(() => page.evaluate(() => (window.__toasts || []).some((t) => t.type === 'error' && /저장 보류|등록 전 점검/.test(t.text))), 'error toast');
    assert.match(await page.locator('#intakeGateIssues').textContent(), /RSI_BAND_IMPOSSIBLE|STOP_LOSS_EQ_1|RR_BELOW_1/);

    // [자동 복원 후 재검증·등록] → 복원 재검증 → OOS 백테스트 → oosBacktest 첨부해 저장 → 카드 성공 갱신
    await page.locator('#intakeRepairBtn').click();
    await waitFor(() => page.evaluate(() => document.getElementById('intakeGateBackdrop').classList.contains('hidden')), 'gate modal closed after repair', 10000);
    await waitFor(() => log.some((x) => x.path === '/api/strategies' && x.method === 'POST' && x.status === 200), 'saved POST after repair', 10000);

    const saveReq = log.find((x) => x.path === '/api/strategies' && x.method === 'POST');
    const savedBody = JSON.parse(saveReq.raw);
    assert.ok(savedBody.oosBacktest, '저장 payload 에 oosBacktest 첨부');
    assert.equal(savedBody.oosBacktest.mode, 'oos');
    assert.equal(savedBody.oosBacktest.verdict, 'ADOPT');
    assert.equal(savedBody.category, '업그레이드 검증');
    const oosIdx = log.findIndex((x) => x.path === '/api/backtest' && x.body && x.body.mode === 'oos');
    const saveIdx = log.findIndex((x) => x.path === '/api/strategies' && x.method === 'POST');
    assert.ok(oosIdx >= 0 && saveIdx > oosIdx, 'OOS 백테스트 → 저장 순서');

    await waitFor(async () => /보관함 \[업그레이드 검증\] 저장 완료/.test((await cardInfo(page)).fbText || ''), 'card updated after modal save', 6000);
    const after = await cardInfo(page);
    assert.match(after.fbText, /^✅ 보관함 \[업그레이드 검증\] 저장 완료 \(원본 보존\) · OOS 통과\(ADOPT\)/);
    assert.equal(after.fbColor, 'var(--fg-green)');
    assert.equal(after.saveText, '✅ 보관함 저장 완료');
    assert.equal(after.saveDisabled, true, '저장 완료 후 중복 저장 방지');
    const stored = JSON.parse(store.data.get('saved_strategies') || '[]');
    assert.equal(stored.length, 1);
    assert.equal(stored[0].category, '업그레이드 검증');
    assert.equal(stored[0].oosGate && stored[0].oosGate.verdict, 'ADOPT', '서버 보관함 항목에 OOS 판정 기록');
    assert.equal(stored[0].intakeGate && stored[0].intakeGate.oosVerdict, 'ADOPT');
    assert.ok(stored[0].strategy.stopLossPct === 5, '복원된 손절 5% 로 저장');
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
    server.close();
  }
});

// ─────────────────────────────────────────────────────────────────────────────
test('390px 💾 별도 저장(정적 통과): preflight → OOS 백테스트(oosBacktest 첨부) → 저장, OOS FAIL 이면 [HOLD·관찰] 격리 안내', { timeout: 60000 }, async () => {
  const server = await startServer();
  const browser = await launchBrowser();
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, serviceWorkers: 'block' });
  await context.addInitScript(() => {
    window.__toasts = [];
    window.Notyf = function () {
      this.success = function (m) { window.__toasts.push({ type: 'success', text: String(m || '') }); };
      this.error = function (m) { window.__toasts.push({ type: 'error', text: String(m || '') }); };
      this.show = function (t, m) { window.__toasts.push({ type: t === 'error' ? 'error' : 'success', text: String(m || '') }); };
    };
  });
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', (error) => errors.push(String(error)));
  const store = createKv({});
  const env = { LEARNING_KV: store };
  const log = [];
  const optimize = optimizeResponse([candidate(1, '60일선 상승 레짐 + ATR 손절', upgradedStrategy())]);
  await routeWorkers(page, { env, log, optimize, oos: OOS_FAIL });
  try {
    await openApp(page, `http://127.0.0.1:${server.address().port}/`, log);
    await openOptimizer(page, log);

    const saveBtn = page.locator('#btOptCards .d-v3-box button.btn-ghost').first();
    await saveBtn.scrollIntoViewIfNeeded();
    await saveBtn.click();

    await waitFor(() => log.some((x) => x.path === '/api/strategies' && x.method === 'POST' && x.status === 200), 'saved POST', 10000);
    await waitFor(async () => /보관함 \[/.test((await cardInfo(page)).fbText || ''), 'save done inline feedback', 6000);

    // 순서: preflight → OOS 백테스트(mode oos) → POST 저장
    const preIdx = log.findIndex((x) => x.path === '/api/strategies/preflight' && x.method === 'POST');
    const oosIdx = log.findIndex((x) => x.path === '/api/backtest' && x.body && x.body.mode === 'oos');
    const saveIdx = log.findIndex((x) => x.path === '/api/strategies' && x.method === 'POST');
    assert.ok(preIdx >= 0 && oosIdx > preIdx && saveIdx > oosIdx, `preflight(${preIdx}) → oos(${oosIdx}) → save(${saveIdx})`);

    const saveReq = log.find((x) => x.path === '/api/strategies' && x.method === 'POST');
    const savedBody = JSON.parse(saveReq.raw);
    assert.ok(savedBody.oosBacktest, '저장 payload 에 oosBacktest 첨부');
    assert.equal(savedBody.oosBacktest.pf, 0.82);
    assert.equal(savedBody.oosBacktest.verdict, 'FAIL');

    // FAIL → 서버가 [HOLD·관찰] 격리 저장(실주문 차단) → 인라인·상태줄에 격리 안내
    const done = await cardInfo(page);
    assert.match(done.fbText, /^✅ 보관함 \[HOLD·관찰\] 저장 완료 \(원본 보존\) · 🔴 OOS 검증 실패\(FAIL\)/);
    assert.match(done.fbText, /격리 저장/);
    assert.equal(done.fbColor, 'var(--fg-amber)');
    assert.equal(done.saveText, '✅ 보관함 저장 완료');
    assert.equal(done.saveDisabled, true);

    const stored = JSON.parse(store.data.get('saved_strategies') || '[]');
    assert.equal(stored.length, 1);
    assert.equal(stored[0].category, 'HOLD·관찰');
    assert.equal(stored[0].observationOnly, true);
    assert.equal(stored[0].oosGate && stored[0].oosGate.verdict, 'FAIL');
    assert.equal(stored[0].intakeGate && stored[0].intakeGate.oosVerdict, 'FAIL');
    const optStatus = await page.evaluate(() => { const el = document.getElementById('btOptStatus'); return { cls: el.className, text: el.textContent }; });
    assert.match(optStatus.text, /HOLD·관찰/);
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
    server.close();
  }
});
