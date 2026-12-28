// v22.6 알림 결과 항목 클릭 → 이동 대상 선택 바텀시트 — 390px 모바일 Playwright 검증
// 브라우저의 Worker 요청은 실제 Worker 코드(worker.fetch) + 인메모리 KV 로 처리하고,
// 거래·리포트·스캔 등 무거운 외부 호출만 테스트용 고정 응답으로 대체한다(라이브 KV·Worker 무변경).
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import worker from '../workers/yt-strategy-extractor/src/index.js';

const ROOT = process.cwd();
const SHOT_DIR = process.env.ALERT_NAV_SHOT_DIR || '/workspace/reports/alert-item-nav-2026-12-28';

const ALERT_HISTORY = [
  {
    id: 'al_entry_1', ts: '2026-12-28T05:00:00.000Z', tag: 'ENTRY_SIGNAL', delivered: true,
    message: '⚡ [C안 매수권 도달 알림]\n종목: 알테오젠 (196170)\n현재가: 310,000 (예약 진입가 315,000)\n예정 수량: 2주 · 전략: 20일선 눌림목 스윙',
  },
  {
    id: 'al_fvg_2', ts: '2026-12-28T07:00:00.000Z', tag: 'FVG_16KST_REPORT', delivered: true,
    message: '🎯 [2026-12-28 16:00 KST] FVG 3단계 시장 구조 자동 리포트\n스캔 48종목 · 고도화 통과 1종목 · 리테스트 도달 0종목\n\n1. 두산에너빌리티(034020) [S] 50% 지정가 대기\n   · 50% 지정가: 14750원 | 손절: 14200원 | 1:2 익절: 15800원',
  },
  {
    id: 'al_test_3', ts: '2026-12-28T04:00:00.000Z', tag: 'TEST', delivered: true,
    message: '✅ [유튜브 매매법 스캐너 실시간 알림 테스트]\n시각(KST): 2026-12-28 14:00:00\n장중 5분 자동 감시 Cron 및 텔레그램 연동이 정상 작동 중입니다!',
  },
  {
    id: 'al_sl_4', ts: '2026-12-28T03:00:00.000Z', tag: 'AUTO_SL', delivered: false,
    message: '🛡️ [가상 자동 손절 체결]\n종목: 삼성전자 (005930)\n체결가: 71,000\n손익: -15,000원 (-2.1%)',
    note: '텔레그램 미연동 (로그만 기록)',
  },
  {
    id: 'al_xss_5', ts: '2026-12-28T02:00:00.000Z', tag: '<img src=x onerror="window.__xss=1">', delivered: false,
    message: '<script>window.__xss=2</script> 종목: <b>evil</b> (000660)',
    note: '<svg onload="window.__xss=3">',
  },
  {
    id: 'al_unknown_6', ts: '2026-12-28T01:00:00.000Z', tag: 'UNKNOWN_ALERT', delivered: false,
    message: '알 수 없는 유형의 알림 테스트 메시지',
  },
];

const SERVER_STRATEGIES = [
  {
    id: 'st_swing_1', name: '20일선 눌림목 스윙', title: '20일선 눌림목 스윙', category: '눌림목/스윙',
    memo: '상승 추세 20일선 눌림목 매수', strategy: { name: '20일선 눌림목 스윙', market: 'KR', maRule: 'PRICE_NEAR_MA20', rsiMin: 40, rsiMax: 62, volumeRatio: 1.3, stopLossPct: 4.5, sellTargetPct: 8.5, takeProfitPct: 16 },
    updatedAt: '2026-12-27T10:00:00.000Z',
  },
  {
    id: 'st_fvg_2', name: 'FVG SMC Pro 1:2', title: 'FVG SMC Pro 1:2', category: '⚡ 단타 매매법',
    memo: 'Sweep·MSS·SNR 1:2', strategy: { name: 'FVG SMC Pro 1:2', market: 'ALL', maRule: 'PRICE_NEAR_MA20', rsiMin: 30, rsiMax: 70, volumeRatio: 1.5, stopLossPct: 5, sellTargetPct: 8, takeProfitPct: 16 },
    updatedAt: '2026-12-26T10:00:00.000Z',
  },
];

const PAPER_ACCOUNT = {
  initialSeedKrw: 10000000, cashKrw: 9000000, realizedPnlKrw: 0, wins: 0, losses: 0,
  positions: [
    { id: 'pos_1', name: '삼성전자', code: '005930', symbol: '005930.KS', market: 'KR', quantity: 10, avgPrice: 72500, targetPrice: 78000, stopLoss: 70000, currentPrice: 71000, pnlPct: -2.1 },
  ],
  history: [],
};

const FVG_REPORT = {
  dateKey: '2026-12-28', generatedAtKst: '2026-12-28 16:00 KST', sessionLabel: '정규장 마감(16:00 KST 자동)',
  scannedCount: 48, summary: { proQualifiedCount: 1, retestNowCount: 0 },
  aiBriefing: '오늘은 두산에너빌리티 1종목이 3단계 FVG 조건을 충족했습니다. 50% Midpoint 지정가 대기 규율을 지키세요.',
  items: [
    {
      code: '034020', symbol: '034020.KS', name: '두산에너빌리티', market: 'KR', price: 15000, changePct: 2.1,
      tier: 'S', score: 88, status: 'LIMIT_WAITING', statusLabel: '50% 지정가 대기', proPassed: true,
      checklist: { sweep: true, mss: true, snr: true, snrRatio: 1.8, ma60Trend: true, rsiSafe: true, rsiNow: 55 },
      fvgBox: { low: 14500, high: 15000, ttlLeft: 5, distToMidPct: -1.2 },
      plan: { entryMidpoint: 14750, stopLoss: 14200, tp1Split: 15200, tp2Final: 15800, riskPct: 3.7, rewardPct: 7.1 },
      actionAdvice: '50% Midpoint 지정가 대기 — 미도달 시 추격 금지',
      chart: [
        { date: '2026-12-22', open: 14000, high: 14300, low: 13900, close: 14200 },
        { date: '2026-12-23', open: 14200, high: 14600, low: 14100, close: 14500 },
        { date: '2026-12-24', open: 14500, high: 14900, low: 14400, close: 14800 },
        { date: '2026-12-26', open: 14800, high: 15100, low: 14700, close: 15000 },
      ],
    },
  ],
};

const SCAN_RESULTS = {
  results: [
    {
      code: '196170', name: '알테오젠', market: 'KR', exchange: 'KOSDAQ', price: 310000, changePct: 1.2,
      grade: 'S', score: 92, rsi: 55, volRatio: 1.8, macd: '상승', rr: 2.1,
      buyLow: 305000, buyHigh: 312000, stopLoss: 298000, sellTarget: 320000, takeProfit: 332000,
      reasons: ['20일선 지지', '거래량 증가'],
      chart: [
        { date: '2026-12-22', open: 300000, high: 305000, low: 298000, close: 302000 },
        { date: '2026-12-23', open: 302000, high: 312000, low: 301000, close: 310000 },
      ],
    },
  ],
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

function staticOverrides() {
  const tradeRules = {
    ok: true,
    kis: { mode: 'simulation', modeLabel: '안전 시뮬레이션 (계좌 미연동)', maskedAccount: '미연동' },
    killSwitch: { active: false, reason: '' },
    rules: [
      { id: 'rule_1', name: '알테오젠', code: '196170', symbol: '196170', market: 'KR', enabled: true, budgetKrw: 1000000, quantity: 2, mode: 'simulation', strategyName: '20일선 눌림목 스윙' },
    ],
  };
  const paper = { ok: true, usdKrw: 1450, account: PAPER_ACCOUNT };
  const strategies = { ok: true, persisted: true, unlimited: true, strategies: SERVER_STRATEGIES, health: { total: 2, executable: 2, needs_params: 0 }, duplicates: { groups: 0, duplicateCount: 0 } };
  const fvgLatest = { ok: true, hasReport: true, report: FVG_REPORT, archive: [{ dateKey: '2026-12-28', sessionLabel: '정규장 마감(16:00 KST 자동)', proQualifiedCount: 1, retestNowCount: 0 }], config: { enableUs0630: false, scheduleLabel: '평일 매일 16:00 KST 자동 생성' }, paperValidation: { completedTrades: 1, closedTrades: 0, targetTrades: 30, progressPct: 3, readyForLive: false } };
  const tradeStatus = { ok: true, usdKrw: 1450, usdKrwSource: 'fallback', kis: { mode: 'simulation', modeLabel: '안전 시뮬레이션 (계좌 미연동)', maskedAccount: '미연동' }, killSwitch: { active: false, reason: '' } };
  return {
    'GET /api/auto-trade/rules': tradeRules,
    'GET /api/paper-trade': paper,
    'GET /api/strategies': strategies,
    'GET /api/fvg-report/latest': fvgLatest,
    'GET /api/trade/status': tradeStatus,
  };
}

async function routeWorkers(page, { env, overrides }) {
  await page.route('**/*', async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.hostname === '127.0.0.1') return route.continue();
    if (url.hostname.endsWith('.workers.dev')) {
      const headers = { 'access-control-allow-origin': '*', 'access-control-allow-methods': 'GET, POST, PATCH, DELETE, OPTIONS', 'access-control-allow-headers': 'Content-Type, Authorization', 'content-type': 'application/json' };
      const method = request.method();
      if (method === 'OPTIONS') return route.fulfill({ status: 204, headers });
      if (url.hostname.startsWith('toss-strategy-scanner')) {
        if (url.pathname === '/api/scan') return route.fulfill({ status: 200, headers, body: JSON.stringify(SCAN_RESULTS) });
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

async function waitFor(fn, label, timeout = 10000) {
  const start = Date.now();
  while (Date.now() - start < timeout) {
    if (await fn()) return;
    await new Promise((r) => setTimeout(r, 60));
  }
  throw new Error('waitFor timeout: ' + label);
}

async function openAlertModal(page) {
  const bd = page.locator('#alertModalBackdrop');
  if (!(await bd.evaluate((el) => !el.classList.contains('hidden')).catch(() => false))) {
    await page.locator('#btnAlertConfig').click();
  }
  await waitFor(() => page.locator('#alertHistoryList .alert-history-item').count().then((n) => n >= 6), 'alert history rows');
}

async function closeAlertModal(page) {
  const bd = page.locator('#alertModalBackdrop');
  if (await bd.evaluate((el) => !el.classList.contains('hidden')).catch(() => false)) {
    await page.locator('#btnCloseAlertModal').click();
    await waitFor(() => bd.evaluate((el) => el.classList.contains('hidden')), 'alert modal closed');
  }
}

async function openPickerForTag(page, tag) {
  const row = page.locator(`#alertHistoryList .alert-history-item[data-alert-tag="${tag}"]`).first();
  await row.scrollIntoViewIfNeeded();
  await row.click();
  await waitFor(() => page.locator('#alertNavBackdrop').evaluate((el) => !el.classList.contains('hidden')), 'alert nav picker open');
  return row;
}

async function assertNoOverflow(page, label) {
  const info = await page.evaluate(() => {
    const sheet = document.querySelector('#alertNavBackdrop:not(.hidden) .alert-nav-sheet');
    return {
      doc: document.documentElement.scrollWidth <= window.innerWidth + 2,
      sheet: !sheet || sheet.scrollWidth <= sheet.clientWidth + 2,
    };
  });
  assert.deepEqual(info, { doc: true, sheet: true }, label);
}

async function openApp(page, base, env) {
  await routeWorkers(page, { env, overrides: staticOverrides() });
  await page.goto(base, { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => Boolean(window.__ytSecurity) && Boolean(window.__ytAlertNavBridge) && Boolean(window.__ytStrategyBridge) && Boolean(window.YTStrategyDuplicates));
  const securityClose = page.locator('#btnCloseSecModal');
  if (await securityClose.isVisible().catch(() => false)) await securityClose.click();
  // 보관함 동기화(정본 2건)와 스캔 결과 1건을 미리 채워 둔다.
  await waitFor(() => page.evaluate(() => window.__ytStrategyBridge.getSavedStrategies().length === 2), 'library sync ready');
  await page.locator('#scanBtn').click();
  await waitFor(() => page.locator('#resultList .stock-card').count().then((n) => n >= 1), 'scan results loaded');
  await closeAlertModal(page);
}

test('390px: 알림 항목 클릭 → 대상 선택 바텀시트 → C안 규칙·FVG 리포트·텔레그램 설정·가상 포지션 이동', { timeout: 90000 }, async () => {
  fs.mkdirSync(SHOT_DIR, { recursive: true });
  const server = await startServer();
  const browser = await launchBrowser();
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, serviceWorkers: 'block' });
  const page = await context.newPage();
  const pageErrors = [];
  const consoleErrors = [];
  page.on('pageerror', (e) => pageErrors.push(String(e)));
  page.on('console', (msg) => { if (msg.type() === 'error') consoleErrors.push(msg.text()); });
  const store = createKv({ alert_history_v1: ALERT_HISTORY, saved_strategies: SERVER_STRATEGIES });
  const env = { LEARNING_KV: store };
  try {
    await openApp(page, `http://127.0.0.1:${server.address().port}/`, env);
    await openAlertModal(page);

    // 1) ENTRY_SIGNAL 행: 접근성 속성 + 안내 배지 + 포인터 커서
    const entryRow = page.locator('#alertHistoryList .alert-history-item[data-alert-tag="ENTRY_SIGNAL"]');
    assert.equal(await entryRow.getAttribute('role'), 'button');
    assert.equal(await entryRow.getAttribute('tabindex'), '0');
    assert.match(await entryRow.textContent(), /⚡ \[C안 매수권 도달 알림\]/, '기존 알림 텍스트·아이콘 보존');
    assert.match(await entryRow.locator('.alert-item-affordance').textContent(), /규칙·종목 보기/);
    assert.equal(await entryRow.evaluate((el) => getComputedStyle(el).cursor), 'pointer');

    await entryRow.click();
    await waitFor(() => page.locator('#alertNavBackdrop').evaluate((el) => !el.classList.contains('hidden')), 'picker open for ENTRY_SIGNAL');
    assert.match(await page.locator('#alertNavBadgeRow').textContent(), /\[ENTRY_SIGNAL\]/);
    assert.match(await page.locator('#alertNavTitle').textContent(), /알테오젠 \(196170\)/);
    const destIds = await page.locator('#alertNavDestList .alert-nav-dest').evaluateAll((els) => els.map((el) => el.getAttribute('data-dest')));
    assert.deepEqual(destIds, ['c_rule', 'stock_detail', 'library', 'paper_position']);
    assert.match(await page.locator('#alertNavDestList .alert-nav-dest.is-recommended').textContent(), /C안 매수권·예약 규칙 보기[\s\S]*추천/);
    assert.equal(await page.locator('#alertNavDestList .alert-nav-dest.is-recommended').getAttribute('data-dest'), 'c_rule');
    await assertNoOverflow(page, 'ENTRY_SIGNAL picker 390px');
    await page.screenshot({ path: path.join(SHOT_DIR, '01-alert-nav-picker-390.png'), fullPage: false });

    // 추천(C안 규칙) 선택 → portfolio 탭 + 알테오젠(196170) 규칙 행 강조 + 토스트
    await page.locator('#alertNavDestList .alert-nav-dest[data-dest="c_rule"]').click();
    await waitFor(() => page.evaluate(() => document.body.getAttribute('data-active-tab') === 'portfolio'), 'portfolio tab active');
    await waitFor(() => page.locator('#alertModalBackdrop').evaluate((el) => el.classList.contains('hidden')), 'alert modal closed after choosing C안');
    await waitFor(() => page.evaluate(() => Boolean(document.querySelector('#autoRulesList .alert-nav-highlight'))), 'C안 rule highlighted');
    const hlText = await page.locator('#autoRulesList .alert-nav-highlight').textContent();
    assert.match(hlText, /알테오젠\(196170\)/);
    assert.match(await page.locator('#alertNavToastHost').textContent(), /C안 매수권·예약 규칙/);
    await page.screenshot({ path: path.join(SHOT_DIR, '02-alert-nav-target-390.png'), fullPage: false });

    // 2) FVG_16KST_REPORT → FVG 3단계 리포트 이동 + 두산에너빌리티(034020) 카드 강조
    await openAlertModal(page);
    await openPickerForTag(page, 'FVG_16KST_REPORT');
    assert.match(await page.locator('#alertNavBadgeRow').textContent(), /\[FVG_16KST_REPORT\]/);
    assert.match(await page.locator('#alertNavTitle').textContent(), /두산에너빌리티 \(034020\)/);
    const fvgDests = await page.locator('#alertNavDestList .alert-nav-dest').evaluateAll((els) => els.map((el) => el.getAttribute('data-dest')));
    assert.deepEqual(fvgDests, ['fvg_report', 'stock_detail', 'scanner_results']);
    assert.match(await page.locator('#alertNavDestList .alert-nav-dest.is-recommended').textContent(), /FVG 3단계 리포트 보기/);
    await page.locator('#alertNavDestList .alert-nav-dest[data-dest="fvg_report"]').click();
    await waitFor(() => page.evaluate(() => document.body.getAttribute('data-active-tab') === 'fvg'), 'fvg tab active');
    await waitFor(() => page.evaluate(() => {
      const hl = document.querySelector('#fvgResultsList .alert-nav-highlight');
      return Boolean(hl && hl.textContent.includes('034020'));
    }), 'FVG report card highlighted');
    await page.screenshot({ path: path.join(SHOT_DIR, '03-alert-nav-fvg-target-390.png'), fullPage: false });

    // 3) TEST → 텔레그램 알림 설정 확인(모달 유지 + cron summary 강조 + 토큰 입력 포커스)
    await openAlertModal(page);
    await openPickerForTag(page, 'TEST');
    assert.match(await page.locator('#alertNavBadgeRow').textContent(), /\[TEST\]/);
    assert.equal(await page.locator('#alertNavDestList .alert-nav-dest.is-recommended').getAttribute('data-dest'), 'telegram_settings');
    await page.locator('#alertNavDestList .alert-nav-dest[data-dest="telegram_settings"]').click();
    await waitFor(() => page.locator('#alertNavBackdrop').evaluate((el) => el.classList.contains('hidden')), 'picker closed for TEST');
    await waitFor(() => page.locator('#alertModalBackdrop').evaluate((el) => !el.classList.contains('hidden')), 'alert modal stays open for telegram settings');
    await waitFor(() => page.evaluate(() => {
      const s = document.getElementById('alertCronSummary');
      return Boolean(s && s.classList.contains('alert-nav-highlight'));
    }), 'telegram settings highlighted');
    assert.equal(await page.evaluate(() => document.activeElement && document.activeElement.id), 'tgBotTokenInput');
    assert.match(await page.locator('#alertNavToastHost').textContent(), /텔레그램 알림 설정/);
    await page.screenshot({ path: path.join(SHOT_DIR, '04-alert-nav-telegram-target-390.png'), fullPage: false });

    // 4) AUTO_SL → 가상 포지션·보유 현황(삼성전자 005930 행 강조)
    await closeAlertModal(page);
    await openAlertModal(page);
    await openPickerForTag(page, 'AUTO_SL');
    assert.match(await page.locator('#alertNavTitle').textContent(), /삼성전자 \(005930\)/);
    const posDests = await page.locator('#alertNavDestList .alert-nav-dest').evaluateAll((els) => els.map((el) => el.getAttribute('data-dest')));
    assert.deepEqual(posDests, ['paper_position', 'stock_detail', 'c_rule']);
    await page.locator('#alertNavDestList .alert-nav-dest[data-dest="paper_position"]').click();
    await waitFor(() => page.evaluate(() => document.body.getAttribute('data-active-tab') === 'portfolio'), 'portfolio tab for paper position');
    await waitFor(() => page.evaluate(() => {
      const hl = document.querySelector('#paperPositionsList .alert-nav-highlight');
      return Boolean(hl && hl.textContent.includes('삼성전자'));
    }), 'paper position row highlighted');

    // 5) ENTRY_SIGNAL → 종목 상세·차트 보기 (불러온 스캔 결과의 알테오젠 상세 모달)
    await openAlertModal(page);
    await openPickerForTag(page, 'ENTRY_SIGNAL');
    await page.locator('#alertNavDestList .alert-nav-dest[data-dest="stock_detail"]').click();
    await waitFor(() => page.locator('#detailView').evaluate((el) => !el.classList.contains('hidden')), 'stock detail opened from alert');
    assert.match(await page.locator('#detailSheet').textContent(), /알테오젠/);
    await page.locator('#detailBackBtn').click();
    await page.locator('#detailView').evaluate((el) => el.classList.add('hidden'));

    // 6) ENTRY_SIGNAL → 전략 보관함에서 찾기 (20일선 눌림목 스윙 검색 + 카드 강조)
    await openAlertModal(page);
    await openPickerForTag(page, 'ENTRY_SIGNAL');
    await page.locator('#alertNavDestList .alert-nav-dest[data-dest="library"]').click();
    await waitFor(() => page.evaluate(() => document.body.getAttribute('data-active-tab') === 'vault'), 'vault tab active');
    await waitFor(() => page.evaluate(() => Boolean(document.querySelector('#libList .alert-nav-highlight'))), 'library strategy highlighted');
    assert.equal(await page.locator('#libSearchInput').inputValue(), '20일선 눌림목 스윙');
    assert.match(await page.locator('#libList .alert-nav-highlight').textContent(), /20일선 눌림목 스윙/);

    assert.deepEqual(pageErrors, [], 'page errors');
    assert.deepEqual(consoleErrors, [], 'console errors');
  } finally {
    await context.close();
    await browser.close();
    server.close();
  }
});

test('390px: 알림 바텀시트 키보드·닫기·XSS 안전·알 수 없는 유형 폴백', { timeout: 60000 }, async () => {
  const server = await startServer();
  const browser = await launchBrowser();
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, serviceWorkers: 'block' });
  const page = await context.newPage();
  const pageErrors = [];
  const consoleErrors = [];
  page.on('pageerror', (e) => pageErrors.push(String(e)));
  page.on('console', (msg) => { if (msg.type() === 'error') consoleErrors.push(msg.text()); });
  const store = createKv({ alert_history_v1: ALERT_HISTORY, saved_strategies: SERVER_STRATEGIES });
  const env = { LEARNING_KV: store };
  try {
    await openApp(page, `http://127.0.0.1:${server.address().port}/`, env);
    await openAlertModal(page);

    // 키보드: ENTER 로 바텀시트 열기 → ESC 로 닫기 + 포커스 복귀
    const entryRow = page.locator('#alertHistoryList .alert-history-item[data-alert-tag="ENTRY_SIGNAL"]');
    await entryRow.focus();
    await page.keyboard.press('Enter');
    await waitFor(() => page.locator('#alertNavBackdrop').evaluate((el) => !el.classList.contains('hidden')), 'picker open via Enter');
    await page.keyboard.press('Escape');
    await waitFor(() => page.locator('#alertNavBackdrop').evaluate((el) => el.classList.contains('hidden')), 'picker closed via Escape');
    assert.equal(await page.evaluate(() => document.activeElement && document.activeElement.getAttribute('data-alert-tag')), 'ENTRY_SIGNAL');

    // SPACE 로 열기 → 닫기 버튼으로 닫기
    await page.keyboard.press(' ');
    await waitFor(() => page.locator('#alertNavBackdrop').evaluate((el) => !el.classList.contains('hidden')), 'picker open via Space');
    await page.locator('#btnCloseAlertNavBottom').click();
    await waitFor(() => page.locator('#alertNavBackdrop').evaluate((el) => el.classList.contains('hidden')), 'picker closed via 닫기 button');
    assert.equal(await page.locator('#alertModalBackdrop').evaluate((el) => !el.classList.contains('hidden')), true, '알림 모달은 유지');

    // 배경 클릭으로 닫기
    await entryRow.click();
    await waitFor(() => page.locator('#alertNavBackdrop').evaluate((el) => !el.classList.contains('hidden')), 'picker open again');
    await page.locator('#alertNavBackdrop').click({ position: { x: 8, y: 8 } });
    await waitFor(() => page.locator('#alertNavBackdrop').evaluate((el) => el.classList.contains('hidden')), 'picker closed via backdrop');

    // XSS 안전: 악성 태그/메시지가 텍스트로만 표시되고 스크립트·이미지가 주입되지 않는다
    const xssRow = page.locator('#alertHistoryList .alert-history-item[data-alert-tag^="<img"]');
    assert.equal(await xssRow.count(), 1, '악성 태그 행도 텍스트로 표시');
    assert.match(await xssRow.textContent(), /<img src=x onerror=/);
    await xssRow.click();
    await waitFor(() => page.locator('#alertNavBackdrop').evaluate((el) => !el.classList.contains('hidden')), 'picker open for XSS alert');
    assert.equal(await page.evaluate(() => window.__xss === undefined), true, 'XSS 실행 없음');
    assert.equal(await page.locator('img[src="x"]').count(), 0, 'onerror img 미주입');
    assert.equal(await page.locator('#alertNavDestList b, #alertNavDestList svg').count(), 0, '악성 HTML 미주입');
    assert.match(await page.locator('#alertNavBadgeRow').textContent(), /<img src=x/);
    const xssDests = await page.locator('#alertNavDestList .alert-nav-dest').evaluateAll((els) => els.map((el) => el.getAttribute('data-dest')));
    assert.deepEqual(xssDests, ['scanner_results', 'paper_position', 'telegram_settings']);
    await page.locator('#btnCloseAlertNav').click();
    await waitFor(() => page.locator('#alertNavBackdrop').evaluate((el) => el.classList.contains('hidden')), 'picker closed via X button');

    // 알 수 없는 유형 폴백: 안전한 앱 목적지 3곳 표시 + 스캐너 결과 이동 (dead click 없음)
    await openPickerForTag(page, 'UNKNOWN_ALERT');
    const unknownDests = await page.locator('#alertNavDestList .alert-nav-dest').evaluateAll((els) => els.map((el) => el.getAttribute('data-dest')));
    assert.deepEqual(unknownDests, ['scanner_results', 'paper_position', 'telegram_settings']);
    assert.equal(await page.locator('#alertNavDestList .alert-nav-dest.is-recommended').count(), 0);
    await page.locator('#alertNavDestList .alert-nav-dest[data-dest="scanner_results"]').click();
    await waitFor(() => page.evaluate(() => document.body.getAttribute('data-active-tab') === 'scan'), 'fallback scanner tab active');
    await waitFor(() => page.evaluate(() => Boolean(document.querySelector('#step3Card.alert-nav-highlight, #step3Card .alert-nav-highlight'))), 'scanner section highlighted without dead click');

    assert.equal(await page.evaluate(() => window.__xss === undefined), true, 'XSS 실행 없음(최종)');
    assert.deepEqual(pageErrors, [], 'page errors');
    assert.deepEqual(consoleErrors, [], 'console errors');
  } finally {
    await context.close();
    await browser.close();
    server.close();
  }
});
