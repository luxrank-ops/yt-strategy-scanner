// v22.7 보유종목 정밀 재분석 ‘결과보기’ 버튼(반짝임)·결과 모달 — 390px 모바일 Playwright 검증
// 브라우저의 Extractor Worker 요청은 실제 Worker 코드(worker.fetch) + 인메모리 KV로 처리하고,
// Scanner Worker 의 정밀 분석(/api/analyze-stock)만 결정론적 테스트 응답으로 대체한다(라이브 KV·Worker 무변경).
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import worker from '../workers/yt-strategy-extractor/src/index.js';

const ROOT = process.cwd();
const SHOT_DIR = process.env.PORTFOLIO_REANALYZE_SHOT_DIR || '/workspace/reports/portfolio-reanalyze-2026-12-28';

const HOLDINGS = [
  {
    id: 'hold_hvm_1', name: '에이치브이엠', code: '', symbol: '', market: 'KR',
    avgPrice: 116512, quantity: 429, targetPrice: 0, stopLoss: 0,
    strategyName: '20일선 눌림목 스윙', memo: '1차 분할 30% 진입', boughtAt: '2026-12-20',
  },
  {
    id: 'hold_samsung_2', name: '삼성전자', code: '005930', symbol: '005930', market: 'KR',
    avgPrice: 72500, quantity: 10, targetPrice: 78000, stopLoss: 70000,
    strategyName: '20일선 눌림목 스윙', boughtAt: '2026-12-15',
  },
];

const SERVER_STRATEGIES = [
  {
    id: 'st_swing_1', name: '20일선 눌림목 스윙', title: '20일선 눌림목 스윙', category: '눌림목/스윙',
    memo: '상승 추세 20일선 눌림목 매수',
    strategy: { name: '20일선 눌림목 스윙', market: 'KR', maRule: 'PRICE_NEAR_MA20', rsiMin: 40, rsiMax: 62, volumeRatio: 1.3, stopLossPct: 4.5, sellTargetPct: 8.5, takeProfitPct: 16 },
    updatedAt: '2026-12-27T10:00:00.000Z',
  },
];

const HVM_ANALYZE_RESPONSE = {
  ok: true,
  service: 'toss-strategy-scanner',
  version: 'v22.7-test',
  analyzedAt: '2026-12-28T06:30:00.000Z',
  source: 'yahoo-finance-live',
  note: '기술적 지표 기반 학습·참고용이며 투자 권유가 아닙니다.',
  stock: {
    code: '', symbol: '', name: '에이치브이엠', market: 'KR', exchange: 'KOSDAQ', sector: '2차전지',
    price: 124500, changePct: 3.42,
    regime: '20일선 위 추세 유지 · RSI 중립', regimeTone: 'bull',
    diagnosticNotes: ['5일선 > 20일선 정배열 유지', '거래량 1.6배 동반 상승', '볼린저 %B 64% — 상단 여유'],
    candlePatterns: ['장대양봉'],
    tossUrl: '',
    indicators: {
      sma5: 120100, sma20: 115200, sma60: 108500, sma120: 99100, distMa20: 8.07,
      rsi: 56.4, stochK: 62.1, stochD: 55.3, macd: '상승', adx: 24.8, cci: 88.2,
      bbPctB: 0.64, bbLower: 109800, bbUpper: 130400, volumeRatio: 1.62, distVwap20: 3.1,
      obvTrend: '상승', support20: 111000, resistance20: 131000, atr: 6100, atrPct: 4.9,
      indicatorEngine: 'trading-signals',
    },
    supplyDemand: { verdict: '외국인·기관 동반 순매수 우위', foreign5d: 12000, institution5d: 8400, individual5d: -20400 },
    chart: [
      { date: '2026-12-24', open: 119000, high: 121500, low: 118000, close: 120400 },
      { date: '2026-12-26', open: 120400, high: 125000, low: 120000, close: 124500 },
    ],
  },
  macroAnalysis: null,
  evaluatedCount: 26,
  usedFallbackStrategies: false,
  bestMatch: {
    name: '20일선 눌림목 스윙', category: '눌림목/스윙', fitScore: 88, grade: 'A',
    actionVerdict: '적극 매수 타점 부합',
    matchedReasons: ['5일선 > 20일선 정배열 조건 충족', '20일선 대비 +8.1% 적정 구간', 'RSI(14) 56.4 — 매매법 범위 정확히 일치'],
    cautionReasons: ['단기 과열 가능성 — 분할 진입 권장'],
    plan: {
      buyLow: 120000, buyHigh: 124000, sellTarget: 132000, sellTargetPct: 8.5,
      takeProfit: 140000, takeProfitPct: 16, stopLoss: 117500, stopLossPct: 4.5,
      atrStopRef: 116000, rr: 2.1,
      splitEntries: [
        { step: '1차 진입 (30%)', price: 122000, desc: '현재가 부근 탐색 진입' },
        { step: '2차 진입 (40%)', price: 120500, desc: '매수밴드 하단 눌림 매수' },
      ],
    },
    strategy: {
      summary: '상승 추세에서 20일선 눌림목 분할 매수 후 1차·최종 목표 분할 익절',
      entryConditions: ['20일선 위 상승 추세', 'RSI 40~62 눌림 구간'],
      exitConditions: ['1차 +8.5% 절반 익절', '손절 -4.5% 이탈 시 전량 청산'],
      avoidConditions: ['20일선 아래 하락 추세'],
    },
    macroAdjustedPlan: null,
  },
  topMatches: null,
};
HVM_ANALYZE_RESPONSE.topMatches = [
  HVM_ANALYZE_RESPONSE.bestMatch,
  { name: '볼린저 하단 반등', category: '평균회귀', fitScore: 79, grade: 'A', actionVerdict: '분할 매수 관심', matchedReasons: ['볼린저 %B 64%'], cautionReasons: [], plan: { buyLow: 118000, buyHigh: 121000, sellTarget: 129000, sellTargetPct: 7, takeProfit: 136000, takeProfitPct: 13, stopLoss: 115000, stopLossPct: 3.5, rr: 2.0 }, strategy: { summary: '볼린저 밴드 하단 반등 매수' }, macroAdjustedPlan: null },
  { name: 'MACD 상승 추세 추종', category: '추세', fitScore: 74, grade: 'B', actionVerdict: '분할 매수 관심', matchedReasons: ['MACD 상승'], cautionReasons: [], plan: { buyLow: 121000, buyHigh: 124500, sellTarget: 133000, sellTargetPct: 6.5, takeProfit: 141000, takeProfitPct: 13, stopLoss: 117000, stopLossPct: 4.0, rr: 1.9 }, strategy: { summary: 'MACD 상승 모멘텀 추종' }, macroAdjustedPlan: null },
];

const SAMSUNG_ANALYZE_RESPONSE = {
  ok: true,
  service: 'toss-strategy-scanner',
  version: 'v22.7-test',
  analyzedAt: '2026-12-28T06:40:00.000Z',
  source: 'yahoo-finance-live',
  note: '<script>window.__xss=3</script> 참고용 고지',
  stock: {
    code: '005930', symbol: '005930.KS', name: '삼성전자', market: 'KR', exchange: 'KOSPI', sector: '반도체',
    price: 74200, changePct: -0.8,
    regime: '박스권 횡보', regimeTone: 'neutral',
    diagnosticNotes: ['<img src=x onerror="window.__xss=2">', '20일선 부근 등락 반복'],
    candlePatterns: ['도지'],
    tossUrl: '',
    indicators: {
      sma5: 74100, sma20: 73500, sma60: 72000, sma120: 70500, distMa20: 0.95,
      rsi: 51.2, stochK: 48.0, stochD: 52.0, macd: '중립', adx: 16.4, cci: 12.1,
      bbPctB: 0.52, bbLower: 70800, bbUpper: 76200, volumeRatio: 0.94, distVwap20: 0.2,
      obvTrend: '중립', support20: 72000, resistance20: 76500, atr: 1500, atrPct: 2.0,
      indicatorEngine: 'trading-signals',
    },
    supplyDemand: null,
    chart: [
      { date: '2026-12-24', open: 74000, high: 74800, low: 73500, close: 74400 },
      { date: '2026-12-26', open: 74400, high: 74700, low: 73800, close: 74200 },
    ],
  },
  macroAnalysis: null,
  evaluatedCount: 26,
  usedFallbackStrategies: false,
  topMatches: [
    {
      name: '박스권 저점 분할 매수', category: '박스권', fitScore: 77, grade: 'A', actionVerdict: '분할 매수 관심',
      matchedReasons: ['박스권 하단 부근'], cautionReasons: ['추세 미확립'],
      plan: { buyLow: 72500, buyHigh: 73800, sellTarget: 78000, sellTargetPct: 7.5, takeProfit: 82000, takeProfitPct: 13, stopLoss: 70800, stopLossPct: 3.5, rr: 2.0 },
      strategy: { summary: '박스권 저점 분할 매수 전략' }, macroAdjustedPlan: null,
    },
  ],
};
SAMSUNG_ANALYZE_RESPONSE.bestMatch = SAMSUNG_ANALYZE_RESPONSE.topMatches[0];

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

function staticOverrides() {
  return {
    'GET /api/portfolio': { ok: true, holdings: HOLDINGS },
    'GET /api/strategies': { ok: true, persisted: true, unlimited: true, strategies: SERVER_STRATEGIES, health: { total: 1, executable: 1, needs_params: 0 }, duplicates: { groups: 0, duplicateCount: 0 } },
    'GET /api/auto-trade/rules': { ok: true, kis: { mode: 'simulation', modeLabel: '안전 시뮬레이션 (계좌 미연동)', maskedAccount: '미연동' }, killSwitch: { active: false, reason: '' }, rules: [] },
    'GET /api/paper-trade': { ok: true, usdKrw: 1450, account: { initialSeedKrw: 10000000, cashKrw: 10000000, realizedPnlKrw: 0, wins: 0, losses: 0, positions: [], history: [] } },
    'GET /api/trade/status': { ok: true, usdKrw: 1450, usdKrwSource: 'fallback', kis: { mode: 'simulation', modeLabel: '안전 시뮬레이션 (계좌 미연동)', maskedAccount: '미연동' }, killSwitch: { active: false, reason: '' } },
    'GET /api/fvg-report/latest': { ok: true, hasReport: false, report: null, archive: [], config: { enableUs0630: false, scheduleLabel: '평일 매일 16:00 KST 자동 생성' } },
    'POST /api/hf/sentiment': { ok: false },
    'POST /api/hf/forecast': { ok: false },
  };
}

async function routeWorkers(page, { env, overrides, analyze }) {
  await page.route('**/*', async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.hostname === '127.0.0.1') return route.continue();
    if (url.hostname.endsWith('.workers.dev')) {
      const headers = { 'access-control-allow-origin': '*', 'access-control-allow-methods': 'GET, POST, PATCH, DELETE, OPTIONS', 'access-control-allow-headers': 'Content-Type, Authorization', 'content-type': 'application/json' };
      const method = request.method();
      if (method === 'OPTIONS') return route.fulfill({ status: 204, headers });
      if (url.hostname.startsWith('toss-strategy-scanner')) {
        if (url.pathname === '/api/analyze-stock' && method === 'POST') {
          let body = {};
          try { body = JSON.parse(request.postData() || '{}'); } catch (e) {}
          if (analyze) return analyze(route, headers, body);
          return route.fulfill({ status: 500, headers, body: JSON.stringify({ error: 'no_mock', message: 'analyze mock missing' }) });
        }
        if (url.pathname === '/api/scan') return route.fulfill({ status: 200, headers, body: JSON.stringify({ results: [] }) });
        return route.fulfill({ status: 200, headers, body: JSON.stringify({ ok: true, status: 'ok' }) });
      }
      const key = method + ' ' + url.pathname;
      if (overrides && Object.prototype.hasOwnProperty.call(overrides, key)) {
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

async function openApp(page, base) {
  await page.goto(base, { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => Boolean(window.__ytSecurity) && Boolean(window.__ytPortfolioReanalyzeBridge) && Boolean(window.__ytStrategyBridge) && Boolean(window.YTStrategyDuplicates));
  const securityClose = page.locator('#btnCloseSecModal');
  if (await securityClose.isVisible().catch(() => false)) await securityClose.click();
  await page.evaluate(() => window.__applyAppTab('portfolio', false));
  await waitFor(() => page.locator('#pfHoldingsList .pf-item').count().then((n) => n === 2), '2 holdings rendered');
}

test('390px: 보유종목 결과보기 버튼(빈 상태→⏳ 분석 중→✨ NEW 반짝임)→결과 모달→새로고침 유지→오류·재시도', { timeout: 120000 }, async () => {
  fs.mkdirSync(SHOT_DIR, { recursive: true });
  const server = await startServer();
  const browser = await launchBrowser();
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, serviceWorkers: 'block' });
  await context.addInitScript(({ holdings }) => {
    try {
      if (!localStorage.getItem('yt_scanner_portfolio_holdings_v10')) {
        localStorage.setItem('yt_scanner_portfolio_holdings_v10', JSON.stringify(holdings));
      }
    } catch (e) {}
  }, { holdings: HOLDINGS });
  const page = await context.newPage();
  const pageErrors = [];
  const consoleErrors = [];
  page.on('pageerror', (e) => pageErrors.push(String(e)));
  page.on('console', (msg) => { if (msg.type() === 'error') consoleErrors.push(msg.text()); });

  const analyzeState = { delayMs: 600, failQuery: null, calls: [] };
  const analyze = async (route, headers, body) => {
    analyzeState.calls.push(String(body.query || ''));
    if (analyzeState.delayMs) await new Promise((r) => setTimeout(r, analyzeState.delayMs));
    const q = String(body.query || '');
    if (analyzeState.failQuery && q === analyzeState.failQuery) {
      return route.fulfill({ status: 500, headers, body: JSON.stringify({ error: 'analysis_failed', message: '실시간 일봉 조회 실패(테스트)' }) });
    }
    const isSamsung = /005930|삼성/.test(q);
    return route.fulfill({ status: 200, headers, body: JSON.stringify(isSamsung ? SAMSUNG_ANALYZE_RESPONSE : HVM_ANALYZE_RESPONSE) });
  };

  const store = createKv({ saved_strategies: SERVER_STRATEGIES });
  const env = { LEARNING_KV: store };
  try {
    await routeWorkers(page, { env, overrides: staticOverrides(), analyze });
    await openApp(page, `http://127.0.0.1:${server.address().port}/`);

    const card1 = page.locator('#pfHoldingsList .pf-item[data-holding-key="hold_hvm_1"]');
    const card2 = page.locator('#pfHoldingsList .pf-item[data-holding-key="hold_samsung_2"]');

    // 1) 빈 괄호 `()` 숨김 + 버튼 순서 [🔍 정밀 재분석] [📊 결과보기] [삭제]
    const name1 = await card1.locator('.lib-item-name').textContent();
    assert.equal(name1, '에이치브이엠', '티커 없는 보유종목 이름에 빈 괄호가 없다');
    assert.equal(name1.includes('()'), false);
    assert.equal(await card2.locator('.lib-item-name').textContent(), '삼성전자 (005930)');
    const btnTexts = (await card1.locator('.lib-item-actions .btn').allTextContents()).map((t) => t.trim());
    assert.deepEqual(btnTexts, ['🔍 정밀 재분석', '📊 결과보기', '삭제']);

    const resBtn1 = card1.locator('.pf-result-btn');
    assert.equal(await resBtn1.getAttribute('data-re-state'), 'empty');
    assert.equal(await resBtn1.getAttribute('aria-disabled'), 'true');
    assert.ok((await resBtn1.getAttribute('class')).includes('is-empty'));
    await assertNoOverflow(page, '보유 카드 390px');

    // 결과 없음 상태에서 [📊 결과보기] 탭 → dead click 없이 안내 토스트 (aria-disabled 표시일 뿐 실제 탭은 동작)
    await resBtn1.click({ force: true });
    await waitFor(() => page.evaluate(() => { const h = document.getElementById('pfReToastHost'); return Boolean(h && h.textContent.includes('먼저 ‘정밀 재분석’을 실행해 주세요')); }), 'empty result toast');
    assert.equal(await page.locator('#pfReBackdrop').evaluate((el) => el.classList.contains('hidden')), true, '결과 없을 때 모달이 열리지 않는다');

    // 2) [🔍 정밀 재분석] → ⏳ 분석 중… (disabled, 강제 스크롤 없음) → 완료 시 ✨ 결과보기 NEW 반짝임
    analyzeState.delayMs = 750;
    await page.evaluate(() => { const h = document.getElementById('pfReToastHost'); if (h) h.innerHTML = ''; });
    const scrollBefore = await page.evaluate(() => window.scrollY);
    await card1.locator('.pf-re-run-btn').click();
    await page.waitForFunction(() => {
      const b = document.querySelector('#pfHoldingsList .pf-item[data-holding-key="hold_hvm_1"] .pf-re-run-btn');
      return Boolean(b && /⏳ 분석 중…/.test(b.textContent) && b.disabled);
    });
    assert.equal(await card1.getAttribute('data-re-state'), 'running');
    assert.equal(await page.evaluate(() => window.scrollY), scrollBefore, '카드에서 실행 시 정밀진단으로 강제 스크롤하지 않는다');
    assert.equal(await page.evaluate(() => document.body.getAttribute('data-active-tab')), 'portfolio', '탭 유지');

    await waitFor(() => page.locator('#pfHoldingsList .pf-item[data-holding-key="hold_hvm_1"] .pf-result-btn').getAttribute('data-re-state').then((s) => s === 'new'), 'result button NEW state');
    const resBtn1New = page.locator('#pfHoldingsList .pf-item[data-holding-key="hold_hvm_1"] .pf-result-btn');
    assert.match(await resBtn1New.textContent(), /✨ 결과보기/, '완료 후 버튼 라벨');
    assert.match(await resBtn1New.textContent(), /NEW/, 'NEW 배지');
    assert.ok((await resBtn1New.getAttribute('class')).includes('is-new'), 'is-new 클래스');
    assert.equal(await card1.evaluate((el) => el.classList.contains('is-result-new')), true, '카드 강조');
    assert.equal(await page.locator('#pfHoldingsList .pf-item[data-holding-key="hold_hvm_1"] .pf-re-run-btn').textContent(), '🔍 정밀 재분석');
    assert.equal(await page.locator('#pfHoldingsList .pf-item[data-holding-key="hold_hvm_1"] .pf-re-run-btn').isDisabled(), false);
    const animNew = await resBtn1New.evaluate((el) => getComputedStyle(el).animationName);
    assert.ok(animNew.includes('resultSparkle'), 'resultSparkle 애니메이션 활성: ' + animNew);
    assert.deepEqual(analyzeState.calls, ['에이치브이엠'], '보유종목 이름으로 정밀 분석 호출');

    const storedAfterDone = await page.evaluate(() => JSON.parse(localStorage.getItem('yt_portfolio_reanalyze_results_v1') || '{}'));
    const rec1 = storedAfterDone.hold_hvm_1;
    assert.ok(rec1, 'localStorage에 보유종목 결과 저장');
    assert.equal(rec1.status, 'done');
    assert.equal(rec1.isNew, true);
    assert.ok(rec1.analyzedAt, 'analysedAt 저장');
    assert.equal(rec1.snapshot.stock.name, '에이치브이엠');
    assert.equal(rec1.snapshot.matches[0].name, '20일선 눌림목 스윙');
    assert.equal(rec1.snapshot.matches[0].fitScore, 88);

    // prefers-reduced-motion: reduce → 반짝임 정지
    await page.emulateMedia({ reducedMotion: 'reduce' });
    assert.equal(await resBtn1New.evaluate((el) => getComputedStyle(el).animationName), 'none', 'reduced-motion에서 애니메이션 정지');
    await page.emulateMedia({ reducedMotion: 'no-preference' });

    await card1.scrollIntoViewIfNeeded();
    await page.screenshot({ path: path.join(SHOT_DIR, '01-holding-card-sparkling-btn-390.png'), fullPage: false });

    // 3) [✨ 결과보기 NEW] 탭 → 결과 모달 + isNew 해제(반짝임 중지, 버튼은 계속 활성)
    await resBtn1New.click();
    await waitFor(() => page.locator('#pfReBackdrop').evaluate((el) => !el.classList.contains('hidden')), 'result modal open');
    const modalText = await page.locator('#pfReBackdrop').textContent();
    assert.match(modalText, /에이치브이엠/);
    assert.match(modalText, /정밀 재분석 결과/);
    assert.match(modalText, /20일선 눌림목 스윙/);
    assert.match(modalText, /88점/);
    assert.match(modalText, /적극 매수 타점 부합/);
    assert.match(modalText, /120,000원 ~ 124,000원/);
    assert.match(modalText, /132,000원/);
    assert.match(modalText, /140,000원/);
    assert.match(modalText, /117,500원/);
    assert.match(modalText, /1 : 2\.1/);
    assert.match(modalText, /RSI 56\.4/);
    assert.match(modalText, /평단가/);
    assert.match(modalText, /116,512원/);
    assert.match(modalText, /429주/);
    assert.match(modalText, /평가손익/);
    assert.match(modalText, /2026-12-28 15:30:00 KST/);
    assert.match(modalText, /볼린저 하단 반등/);
    assert.equal(/\(\)/.test(await page.locator('#pfReTitle').textContent()), false, '모달 제목에도 빈 괄호 없음');
    assert.equal(await page.locator('#pfReBody').getAttribute('data-status'), 'done');
    assert.equal(await page.locator('#btnPfReRunAgain').isVisible(), true);
    assert.equal(await page.locator('#btnPfReGoAnalyze').isVisible(), true);
    assert.equal(await page.locator('#btnPfReCloseBottom').isVisible(), true);
    const modalOverflow = await page.evaluate(() => {
      const s = document.querySelector('#pfReBackdrop:not(.hidden) .pf-re-sheet');
      return { doc: document.documentElement.scrollWidth <= window.innerWidth + 2, sheet: s.scrollWidth <= s.clientWidth + 2 };
    });
    assert.deepEqual(modalOverflow, { doc: true, sheet: true }, '결과 모달 390px 가로 넘침 없음');

    const storedAfterOpen = await page.evaluate(() => JSON.parse(localStorage.getItem('yt_portfolio_reanalyze_results_v1') || '{}'));
    assert.equal(storedAfterOpen.hold_hvm_1.isNew, false, '열람 후 isNew=false');
    const resStateAfterOpen = await resBtn1New.getAttribute('data-re-state');
    assert.equal(resStateAfterOpen, 'ready');
    assert.equal((await resBtn1New.getAttribute('class')).includes('is-new'), false);
    assert.ok((await resBtn1New.getAttribute('class')).includes('is-ready'), '열람 후에도 밝게 활성');
    assert.equal(await resBtn1New.isDisabled(), false);
    assert.equal(await resBtn1New.getAttribute('aria-disabled'), null);
    assert.equal(await resBtn1New.evaluate((el) => getComputedStyle(el).animationName), 'none', '열람 후 반짝임 중지');
    assert.equal(await card1.evaluate((el) => el.classList.contains('is-result-new')), false);

    await page.screenshot({ path: path.join(SHOT_DIR, '02-holding-result-modal-390.png'), fullPage: false });

    // Escape 닫기 → 다시 열기 → 정밀진단 섹션으로 이동
    await page.keyboard.press('Escape');
    await waitFor(() => page.locator('#pfReBackdrop').evaluate((el) => el.classList.contains('hidden')), 'modal closed by Escape');
    await resBtn1New.click();
    await waitFor(() => page.locator('#pfReBackdrop').evaluate((el) => !el.classList.contains('hidden')), 'modal reopened');
    assert.match(await page.locator('#pfReBody').textContent(), /20일선 눌림목 스윙/);
    await page.locator('#btnPfReGoAnalyze').click();
    await waitFor(() => page.evaluate(() => document.body.getAttribute('data-active-tab') === 'analyze'), 'analyze tab active via modal');
    await waitFor(() => page.locator('#pfReBackdrop').evaluate((el) => el.classList.contains('hidden')), 'modal closed via go-analyze');
    assert.equal(await page.locator('#saQueryInput').inputValue(), '에이치브이엠');
    await waitFor(() => page.locator('#saResult').evaluate((el) => !el.classList.contains('hidden')), 'saResult rendered for holding');
    assert.match(await page.locator('#saResult').textContent(), /에이치브이엠/);

    // 4) 새로고침 후에도 저장된 결과가 유지되고 모달을 다시 열 수 있다(localStorage 영속)
    await page.evaluate(() => window.__applyAppTab('portfolio', false));
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => Boolean(window.__ytPortfolioReanalyzeBridge) && document.querySelectorAll('#pfHoldingsList .pf-item').length === 2);
    const securityClose2 = page.locator('#btnCloseSecModal');
    if (await securityClose2.isVisible().catch(() => false)) await securityClose2.click();
    await page.evaluate(() => window.__applyAppTab('portfolio', false));
    const card1Reloaded = page.locator('#pfHoldingsList .pf-item[data-holding-key="hold_hvm_1"]');
    await waitFor(() => card1Reloaded.locator('.pf-result-btn').getAttribute('data-re-state').then((s) => s === 'ready'), 'persisted ready state after reload');
    assert.equal(await card1Reloaded.locator('.pf-result-btn').evaluate((el) => getComputedStyle(el).animationName), 'none');
    await card1Reloaded.locator('.pf-result-btn').click();
    await waitFor(() => page.locator('#pfReBackdrop').evaluate((el) => !el.classList.contains('hidden')), 'modal after reload');
    assert.match(await page.locator('#pfReBody').textContent(), /20일선 눌림목 스윙/);
    assert.match(await page.locator('#pfReBody').textContent(), /116,512원/);
    await page.locator('#btnPfReCloseBottom').click();
    await waitFor(() => page.locator('#pfReBackdrop').evaluate((el) => el.classList.contains('hidden')), 'modal closed via bottom button');

    // 5) 오류 경로: 두 번째 보유종목 정밀 재분석 실패 → ⚠️ 결과보기(오류 배지) → 모달에 사유 → [🔄 다시 분석] 성공 → NEW
    analyzeState.delayMs = 150;
    analyzeState.failQuery = '005930';
    await card2.locator('.pf-re-run-btn').click();
    await waitFor(() => page.locator('#pfHoldingsList .pf-item[data-holding-key="hold_samsung_2"] .pf-result-btn').getAttribute('data-re-state').then((s) => s === 'error'), 'error state button');
    const errBtn = card2.locator('.pf-result-btn');
    assert.match(await errBtn.textContent(), /⚠️ 결과보기/);
    assert.match(await errBtn.textContent(), /오류/);
    await errBtn.click();
    await waitFor(() => page.locator('#pfReBackdrop').evaluate((el) => !el.classList.contains('hidden')), 'error modal open');
    assert.equal(await page.locator('#pfReBody').getAttribute('data-status'), 'error');
    assert.match(await page.locator('#pfReBody').textContent(), /실시간 일봉 조회 실패\(테스트\)/);
    await page.locator('#btnClosePfRe').click();
    await waitFor(() => page.locator('#pfReBackdrop').evaluate((el) => el.classList.contains('hidden')), 'error modal closed');

    analyzeState.failQuery = null;
    await errBtn.click();
    await waitFor(() => page.locator('#pfReBackdrop').evaluate((el) => !el.classList.contains('hidden')), 'error modal reopen');
    await page.locator('#btnPfReRunAgain').click();
    await waitFor(() => page.locator('#pfReBackdrop').evaluate((el) => el.classList.contains('hidden')), 'modal closed on rerun');
    await waitFor(() => page.locator('#pfHoldingsList .pf-item[data-holding-key="hold_samsung_2"] .pf-result-btn').getAttribute('data-re-state').then((s) => s === 'new'), 'second holding NEW after retry');
    const storedAfterRetry = await page.evaluate(() => JSON.parse(localStorage.getItem('yt_portfolio_reanalyze_results_v1') || '{}'));
    assert.equal(storedAfterRetry.hold_samsung_2.status, 'done');
    assert.equal(storedAfterRetry.hold_samsung_2.isNew, true);
    assert.equal(storedAfterRetry.hold_samsung_2.snapshot.stock.name, '삼성전자');

    // 성공 결과 모달의 악성 문자열도 텍스트로만 렌더링(XSS 0)
    await page.locator('#pfHoldingsList .pf-item[data-holding-key="hold_samsung_2"] .pf-result-btn').click();
    await waitFor(() => page.locator('#pfReBackdrop').evaluate((el) => !el.classList.contains('hidden')), 'samsung result modal');
    assert.equal(await page.evaluate(() => window.__xss === undefined), true, 'XSS 실행 없음');
    assert.equal(await page.locator('#pfReBody img[src="x"]').count(), 0, 'onerror img 미주입');
    assert.match(await page.locator('#pfReBody').textContent(), /<img src=x onerror=/);
    await page.keyboard.press('Escape');
    await waitFor(() => page.locator('#pfReBackdrop').evaluate((el) => el.classList.contains('hidden')), 'samsung modal closed');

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
