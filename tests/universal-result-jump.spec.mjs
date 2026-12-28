// v22.8 🧭 통합 ‘결과보기’ 버튼(ResultJump) — 390px 모바일 Playwright 검증
// - P0: 종목 정밀진단(#saResult)·조건 스캔(#step3Card)·매매법 추출(#strategyCard)·매매법 메이커(#makerResult)·장마감 리뷰(#eodReportArea)
// - P1: 백테스트/승률연구(모달 내부)·알림 테스트/즉시감시(모달 내부)·매매허브 가상매수/KIS 규칙·주문(모달 내부)·가상계좌 평가·FVG v2 3종
// - 상태 머신(idle→running→new→ready, 실패 시 error), 토큰 경합(늦은 응답 무시), XSS(textContent만), reduced-motion, 모달 내부 스크롤, 390px 넘침 0
// 브라우저의 Extractor Worker 요청은 실제 Worker 코드(worker.fetch) + 인메모리 KV 로 처리하고(메이커 fast 설계 등),
// 분석·스캔·백테스트·EOD·FVG·알림·가상계좌·KIS 주문은 결정론적 모의 응답으로 대체한다(라이브 KV·실제 주문·실제 Arena 호출 없음).
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import worker from '../workers/yt-strategy-extractor/src/index.js';

const ROOT = process.cwd();
const SHOT_DIR = process.env.RESULT_JUMP_SHOT_DIR || '/workspace/reports/result-jump-audit-2026-12-28';

const HOLDINGS = [
  {
    id: 'hold_samsung_1', name: '삼성전자', code: '005930', symbol: '005930', market: 'KR',
    avgPrice: 72500, quantity: 10, targetPrice: 78000, stopLoss: 70000,
    strategyName: '20일선 눌림목 스윙', boughtAt: '2026-12-20',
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

const MATCH_1 = {
  name: '20일선 눌림목 스윙', category: '눌림목/스윙', fitScore: 88, grade: 'A',
  actionVerdict: '적극 매수 타점 부합',
  matchedReasons: ['5일선 > 20일선 정배열 유지', '20일선 대비 +1.5% 적정 구간', 'RSI 54.2 — 매매법 범위 일치'],
  cautionReasons: ['단기 과열 가능성 — 분할 진입 권장'],
  plan: {
    buyLow: 73000, buyHigh: 74200, sellTarget: 78000, sellTargetPct: 8.5,
    takeProfit: 82000, takeProfitPct: 13, stopLoss: 70400, stopLossPct: 4.5,
    atrStopRef: 70000, rr: 2.1,
    splitEntries: [
      { step: '1차 진입 (30%)', price: 74000, desc: '현재가 부근 탐색 진입' },
      { step: '2차 진입 (40%)', price: 73500, desc: '눌림 매수' },
    ],
  },
  strategy: {
    summary: '상승 추세에서 20일선 눌림목 분할 매수 후 1차·최종 목표 분할 익절',
    entryConditions: ['20일선 위 상승 추세', 'RSI 40~62 눌림 구간'],
    exitConditions: ['1차 +8.5% 절반 익절', '손절 -4.5% 이탈 시 전량 청산'],
    avoidConditions: ['20일선 아래 하락 추세'],
  },
  macroAdjustedPlan: null,
};
const MATCH_2 = {
  name: '볼린저 하단 반등', category: '평균회귀', fitScore: 79, grade: 'A', actionVerdict: '분할 매수 관심',
  matchedReasons: ['볼린저 %B 58%'], cautionReasons: [],
  plan: { buyLow: 73000, buyHigh: 74200, sellTarget: 77500, sellTargetPct: 4.4, takeProfit: 79000, takeProfitPct: 6.5, stopLoss: 71500, stopLossPct: 3.6, rr: 1.8 },
  strategy: { summary: '볼린저 밴드 하단 반등 매수' },
  macroAdjustedPlan: null,
};

function saResponse(name = '삼성전자', code = '005930') {
  const isAlt = name !== '삼성전자';
  return {
    ok: true, service: 'toss-strategy-scanner', version: 'v22.8-test', analyzedAt: '2026-12-28T06:40:00.000Z',
    source: 'yahoo-finance-live', note: '기술적 지표 기반 학습·참고용',
    stock: {
      code: isAlt ? code : '005930', symbol: isAlt ? (code + '.KQ') : '005930.KS', name, market: 'KR', exchange: isAlt ? 'KOSDAQ' : 'KOSPI', sector: isAlt ? '바이오' : '반도체',
      price: 74200, changePct: 1.35, regime: '20일선 위 추세 유지 · RSI 중립', regimeTone: 'bull',
      diagnosticNotes: ['5일선 > 20일선 정배열 유지', '거래량 1.4배 동반 상승'],
      candlePatterns: ['장대양봉'], tossUrl: '',
      indicators: {
        sma5: 73800, sma20: 73100, sma60: 71500, sma120: 70200, distMa20: 1.5,
        rsi: 54.2, stochK: 60.1, stochD: 57.0, macd: '상승', adx: 22.4, cci: 78.0,
        bbPctB: 0.58, bbLower: 70500, bbUpper: 75900, volumeRatio: 1.42, distVwap20: 1.1,
        obvTrend: '상승', support20: 72500, resistance20: 76800, atr: 1800, atrPct: 2.4,
        indicatorEngine: 'trading-signals',
      },
      supplyDemand: { verdict: '외국인·기관 동반 순매수 우위', foreign5d: 12000, institution5d: 8400, individual5d: -20400 },
      chart: [
        { date: '2026-12-24', open: 73500, high: 74100, low: 73200, close: 73800 },
        { date: '2026-12-26', open: 73800, high: 74600, low: 73600, close: 74200 },
      ],
    },
    macroAnalysis: null,
    evaluatedCount: 26,
    usedFallbackStrategies: false,
    bestMatch: MATCH_1,
    topMatches: [MATCH_1, MATCH_2],
  };
}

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
  count: 1,
  scannedAt: '2026-12-28T06:50:00.000Z',
  source: 'yahoo-finance-live',
  strategy: { name: '테스트 스캔 매매법' },
};

const EXTRACT_STRATEGY = {
  version: 'test', strategy: {
    name: '테스트 20일선 돌파 매매법', summary: '20일선 돌파 + 거래량 급증 매매법', coreLogic: '추세 추종',
    market: 'ALL', maRule: 'PRICE_NEAR_MA20', rsiMin: 40, rsiMax: 62, volumeRatio: 1.3, buyBandPct: 1.5,
    stopLossPct: 4.5, sellTargetPct: 8.5, takeProfitPct: 16,
  },
  video: { title: '테스트 유튜브 영상', author: '테스트 채널' },
};

const EOD_RESPONSE = {
  ok: true, reviewedAt: '2026-12-28T07:00:00.000Z',
  marketOverview: {
    marketMood: '위험 선호 (강세)',
    indices: [
      { name: '코스피', value: '2,650.12', unit: '', changePct: 0.82 },
      { name: '나스닥', value: '19,220.5', unit: '', changePct: 0.41 },
    ],
  },
  macroSelection: null,
  reviews: [
    {
      name: '삼성전자', code: '005930', market: 'KR', strategyName: '20일선 눌림목 스윙',
      avgPrice: 72500, currentPrice: 74200, pnlPct: 2.34, pnlAmount: 17000,
      supplyDemand: { verdict: '외국인·기관 동반 순매수' },
      indicators: { obvTrend: '상승' },
      upgradedPlan: {
        nextAction: '보유 유지 · 분할 익절 준비', actionTone: 'bull',
        stopLoss: 70400, target1: 78000, finalTarget: 82000,
        positionAdvice: '2차 분할 매수는 20일선 지지 확인 후 진입',
        upgradeReasons: ['외국인 5일 순매수 +12,000주', 'RSI 54 중립 구간'],
      },
    },
  ],
};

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
  equityCurve: [
    { date: '2026-01-02', equity: 100 }, { date: '2026-06-01', equity: 108.1 }, { date: '2026-12-24', equity: 114.2 },
  ],
  recentTrades: [
    { name: '삼성전자', entryDate: '2026-11-02', exitDate: '2026-11-18', holdDays: 12, netRetPct: 8.4, exitReason: '1차 목표' },
    { name: '알테오젠', entryDate: '2026-12-01', exitDate: '2026-12-09', holdDays: 6, netRetPct: -4.1, exitReason: '손절' },
  ],
};

const OPTIMIZE_RESPONSE = {
  baseline: { metrics: { winRatePct: 41.2, profitFactor: 0.95, stopLossRatePct: 72 }, diagnostics: ['하락장 진입 빈발', '고정 손절 털림'] },
  searchedCombinations: 36,
  elapsedMs: 850,
  passed4GateCount: 2,
  candidates: [
    {
      rank: 1, title: '60일선 상승 레짐 + ATR 손절', archetypeTag: '레짐 필터형', allGatesPassed: true,
      metrics: { winRatePct: 55.5, profitFactor: 1.62 },
      delta: { winRatePct: 14.3 },
      walkForward: { outOfSample: { winRatePct: 52.1 } },
      appliedBadges: ['60일선 상승 레짐', 'ATR 동적 손절'],
      explanation: '하락장 진입을 걸러 승률이 개선되었습니다.',
      changes: ['레짐 필터 추가', 'ATR 손절 적용'],
      upgradedStrategy: { name: '테스트 업그레이드 매매법', market: 'ALL', maRule: 'PRICE_NEAR_MA20', rsiMin: 40, rsiMax: 62, volumeRatio: 1.3, stopLossPct: 4.0, sellTargetPct: 8.5, takeProfitPct: 16, quantFilters: { regime60: true, atrDynamic: true } },
    },
  ],
};

const FVG_REPORT = {
  ok: true, schemaVersion: 'fvg-report-2.0', dateKey: '2026-12-28',
  generatedAtKst: '2026-12-28 16:00 KST', sessionLabel: '정규장 마감(16:00 KST 자동)', trigger: 'manual', market: 'ALL',
  scannedCount: 48, summary: { proQualifiedCount: 0, activeCandidateCount: 0 },
  conclusion: { headline: '검증 후보 0종목 — 오늘은 관망', counts: { verified: 0, lowSample: 0, active: 0, invalidated: 0, newReach: 0, total: 0 } },
  regime: null, dataIntegrity: null, aiBriefing: '', items: [],
};

const FVG_BACKTEST = {
  ok: true, testedStocksCount: 12,
  comparison: {
    improvement: { noiseReductionPct: 62.4 },
    naive: { winRatePct: 31.2, totalTrades: 88, totalReturnPct: 12.3, maxDrawdownPct: -18.2, profitFactor: 1.05, calmarRatio: 0.6, expectancyR: 0.1 },
    plan3: { winRatePct: 42.8, totalTrades: 54, totalReturnPct: 28.1, maxDrawdownPct: -12.4, profitFactor: 1.32, calmarRatio: 1.0, expectancyR: 0.25 },
    proV3: { winRatePct: 49.8, totalTrades: 38, totalReturnPct: 35.6, maxDrawdownPct: -8.1, profitFactor: 1.55, calmarRatio: 1.3, expectancyR: 0.34 },
    walkForwardPro: { outOfSample: { winRatePct: 47.2, totalTrades: 16, totalReturnPct: 12.9, maxDrawdownPct: -6.4, profitFactor: 1.41, calmarRatio: 1.1, expectancyR: 0.28 } },
  },
};

const PAPER_ACCOUNT = { initialSeedKrw: 10000000, cashKrw: 10000000, realizedPnlKrw: 0, wins: 0, losses: 0, positions: [], history: [] };

function nowBodyStaticOverrides() {
  return {
    'GET /api/portfolio': { ok: true, holdings: HOLDINGS },
    'GET /api/strategies': { ok: true, persisted: true, unlimited: true, strategies: SERVER_STRATEGIES, health: { total: 1, executable: 1, needs_params: 0 }, duplicates: { groups: 0, duplicateCount: 0 } },
    'GET /api/auto-trade/rules': { ok: true, kis: { mode: 'simulation', modeLabel: '안전 시뮬레이션 (계좌 미연동)', maskedAccount: '미연동' }, killSwitch: { active: false, reason: '' }, rules: [] },
    'GET /api/paper-trade': { ok: true, usdKrw: 1450, account: PAPER_ACCOUNT },
    'GET /api/trade/status': { ok: true, usdKrw: 1450, usdKrwSource: 'fallback', kis: { mode: 'simulation', modeLabel: '안전 시뮬레이션 (계좌 미연동)', maskedAccount: '미연동' }, killSwitch: { active: false, reason: '' } },
    'GET /api/fvg-report/latest': { ok: true, hasReport: false, report: null, archive: [], config: { enableUs0630: false, scheduleLabel: '평일 매일 16:00 KST 자동 생성' } },
    'GET /api/alerts/config': { ok: true, configured: false, cronSchedule: '평일 5분 자동감시', history: [] },
    'POST /api/hf/sentiment': { ok: false },
    'POST /api/hf/forecast': { ok: false },
  };
}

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

/**
 * workers.dev 요청 라우터:
 *  - mocks[key] = { status?, body?, delayMs? } | (ctx) => ({ status?, body?, delayMs? })
 *  - scanner 호스트에서 mocking 없는 요청은 { ok: true, status: 'ok' }
 *  - extractor 호스트에서 mocking 없는 요청은 실제 Worker 코드 + 인메모리 KV 로 통과(메이커 fast 설계 등)
 */
async function routeWorkers(page, { env, mocks, calls }) {
  await page.route('**/*', async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.hostname === '127.0.0.1') return route.continue();
    if (url.hostname.endsWith('.workers.dev')) {
      const headers = { 'access-control-allow-origin': '*', 'access-control-allow-methods': 'GET, POST, PATCH, DELETE, OPTIONS', 'access-control-allow-headers': 'Content-Type, Authorization', 'content-type': 'application/json' };
      const method = request.method();
      if (method === 'OPTIONS') return route.fulfill({ status: 204, headers });
      const key = method + ' ' + url.pathname;
      if (calls) calls.push(key);
      if (Object.prototype.hasOwnProperty.call(mocks, key)) {
        let res = mocks[key];
        if (typeof res === 'function') res = await res({ request, url, method });
        if (res && res.delayMs) await new Promise((r) => setTimeout(r, res.delayMs));
        return route.fulfill({ status: (res && res.status) || 200, headers, body: JSON.stringify(res && res.body !== undefined ? res.body : res) });
      }
      if (url.hostname.startsWith('toss-strategy-scanner')) {
        return route.fulfill({ status: 200, headers, body: JSON.stringify({ ok: true, status: 'ok' }) });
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

async function rjInfo(page, id) {
  return page.evaluate((id) => {
    const b = document.querySelector('[data-result-jump="' + id + '"]');
    if (!b) return null;
    return {
      state: b.getAttribute('data-rj-state'),
      text: (b.textContent || '').replace(/\s+/g, ' ').trim(),
      cls: b.className,
      disabled: b.disabled,
      ariaBusy: b.getAttribute('aria-busy'),
      ariaLabel: b.getAttribute('aria-label') || '',
      title: b.getAttribute('title') || '',
      anim: getComputedStyle(b).animationName,
    };
  }, id);
}

async function waitRj(page, id, state, timeout = 12000) {
  await waitFor(async () => { const i = await rjInfo(page, id); return Boolean(i && i.state === state); }, `rj ${id} → ${state}`, timeout);
}

async function clickJump(page, id) {
  // 버튼이 화면 안에 오도록(Playwright 자동 스크롤) 만든 뒤 클릭한다. 클릭 전 스크롤 위치를 기록한다.
  const btn = page.locator(`[data-result-jump="${id}"]`);
  await btn.scrollIntoViewIfNeeded();
  const y0 = await page.evaluate(() => Math.round(window.scrollY));
  await btn.click();
  return y0;
}

async function waitScrollSettled(page, target = 'window', timeout = 3500) {
  const read = () => page.evaluate((t) => {
    if (t === 'window') return Math.round(window.scrollY);
    const el = document.querySelector(t);
    return el ? Math.round(el.scrollTop) : 0;
  }, target);
  let last = await read();
  const start = Date.now();
  let stable = 0;
  while (Date.now() - start < timeout) {
    await new Promise((r) => setTimeout(r, 110));
    const cur = await read();
    if (cur === last) { stable += 1; if (stable >= 2) return cur; }
    else { stable = 0; last = cur; }
  }
  return last;
}

async function targetInViewport(page, selector) {
  return page.evaluate((selector) => {
    const el = document.querySelector(selector);
    if (!el) return { ok: false, reason: 'missing' };
    const r = el.getBoundingClientRect();
    const vh = window.innerHeight;
    // 점프 후에는 sticky topbar(약 216px) 아래 + 12px 위치로 정렬되어야 한다(상단 근처).
    return { ok: r.top >= -6 && r.top <= 430, top: Math.round(r.top), vh: Math.round(vh), scrollY: Math.round(window.scrollY) };
  }, selector);
}

async function modalTargetInViewport(page, modalSelector, targetSelector) {
  return page.evaluate(({ modalSelector, targetSelector }) => {
    const modal = document.querySelector(modalSelector);
    const el = document.querySelector(targetSelector);
    if (!modal || !el) return { ok: false, reason: 'missing' };
    const mr = modal.getBoundingClientRect();
    const r = el.getBoundingClientRect();
    const relTop = Math.round(r.top - mr.top);
    // 상단 정렬(긴 컨테이너) 또는 전체 가시(짧은 상태줄) 중 하나면 성공.
    const ok = r.top >= mr.top - 6 && (relTop <= Math.round(mr.height * 0.55) || r.bottom <= mr.bottom + 6);
    return { ok, relTop, modalScroll: Math.round(modal.scrollTop), modalH: Math.round(mr.height) };
  }, { modalSelector, targetSelector });
}

async function closeIntakeGateIfOpen(page) {
  // 매매법 자동 저장(입구 게이트 PR #15) 모달이 열려 있으면 닫는다(이 테스트의 관심사는 결과보기 버튼).
  await page.waitForTimeout(350);
  const gate = page.locator('#intakeGateBackdrop');
  const open = await gate.evaluate((el) => !el.classList.contains('hidden')).catch(() => false);
  if (open) {
    await page.locator('#btnCloseIntakeGateModal').click();
    await waitFor(() => gate.evaluate((el) => el.classList.contains('hidden')), 'intake gate closed');
  }
}

async function openApp(page, base) {
  await page.goto(base, { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => Boolean(window.__ytSecurity) && Boolean(window.__ytPortfolioReanalyzeBridge) && Boolean(window.__ytStrategyBridge) && Boolean(window.YTStrategyDuplicates) && Boolean(window.YTResultJump));
  const securityClose = page.locator('#btnCloseSecModal');
  if (await securityClose.isVisible().catch(() => false)) await securityClose.click();
}

// ═══════════════════════════════════════════════════════════════════════════
// 1. P0 — 페이지 레벨 결과보기 버튼 (정밀진단·스캔·추출·메이커·장마감)
// ═══════════════════════════════════════════════════════════════════════════
test('390px P0: 정밀진단·스캔·추출·메이커·장마감 — 결과보기 버튼 idle→⏳→✨NEW→ready + 결과로 이동 + 오류', { timeout: 180000 }, async () => {
  fs.mkdirSync(SHOT_DIR, { recursive: true });
  const server = await startServer();
  const browser = await launchBrowser();
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, serviceWorkers: 'block' });
  await context.addInitScript(({ holdings }) => {
    try {
      if (!localStorage.getItem('yt_scanner_portfolio_holdings_v10')) localStorage.setItem('yt_scanner_portfolio_holdings_v10', JSON.stringify(holdings));
    } catch (e) {}
  }, { holdings: HOLDINGS });
  const page = await context.newPage();
  const pageErrors = [];
  const consoleErrors = [];
  page.on('pageerror', (e) => pageErrors.push(String(e)));
  page.on('console', (msg) => { if (msg.type() === 'error') consoleErrors.push(msg.text()); });

  const states = { saFail: false, extractFail: false, saOutOfOrder: false, multiVideo: false };
  const mocks = {
    ...nowBodyStaticOverrides(),
    'POST /api/analyze-stock': ({ request }) => {
      let body = {}; try { body = JSON.parse(request.postData() || '{}'); } catch (e) {}
      const q = String(body.query || '');
      if (states.saFail || q.indexOf('실패') >= 0) {
        return { status: 500, body: { error: 'analysis_failed', message: '실시간 일봉 조회 실패(테스트)' }, delayMs: 150 };
      }
      if (states.saOutOfOrder && (q === '삼성전자' || q === '알테오젠')) {
        return { status: 200, body: saResponse(q, q === '알테오젠' ? '196170' : '005930'), delayMs: q === '삼성전자' ? 800 : 90 };
      }
      return { status: 200, body: saResponse(), delayMs: 350 };
    },
    'POST /api/scan': { status: 200, body: SCAN_RESULTS, delayMs: 350 },
    'POST /api/extract-video-metadata': () => {
      if (!states.multiVideo) return { status: 200, body: { videos: [] } };
      return { status: 200, body: { videos: [
        { videoId: 'aaaaaaaaaaa', inputUrl: 'https://www.youtube.com/watch?v=aaaaaaaaaaa', url: 'https://www.youtube.com/watch?v=aaaaaaaaaaa', title: '테스트 영상 A' },
        { videoId: 'bbbbbbbbbbb', inputUrl: 'https://www.youtube.com/watch?v=bbbbbbbbbbb', url: 'https://www.youtube.com/watch?v=bbbbbbbbbbb', title: '테스트 영상 B' },
      ] }, delayMs: 60 };
    },
    'POST /api/extract-strategy': ({ request }) => {
      let body = {}; try { body = JSON.parse(request.postData() || '{}'); } catch (e) {}
      const u = String(body.url || '');
      if (states.multiVideo) {
        if (u.indexOf('bbbbbbbbbbb') >= 0) return { status: 500, body: { error: 'gemini_failed', message: 'B 영상 실패(테스트)' }, delayMs: 120 };
        return { status: 200, body: EXTRACT_STRATEGY, delayMs: 120 };
      }
      if (states.extractFail) return { status: 500, body: { error: 'gemini_failed', message: '매매법 추출 실패(테스트)' }, delayMs: 150 };
      return { status: 200, body: EXTRACT_STRATEGY, delayMs: 350 };
    },
    'POST /api/eod-review': { status: 200, body: EOD_RESPONSE, delayMs: 300 },
    'POST /api/upgrade-strategy': { status: 200, body: { ok: true, aiBriefing: '익일 업그레이드 전략 브리핑(테스트)', engine: 'quant' }, delayMs: 150 },
  };
  const env = { LEARNING_KV: createKv({ saved_strategies: SERVER_STRATEGIES }) };
  try {
    await routeWorkers(page, { env, mocks });
    await openApp(page, `http://127.0.0.1:${server.address().port}/`);

    // 0) 등록 확인: 16개 버튼, 전부 idle, 기존 PR #20/#21/#23 버튼과 중복 없음
    const registered = await page.evaluate(() => [...document.querySelectorAll('.rj-btn')].map((b) => b.getAttribute('data-result-jump') + ':' + b.getAttribute('data-rj-state')));
    const ids = registered.map((x) => x.split(':')[0]).sort();
    assert.deepEqual(ids, ['alertCron', 'alertTest', 'bt', 'btopt', 'eod', 'extract', 'fvgBacktest', 'fvgReport', 'fvgSingle', 'maker', 'paperEval', 'sa', 'scan', 'thKisExec', 'thKisRule', 'thPaper'].sort());
    assert.ok(registered.every((x) => x.endsWith(':idle')), '모든 결과보기 버튼은 idle로 시작');
    assert.equal(await page.locator('#libList .lib-jump-btn').count(), 1, 'PR #23 보관함 종목이동 버튼 유지');
    assert.equal(await page.locator('#libList .rj-btn, #pfHoldingsList .rj-btn').count(), 0, '기존 PR 버튼 영역에 중복 결과보기 없음');
    await assertNoOverflow(page, '초기 390px');

    // idle 클릭 → API 호출 없이 안내 토스트만, 상태 유지
    await page.locator('[data-result-jump="sa"]').scrollIntoViewIfNeeded();
    await page.locator('[data-result-jump="sa"]').click();
    await waitFor(() => page.evaluate(() => { const h = document.getElementById('rjToastHost'); return Boolean(h && /정밀 분석/.test(h.textContent)); }), 'idle toast');
    assert.equal((await rjInfo(page, 'sa')).state, 'idle', 'idle 클릭 후 상태 유지');

    // 1) 종목 정밀진단 (P0) ───────────────────────────────────────────────
    await page.evaluate(() => window.__applyAppTab('analyze', false));
    await page.locator('#saQueryInput').fill('삼성전자');
    await page.evaluate(() => document.getElementById('saAnalyzeBtn').click());
    assert.equal((await rjInfo(page, 'sa')).state, 'running', 'sa running');
    const saRun = await rjInfo(page, 'sa');
    assert.match(saRun.text, /⏳ 진행 중…/);
    assert.equal(saRun.disabled, true);
    assert.equal(saRun.ariaBusy, 'true');
    await waitRj(page, 'sa', 'new');
    const saNew = await rjInfo(page, 'sa');
    assert.match(saNew.text, /✨ 결과보기/, '완료 후 라벨');
    assert.match(saNew.text, /NEW/);
    assert.ok(saNew.cls.includes('is-new'));
    assert.ok(saNew.anim.includes('resultSparkle'), 'resultSparkle 반짝임: ' + saNew.anim);
    // prefers-reduced-motion: reduce → 반짝임 정지
    await page.emulateMedia({ reducedMotion: 'reduce' });
    assert.equal((await rjInfo(page, 'sa')).anim, 'none', 'reduced-motion에서 반짝임 정지');
    await page.emulateMedia({ reducedMotion: 'no-preference' });
    // 반짝이는 NEW 버튼 스크린샷
    await page.locator('[data-result-jump="sa"]').scrollIntoViewIfNeeded();
    await page.evaluate(() => { const h = document.getElementById('rjToastHost'); if (h) h.innerHTML = ''; });
    await page.screenshot({ path: path.join(SHOT_DIR, '01-sa-result-jump-new-390.png') });

    // 클릭 → 결과로 이동 + ready + 하이라이트 + 포커스
    await page.evaluate(() => window.scrollTo(0, 0));
    const y0Sa = await clickJump(page, 'sa');
    await waitRj(page, 'sa', 'ready');
    const saReady = await rjInfo(page, 'sa');
    assert.ok(saReady.cls.includes('is-ready'));
    assert.equal(saReady.cls.includes('is-new'), false, '열람 후 NEW 해제');
    assert.equal(saReady.anim, 'none', '열람 후 반짝임 중지');
    assert.equal(await page.locator('#saResult').evaluate((el) => el.classList.contains('rj-flash')), true, '대상 플래시 하이라이트');
    assert.equal(await page.locator('#saResult').getAttribute('tabindex'), '-1');
    await waitFor(async () => (await targetInViewport(page, '#saResult')).ok, 'saResult in viewport');
    await waitScrollSettled(page);
    const saPos = await targetInViewport(page, '#saResult');
    assert.ok(saPos.scrollY > y0Sa, '결과 위치로 스크롤 이동: ' + JSON.stringify({ saPos, y0Sa }));
    assert.match(await page.locator('#saResult').textContent(), /삼성전자/);
    assert.match(await page.locator('#saResult').textContent(), /20일선 눌림목 스윙/);
    await assertNoOverflow(page, '정밀진단 결과 390px');

    // 오류 경로: ⚠️ 오류 배지 + 사유 + 클릭 시 사유 토스트 + 상태 유지
    await page.evaluate(() => window.scrollTo(0, 0));
    await page.locator('#saQueryInput').fill('실패종목');
    await page.evaluate(() => document.getElementById('saAnalyzeBtn').click());
    await waitRj(page, 'sa', 'error');
    const saErr = await rjInfo(page, 'sa');
    assert.match(saErr.text, /⚠️ 결과보기/);
    assert.match(saErr.text, /오류/);
    assert.ok(saErr.cls.includes('is-error'));
    assert.match(saErr.title, /실시간 일봉 조회 실패\(테스트\)/);
    await page.locator('#rjToastHost').evaluate((h) => { h.innerHTML = ''; });
    await page.locator('[data-result-jump="sa"]').scrollIntoViewIfNeeded();
    await page.locator('[data-result-jump="sa"]').click();
    await waitFor(() => page.evaluate(() => { const h = document.getElementById('rjToastHost'); return Boolean(h && /오류/.test(h.textContent) && /실시간 일봉 조회 실패/.test(h.textContent)); }), 'error toast reason');
    assert.equal((await rjInfo(page, 'sa')).state, 'error', '오류 상태 유지');
    await waitFor(async () => (await targetInViewport(page, '#saStatus')).ok, 'saStatus error notice in viewport');

    // 2) 조건 스캔 (P0) — 전체 보기 탭 유지 + ensureTab ─────────────────
    await page.evaluate(() => window.__applyAppTab('all', false));
    await page.evaluate(() => window.scrollTo(0, 0));
    const stScan0 = await page.evaluate(() => { document.getElementById('scanBtn').click(); return document.querySelector('[data-result-jump="scan"]').getAttribute('data-rj-state'); });
    assert.equal(stScan0, 'running', 'scan running');
    await waitRj(page, 'scan', 'new');
    const scanNew = await rjInfo(page, 'scan');
    assert.match(scanNew.text, /✨ 결과보기/);
    assert.match(scanNew.text, /NEW/);
    const y0Scan = await clickJump(page, 'scan');
    await waitRj(page, 'scan', 'ready');
    assert.equal(await page.evaluate(() => document.body.getAttribute('data-active-tab')), 'all', '전체 보기 탭에서는 탭을 바꾸지 않음');
    await waitFor(async () => (await targetInViewport(page, '#step3Card')).ok, 'step3Card in viewport (all tab)');
    await waitScrollSettled(page);
    const scanPos = await targetInViewport(page, '#step3Card');
    assert.ok(scanPos.scrollY > y0Scan, '스캔 결과로 스크롤 이동');
    assert.match(await page.locator('#step3Card').textContent(), /알테오젠/);

    // 다른 탭에 있을 때(숨김) → ensureTab 이 스캔 탭으로 전환 후 이동
    await page.evaluate(() => window.__applyAppTab('analyze', false));
    await page.evaluate(() => document.querySelector('[data-result-jump="scan"]').click());
    await waitFor(() => page.evaluate(() => document.body.getAttribute('data-active-tab') === 'scan'), 'ensureTab switched to scan');
    await waitFor(async () => (await targetInViewport(page, '#step3Card')).ok, 'step3Card in viewport after ensureTab');
    await waitScrollSettled(page);

    // 다시 스캔(rescanBtn)도 같은 공유 버튼 상태를 갱신
    await page.evaluate(() => window.scrollTo(0, 0));
    await page.locator('#rescanBtn').scrollIntoViewIfNeeded();
    await page.evaluate(() => document.getElementById('rescanBtn').click());
    await waitRj(page, 'scan', 'running');
    await waitRj(page, 'scan', 'new');
    await clickJump(page, 'scan');
    await waitRj(page, 'scan', 'ready');

    // 3) 매매법 추출 (P0) ──────────────────────────────────────────────
    await page.evaluate(() => window.__applyAppTab('scan', false));
    await page.locator('#ytUrl').fill('https://www.youtube.com/watch?v=abCdEfGhIjK');
    await page.evaluate(() => document.getElementById('analyzeBtn').click());
    assert.equal((await rjInfo(page, 'extract')).state, 'running', 'extract running');
    await waitRj(page, 'extract', 'new', 15000);
    await closeIntakeGateIfOpen(page);
    const extNew = await rjInfo(page, 'extract');
    assert.match(extNew.text, /✨ 결과보기/);
    assert.match(await page.locator('#strategyCard').textContent(), /테스트 20일선 돌파 매매법/);
    const y0Ext = await clickJump(page, 'extract');
    await waitRj(page, 'extract', 'ready');
    await waitFor(async () => (await targetInViewport(page, '#strategyCard')).ok, 'strategyCard in viewport');
    await waitScrollSettled(page);
    const extPos = await targetInViewport(page, '#strategyCard');
    assert.ok(extPos.scrollY > y0Ext, '추출 결과로 스크롤 이동');

    // 오류 경로
    states.extractFail = true;
    await page.evaluate(() => window.scrollTo(0, 0));
    await page.locator('#ytUrl').fill('https://www.youtube.com/watch?v=zzYyXxWwVvU');
    await page.locator('#analyzeBtn').scrollIntoViewIfNeeded();
    await page.evaluate(() => document.getElementById('analyzeBtn').click());
    await waitRj(page, 'extract', 'error', 15000);
    const extErr = await rjInfo(page, 'extract');
    assert.match(extErr.text, /⚠️ 결과보기/);
    assert.match(extErr.text, /오류/);
    await page.locator('[data-result-jump="extract"]').click();
    await waitFor(() => page.evaluate(() => { const h = document.getElementById('rjToastHost'); return Boolean(h && /오류/.test(h.textContent)); }), 'extract error toast');
    assert.equal((await rjInfo(page, 'extract')).state, 'error');
    states.extractFail = false;

    // 3-b) 멀티 영상: 1성공+1실패 → 부분 성공 NEW / 실패 job 재시도 실패 → error (과거 성공 job에 속지 않음)
    states.multiVideo = true;
    await page.evaluate(() => window.scrollTo(0, 0));
    await page.locator('#ytUrl').fill('https://www.youtube.com/watch?v=aaaaaaaaaaa\nhttps://www.youtube.com/watch?v=bbbbbbbbbbb');
    await page.locator('#analyzeBtn').scrollIntoViewIfNeeded();
    await page.evaluate(() => document.getElementById('analyzeBtn').click());
    await waitRj(page, 'extract', 'new', 15000);
    assert.match(await page.locator('#analyzeStatus').textContent(), /성공 1개 · 실패 1개/, '부분 성공 요약');
    await closeIntakeGateIfOpen(page);
    const failedJob = page.locator('#extractionJobs .extraction-job.is-error');
    assert.equal(await failedJob.count(), 1, '실패 job 1건 표시');
    await failedJob.locator('button', { hasText: '다시 분석' }).click();
    await waitRj(page, 'extract', 'error', 15000);
    const extRetryErr = await rjInfo(page, 'extract');
    assert.match(extRetryErr.text, /⚠️ 결과보기/);
    assert.match(extRetryErr.text, /오류/);
    assert.match(extRetryErr.title, /B 영상 실패\(테스트\)|실패/);
    states.multiVideo = false;

    // 4) 매매법 메이커 (P0, fast·Arena 두 버튼 공유) ────────────────────
    await page.evaluate(() => window.__applyAppTab('maker', false));
    await page.locator('#makerPromptInput').fill('RSI 매매법 만들어줘');
    // 동기 확인: 클릭 직후 running (실제 Worker fast 설계는 빠르게 끝나므로 evaluate 안에서 즉시 읽는다)
    const makerSync = await page.evaluate(() => {
      document.getElementById('makerGenerateBtn').click();
      const b = document.querySelector('[data-result-jump="maker"]');
      return { state: b.getAttribute('data-rj-state'), text: b.textContent, disabled: b.disabled };
    });
    assert.equal(makerSync.state, 'running', 'maker running (sync)');
    assert.match(makerSync.text, /⏳ 진행 중…/);
    assert.equal(makerSync.disabled, true);
    await waitRj(page, 'maker', 'new', 20000);
    assert.match(await page.locator('#makerResult').textContent(), /후보 랭킹/);
    await page.evaluate(() => window.scrollTo(0, 0));
    const y0Maker = await clickJump(page, 'maker');
    await waitRj(page, 'maker', 'ready');
    await waitFor(async () => (await targetInViewport(page, '#makerResult')).ok, 'makerResult in viewport');
    await waitScrollSettled(page);
    assert.ok((await targetInViewport(page, '#makerResult')).scrollY > y0Maker, '메이커 결과로 스크롤 이동');
    await page.evaluate(() => { const h = document.getElementById('rjToastHost'); if (h) h.innerHTML = ''; });
    await page.screenshot({ path: path.join(SHOT_DIR, '02-maker-result-ready-390.png') });
    // Arena 버튼도 같은 공유 버튼을 running으로 바꾼다(응답은 fast 폴백/실패 모두 가능 — 상태 전이만 확인)
    const arenaSync = await page.evaluate(() => {
      document.getElementById('makerArenaBtn').click();
      return document.querySelector('[data-result-jump="maker"]').getAttribute('data-rj-state');
    });
    assert.equal(arenaSync, 'running', 'Arena 버튼도 공유 결과보기 버튼 running');
    await waitFor(async () => ['new', 'error'].includes((await rjInfo(page, 'maker')).state), 'maker arena settled', 20000);
    if ((await rjInfo(page, 'maker')).state === 'error') await page.evaluate(() => window.YTResultJump.reset('maker'));

    // 5) 장마감 리뷰 (P0) ──────────────────────────────────────────────
    await page.evaluate(() => window.__applyAppTab('portfolio', false));
    await waitFor(() => page.locator('#pfHoldingsList .pf-item').count().then((n) => n === 1), 'holding rendered');
    assert.equal(await page.locator('#pfHoldingsList .pf-result-btn').count(), 1, 'PR #21 결과보기 버튼 유지');
    await page.evaluate(() => window.scrollTo(0, 0));
    const stEod0 = await page.evaluate(() => { document.getElementById('btnRunEodReview').click(); return document.querySelector('[data-result-jump="eod"]').getAttribute('data-rj-state'); });
    assert.equal(stEod0, 'running', 'eod running');
    await waitRj(page, 'eod', 'new', 15000);
    assert.match(await page.locator('#eodReportArea').textContent(), /정규장 마감/);
    assert.match(await page.locator('#eodReportArea').textContent(), /익일 업그레이드 전략 브리핑\(테스트\)/);
    const y0Eod = await clickJump(page, 'eod');
    await waitRj(page, 'eod', 'ready');
    await waitFor(async () => (await targetInViewport(page, '#eodReportArea')).ok, 'eodReportArea in viewport');
    await waitScrollSettled(page);
    assert.ok((await targetInViewport(page, '#eodReportArea')).scrollY > y0Eod, 'EOD 리포트로 스크롤 이동');
    assert.equal(await page.locator('#btnDownloadEodPdf').isVisible(), true);

    // 6) 늦은 응답이 최신 결과 DOM·문구를 덮지 않는다 (정밀진단 A느림 → B빠름) ──
    await page.evaluate(() => window.__applyAppTab('analyze', false));
    states.saOutOfOrder = true;
    await page.evaluate(() => window.scrollTo(0, 0));
    await page.evaluate(() => { document.querySelector('.sa-chip-btn[data-sa-query="삼성전자"]').click(); });
    await page.waitForTimeout(80);
    await page.evaluate(() => { document.querySelector('.sa-chip-btn[data-sa-query="알테오젠"]').click(); });
    await waitRj(page, 'sa', 'new', 5000);
    await page.waitForTimeout(1100); // A(삼성전자, 800ms) 늦은 응답 도착까지 대기
    assert.equal((await rjInfo(page, 'sa')).state, 'new', '늦은 응답이 와도 상태는 최신 결과 NEW 유지');
    const saLateText = await page.locator('#saResult').textContent();
    assert.match(saLateText, /알테오젠/);
    assert.equal(/삼성전자/.test(saLateText), false, '늦은 삼성전자 응답이 결과 DOM을 덮지 않는다');
    const saLateNotice = await page.locator('#saStatus').textContent();
    assert.match(saLateNotice, /알테오젠/);
    assert.equal(/삼성전자/.test(saLateNotice), false, '늦은 응답이 상태 문구를 덮지 않는다');
    states.saOutOfOrder = false;

    await assertNoOverflow(page, '최종 390px');
    assert.deepEqual(pageErrors, [], 'page errors');
    const unexpectedConsole = consoleErrors.filter((t) => !/Failed to load resource: the server responded with a status of 500/.test(t));
    assert.deepEqual(unexpectedConsole, [], 'console errors (의도한 500 오류 응답 제외)');
  } finally {
    await context.close();
    await browser.close();
    server.close();
  }
});

// ═══════════════════════════════════════════════════════════════════════════
// 2. P1 — 모달 내부 + FVG + 가상계좌 평가 (모달 내부 스크롤 · window 불변)
// ═══════════════════════════════════════════════════════════════════════════
test('390px P1: 백테스트·알림·매매허브(모달 내부 스크롤)·가상계좌 평가·FVG v2 — 결과보기 버튼', { timeout: 180000 }, async () => {
  fs.mkdirSync(SHOT_DIR, { recursive: true });
  const server = await startServer();
  const browser = await launchBrowser();
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, serviceWorkers: 'block' });
  await context.addInitScript(({ holdings }) => {
    try {
      if (!localStorage.getItem('yt_scanner_portfolio_holdings_v10')) localStorage.setItem('yt_scanner_portfolio_holdings_v10', JSON.stringify(holdings));
    } catch (e) {}
  }, { holdings: HOLDINGS });
  const page = await context.newPage();
  const pageErrors = [];
  const consoleErrors = [];
  page.on('pageerror', (e) => pageErrors.push(String(e)));
  page.on('console', (msg) => { if (msg.type() === 'error') consoleErrors.push(msg.text()); });

  const mocks = {
    ...nowBodyStaticOverrides(),
    'POST /api/scan': { status: 200, body: SCAN_RESULTS, delayMs: 120 },
    'POST /api/backtest': { status: 200, body: BACKTEST_RESPONSE, delayMs: 300 },
    'POST /api/backtest/optimize': { status: 200, body: OPTIMIZE_RESPONSE, delayMs: 300 },
    'POST /api/alerts/test': { status: 200, body: { ok: true, message: '텔레그램 테스트 알림 발송 성공(테스트)' }, delayMs: 250 },
    'POST /api/alerts/run-now': { status: 200, body: { ok: true, message: '즉시 감시 실행 완료(테스트)' }, delayMs: 250 },
    'GET /api/auto-trade/balance': { status: 200, body: { ok: false, error: 'kis_not_configured', message: 'KIS API 키가 설정되지 않았습니다(테스트)', kis: { mode: 'simulation', modeLabel: '안전 시뮬레이션 (계좌 미연동)', maskedAccount: '미연동' } } },
    'POST /api/paper-trade/buy': { status: 200, body: { ok: true, account: PAPER_ACCOUNT }, delayMs: 250 },
    'POST /api/paper-trade/evaluate': { status: 200, body: { ok: true, totalEquityKrw: 10123000, totalReturnPct: 1.23, autoExecutedEvents: [], account: PAPER_ACCOUNT }, delayMs: 250 },
    'POST /api/auto-trade/rules': { status: 200, body: { ok: true, id: 'rule_test_1' }, delayMs: 250 },
    'POST /api/auto-trade/execute': { status: 200, body: { ok: true, order: { message: '모의 주문 검증 완료(테스트)' } }, delayMs: 250 },
    'POST /api/fvg-report/run': { status: 200, body: { ok: true, report: FVG_REPORT }, delayMs: 300 },
    'POST /api/fvg-smc/scan': { status: 200, body: { ok: true, items: [], summary: {}, regime: null, dataIntegrity: null }, delayMs: 250 },
    'POST /api/fvg-smc/backtest': { status: 200, body: FVG_BACKTEST, delayMs: 300 },
  };
  const env = { LEARNING_KV: createKv({ saved_strategies: SERVER_STRATEGIES }) };
  try {
    await routeWorkers(page, { env, mocks });
    await openApp(page, `http://127.0.0.1:${server.address().port}/`);

    // 1) 백테스트 모달 ────────────────────────────────────────────────
    await page.evaluate(() => window.__applyAppTab('scan', false));
    await page.locator('#btnOpenBacktest').click();
    await waitFor(() => page.locator('#backtestModalBackdrop').evaluate((el) => !el.classList.contains('hidden')), 'backtest modal open');
    const yPage0 = await page.evaluate(() => Math.round(window.scrollY)); // 모달을 연 뒤 배경 스크롤 위치를 기록
    assert.equal((await rjInfo(page, 'bt')).state, 'running', 'bt running');
    await waitRj(page, 'bt', 'new', 15000);
    const btNew = await rjInfo(page, 'bt');
    assert.match(btNew.text, /✨ 결과보기/);
    assert.match(btNew.text, /NEW/);
    await page.evaluate(() => document.querySelector('[data-result-jump="bt"]').click());
    await waitRj(page, 'bt', 'ready');
    await waitScrollSettled(page, '#backtestModalBackdrop .install-modal');
    await waitFor(async () => (await modalTargetInViewport(page, '#backtestModalBackdrop .install-modal', '#btResultWrap')).ok, 'btResultWrap in modal viewport');
    const btPos = await modalTargetInViewport(page, '#backtestModalBackdrop .install-modal', '#btResultWrap');
    assert.ok(btPos.modalScroll > 0, '모달 내부에서 스크롤됨: ' + JSON.stringify(btPos));
    assert.equal(await page.evaluate(() => Math.round(window.scrollY)), yPage0, '모달 이동은 배경 페이지 scrollY 불변');
    await page.evaluate(() => { const h = document.getElementById('rjToastHost'); if (h) h.innerHTML = ''; });
    await page.screenshot({ path: path.join(SHOT_DIR, '03-backtest-result-jump-390.png') });

    // 승률 업그레이드 연구
    await page.locator('#btnRunWinRateOpt').scrollIntoViewIfNeeded();
    const optSync = await page.evaluate(() => { document.getElementById('btnRunWinRateOpt').click(); return document.querySelector('[data-result-jump="btopt"]').getAttribute('data-rj-state'); });
    assert.equal(optSync, 'running', 'btopt running');
    await waitRj(page, 'btopt', 'new', 15000);
    await page.evaluate(() => document.querySelector('[data-result-jump="btopt"]').click());
    await waitRj(page, 'btopt', 'ready');
    await waitScrollSettled(page, '#backtestModalBackdrop .install-modal');
    await waitFor(async () => (await modalTargetInViewport(page, '#backtestModalBackdrop .install-modal', '#btOptWrap')).ok, 'btOptWrap in modal viewport');
    assert.equal(await page.evaluate(() => Math.round(window.scrollY)), yPage0, '배경 페이지 scrollY 불변(btopt)');
    assert.match(await page.locator('#btOptWrap').textContent(), /60일선 상승 레짐 \+ ATR 손절/);

    // 모달을 닫았다 다시 열면 btopt 는 reset(idle) — 이전 문맥 결과가 남지 않는다
    await page.locator('#btnCloseBacktestModal').click();
    await waitFor(() => page.locator('#backtestModalBackdrop').evaluate((el) => el.classList.contains('hidden')), 'backtest modal closed');
    assert.equal((await rjInfo(page, 'btopt')).state, 'ready', '닫기만으로는 상태 유지(재오픈 시 리셋)');
    await page.evaluate(() => document.getElementById('btnOpenBacktest').click());
    await waitFor(async () => (await rjInfo(page, 'btopt')).state === 'idle', 'btopt reset on reopen');
    await waitRj(page, 'bt', 'new', 15000);
    await page.locator('#btnCloseBacktestModal').click();
    await waitFor(() => page.locator('#backtestModalBackdrop').evaluate((el) => el.classList.contains('hidden')), 'backtest modal closed again');

    // 2) 알림 모달 ────────────────────────────────────────────────────
    await page.locator('#btnAlertConfig').click();
    await waitFor(() => page.locator('#alertModalBackdrop').evaluate((el) => !el.classList.contains('hidden')), 'alert modal open');
    const yAlert0 = await page.evaluate(() => Math.round(window.scrollY));
    await page.locator('#btnSendTestAlert').click();
    assert.equal((await rjInfo(page, 'alertTest')).state, 'running', 'alertTest running');
    await waitRj(page, 'alertTest', 'new', 10000);
    await page.evaluate(() => document.querySelector('[data-result-jump="alertTest"]').click());
    await waitRj(page, 'alertTest', 'ready');
    await waitScrollSettled(page, '#alertModalBackdrop .install-modal');
    await waitFor(async () => (await modalTargetInViewport(page, '#alertModalBackdrop .install-modal', '#alertModalStatus')).ok, 'alertModalStatus in modal viewport');
    assert.equal(await page.evaluate(() => Math.round(window.scrollY)), yAlert0, '알림 모달 이동은 배경 scrollY 불변');
    assert.match(await page.locator('#alertModalStatus').textContent(), /테스트 알림 발송 성공/);

    const cronSync = await page.evaluate(() => { document.getElementById('btnRunCronNow').click(); return document.querySelector('[data-result-jump="alertCron"]').getAttribute('data-rj-state'); });
    assert.equal(cronSync, 'running', 'alertCron running');
    assert.equal((await rjInfo(page, 'alertTest')).state, 'idle', '공유 상태줄: 즉시 감시 시작 시 이전 테스트알림 결과보기는 idle로 무효화');
    await waitRj(page, 'alertCron', 'new', 12000);
    await page.evaluate(() => document.querySelector('[data-result-jump="alertCron"]').click());
    await waitRj(page, 'alertCron', 'ready');
    await waitScrollSettled(page, '#alertModalBackdrop .install-modal');
    await waitFor(async () => (await modalTargetInViewport(page, '#alertModalBackdrop .install-modal', '#alertModalStatus')).ok, 'alertModalStatus in modal viewport (cron)');
    assert.match(await page.locator('#alertModalStatus').textContent(), /즉시 감시 실행 완료/);
    await page.locator('#btnCloseAlertModal').click();
    await waitFor(() => page.locator('#alertModalBackdrop').evaluate((el) => el.classList.contains('hidden')), 'alert modal closed');

    // 3) 매매 허브(모달): 가상매수 · KIS 규칙 · KIS 주문 ───────────────
    const payload = { name: '삼성전자', code: '005930', symbol: '005930', market: 'KR', price: 74200, buyLow: 73000, sellTarget: 78000, takeProfit: 82000, stopLoss: 70400, strategyName: '테스트 매매법', grade: 'A' };
    await page.evaluate((p) => window.__ytSynergyBridge.openTradeHub(p, 'B'), payload);
    await waitFor(() => page.locator('#tradeHubBackdrop').evaluate((el) => !el.classList.contains('hidden')), 'trade hub open');
    const yHub0 = await page.evaluate(() => Math.round(window.scrollY));
    await page.locator('#thPaperBuyBtn').scrollIntoViewIfNeeded();
    const buySync = await page.evaluate(() => { document.getElementById('thPaperBuyBtn').click(); return document.querySelector('[data-result-jump="thPaper"]').getAttribute('data-rj-state'); });
    assert.equal(buySync, 'running', 'thPaper running');
    await waitRj(page, 'thPaper', 'new', 10000);
    await page.evaluate(() => document.querySelector('[data-result-jump="thPaper"]').click());
    await waitRj(page, 'thPaper', 'ready');
    await waitScrollSettled(page, '#tradeHubBackdrop .install-modal');
    await waitFor(async () => (await modalTargetInViewport(page, '#tradeHubBackdrop .install-modal', '#thStatus')).ok, 'thStatus in modal viewport (paper)');
    assert.equal(await page.evaluate(() => Math.round(window.scrollY)), yHub0, '매매 허브 이동은 배경 scrollY 불변');
    assert.match(await page.locator('#thStatus').textContent(), /B안 가상 매수 완료/);

    await page.locator('#thTabC').click();
    await waitFor(() => page.locator('#thPaneC').evaluate((el) => !el.classList.contains('hidden')), 'thPaneC visible');
    const ruleSync = await page.evaluate(() => { document.getElementById('thKisSaveRuleBtn').click(); return document.querySelector('[data-result-jump="thKisRule"]').getAttribute('data-rj-state'); });
    assert.equal(ruleSync, 'running', 'thKisRule running');
    assert.equal((await rjInfo(page, 'thPaper')).state, 'idle', '공유 thStatus: 규칙 예약 시작 시 가상매수 결과보기는 idle로 무효화');
    await waitRj(page, 'thKisRule', 'new', 10000);
    await page.evaluate(() => document.querySelector('[data-result-jump="thKisRule"]').click());
    await waitRj(page, 'thKisRule', 'ready');
    await waitScrollSettled(page, '#tradeHubBackdrop .install-modal');
    await waitFor(async () => (await modalTargetInViewport(page, '#tradeHubBackdrop .install-modal', '#thStatus')).ok, 'thStatus in modal viewport (rule)');
    assert.match(await page.locator('#thStatus').textContent(), /C안 예약 완료/);

    const execSync = await page.evaluate(() => { document.getElementById('thKisExecBtn').click(); return document.querySelector('[data-result-jump="thKisExec"]').getAttribute('data-rj-state'); });
    assert.equal(execSync, 'running', 'thKisExec running');
    assert.equal((await rjInfo(page, 'thKisRule')).state, 'idle', '공유 thStatus: 주문 실행 시작 시 규칙예약 결과보기는 idle로 무효화');
    await waitRj(page, 'thKisExec', 'new', 12000);
    await page.evaluate(() => document.querySelector('[data-result-jump="thKisExec"]').click());
    await waitRj(page, 'thKisExec', 'ready');
    await waitScrollSettled(page, '#tradeHubBackdrop .install-modal');
    await waitFor(async () => (await modalTargetInViewport(page, '#tradeHubBackdrop .install-modal', '#thStatus')).ok, 'thStatus in modal viewport (exec)');
    assert.match(await page.locator('#thStatus').textContent(), /모의 주문 검증 완료/);
    await page.evaluate(() => { const h = document.getElementById('rjToastHost'); if (h) h.innerHTML = ''; });
    await page.screenshot({ path: path.join(SHOT_DIR, '04-tradehub-result-jump-390.png') });

    // 매매 허브를 다시 열면 이전 상태는 idle 로 리셋 + 다른 종목의 늦은 응답이 새 상태를 덮지 않는다
    await page.locator('#btnCloseTradeHub').click();
    await waitFor(() => page.locator('#tradeHubBackdrop').evaluate((el) => el.classList.contains('hidden')), 'trade hub closed');
    await page.evaluate((p) => window.__ytSynergyBridge.openTradeHub(p, 'B'), payload);
    await waitFor(() => page.locator('#tradeHubBackdrop').evaluate((el) => !el.classList.contains('hidden')), 'trade hub reopened');
    for (const id of ['thPaper', 'thKisRule', 'thKisExec']) {
      assert.equal((await rjInfo(page, id)).state, 'idle', '허브 재오픈 시 ' + id + ' idle 리셋');
    }
    await page.evaluate(() => document.getElementById('thTabC').click());
    await waitFor(() => page.locator('#thPaneC').evaluate((el) => !el.classList.contains('hidden')), 'thPaneC visible (stale test)');
    const execSync2 = await page.evaluate(() => { document.getElementById('thKisExecBtn').click(); return document.querySelector('[data-result-jump="thKisExec"]').getAttribute('data-rj-state'); });
    assert.equal(execSync2, 'running', 'thKisExec running (stale test)');
    await page.evaluate((p) => window.__ytSynergyBridge.openTradeHub({ ...p, name: '알테오젠', code: '196170', symbol: '196170', price: 310000 }, 'B'), payload);
    assert.equal((await rjInfo(page, 'thKisExec')).state, 'idle', '다른 종목으로 재오픈하면 reset');
    await page.waitForTimeout(600); // 이전 삼성전자 주문 응답(250ms)이 도착한 뒤
    assert.equal(await page.locator('#thStatus').textContent(), '', '이전 종목의 늦은 응답이 새 종목 thStatus 를 덮지 않는다');
    assert.equal((await rjInfo(page, 'thKisExec')).state, 'idle', '늦은 응답이 상태를 바꾸지 않는다');
    const staleToast = await page.locator('#rjToastHost').textContent();
    assert.match(staleToast, /삼성전자/, '늦은 주문 결과는 종목명 포함 토스트로 반드시 알린다: ' + staleToast);
    assert.match(staleToast, /주문 결과|모의 주문 검증 완료/);
    await page.locator('#btnCloseTradeHub').click();
    await waitFor(() => page.locator('#tradeHubBackdrop').evaluate((el) => el.classList.contains('hidden')), 'trade hub closed again');

    // 4) 가상계좌 평가 (관제센터 상단 상태로 이동) ─────────────────────
    await page.evaluate(() => window.__applyAppTab('portfolio', false));
    await waitFor(() => page.locator('#pfHoldingsList .pf-item').count().then((n) => n === 1), 'holding rendered');
    await page.locator('#btnPaperEval').scrollIntoViewIfNeeded();
    const yEval0 = await page.evaluate(() => Math.round(window.scrollY));
    const evalSync = await page.evaluate(() => { document.getElementById('btnPaperEval').click(); return document.querySelector('[data-result-jump="paperEval"]').getAttribute('data-rj-state'); });
    assert.equal(evalSync, 'running', 'paperEval running');
    await waitRj(page, 'paperEval', 'new', 10000);
    await page.locator('[data-result-jump="paperEval"]').click();
    await waitRj(page, 'paperEval', 'ready');
    await waitFor(async () => (await targetInViewport(page, '#tradeCenterStatus')).ok, 'tradeCenterStatus in viewport');
    await waitScrollSettled(page);
    const evalPos = await targetInViewport(page, '#tradeCenterStatus');
    assert.ok(evalPos.scrollY < yEval0 || evalPos.ok, '상태 위치로 이동');
    assert.match(await page.locator('#tradeCenterStatus').textContent(), /총 가상 평가자산/);

    // 5) FVG 16시 리포트 v2 (3트리거) ───────────────────────────────────
    await page.evaluate(() => window.__applyAppTab('fvg', false));
    await page.evaluate(() => window.scrollTo(0, 0));
    const fvgRepSync = await page.evaluate(() => { document.getElementById('btnRunFvgReportNow').click(); return document.querySelector('[data-result-jump="fvgReport"]').getAttribute('data-rj-state'); });
    assert.equal(fvgRepSync, 'running', 'fvgReport running');
    await waitRj(page, 'fvgReport', 'new', 12000);
    assert.equal(await page.locator('#fvgReportWrap').evaluate((el) => !el.classList.contains('hidden')), true, 'FVG 리포트 표시');
    const yFvg0 = await clickJump(page, 'fvgReport');
    await waitRj(page, 'fvgReport', 'ready');
    await waitFor(async () => (await targetInViewport(page, '#fvgReportWrap')).ok, 'fvgReportWrap in viewport');
    await waitScrollSettled(page);
    assert.ok((await targetInViewport(page, '#fvgReportWrap')).scrollY > yFvg0, 'FVG 리포트로 스크롤 이동');
    await page.evaluate(() => { const h = document.getElementById('rjToastHost'); if (h) h.innerHTML = ''; });
    await page.screenshot({ path: path.join(SHOT_DIR, '05-fvg-report-result-390.png') });

    await page.locator('#fvgSingleInput').fill('삼성전자');
    const singleSync = await page.evaluate(() => { document.getElementById('btnRunFvgSingle').click(); return document.querySelector('[data-result-jump="fvgSingle"]').getAttribute('data-rj-state'); });
    assert.equal(singleSync, 'running', 'fvgSingle running');
    assert.equal((await rjInfo(page, 'fvgReport')).state, 'idle', 'FVG 공유 상태줄: 단일확인 시작 시 리포트 결과보기는 idle로 무효화');
    await waitRj(page, 'fvgSingle', 'new', 12000);
    await page.locator('[data-result-jump="fvgSingle"]').click();
    await waitRj(page, 'fvgSingle', 'ready');
    await waitFor(async () => (await targetInViewport(page, '#fvgStatus')).ok, 'fvgStatus in viewport (single not found)');
    assert.match(await page.locator('#fvgStatus').textContent(), /Bullish FVG 구조가 형성되지 않았습니다/);

    const fvgBtSync = await page.evaluate(() => { document.getElementById('btnRunFvgBacktest').click(); return document.querySelector('[data-result-jump="fvgBacktest"]').getAttribute('data-rj-state'); });
    assert.equal(fvgBtSync, 'running', 'fvgBacktest running');
    assert.equal((await rjInfo(page, 'fvgSingle')).state, 'idle', 'FVG 공유 상태줄: 비교 백테스트 시작 시 단일확인 결과보기는 idle로 무효화');
    await waitRj(page, 'fvgBacktest', 'new', 12000);
    await page.locator('[data-result-jump="fvgBacktest"]').click();
    await waitRj(page, 'fvgBacktest', 'ready');
    await waitFor(async () => (await targetInViewport(page, '#fvgCompareBox')).ok, 'fvgCompareBox in viewport');
    assert.match(await page.locator('#fvgCompareBox').textContent(), /고도화 FVG Pro v2/);

    await assertNoOverflow(page, '최종 390px');
    assert.deepEqual(pageErrors, [], 'page errors');
    assert.deepEqual(consoleErrors, [], 'console errors');
  } finally {
    await context.close();
    await browser.close();
    server.close();
  }
});

// ═══════════════════════════════════════════════════════════════════════════
// 3. 헬퍼 견고성 — 토큰 경합 · 오류 사유 XSS · 숨김 대상 NEW 유지 · reset · 멱등
// ═══════════════════════════════════════════════════════════════════════════
test('390px 헬퍼: 늦은 응답 토큰 무시·오류 사유 XSS 0·숨김 대상 NEW 유지·reset·중복 등록 멱등', { timeout: 90000 }, async () => {
  const server = await startServer();
  const browser = await launchBrowser();
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, serviceWorkers: 'block' });
  const page = await context.newPage();
  const pageErrors = [];
  const consoleErrors = [];
  page.on('pageerror', (e) => pageErrors.push(String(e)));
  page.on('console', (msg) => { if (msg.type() === 'error') consoleErrors.push(msg.text()); });
  const env = { LEARNING_KV: createKv({ saved_strategies: SERVER_STRATEGIES }) };
  try {
    await routeWorkers(page, { env, mocks: { ...nowBodyStaticOverrides(), 'POST /api/scan': { status: 200, body: { results: [] } } } });
    await openApp(page, `http://127.0.0.1:${server.address().port}/`);

    const out = await page.evaluate(() => {
      const R = window.YTResultJump;
      const res = {};
      const host = document.createElement('div');
      host.id = 'rjTmpMount';
      document.body.appendChild(host);
      const hiddenEl = document.createElement('div');
      hiddenEl.style.display = 'none';
      hiddenEl.textContent = '숨겨진 결과';
      document.body.appendChild(hiddenEl);
      const reg1 = R.register({ id: 'rjt1', mount: '#rjTmpMount', name: '임시', target: () => hiddenEl, errorTarget: () => hiddenEl, hint: '먼저 실행해 주세요.' });
      const reg2 = R.register({ id: 'rjt1', mount: '#rjTmpMount', name: '임시', target: '#saCard' });
      res.idempotent = Boolean(reg1 && reg1 === reg2) && document.querySelectorAll('#rjTmpMount .rj-btn').length === 1;
      res.missingMount = R.register({ id: 'rjtMissing', mount: '#noSuchMount' }) === null;

      // 토큰 경합: 늦은(이전) 응답은 무시, 최신 토큰만 반영
      const t1 = R.start('rjt1');
      const t2 = R.start('rjt1');
      res.staleFinishIgnored = R.finish('rjt1', t1) === false && R.stateOf('rjt1') === 'running';
      res.staleFailIgnored = R.fail('rjt1', t1, 'old') === false && R.stateOf('rjt1') === 'running';
      res.latestFinish = R.finish('rjt1', t2) === true && R.stateOf('rjt1') === 'new';
      res.doubleFinishIgnored = R.finish('rjt1', t2) === false;
      res.isCurrentLatest = R.isCurrent('rjt1', t2) === true && R.isCurrent('rjt1', t1) === false && R.isCurrent('rjt1', null) === false;

      // 숨김/없는 대상 → NEW 유지 + 안내 토스트
      const btn = document.querySelector('#rjTmpMount .rj-btn');
      btn.click();
      res.hiddenKeepsNew = R.stateOf('rjt1') === 'new';
      res.hiddenToast = (document.getElementById('rjToastHost') || {}).textContent || '';

      // reset 은 토큰을 무효화
      const t3 = R.start('rjt1');
      R.reset('rjt1');
      res.resetInvalidates = R.finish('rjt1', t3) === false && R.stateOf('rjt1') === 'idle';
      return res;
    });
    assert.equal(out.idempotent, true, '중복 등록 멱등');
    assert.equal(out.missingMount, true, 'mount 누락은 조용히 null');
    assert.equal(out.staleFinishIgnored, true, '이전 토큰 finish 무시');
    assert.equal(out.staleFailIgnored, true, '이전 토큰 fail 무시');
    assert.equal(out.latestFinish, true, '최신 토큰 finish 반영');
    assert.equal(out.doubleFinishIgnored, true, 'running 아님 → finish 무시');
    assert.equal(out.isCurrentLatest, true, 'isCurrent: 최신 토큰만 true');
    assert.equal(out.hiddenKeepsNew, true, '숨김 대상이면 NEW 유지');
    assert.match(out.hiddenToast, /아직 표시할 결과가 없습니다/, '숨김 대상 안내 토스트');

    // 이제 보이는 대상(#makerCard 는 all 탭에서 보임)으로 다시 등록해 오류 사유 XSS·오류 상태 유지 확인
    const err = await page.evaluate(() => {
      const R = window.YTResultJump;
      R.register({ id: 'rjt2', mount: '#rjTmpMount', name: '임시 오류', target: '#makerCard', errorTarget: '#makerCard' });
      const t = R.start('rjt2');
      R.fail('rjt2', t, '<img src=x onerror="window.__rjXss=1"> 실패 사유');
      const b = document.querySelector('[data-result-jump="rjt2"]');
      const st = b.getAttribute('data-rj-state');
      const title = b.getAttribute('title') || '';
      const hasImgBefore = b.querySelectorAll('img').length;
      b.click();
      const toast = document.getElementById('rjToastHost');
      return {
        state: st, title, hasImgBefore,
        xss: window.__rjXss, imgInToast: toast ? toast.querySelectorAll('img').length : -1,
        toastText: toast ? toast.textContent : '',
        afterClickState: b.getAttribute('data-rj-state'),
        flashed: document.getElementById('makerCard').classList.contains('rj-flash'),
      };
    });
    assert.equal(err.state, 'error');
    assert.match(err.title, /onerror/);
    assert.equal(err.hasImgBefore, 0, '버튼에 img 주입 없음');
    assert.equal(err.xss, undefined, 'onerror 스크립트 실행 없음(XSS 0)');
    assert.equal(err.imgInToast, 0, '토스트에 img 주입 없음');
    assert.match(err.toastText, /^오류: /);
    assert.match(err.toastText, /<img src=x onerror=/);
    assert.equal(err.afterClickState, 'error', '오류 상태는 클릭 후에도 유지');
    assert.equal(err.flashed, true, '오류 대상 플래시');

    // 오류 사유의 민감정보(토큰·내부 URL·계좌번호 형태) 가리기
    const redact = await page.evaluate(() => {
      const R = window.YTResultJump;
      R.register({ id: 'rjt3', mount: '#rjTmpMount', name: '임시 민감', target: '#makerCard', errorTarget: '#makerCard' });
      const t = R.start('rjt3');
      R.fail('rjt3', t, 'Bearer abcdefghijklmnop1234567890 https://internal.example.co.kr/api?key=secretkey123 token=abc123 sk-live-9f8e7d6c5b 계좌 110-123-456789');
      const b = document.querySelector('[data-result-jump="rjt3"]');
      return { title: b.getAttribute('title') || '', aria: b.getAttribute('aria-label') || '' };
    });
    assert.equal(/secretkey123|internal\.example|abcdefghijklmnop|sk-live-9f8e7d6c5b|token=abc123|110-123-456789/.test(redact.title), false, '민감정보 가리기(title): ' + redact.title);
    assert.match(redact.title, /Bearer \[생략\]/);
    assert.match(redact.title, /token=\[생략\]/);
    assert.match(redact.title, /\[링크 생략\]/);
    assert.match(redact.title, /\[키\/식별자 생략\]/);
    assert.match(redact.title, /\[번호 생략\]/);
    assert.equal(/secretkey123|internal\.example|abcdefghijklmnop|sk-live-9f8e7d6c5b|token=abc123|110-123-456789/.test(redact.aria), false, '민감정보 가리기(aria-label): ' + redact.aria);

    await assertNoOverflow(page, '390px');
    assert.deepEqual(pageErrors, [], 'page errors');
    assert.deepEqual(consoleErrors, [], 'console errors');
  } finally {
    await context.close();
    await browser.close();
    server.close();
  }
});
