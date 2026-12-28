// v22.5 🧪 매매법 메이커 v1 — 390px 모바일 Playwright UI 테스트
// 브라우저의 Worker 요청은 실제 Worker 코드(worker.fetch) + 인메모리 KV 로 그대로 처리한다
// (라이브 KV·라이브 Worker·실제 Arena API 에는 아무것도 쓰지 않는다 — Arena 는 fetch 모의).
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import worker from '../workers/yt-strategy-extractor/src/index.js';

const ROOT = process.cwd();
const SHOT_DIR = process.env.MAKER_SHOT_DIR || '/workspace/reports/strategy-maker-v1-2026-12-27';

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
    const libs = await sparticuz.default.inflate(path.resolve(packageDir, '../bin/al2023.tar.br'));
    process.env.LD_LIBRARY_PATH = [path.join(libs, 'lib'), process.env.LD_LIBRARY_PATH].filter(Boolean).join(':');
    return chromium.launch({ executablePath: binary, args: sparticuz.default.args, headless: true });
  } catch (error) {
    if (error && error.code !== 'ERR_MODULE_NOT_FOUND') throw error;
    return chromium.launch({ headless: true });
  }
}

function createKv(initial = {}) {
  const data = new Map(Object.entries(initial).map(([k, v]) => [k, typeof v === 'string' ? v : JSON.stringify(v)]));
  const writes = [];
  return {
    data, writes,
    async get(k) { return data.has(k) ? data.get(k) : null; },
    async put(k, v) { writes.push(k); data.set(k, v); },
  };
}

function arenaChatResponse(content, model = 'claude-opus-5-6', cost = 0.015) {
  return new Response(JSON.stringify({
    id: 'chatcmpl-ui-test', object: 'chat.completion', model,
    choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content } }],
    usage: { prompt_tokens: 800, completion_tokens: 350, total_tokens: 1150, cost },
  }), { status: 200, headers: { 'Content-Type': 'application/json' } });
}

const ARENA_CANDIDATE = {
  name: 'Arena RSI 추세 눌림 가설', summary: 'RSI 과매도 + 추세 필터 + ATR 손절', coreLogic: 'RSI 30~55 과매도 반등을 60일선 상승 레짐에서만 진입하고 ATR로 손절한다.',
  maRule: 'PRICE_NEAR_MA20', rsiMin: 30, rsiMax: 55, volumeRatio: 1.5, buyBandPct: 1.5,
  stopLossPct: 4.0, sellTargetPct: 7.0, takeProfitPct: 13.0,
  entryConditions: ['RSI 30~55 과매도 반등 신호', '20일선 ±1.5% 눌림목에서 양봉 확인'],
  exitConditions: ['손절 -4%', '1차 목표 +7%에서 50% 분할 익절', '최종 목표 +13% 청산'],
  avoidConditions: ['하락 추세 추격 매수 금지'], positionSizing: '2회 분할',
  patterns: ['rsi_oversold', 'sma200_filter', 'atr_stop'], quantFilters: { regime60: true, splitBreakeven: true, atrDynamic: true, trailPct: 3 },
  rationale: '추세 필터와 ATR 손절로 하락장 손실을 줄이는 변형 가설',
};

/** 브라우저의 workers.dev 요청을 실제 Worker 코드 + 인메모리 KV 로 처리한다. */
async function routeWorkers(page, { env, log }) {
  await page.route('**/*', async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.hostname === '127.0.0.1') return route.continue();
    if (url.hostname.endsWith('.workers.dev')) {
      const headers = { 'access-control-allow-origin': '*', 'access-control-allow-methods': 'GET, POST, PATCH, DELETE, OPTIONS', 'access-control-allow-headers': 'Content-Type, Authorization', 'content-type': 'application/json' };
      if (request.method() === 'OPTIONS') return route.fulfill({ status: 204, headers });
      if (url.hostname.startsWith('toss-strategy-scanner')) {
        if (url.pathname === '/api/scan') return route.fulfill({ status: 200, headers, body: JSON.stringify({ results: [] }) });
        return route.fulfill({ status: 200, headers, body: JSON.stringify({ ok: true, status: 'ok' }) });
      }
      const reqHeaders = new Headers();
      if (request.headers()['content-type']) reqHeaders.set('content-type', request.headers()['content-type']);
      if (request.headers()['authorization']) reqHeaders.set('authorization', request.headers()['authorization']);
      const method = request.method();
      const init = { method, headers: reqHeaders };
      if (method !== 'GET' && method !== 'HEAD') init.body = request.postData() || undefined;
      const out = await worker.fetch(new Request(url.href, init), env);
      const text = await out.text();
      if (log) log.push({ path: url.pathname, method, status: out.status, body: text.slice(0, 400) });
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

async function waitFor(fn, label, timeout = 12000) {
  const start = Date.now();
  while (Date.now() - start < timeout) {
    if (await fn()) return;
    await new Promise((r) => setTimeout(r, 60));
  }
  throw new Error('waitFor timeout: ' + label);
}

async function dumpMakerState(page) {
  return page.evaluate(() => ({
    status: (document.getElementById('makerStatus') || {}).textContent || '',
    saveStatus: (document.getElementById('makerSaveStatus') || {}).textContent || '',
    detail: (document.getElementById('makerPipelineDetail') || {}).textContent || '',
    pipelineSteps: document.querySelectorAll('#makerPipeline .maker-step').length,
    resultHidden: document.getElementById('makerResult') ? document.getElementById('makerResult').classList.contains('hidden') : null,
    rankCount: document.querySelectorAll('#makerRankList .maker-rank-item').length,
    skillPill: (document.getElementById('makerSkillLevelPill') || {}).textContent || '',
  }));
}

async function overflowInfo(page) {
  return page.evaluate(() => ({
    scrollWidth: document.documentElement.scrollWidth,
    innerWidth: window.innerWidth,
    bodyScrollWidth: document.body.scrollWidth,
  }));
}

async function runMaker(page, mode = 'fast', prompt = 'RSI 매매법 만들어줘') {
  await page.locator('#makerPromptInput').fill(prompt);
  if (mode === 'arena') await page.locator('#makerArenaBtn').click();
  else await page.locator('#makerGenerateBtn').click();
  await waitFor(async () => page.locator('#makerResult').evaluate((el) => !el.classList.contains('hidden')), 'makerResult visible', 15000);
  await waitFor(async () => (await page.locator('#makerPipeline .maker-step').count()) >= 4, 'pipeline steps', 4000).catch(async (e) => {
    throw new Error(e.message + ' :: ' + JSON.stringify(await dumpMakerState(page)));
  });
}

// ─────────────────────────────────────────────────────────────────────────────
test('390px: 매매법 메이커 탭 → "RSI 매매법 만들어줘" → 진행바 → 후보 5종 → Before/After → 자가 성장 카드 + 콘솔에러 0 + 가로넘침 0', { timeout: 60000 }, async () => {
  fs.mkdirSync(SHOT_DIR, { recursive: true });
  const server = await startServer();
  const browser = await launchBrowser();
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, serviceWorkers: 'block' });
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', (error) => errors.push(String(error)));
  // 기존 앱의 배경 호출(/api/auto-trade/rules 428, 메이커와 무관)은 제외하고 메이커 관련 콘솔 오류만 수집한다.
  page.on('console', (msg) => { if (msg.type() === 'error' && !/status of 428/.test(msg.text())) errors.push('console:' + msg.text()); });
  const store = createKv({});
  const env = { LEARNING_KV: store };
  const log = [];
  await routeWorkers(page, { env, log });
  try {
    await openApp(page, `http://127.0.0.1:${server.address().port}/`);
    // 하단 모바일 탭에 메이커 탭이 있고 클릭하면 메이커 섹션이 보인다.
    await page.locator('.mobile-bottom-nav [data-tab-target="maker"]').click();
    await waitFor(async () => page.locator('#makerCard').isVisible(), 'maker card visible');
    assert.equal(await page.locator('#makerPromptInput').getAttribute('placeholder'), '예: RSI 매매법 만들어줘');
    assert.equal(await page.locator('#makerGenerateBtn').isVisible(), true);
    assert.equal(await page.locator('#makerArenaBtn').isVisible(), true);
    assert.equal(await page.locator('[data-maker-example]').count() >= 4, true);
    assert.equal(await page.locator('[data-maker-toggle]').count(), 3);
    assert.equal(await page.locator('#makerMarketToggle').isVisible(), true);

    await runMaker(page, 'fast', 'RSI 매매법 만들어줘');

    // 진행바 4단계가 모두 완료 표시
    const steps = await page.locator('#makerPipeline .maker-step').evaluateAll((els) => els.map((el) => ({ id: el.getAttribute('data-step'), done: el.classList.contains('is-done'), cls: el.className })));
    assert.deepEqual(steps.map((s) => s.id), ['intent', 'candidates', 'validate', 'rank']);
    assert.ok(steps.every((s) => s.done), JSON.stringify(steps));
    const detail = await page.locator('#makerPipelineDetail').textContent();
    assert.match(detail || '', /완료/);

    // 해설 + Before/After
    const explain = await page.locator('#makerExplanation').textContent();
    assert.match(explain, /실측 승률 아님/);
    assert.match(explain, /OOS/);
    const beforeText = await page.locator('#makerBeforeCard').textContent();
    const afterText = await page.locator('#makerAfterCard').textContent();
    assert.match(beforeText, /BEFORE/);
    assert.match(beforeText, /손익비/);
    assert.match(afterText, /AFTER/);
    assert.match(afterText, /OOS 검증 필요/);
    assert.match(afterText, /STATIC_VALID_NEEDS_OOS/);
    assert.match(await page.locator('#makerImproveList').textContent(), /손익비/);
    assert.match(await page.locator('#makerHonestNote').textContent(), /OOS 검증 필요/);

    // 후보 5종 랭킹
    const rankCount = await page.locator('#makerRankList .maker-rank-item').count();
    assert.equal(rankCount, 5);
    const winner = page.locator('#makerRankList .maker-rank-item.is-winner');
    assert.equal(await winner.count(), 1);
    const winnerKind = await winner.getAttribute('data-kind');
    assert.equal(winnerKind, 'variant_regime');
    const scores = await page.locator('#makerRankList .maker-rank-item').evaluateAll((els) => els.map((el) => Number(el.getAttribute('data-score'))));
    for (let i = 1; i < scores.length; i += 1) assert.ok(scores[i - 1] >= scores[i], '점수 내림차순');
    assert.equal(await page.locator('#makerRankList [data-maker-save]').count(), 5);
    assert.equal(await page.locator('#makerRankList [data-maker-reject]').count(), 5);

    // 자가 성장 스킬 카드
    const skillPill = await page.locator('#makerSkillLevelPill').textContent();
    assert.match(skillPill, /Lv 1/);
    assert.match(skillPill, /누적 1회/);
    const skillSum = await page.locator('#makerSkillSummary').textContent();
    assert.match(skillSum, /누적 실행 1회/);
    assert.match(skillSum, /저장 0회/);
    const blockedText = await page.locator('#makerSkillBlocked').textContent();
    assert.match(blockedText, /1% 초근접 손절/);
    assert.match(blockedText, /목표=손절/);
    assert.match(blockedText, /RSI 불가/);

    // 가로 넘침 없음
    const ov = await overflowInfo(page);
    assert.ok(ov.scrollWidth <= ov.innerWidth + 2, JSON.stringify(ov));
    assert.ok(ov.bodyScrollWidth <= ov.innerWidth + 2, JSON.stringify(ov));

    // Worker 로그 확인: fast 모드 generate 만 호출, KV 는 maker_skill_state_v1 만 쓰기
    assert.ok(log.some((x) => x.path === '/api/maker/generate' && x.method === 'POST' && x.status === 200));
    assert.deepEqual(store.writes, ['maker_skill_state_v1']);

    // 스크린샷 2장 (결과 전체 + Before/After)
    await page.locator('#makerCard').evaluate((el) => window.scrollTo(0, el.getBoundingClientRect().top + window.scrollY - 250));
    await page.waitForTimeout(200);
    await page.screenshot({ path: path.join(SHOT_DIR, '01-maker-result-390.png'), fullPage: false });
    await page.locator('#makerVsGrid').evaluate((el) => window.scrollTo(0, el.getBoundingClientRect().top + window.scrollY - 250));
    await page.waitForTimeout(200);
    await page.screenshot({ path: path.join(SHOT_DIR, '02-maker-before-after-390.png'), fullPage: false });

    // [보관함에 저장] → 기존 v22.4 입구게이트 preflight → /api/strategies 저장 → 스킬 피드백(save)
    await winner.locator('[data-maker-save]').click();
    await waitFor(() => store.data.has('saved_strategies'), 'saved_strategies 저장', 12000);
    await waitFor(async () => /보관함에 저장됨/.test(await page.locator('#makerSaveStatus').textContent()), '저장 상태 문구', 12000);
    await waitFor(async () => JSON.parse(store.data.get('maker_skill_state_v1')).saves === 1, '스킬 원장 저장 반영', 12000);
    const saved = JSON.parse(store.data.get('saved_strategies'));
    assert.equal(saved.length, 1);
    assert.equal(saved[0].strategy.name, saved[0].name);
    assert.equal(saved[0].strategy.sourceType, 'maker');
    assert.equal(saved[0].strategy.maker.kind, 'variant_regime');
    assert.equal(saved[0].strategy.maker.validationStatus, 'STATIC_VALID_NEEDS_OOS');
    assert.equal(saved[0].qualityReport.validationStatus, 'STATIC_VALID_NEEDS_OOS');
    assert.equal(saved[0].intakeGate.grade, 'A');
    assert.equal(saved[0].intakeGate.repaired, false);
    const saveStatusText = await page.locator('#makerSaveStatus').textContent();
    assert.match(saveStatusText, /등급 A/);
    assert.match(saveStatusText, /STATIC_VALID_NEEDS_OOS/);
    const preflightIdx = log.findIndex((x) => x.path === '/api/strategies/preflight' && x.method === 'POST');
    const saveIdx = log.findIndex((x) => x.path === '/api/strategies' && x.method === 'POST' && x.status === 200);
    assert.ok(preflightIdx >= 0 && saveIdx > preflightIdx, 'preflight → 저장 순서');
    assert.ok(log.some((x) => x.path === '/api/maker/feedback' && x.status === 200), '저장 피드백 전송');

    // 스킬 대시보드가 저장 피드백으로 갱신된다.
    await waitFor(async () => /저장 1회/.test(await page.locator('#makerSkillSummary').textContent()), '스킬 저장 1회 갱신', 8000);
    const topText = await page.locator('#makerSkillTop').textContent();
    assert.match(topText, /승자 패턴/);
    assert.match(topText, /하락장·고변동성 휴식 스위치/);
    const skillState = JSON.parse(store.data.get('maker_skill_state_v1'));
    assert.equal(skillState.saves, 1);
    assert.equal(skillState.patterns.regime_switch.weight, 0.25);
    assert.equal(skillState.patterns.regime_switch.saves, 1);

    await page.locator('#makerSkillBox').scrollIntoViewIfNeeded();
    await page.screenshot({ path: path.join(SHOT_DIR, '03-maker-skill-dashboard-390.png'), fullPage: false });

    // 기각 피드백 버튼(2위 후보) → /api/maker/feedback reject
    const second = page.locator('#makerRankList .maker-rank-item').nth(1);
    const fbBefore = log.filter((x) => x.path === '/api/maker/feedback').length;
    await second.locator('[data-maker-reject]').click();
    await waitFor(() => log.filter((x) => x.path === '/api/maker/feedback' && x.method === 'POST').length > fbBefore, 'reject feedback 호출', 8000);
    await waitFor(async () => /기각했습니다/.test(await page.locator('#makerSaveStatus').textContent()), '기각 상태 문구', 8000);
    await waitFor(async () => /기각 1회/.test(await page.locator('#makerSkillSummary').textContent()), '스킬 기각 1회 갱신', 8000);
    const afterReject = JSON.parse(store.data.get('maker_skill_state_v1'));
    assert.equal(afterReject.rejects, 1);
    assert.ok(afterReject.patterns.atr_stop.weight < 0, '기각 패턴 감점');

    // 저장 이후에도 가로 넘침 없음 · 콘솔 오류 0
    const ov2 = await overflowInfo(page);
    assert.ok(ov2.scrollWidth <= ov2.innerWidth + 2, JSON.stringify(ov2));
    assert.deepEqual(errors, [], '콘솔/페이지 오류 없음');
  } finally {
    await browser.close();
    server.close();
  }
});

test('390px: 토글 칩(ATR 손절·US 전환) → 재생성 시 승자가 variant_atr 로 바뀌고 Arena 버튼은 키 없으면 정직 폴백한다', { timeout: 60000 }, async () => {
  const server = await startServer();
  const browser = await launchBrowser();
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, serviceWorkers: 'block' });
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', (error) => errors.push(String(error)));
  // 기존 앱의 배경 호출(/api/auto-trade/rules 428, 메이커와 무관)은 제외하고 메이커 관련 콘솔 오류만 수집한다.
  page.on('console', (msg) => { if (msg.type() === 'error' && !/status of 428/.test(msg.text())) errors.push('console:' + msg.text()); });
  const store = createKv({});
  const env = { LEARNING_KV: store };
  const log = [];
  await routeWorkers(page, { env, log });
  try {
    await openApp(page, `http://127.0.0.1:${server.address().port}/`);
    await page.locator('.mobile-bottom-nav [data-tab-target="maker"]').click();
    await waitFor(async () => page.locator('#makerCard').isVisible(), 'maker card visible');

    // 토글 칩 ON + 시장 US 전환
    await page.locator('#makerToggleAtr').click();
    assert.equal(await page.locator('#makerToggleAtr').getAttribute('aria-pressed'), 'true');
    await page.locator('#makerMarketToggle').click();
    assert.match(await page.locator('#makerMarketToggle').textContent(), /US/);

    await runMaker(page, 'fast', '미국 나스닥 RSI 매매법 만들어줘');
    const winner = page.locator('#makerRankList .maker-rank-item.is-winner');
    assert.equal(await winner.getAttribute('data-kind'), 'variant_atr');
    const meta = await page.locator('#makerMetaChips').textContent();
    assert.match(meta, /시장: US/);
    assert.match(meta, /ATR 손절 ON/);
    const afterText = await page.locator('#makerAfterCard').textContent();
    assert.match(afterText, /0\.23%/);

    // Arena 버튼 — ARENA_API_KEY 없음 → 0원 빠른 설계 폴백 + 사유 표시
    await page.locator('#makerArenaBtn').click();
    await waitFor(async () => /Arena 미사용/.test(await page.locator('#makerStatus').textContent()), 'Arena 폴백 상태', 15000);
    const status = await page.locator('#makerStatus').textContent();
    assert.match(status, /ARENA_API_KEY 미설정/);
    assert.match(status, /0원 빠른 설계 결과로 폴백/);
    const steps = await page.locator('#makerPipeline .maker-step').evaluateAll((els) => els.map((el) => ({ id: el.getAttribute('data-step'), skipped: el.classList.contains('is-skipped') })));
    assert.ok(steps.some((s) => s.id === 'arena' && s.skipped));
    assert.equal(await page.locator('#makerRankList .maker-rank-item').count(), 5);
    const ov = await overflowInfo(page);
    assert.ok(ov.scrollWidth <= ov.innerWidth + 2, JSON.stringify(ov));
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
    server.close();
  }
});

test('390px: ✨ Arena 상위모델 정밀 설계 — 성공 시 가설이 합류해 후보 6종·비용 표시, 실패 시 fast 폴백', { timeout: 60000 }, async () => {
  const server = await startServer();
  const browser = await launchBrowser();
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, serviceWorkers: 'block' });
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', (error) => errors.push(String(error)));
  // 기존 앱의 배경 호출(/api/auto-trade/rules 428, 메이커와 무관)은 제외하고 메이커 관련 콘솔 오류만 수집한다.
  page.on('console', (msg) => { if (msg.type() === 'error' && !/status of 428/.test(msg.text())) errors.push('console:' + msg.text()); });
  const store = createKv({});
  const env = { LEARNING_KV: store, ARENA_API_KEY: 'test-arena-key' };
  const log = [];
  await routeWorkers(page, { env, log });

  // Worker(노드 프로세스) 내부의 Arena 호출만 모의 응답으로 가로챈다(다른 fetch 는 원본 유지).
  const originalFetch = globalThis.fetch;
  let arenaCalls = 0;
  globalThis.fetch = async (input, init = {}) => {
    const raw = typeof input === 'string' ? input : (input.url || String(input));
    let host = '';
    try { host = new URL(raw).hostname; } catch { host = ''; }
    if (host === 'api.arena.ai') {
      arenaCalls += 1;
      return arenaChatResponse(JSON.stringify({ candidates: [ARENA_CANDIDATE] }), 'claude-opus-5-6', 0.015);
    }
    return originalFetch(input, init);
  };
  try {
    await openApp(page, `http://127.0.0.1:${server.address().port}/`);
    await page.locator('.mobile-bottom-nav [data-tab-target="maker"]').click();
    await waitFor(async () => page.locator('#makerCard').isVisible(), 'maker card visible');
    await runMaker(page, 'arena', 'RSI 매매법 만들어줘');

    assert.equal(arenaCalls, 1, 'Arena 호출은 버튼 클릭 시 1회');
    await waitFor(async () => /Arena 정밀 설계 완료/.test(await page.locator('#makerStatus').textContent()), 'Arena 성공 상태', 8000);
    const status = await page.locator('#makerStatus').textContent();
    assert.match(status, /claude-opus-5-6/);
    assert.match(status, /가설 1종/);
    assert.match(status, /0\.015/);
    assert.equal(await page.locator('#makerRankList .maker-rank-item').count(), 6, '결정론 5종 + Arena 가설 1종');
    const arenaCard = page.locator('#makerRankList .maker-rank-item[data-kind="arena_hypothesis"]');
    assert.equal(await arenaCard.count(), 1);
    assert.match(await arenaCard.textContent(), /Arena claude-opus-5-6 가설/);
    assert.match(await page.locator('#makerMetaChips').textContent(), /Arena claude-opus-5-6 가설 1종 합류/);
    const steps = await page.locator('#makerPipeline .maker-step').evaluateAll((els) => els.map((el) => ({ id: el.getAttribute('data-step'), done: el.classList.contains('is-done'), skipped: el.classList.contains('is-skipped') })));
    assert.ok(steps.some((s) => s.id === 'arena' && s.done && !s.skipped));
    const ov = await overflowInfo(page);
    assert.ok(ov.scrollWidth <= ov.innerWidth + 2, JSON.stringify(ov));
    assert.deepEqual(errors, []);
  } finally {
    globalThis.fetch = originalFetch;
    await browser.close();
    server.close();
  }
});
