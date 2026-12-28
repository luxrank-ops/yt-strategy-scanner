// v22.7 FVG 16:00 KST 구조 리포트 v2 — 390px 모바일 Playwright 검증
// - 결론 1줄·시장 국면·확정 일봉 데이터 기준·실측 승률(XX%(W/N))·비용 후 R:R·무효화·반론
// - 정렬(종합/실측 승률/기댓값·PF/손익비) + 필터(표본 N≥10만, 기댓값(+)만)
// - 알림 항목 이동([FVG_16KST_REPORT] → fvg 탭 → #fvgResultsList 카드 강조) 호환 · XSS 안전 · 콘솔/페이지 에러 0
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import worker from '../workers/yt-strategy-extractor/src/index.js';

const ROOT = process.cwd();
const SHOT_DIR = process.env.FVG_REPORT_SHOT_DIR || '/workspace/reports/fvg-16kst-v2-2026-12-28';

const ALERT_HISTORY = [
  {
    id: 'al_fvg_v2', ts: '2026-12-28T07:00:00.000Z', tag: 'FVG_16KST_REPORT', delivered: true,
    message: '🎯 [2026-12-28 16:00 KST] FVG 3단계 시장 구조 리포트 v2\n결론: 검증 후보 1종목 포착 — 50% 지정가만 허용(추격 금지)\n\n1. 두산에너빌리티(034020) · 등급 B · 🆕 신규 도달',
  },
  {
    id: 'al_test', ts: '2026-12-28T04:00:00.000Z', tag: 'TEST', delivered: true,
    message: '✅ [유튜브 매매법 스캐너 실시간 알림 테스트]\n시각(KST): 2026-12-28 14:00:00',
  },
];

const SERVER_STRATEGIES = [
  {
    id: 'st_swing_1', name: '20일선 눌림목 스윙', title: '20일선 눌림목 스윙', category: '눌림목/스윙',
    memo: '상승 추세 20일선 눌림목 매수', strategy: { name: '20일선 눌림목 스윙', market: 'KR', maRule: 'PRICE_NEAR_MA20', rsiMin: 40, rsiMax: 62, volumeRatio: 1.3, stopLossPct: 4.5, sellTargetPct: 8.5, takeProfitPct: 16 },
    updatedAt: '2026-12-27T10:00:00.000Z',
  },
];

function makeStats(over) {
  return {
    sampleSize: 20, wins: 16, losses: 4, winRatePct: 80, avgWinPct: 4.1, avgLossPct: -3.9, payoffRatio: 1.05,
    expectancyPct: 2.4, expectancyR: 0.6, profitFactor: 4.0, breakEvenWinRatePct: 43.5, empiricalBreakEvenWinRatePct: 48.8,
    winRateEdgePct: 36.5, empiricalEdgePct: 31.2, wilsonLowerPct: 58.4, wilsonUpperPct: 91.9, binomialPValue: 0.0004,
    confidenceFlag: 'sufficient', confidenceNote: '최소 표본(N≥10) 충족 — 통계적 유의성을 보장하지 않음', badge: '검증 후보',
    rankScore: 92.3, ...over,
  };
}

function baseItem(over) {
  return {
    schemaVersion: 'fvg-report-2.0', strategyVersion: 'fvg-smc-v2.0',
    code: '034020', symbol: '034020.KS', name: '두산에너빌리티', market: 'KR', exchange: 'KOSPI', price: 14900, changePct: 2.1,
    tier: 'B', qualityTier: 'B', score: 78, status: 'RETEST_NOW', statusLabel: '🎯 50% Midpoint 리테스트 도달 (핵심 체결 구간)',
    proPassed: true, corePassed: true,
    checklist: { sweep: true, sweepDate: '2026-12-24', mss: true, snr: true, snrStrict: true, snrRatio: 1.82, ma60Trend: true, rsiSafe: true, rsiAt: 52, rsiNow: 55, volRatio: 1.3, notOverGapped: true, adx14: 24.5, emaTrendOk: true },
    fvgBox: { formedDate: '2026-12-24', startDate: '2026-12-23', endDate: '2026-12-28', low: 14500, high: 15000, midpoint: 14750, invalidationLevel: 14282, gapPct: 1.6, barsSinceFvg: 2, ttlLeft: 5, firstRetestOffset: 1, retestWithinTtl: true, distToMidPct: -1.2 },
    plan: { entryMidpoint: 14750, stopLoss: 14200, tp1Split: 15200, tp2Final: 15800, riskPct: 3.7, rewardPct: 7.1, rrRatio: 2.0, maxRewardR: 1.45, expectedValueR: null, costPct: 0.41, costR: 0.11, rrAfterCost: 1.28, breakEvenWinRatePct: 43.5, distToMidAtr: -0.2, stopAtr: 1.1 },
    invalidationText: '종가 14,282원 이탈 시 구조 무효 · 종가 손절 14,200원 · 남은 TTL 5거래일 내 50% 지정가(14,750원) 미터치 시 폐기',
    counterpoint: '뚜렷한 반대 신호는 없음 — 50% 지정가 미도달 시 미체결 자동 폐기(TTL 7거래일)',
    actionAdvice: '가격이 FVG 50% 중앙가(14,750원) 리테스트 구간에 진입했습니다.',
    changeStatus: 'NEW_REACH', changeLabel: '신규 도달',
    newsCheck: { status: 'clean', badge: '🟢 특이 악재 없음', headlines: [] },
    winRateStats: makeStats(),
    chart: [
      { date: '2026-12-22', open: 14000, high: 14300, low: 13900, close: 14200 },
      { date: '2026-12-23', open: 14200, high: 14600, low: 14100, close: 14500 },
      { date: '2026-12-24', open: 14500, high: 14900, low: 14400, close: 14800 },
      { date: '2026-12-26', open: 14800, high: 15100, low: 14700, close: 15000 },
      { date: '2026-12-28', open: 14900, high: 15000, low: 14600, close: 14900 },
    ],
    ...over,
  };
}

const FVG_REPORT_V2 = {
  ok: true, schemaVersion: 'fvg-report-2.0', version: '22.7', dateKey: '2026-12-28',
  generatedAtKst: '2026-12-28 16:00 KST', sessionLabel: '정규장 마감(16:00 KST 자동)', trigger: 'cron_16kst', market: 'ALL',
  scannedCount: 48, excludedCount: 0,
  summary: { proQualifiedCount: 2, retestNowCount: 1, limitWaitingCount: 2, verifiedCandidateCount: 1, lowSampleCount: 1, activeCandidateCount: 3, invalidatedOrExpiredCount: 1, newReachCount: 1 },
  conclusion: { headline: '검증 후보 1종목 포착 — 50% 지정가만 허용(추격 금지)', counts: { verified: 1, lowSample: 1, active: 3, invalidated: 1, newReach: 1, total: 5 } },
  regime: {
    basis: '스캔 유니버스 확정 일봉 기준(지수 아님)',
    overall: { count: 48, breadthMa60Pct: 65.2, breadthMa20Pct: 58.7, advancersPct: 54.2, atrMedianPct: 2.7, adxMedian: 21.3, adxTrendPct: 45.8, emaTrendPct: 52.1, label: '강세 추세', text: '강세 추세 — MA60 위 65.2% · MA20 위 58.7% · 상승 54.2% · ADX 중앙 21.3 · ATR 중앙 2.7%' },
    KR: { count: 40, breadthMa60Pct: 62.5, breadthMa20Pct: 55.0, advancersPct: 52.5, atrMedianPct: 2.6, adxMedian: 20.8, adxTrendPct: 45.0, emaTrendPct: 50.0, label: '강세 추세', text: '강세 추세 — MA60 위 62.5% · ADX 중앙 20.8 · ATR 중앙 2.6%' },
    US: { count: 8, breadthMa60Pct: 75.0, breadthMa20Pct: 75.0, advancersPct: 62.5, atrMedianPct: 3.1, adxMedian: 23.4, adxTrendPct: 50.0, emaTrendPct: 62.5, label: '강세 추세', text: '강세 추세 — MA60 위 75% · ADX 중앙 23.4 · ATR 중앙 3.1%' },
  },
  dataIntegrity: { closedBarOnly: true, partialDropped: 0, staleThresholdDays: 5, requestedCount: 48, scannedCount: 48, excludedCount: 0, failedCount: 0, markets: { KR: { lastBarDate: '2026-12-28', barCount: 490, stale: false, droppedPartial: 0 }, US: { lastBarDate: '2026-12-26', barCount: 500, stale: false, droppedPartial: 0 } } },
  signalChanges: { newReach: [{ code: '034020', name: '두산에너빌리티' }], maintained: [{ code: '005930', name: '삼성전자' }], invalidated: [{ code: '999999', name: '무효종목' }], expired: [], unobserved: [] },
  aiBriefing: '확정 일봉 48종목 스캔. 검증 후보 1종목이 포착되었습니다. 진입은 50% 지정가만 허용합니다.',
  paperValidation: { completedTrades: 1, closedTrades: 0, targetTrades: 30, progressPct: 3, readyForLive: false },
  items: [
    baseItem({}),
    baseItem({
      code: '005930', symbol: '005930.KS', name: '삼성전자', price: 71200, changePct: 0.4, status: 'LIMIT_WAITING', statusLabel: '🟢 50% Midpoint 지정가 대기 중',
      qualityTier: 'B', tier: 'B', score: 70, changeStatus: 'MAINTAINED', changeLabel: '유지',
      plan: { entryMidpoint: 70000, stopLoss: 67200, tp1Split: 72500, tp2Final: 75600, riskPct: 4.0, rewardPct: 8.0, rrRatio: 2.0, maxRewardR: 1.45, costPct: 0.41, rrAfterCost: 1.24, breakEvenWinRatePct: 44.3, distToMidAtr: 1.5, stopAtr: 1.4 },
      fvgBox: { formedDate: '2026-12-22', low: 69000, high: 71000, midpoint: 70000, invalidationLevel: 67965, ttlLeft: 3, distToMidPct: 1.7 },
      winRateStats: makeStats({ sampleSize: 12, wins: 5, losses: 7, winRatePct: 41.7, expectancyPct: -1.2, expectancyR: -0.22, profitFactor: 0.7, breakEvenWinRatePct: 44.3, empiricalBreakEvenWinRatePct: 55.6, winRateEdgePct: -2.6, empiricalEdgePct: -13.9, wilsonLowerPct: 19.3, wilsonUpperPct: 68.5, binomialPValue: 0.94, badge: '우위 없음', rankScore: 12.0 }),
      invalidationText: '종가 67,965원 이탈 시 구조 무효 · 종가 손절 67,200원',
      counterpoint: '실측 승률 41.7%가 손익분기 55.6% 이하(우위 없음)',
    }),
    baseItem({
      code: 'NVDA', symbol: 'NVDA', name: 'NVIDIA', market: 'US', exchange: 'US', price: 393.52, changePct: -0.13, status: 'LIMIT_WAITING', statusLabel: '🟢 50% Midpoint 지정가 대기 중',
      qualityTier: 'B', tier: 'B', score: 66, changeStatus: 'MAINTAINED', changeLabel: '유지',
      plan: { entryMidpoint: 386.22, stopLoss: 360.1, tp1Split: 409.6, tp2Final: 438.4, riskPct: 6.8, rewardPct: 13.5, rrRatio: 2.0, maxRewardR: 1.45, costPct: 0.23, rrAfterCost: 1.34, breakEvenWinRatePct: 42.7, distToMidAtr: 0.4, stopAtr: 1.2 },
      fvgBox: { formedDate: '2026-12-24', low: 380, high: 392.4, midpoint: 386.22, invalidationLevel: 374.3, ttlLeft: 4, distToMidPct: 1.9 },
      winRateStats: makeStats({ sampleSize: 4, wins: 3, losses: 1, winRatePct: 75, expectancyPct: 0.8, expectancyR: 0.12, profitFactor: 1.8, breakEvenWinRatePct: 42.7, empiricalBreakEvenWinRatePct: 30.0, winRateEdgePct: 32.3, empiricalEdgePct: 45.0, wilsonLowerPct: 30.1, wilsonUpperPct: 95.4, binomialPValue: 0.18, confidenceFlag: 'low_sample', confidenceNote: '소표본(N 3~9) — 승률 신뢰구간이 매우 넓음', badge: '소표본 참고', rankScore: null }),
      invalidationText: '종가 $374.30 이탈 시 구조 무효 · 종가 손절 $360.10',
      counterpoint: '실측 표본 4건(소표본) — 신뢰구간 넓음',
    }),
    baseItem({
      code: '000660', symbol: '000660.KS', name: '<img src=x onerror="window.__xss=1">', price: 180000, changePct: 1.1, status: 'LIMIT_WAITING', statusLabel: '🟢 50% Midpoint 지정가 대기 중',
      qualityTier: 'C', tier: 'C', score: 55, changeStatus: 'MAINTAINED', changeLabel: '유지',
      winRateStats: null, invalidationText: null, counterpoint: null,
    }),
    baseItem({
      code: '999999', symbol: '999999.KS', name: '무효종목', price: 10000, changePct: -3.2, status: 'INVALIDATED', statusLabel: '🔴 FVG 무효화 (하단 종가 이탈)',
      qualityTier: '관찰', tier: 'WATCH', score: 20, changeStatus: 'INVALIDATED', changeLabel: '무효화', proPassed: false,
      plan: { entryMidpoint: 10000, stopLoss: 9500, tp1Split: 10450, tp2Final: 11000, riskPct: 5.0, rewardPct: 10.0, rrAfterCost: 1.24, breakEvenWinRatePct: 44.2, costPct: 0.41 },
      fvgBox: { formedDate: '2026-12-18', low: 9800, high: 10200, midpoint: 10000, invalidationLevel: 9653, ttlLeft: 0, distToMidPct: -3.0 },
      winRateStats: null, invalidationText: '이미 무효화됨 — 종가가 FVG 하한×0.985(9,653원) 아래로 이탈. 신규 진입 금지.', counterpoint: '시장 국면 약세(MA60 위 25%) — 롱 셋업 역풍',
    }),
  ],
};

const SCAN_RESULTS = { results: [], count: 0 };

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
  const tradeRules = { ok: true, kis: { mode: 'simulation', modeLabel: '안전 시뮬레이션 (계좌 미연동)', maskedAccount: '미연동' }, killSwitch: { active: false, reason: '' }, rules: [] };
  const paper = { ok: true, usdKrw: 1450, account: { initialSeedKrw: 10000000, cashKrw: 10000000, positions: [], history: [], realizedPnlKrw: 0, wins: 0, losses: 0 } };
  const strategies = { ok: true, persisted: true, unlimited: true, strategies: SERVER_STRATEGIES, health: { total: 1, executable: 1, needs_params: 0 }, duplicates: { groups: 0, duplicateCount: 0 } };
  const fvgLatest = {
    ok: true, hasReport: true, report: FVG_REPORT_V2,
    archive: [{ dateKey: '2026-12-28', sessionLabel: '정규장 마감(16:00 KST 자동)', proQualifiedCount: 2, retestNowCount: 1, verifiedCandidateCount: 1 }],
    config: { enableUs0630: false, scheduleLabel: '평일 매일 16:00 KST 자동 생성' },
    paperValidation: { completedTrades: 1, closedTrades: 0, targetTrades: 30, progressPct: 3, readyForLive: false },
  };
  const tradeStatus = { ok: true, usdKrw: 1450, usdKrwSource: 'fallback', kis: { mode: 'simulation', modeLabel: '안전 시뮬레이션 (계좌 미연동)', maskedAccount: '미연동' }, killSwitch: { active: false, reason: '' } };
  const alertsConfig = { ok: true, configured: false, enabled: false, source: 'none', maskedChatId: '', cronSchedule: '평일 5분 주기', lastCronRun: null, history: ALERT_HISTORY };
  return {
    'GET /api/auto-trade/rules': tradeRules,
    'GET /api/paper-trade': paper,
    'GET /api/strategies': strategies,
    'GET /api/fvg-report/latest': fvgLatest,
    'GET /api/trade/status': tradeStatus,
    'GET /api/alerts/config': alertsConfig,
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

function codesOf(page) {
  return page.locator('#fvgResultsList > *').evaluateAll((els) => els.map((el) => el.getAttribute('data-code')));
}

test('390px: FVG 리포트 v2 — 결론·국면·실측 승률·비용 후 R:R·정렬/필터·알림 이동 호환·XSS 안전', { timeout: 90000 }, async () => {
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
    await routeWorkers(page, { env, overrides: staticOverrides() });
    await page.goto(`http://127.0.0.1:${server.address().port}/`, { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => Boolean(window.__ytSecurity) && Boolean(window.__ytAlertNavBridge) && Boolean(window.__fvgSmcUi));
    const securityClose = page.locator('#btnCloseSecModal');
    if (await securityClose.isVisible().catch(() => false)) await securityClose.click();
    // 보안 모달 닫기 시도(있으면)
    const secClose2 = page.locator('#btnCloseSecModal');
    if (await secClose2.isVisible().catch(() => false)) await secClose2.click();

    // FVG 리포트 로드 대기
    await waitFor(() => page.locator('#fvgResultsList > *').count().then((n) => n >= 5), 'fvg v2 cards rendered');
    await page.evaluate(() => { if (typeof window.__applyAppTab === 'function') window.__applyAppTab('fvg', false); });
    await waitFor(() => page.evaluate(() => document.body.getAttribute('data-active-tab') === 'fvg'), 'fvg tab active');

    // 1) 결론·국면·데이터 기준 박스
    assert.match(await page.locator('#fvgConclusionBox').textContent(), /결론: 검증 후보 1종목 포착/);
    assert.match(await page.locator('#fvgConclusionBox').textContent(), /검증 후보 1 .*소표본 참고 1 .*활성\/관찰 3 .*무효화·만료 1/);
    assert.match(await page.locator('#fvgRegimeBox').textContent(), /시장 국면\(스캔 유니버스\): 강세 추세/);
    assert.match(await page.locator('#fvgRegimeBox').textContent(), /MA60 위 65\.2%/);
    assert.match(await page.locator('#fvgRegimeBox').textContent(), /ADX 중앙 21\.3/);
    assert.match(await page.locator('#fvgReportMeta').textContent(), /확정 일봉 48종목/);
    assert.match(await page.locator('#fvgReportMeta').textContent(), /KR 2026-12-28/);
    assert.match(await page.locator('#fvgReportMeta').textContent(), /US 2026-12-26/);

    // 2) 기본 정렬(종합 점수): 검증 후보 034020 최상단 + 실측 승률/비용 후 R:R/무효화/반론 표시
    assert.deepEqual((await codesOf(page)).slice(0, 2), ['034020', '005930'], '종합 점수: N≥10 그룹 우선(034020 → 005930)');
    const firstCard = page.locator('#fvgResultsList > *[data-code="034020"]');
    const firstTxt = await firstCard.textContent();
    assert.match(firstTxt, /검증 후보/);
    assert.match(firstTxt, /실측 승률 80% \(16\/20\)/);
    assert.match(firstTxt, /기댓값 \+2\.40%/);
    assert.match(firstTxt, /PF 4/);
    assert.match(firstTxt, /분기선 대비 \+36\.5%p/);
    assert.match(firstTxt, /Wilson 하한 58\.4%/);
    assert.match(firstTxt, /비용 후 R:R \(1\.45R 구조\)1 : 1\.28/);
    assert.match(firstTxt, /무효화 조건: .*14,282원/);
    assert.match(firstTxt, /반론: /);
    assert.match(firstTxt, /일봉/);
    assert.ok(!firstTxt.includes('5분봉 데이'), '일봉 리포트에 5분봉 오표기 제거');
    assert.match(firstTxt, /🆕 신규 도달/);
    // 소표본 참고 배지·구 리포트(통계 없음) 안전 렌더
    const nvdaTxt = await page.locator('#fvgResultsList > *[data-code="NVDA"]').textContent();
    assert.match(nvdaTxt, /소표본 참고/);
    assert.match(nvdaTxt, /실측 승률 75% \(3\/4\)/);
    const oldTxt = await page.locator('#fvgResultsList > *[data-code="000660"]').textContent();
    assert.match(oldTxt, /실측 승률 통계 없음/);
    const weakTxt = await page.locator('#fvgResultsList > *[data-code="005930"]').textContent();
    assert.match(weakTxt, /우위 없음/);
    assert.match(weakTxt, /실측 승률 41\.7% \(5\/12\)/);

    // 3) XSS 안전: 악성 종목명이 텍스트로만 표시되고 실행·주입되지 않는다
    assert.equal(await page.evaluate(() => window.__xss === undefined), true, 'XSS 실행 없음');
    assert.equal(await page.locator('#fvgResultsList img[src="x"]').count(), 0, 'onerror img 미주입');
    assert.match(oldTxt, /<img src=x onerror=/);

    // 390px 가로 오버플로 없음
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 2);
    assert.equal(overflow, true, '390px 가로 오버플로 없음');

    await page.locator('#fvgSmcCard').scrollIntoViewIfNeeded();
    await page.screenshot({ path: path.join(SHOT_DIR, '01-fvg-v2-top-390.png'), fullPage: false });
    await page.locator('#fvgResultsList').scrollIntoViewIfNeeded();
    await page.screenshot({ path: path.join(SHOT_DIR, '02-fvg-v2-cards-390.png'), fullPage: false });

    // 4) 정렬: 실측 승률순(Wilson 하한) → N≥10 그룹 먼저, 034020 → 005930 → NVDA(소표본)
    await page.selectOption('#fvgSortSelect', 'winrate');
    await waitFor(async () => (await codesOf(page)).slice(0, 3).join(',') === '034020,005930,NVDA', 'winrate sort order');
    assert.equal((await codesOf(page))[0], '034020', '실측 승률순 최상단 034020(80%, Wilson 58.4)');
    await page.screenshot({ path: path.join(SHOT_DIR, '03-fvg-v2-sorted-winrate-390.png'), fullPage: false });

    // 기댓값·PF순: N≥10 그룹 우선(034020 +2.4 → 005930 -1.2) 뒤에 소표본 NVDA(+0.8)
    await page.selectOption('#fvgSortSelect', 'expectancy');
    await waitFor(async () => (await codesOf(page)).slice(0, 3).join(',') === '034020,005930,NVDA', 'expectancy sort order');

    // 손익비(R:R)순: NVDA rr 1.34가 더 높아도 소표본(N=4)은 N≥10 그룹 뒤
    await page.selectOption('#fvgSortSelect', 'rr');
    await waitFor(async () => (await codesOf(page))[0] === '034020', 'rr sort first');
    const rrOrder = await codesOf(page);
    assert.ok(rrOrder.indexOf('NVDA') > rrOrder.indexOf('005930'), `R:R순 N≥10 그룹 우선: ${rrOrder.join(',')}`);

    // 5) 필터: 표본 N≥10만 → 034020, 005930 / + 기댓값(+)만 → 034020만
    await page.selectOption('#fvgSortSelect', 'composite');
    await page.check('#fvgFilterSample');
    await waitFor(async () => (await codesOf(page)).join(',') === '034020,005930', 'sample filter N>=10');
    await page.check('#fvgFilterPositive');
    await waitFor(async () => (await codesOf(page)).join(',') === '034020', 'positive expectancy filter');
    await page.locator('#fvgReportControls').scrollIntoViewIfNeeded();
    await page.screenshot({ path: path.join(SHOT_DIR, '04-fvg-v2-filtered-390.png'), fullPage: false });
    await page.uncheck('#fvgFilterPositive');
    await page.uncheck('#fvgFilterSample');
    await waitFor(async () => (await codesOf(page)).length === 5, 'filters cleared');

    // 6) 알림 항목 이동 [FVG_16KST_REPORT] → fvg 탭 + 034020 카드 강조 (PR #20 호환)
    const bd = page.locator('#alertModalBackdrop');
    if (await bd.evaluate((el) => el.classList.contains('hidden')).catch(() => true)) {
      await page.locator('#btnAlertConfig').click();
    }
    await waitFor(() => page.locator('#alertHistoryList .alert-history-item').count().then((n) => n >= 2), 'alert history rows');
    const row = page.locator('#alertHistoryList .alert-history-item[data-alert-tag="FVG_16KST_REPORT"]').first();
    await row.scrollIntoViewIfNeeded();
    await row.click();
    await waitFor(() => page.locator('#alertNavBackdrop').evaluate((el) => !el.classList.contains('hidden')), 'alert nav picker open');
    assert.match(await page.locator('#alertNavBadgeRow').textContent(), /\[FVG_16KST_REPORT\]/);
    assert.match(await page.locator('#alertNavTitle').textContent(), /두산에너빌리티 \(034020\)/);
    const dests = await page.locator('#alertNavDestList .alert-nav-dest').evaluateAll((els) => els.map((el) => el.getAttribute('data-dest')));
    assert.deepEqual(dests, ['fvg_report', 'stock_detail', 'scanner_results']);
    await page.locator('#alertNavDestList .alert-nav-dest[data-dest="fvg_report"]').click();
    await waitFor(() => page.evaluate(() => document.body.getAttribute('data-active-tab') === 'fvg'), 'fvg tab active after alert nav');
    await waitFor(() => page.evaluate(() => {
      const hl = document.querySelector('#fvgResultsList .alert-nav-highlight');
      return Boolean(hl && hl.textContent.includes('034020'));
    }), 'FVG v2 card highlighted');
    await page.screenshot({ path: path.join(SHOT_DIR, '05-fvg-v2-alert-nav-390.png'), fullPage: false });

    assert.deepEqual(pageErrors, [], 'page errors');
    assert.deepEqual(consoleErrors, [], 'console errors');
  } finally {
    await context.close();
    await browser.close();
    server.close();
  }
});
