// tests/kis-closed-positions-ui.spec.mjs — v22.18 390px Playwright 검증
//  · 보유 0주 종료 종목: 컴팩트 1줄 + [삭제](터치 44px+, 확인창 없음) + [숨긴 종료 N건 복원] + localStorage 영구 저장
//  · 보유 0종목이면 거대한 카드 없이 "보유 0종목 · 현금 대기 중" 1줄
//  · 헤더 새로고침 우측 인라인 · 메타 1줄(계좌 ****-0-01 · 21:29 조회 · 읽기 전용)
//  · 실보유 종목의 STOP_LOSS 등 청산 신호는 기존대로 표시
// 실계좌·실주문 호출 없음: 모든 Worker 요청은 Playwright route mock 으로 응답한다.
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SHOT_DIR = process.env.CLOSED_POS_SHOT_DIR || '';
if (SHOT_DIR) fs.mkdirSync(SHOT_DIR, { recursive: true });

const KIS = { mode: 'live', modeLabel: 'KIS 실전 계좌', maskedAccount: '****-0-01' };
const POLICY = { stopLossPct: 5, takeProfitPct: 10, closeCutoffKst: '15:20', kstNow: '21:29' };
const CHECKED_AT = '2026-12-29T12:29:37.000Z'; // KST 21:29:37

function closedPos(overrides = {}) {
  return {
    code: '347850', name: '디앤디파마텍', holdingQty: 0, sellableQty: 0,
    avgPrice: 37100, currentPrice: 37400, evalAmountKrw: 0, pnlAmountKrw: 0, pnlPct: 0,
    action: 'CLOSED', closed: true,
    exitCheck: {
      stopLossPct: 5, takeProfitPct: 10, closeCutoffKst: '15:20',
      stopLossTriggered: false, takeProfitTriggered: false, closeCutoffReached: false,
      exitReasons: [], exitSignal: 'CLOSED', exitRecommended: false, closed: true,
    },
    ...overrides,
  };
}

function openPos(overrides = {}) {
  return {
    code: '005930', name: '삼성전자', holdingQty: 1, sellableQty: 1,
    avgPrice: 37100, currentPrice: 37200, evalAmountKrw: 37200, pnlAmountKrw: 100, pnlPct: 0.26,
    action: 'HOLD', closed: false,
    exitCheck: {
      stopLossPct: 5, takeProfitPct: 10, closeCutoffKst: '15:20',
      stopLossTriggered: false, takeProfitTriggered: false, closeCutoffReached: false,
      exitReasons: [], exitSignal: 'HOLD', exitRecommended: false, closed: false,
    },
    ...overrides,
  };
}

function positionsPayload(positions) {
  const open = positions.filter((p) => !(p.closed === true || p.action === 'CLOSED'));
  const closed = positions.filter((p) => (p.closed === true || p.action === 'CLOSED'));
  return {
    ok: true,
    kis: KIS,
    policy: POLICY,
    positions,
    closedPositions: closed,
    summary: {
      count: open.length,
      holdingCount: open.length,
      closedCount: closed.length,
      exitCandidateCount: open.filter((p) => p.exitCheck && p.exitCheck.exitRecommended).length,
      exitSignalCount: open.filter((p) => p.exitCheck && p.exitCheck.exitRecommended).length,
      totalEvalAmountKrw: open.reduce((s, p) => s + (Number(p.evalAmountKrw) || 0), 0),
      totalPnlAmountKrw: open.reduce((s, p) => s + (Number(p.pnlAmountKrw) || 0), 0),
    },
    checkedAt: CHECKED_AT,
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

let positionsBody = positionsPayload([]);
let positionsStatus = 200;
const positionsRequests = [];

async function routeAll(page) {
  await page.route('**/*', async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.hostname === '127.0.0.1') return route.continue();
    const headers = {
      'access-control-allow-origin': '*',
      'access-control-allow-methods': 'GET, POST, PATCH, PUT, DELETE, OPTIONS',
      'access-control-allow-headers': 'Content-Type, Authorization, X-Yt-Auth',
      'content-type': 'application/json',
    };
    if (request.method() === 'OPTIONS') return route.fulfill({ status: 204, headers });
    if (url.pathname === '/api/auto-trade/positions') {
      positionsRequests.push(url.pathname);
      return route.fulfill({ status: positionsStatus, headers, body: JSON.stringify(positionsBody) });
    }
    if (url.pathname === '/api/auth/status') return route.fulfill({ status: 200, headers, body: JSON.stringify({ ok: true, enabled: true, unlocked: true }) });
    if (url.pathname === '/api/health') return route.fulfill({ status: 200, headers, body: JSON.stringify({ ok: true, status: 'ok' }) });
    if (url.pathname === '/api/portfolio') return route.fulfill({ status: 200, headers, body: JSON.stringify({ ok: true, holdings: [] }) });
    if (url.pathname === '/api/strategies') return route.fulfill({ status: 200, headers, body: JSON.stringify({ ok: true, persisted: true, unlimited: true, strategies: [], health: { total: 0, executable: 0, needs_params: 0 }, duplicates: { groups: 0, duplicateCount: 0 } }) });
    if (url.pathname === '/api/trade/status') return route.fulfill({ status: 200, headers, body: JSON.stringify({ ok: true, usdKrw: 1330, usdKrwSource: 'fallback', kis: KIS, killSwitch: { active: false, reason: '' } }) });
    if (url.pathname === '/api/paper-trade') return route.fulfill({ status: 200, headers, body: JSON.stringify({ ok: true, usdKrw: 1330, account: { initialSeedKrw: 10000000, cashKrw: 10000000, realizedPnlKrw: 0, wins: 0, losses: 0, positions: [], history: [] } }) });
    if (url.pathname === '/api/auto-trade/rules') return route.fulfill({ status: 200, headers, body: JSON.stringify({ ok: true, kis: KIS, killSwitch: { active: false, reason: '' }, rules: [] }) });
    return route.fulfill({ status: 200, headers, body: JSON.stringify({ ok: true }) });
  });
}

async function launchBrowser() {
  return chromium.launch({ headless: true });
}

async function openPortfolio(browser, baseUrl, opts = {}) {
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, serviceWorkers: 'block' });
  const page = await ctx.newPage();
  const dialogs = [];
  page.on('dialog', async (d) => { dialogs.push(d.type()); await d.dismiss().catch(() => {}); });
  await routeAll(page);
  await page.addInitScript(({ token }) => {
    try {
      localStorage.setItem('yt_scanner_active_tab_v12', 'portfolio');
      if (token) localStorage.setItem('yt_scanner_auth_jwt_v14', token);
    } catch (e) {}
  }, { token: 'dummy-token-for-ui-test' });
  await page.goto(baseUrl + '/index.html', { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('#kisLivePositionsPanel', { state: 'attached', timeout: 15000 });
  return { ctx, page, dialogs };
}

async function waitReady(page) {
  await page.waitForFunction(() => {
    const panel = document.querySelector('#kisLivePositionsPanel');
    if (!panel) return false;
    const loading = document.querySelector('#kisLivePositionsStatus');
    return !(loading && loading.classList.contains('wait'));
  }, null, { timeout: 15000 });
  await page.waitForTimeout(150);
}

function shot(page, locator, name) {
  if (!SHOT_DIR) return Promise.resolve();
  return locator
    ? locator.screenshot({ path: path.join(SHOT_DIR, name) })
    : page.screenshot({ path: path.join(SHOT_DIR, name), fullPage: false });
}

async function assertNoOverflow(page, label) {
  const overflow = await page.evaluate(() => ({ sw: document.documentElement.scrollWidth, cw: document.documentElement.clientWidth }));
  assert.ok(overflow.sw <= overflow.cw + 1, `${label}: 가로 넘침 ${overflow.sw} > ${overflow.cw}`);
}

test('390px: 보유 0주 종료 종목(스크린샷 재현) — 1줄 컴팩트 카드 · 거짓 CLOSE_CUTOFF 없음 · "보유 0종목 · 현금 대기 중" · 헤더 인라인 새로고침 · 메타 1줄', { timeout: 120000 }, async () => {
  positionsStatus = 200;
  positionsBody = positionsPayload([closedPos()]);
  const server = await startServer();
  const baseUrl = 'http://127.0.0.1:' + server.address().port;
  const browser = await launchBrowser();
  try {
    const { ctx, page } = await openPortfolio(browser, baseUrl);
    await waitReady(page);
    await page.waitForSelector('#kisLivePositionsList .kis-pos-closed', { timeout: 10000 });
    const r = await page.evaluate(() => {
      const rect = (el) => { const b = el.getBoundingClientRect(); return { top: b.top, bottom: b.bottom, left: b.left, right: b.right, width: b.width, height: b.height }; };
      const meta = document.querySelector('#kisLivePositionsMeta');
      const title = document.querySelector('#kisLivePositionsTitle');
      const refresh = document.querySelector('#btnKisLivePositionsRefresh');
      const closedRow = document.querySelector('#kisLivePositionsList .kis-pos-closed');
      const del = closedRow.querySelector('.kis-pos-del-btn');
      const metaCs = getComputedStyle(meta);
      const panel = document.querySelector('#kisLivePositionsPanel');
      return {
        meta: meta.textContent.trim(),
        metaTitle: meta.getAttribute('title') || '',
        metaWhiteSpace: metaCs.whiteSpace,
        metaHeight: meta.getBoundingClientRect().height,
        metaLineHeight: parseFloat(metaCs.lineHeight),
        titleRect: rect(title),
        refreshRect: rect(refresh),
        refreshText: refresh.textContent.trim(),
        refreshDisabled: refresh.disabled,
        summaryHidden: document.querySelector('#kisLivePositionsSummary').classList.contains('hidden'),
        summaryText: document.querySelector('#kisLivePositionsSummary').textContent.trim(),
        emptyHidden: document.querySelector('#kisLivePositionsEmpty').classList.contains('hidden'),
        emptyText: document.querySelector('#kisLivePositionsEmpty').textContent.trim(),
        openCards: document.querySelectorAll('#kisLivePositionsList .kis-pos-item').length,
        closedRows: document.querySelectorAll('#kisLivePositionsList .kis-pos-closed').length,
        closedText: closedRow.textContent.replace(/\s+/g, ' ').trim(),
        closedRect: rect(closedRow),
        delRect: rect(del),
        delText: del.textContent.trim(),
        hasExitBadge: !!document.querySelector('#kisLivePositionsList .kis-pos-exit'),
        hasAlertClass: !!document.querySelector('#kisLivePositionsList .kis-pos-alert'),
        restoreHidden: document.querySelector('#kisLivePositionsRestore').classList.contains('hidden'),
        panelRect: rect(panel),
      };
    });
    assert.equal(r.meta, '계좌 ****-0-01 · 21:29 조회 · 읽기 전용');
    assert.equal(r.metaWhiteSpace, 'nowrap', '메타는 1줄 nowrap');
    assert.ok(r.metaHeight <= r.metaLineHeight * 1.6, `메타 줄 수: 높이 ${r.metaHeight} / 줄높이 ${r.metaLineHeight}`);
    assert.match(r.metaTitle, /기준 손절 -5% \/ 익절 \+10% \/ 장마감 15:20 KST/, '상세 기준은 title 로 보존');
    // 헤더: 제목 · 새로고침 우측 인라인 (같은 줄)
    assert.ok(Math.abs((r.titleRect.top + r.titleRect.bottom) / 2 - (r.refreshRect.top + r.refreshRect.bottom) / 2) < 14, '새로고침 버튼이 제목과 같은 줄(인라인)');
    assert.ok(r.refreshRect.left > r.titleRect.left + 40, '새로고침 버튼은 우측');
    assert.ok(r.refreshRect.width <= 120, `새로고침 버튼 폭 ${r.refreshRect.width}`);
    assert.equal(r.refreshText, '🔄 새로고침');
    // 보유 0종목 상태: 거대한 카드 없이 1줄
    assert.equal(r.summaryHidden, true);
    assert.equal(r.emptyHidden, false);
    assert.equal(r.emptyText, '보유 0종목 · 현금 대기 중');
    assert.equal(r.openCards, 0);
    assert.equal(r.closedRows, 1);
    assert.match(r.closedText, /디앤디파마텍/);
    assert.match(r.closedText, /347850/);
    assert.match(r.closedText, /종료 0주/);
    assert.equal(r.closedText.includes('CLOSE_CUTOFF'), false, '거짓 CLOSE_CUTOFF 신호 금지');
    assert.equal(r.hasExitBadge, false);
    assert.equal(r.hasAlertClass, false);
    assert.ok(r.closedRect.height <= 60, `종료 1줄 카드 높이 ${r.closedRect.height}px`);
    assert.ok(r.delRect.height >= 44 && r.delRect.width >= 44, `삭제 버튼 터치 44px+: ${r.delRect.width}x${r.delRect.height}`);
    assert.equal(r.delText, '삭제');
    assert.equal(r.restoreHidden, true);
    assert.ok(r.panelRect.height <= 190, `패널 높이 ${r.panelRect.height}px (스크린샷 당시 대비 대폭 축소)`);
    await assertNoOverflow(page, '종료 종목 전용 390px');

    await page.locator('#kisLivePositionsPanel').scrollIntoViewIfNeeded();
    await page.waitForTimeout(150);
    await shot(page, null, '01-closed-only-390.png');
    await shot(page, page.locator('#kisLivePositionsPanel'), '01b-closed-only-panel.png');
    // 라이트 테마 확인
    await page.evaluate(() => { document.documentElement.setAttribute('data-theme', 'light'); });
    await page.waitForTimeout(150);
    await shot(page, page.locator('#kisLivePositionsPanel'), '01c-closed-only-panel-light.png');
    await ctx.close();
  } finally {
    await browser.close();
    server.close();
  }
});

test('390px: [삭제] → 확인창 없이 즉시 숨김 · [숨긴 종료 1건 복원] · 새로고침/재접속에도 유지 · 복원', { timeout: 120000 }, async () => {
  positionsStatus = 200;
  positionsBody = positionsPayload([closedPos()]);
  const server = await startServer();
  const baseUrl = 'http://127.0.0.1:' + server.address().port;
  const browser = await launchBrowser();
  try {
    const { ctx, page, dialogs } = await openPortfolio(browser, baseUrl);
    await waitReady(page);
    await page.waitForSelector('#kisLivePositionsList .kis-pos-closed', { timeout: 10000 });

    await page.click('#kisLivePositionsList .kis-pos-del-btn');
    await page.waitForTimeout(150);
    const afterDel = await page.evaluate(() => ({
      closedRows: document.querySelectorAll('#kisLivePositionsList .kis-pos-closed').length,
      openCards: document.querySelectorAll('#kisLivePositionsList .kis-pos-item').length,
      emptyHidden: document.querySelector('#kisLivePositionsEmpty').classList.contains('hidden'),
      emptyText: document.querySelector('#kisLivePositionsEmpty').textContent.trim(),
      restoreHidden: document.querySelector('#kisLivePositionsRestore').classList.contains('hidden'),
      restoreText: document.querySelector('#kisLivePositionsRestore').textContent.trim(),
      ls: localStorage.getItem('yt_scanner_kis_closed_hidden_v1') || '',
    }));
    assert.equal(dialogs.length, 0, 'window.confirm 등 대화상자 금지');
    assert.equal(afterDel.closedRows, 0);
    assert.equal(afterDel.openCards, 0);
    assert.equal(afterDel.emptyHidden, false);
    assert.equal(afterDel.emptyText, '보유 0종목 · 현금 대기 중');
    assert.equal(afterDel.restoreHidden, false);
    assert.equal(afterDel.restoreText, '숨긴 종료 1건 복원');
    assert.match(afterDel.ls, /347850/);
    await page.locator('#kisLivePositionsPanel').scrollIntoViewIfNeeded();
    await page.waitForTimeout(100);
    await shot(page, null, '02-after-delete-390.png');
    await shot(page, page.locator('#kisLivePositionsPanel'), '02b-after-delete-panel.png');

    // 새로고침 → 숨김 유지
    await page.click('#btnKisLivePositionsRefresh');
    await waitReady(page);
    await page.waitForTimeout(200);
    assert.equal(await page.locator('#kisLivePositionsList .kis-pos-closed').count(), 0, '새로고침 후에도 숨김 유지');
    assert.match(await page.locator('#kisLivePositionsRestore').textContent(), /숨긴 종료 1건 복원/);

    // 재접속(같은 컨텍스트 localStorage 유지) → 숨김 유지
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.waitForSelector('#kisLivePositionsList .kis-pos-closed', { state: 'detached', timeout: 5000 }).catch(() => {});
    await waitReady(page);
    await page.waitForTimeout(200);
    assert.equal(await page.locator('#kisLivePositionsList .kis-pos-closed').count(), 0, '재접속 후에도 localStorage 숨김 유지');
    assert.match(await page.locator('#kisLivePositionsRestore').textContent(), /숨긴 종료 1건 복원/);

    // 복원 → 1줄 카드 되돌아옴
    await page.click('#kisLivePositionsRestore');
    await page.waitForTimeout(150);
    assert.equal(await page.locator('#kisLivePositionsList .kis-pos-closed').count(), 1, '복원 후 종료 종목 다시 표시');
    assert.equal(await page.locator('#kisLivePositionsRestore').evaluate((el) => el.classList.contains('hidden')), true);
    const lsAfterRestore = await page.evaluate(() => localStorage.getItem('yt_scanner_kis_closed_hidden_v1'));
    assert.ok(!lsAfterRestore || !lsAfterRestore.includes('347850'), '복원 시 localStorage 숨김 해제');
    assert.equal(dialogs.length, 0);
    await page.locator('#kisLivePositionsPanel').scrollIntoViewIfNeeded();
    await page.waitForTimeout(100);
    await shot(page, page.locator('#kisLivePositionsPanel'), '03-restored-panel.png');
    await ctx.close();
  } finally {
    await browser.close();
    server.close();
  }
});

test('390px: 실보유 1종목 + 종료 1종목 — 요약 보유 1종목(종료 제외) · 실보유 카드 유지 · 종료 1줄 카드', { timeout: 120000 }, async () => {
  positionsStatus = 200;
  positionsBody = positionsPayload([openPos(), closedPos()]);
  const server = await startServer();
  const baseUrl = 'http://127.0.0.1:' + server.address().port;
  const browser = await launchBrowser();
  try {
    const { ctx, page } = await openPortfolio(browser, baseUrl);
    await waitReady(page);
    await page.waitForSelector('#kisLivePositionsList .kis-pos-closed', { timeout: 10000 });
    const r = await page.evaluate(() => ({
      meta: document.querySelector('#kisLivePositionsMeta').textContent.trim(),
      summary: document.querySelector('#kisLivePositionsSummary').textContent.trim(),
      summaryClass: document.querySelector('#kisLivePositionsSummary').className,
      emptyHidden: document.querySelector('#kisLivePositionsEmpty').classList.contains('hidden'),
      openCards: document.querySelectorAll('#kisLivePositionsList .kis-pos-item').length,
      closedRows: document.querySelectorAll('#kisLivePositionsList .kis-pos-closed').length,
      openBadge: document.querySelector('#kisLivePositionsList .kis-pos-item .kis-pos-exit')?.textContent,
      closedText: document.querySelector('#kisLivePositionsList .kis-pos-closed')?.textContent.replace(/\s+/g, ' ').trim(),
    }));
    assert.equal(r.summary, '보유 1종목 · 총 평가손익 +100원');
    assert.equal(r.summaryClass.includes('has-alert'), false);
    assert.equal(r.emptyHidden, true);
    assert.equal(r.openCards, 1);
    assert.equal(r.closedRows, 1);
    assert.equal(r.openBadge, 'HOLD · 보유 유지');
    assert.equal(r.closedText.includes('CLOSE_CUTOFF'), false);
    await assertNoOverflow(page, '혼합 390px');
    await page.locator('#kisLivePositionsPanel').scrollIntoViewIfNeeded();
    await page.waitForTimeout(150);
    await shot(page, null, '04-mixed-open-and-closed-390.png');
    await shot(page, page.locator('#kisLivePositionsPanel'), '04b-mixed-panel.png');
    await ctx.close();
  } finally {
    await browser.close();
    server.close();
  }
});

test('390px: 완전 빈 계좌 → "보유 0종목 · 현금 대기 중" 1줄만 (거대한 카드 0)', { timeout: 120000 }, async () => {
  positionsStatus = 200;
  positionsBody = positionsPayload([]);
  const server = await startServer();
  const baseUrl = 'http://127.0.0.1:' + server.address().port;
  const browser = await launchBrowser();
  try {
    const { ctx, page } = await openPortfolio(browser, baseUrl);
    await waitReady(page);
    await page.waitForSelector('#kisLivePositionsEmpty:not(.hidden)', { timeout: 10000 });
    const r = await page.evaluate(() => ({
      emptyText: document.querySelector('#kisLivePositionsEmpty').textContent.trim(),
      listChildren: document.querySelector('#kisLivePositionsList').children.length,
      summaryHidden: document.querySelector('#kisLivePositionsSummary').classList.contains('hidden'),
      panelHeight: document.querySelector('#kisLivePositionsPanel').getBoundingClientRect().height,
      meta: document.querySelector('#kisLivePositionsMeta').textContent.trim(),
    }));
    assert.equal(r.emptyText, '보유 0종목 · 현금 대기 중');
    assert.equal(r.listChildren, 0);
    assert.equal(r.summaryHidden, true);
    assert.equal(r.meta, '계좌 ****-0-01 · 21:29 조회 · 읽기 전용');
    assert.ok(r.panelHeight <= 150, `빈 계좌 패널 높이 ${r.panelHeight}px`);
    await page.locator('#kisLivePositionsPanel').scrollIntoViewIfNeeded();
    await page.waitForTimeout(150);
    await shot(page, page.locator('#kisLivePositionsPanel'), '05-empty-panel.png');
    await ctx.close();
  } finally {
    await browser.close();
    server.close();
  }
});

test('390px: 레거시 응답(action/closed 없음, 보유 0주)도 종료 1줄로 처리 — 붉은 청산 신호 카드 미표시', { timeout: 120000 }, async () => {
  positionsStatus = 200;
  const legacyClosed = {
    code: '347850', name: '디앤디파마텍', holdingQty: 0, sellableQty: 0,
    avgPrice: 0, currentPrice: 37400, evalAmountKrw: 0, pnlAmountKrw: 0, pnlPct: 0,
    // 구버전 Worker 가 붙이던 거짓 신호를 흉내낸다 — 프런트가 qty 0 로 종료 처리해야 한다.
    exitCheck: { stopLossTriggered: false, takeProfitTriggered: false, closeCutoffReached: true, exitReasons: ['CLOSE_CUTOFF'], exitSignal: 'CLOSE_CUTOFF', exitRecommended: true },
  };
  positionsBody = {
    ok: true, kis: KIS, policy: POLICY, positions: [legacyClosed],
    summary: { count: 1, exitCandidateCount: 1, totalEvalAmountKrw: 0, totalPnlAmountKrw: 0 }, checkedAt: CHECKED_AT,
  };
  const server = await startServer();
  const baseUrl = 'http://127.0.0.1:' + server.address().port;
  const browser = await launchBrowser();
  try {
    const { ctx, page } = await openPortfolio(browser, baseUrl);
    await waitReady(page);
    await page.waitForSelector('#kisLivePositionsList .kis-pos-closed', { timeout: 10000 });
    const r = await page.evaluate(() => ({
      openCards: document.querySelectorAll('#kisLivePositionsList .kis-pos-item').length,
      closedRows: document.querySelectorAll('#kisLivePositionsList .kis-pos-closed').length,
      summaryHidden: document.querySelector('#kisLivePositionsSummary').classList.contains('hidden'),
      emptyText: document.querySelector('#kisLivePositionsEmpty').textContent.trim(),
      exitBadges: document.querySelectorAll('#kisLivePositionsList .kis-pos-exit').length,
      alertCards: document.querySelectorAll('#kisLivePositionsList .kis-pos-alert').length,
    }));
    assert.equal(r.openCards, 0);
    assert.equal(r.closedRows, 1);
    assert.equal(r.summaryHidden, true, '거짓 "청산 신호 1건" 요약 숨김');
    assert.equal(r.emptyText, '보유 0종목 · 현금 대기 중');
    assert.equal(r.exitBadges, 0);
    assert.equal(r.alertCards, 0);
    await ctx.close();
  } finally {
    await browser.close();
    server.close();
  }
});

test('390px: 실보유 STOP_LOSS 청산 신호는 기존대로 표시 (회귀)', { timeout: 120000 }, async () => {
  positionsStatus = 200;
  positionsBody = positionsPayload([
    openPos({
      pnlAmountKrw: -600, pnlPct: -1.62, action: 'STOP_LOSS',
      exitCheck: { stopLossPct: 5, takeProfitPct: 10, closeCutoffKst: '15:20', stopLossTriggered: true, takeProfitTriggered: false, closeCutoffReached: false, exitReasons: ['STOP_LOSS'], exitSignal: 'STOP_LOSS', exitRecommended: true, closed: false },
    }),
  ]);
  const server = await startServer();
  const baseUrl = 'http://127.0.0.1:' + server.address().port;
  const browser = await launchBrowser();
  try {
    const { ctx, page } = await openPortfolio(browser, baseUrl);
    await waitReady(page);
    await page.waitForSelector('#kisLivePositionsList .kis-pos-item', { timeout: 10000 });
    const r = await page.evaluate(() => ({
      summary: document.querySelector('#kisLivePositionsSummary').textContent.trim(),
      summaryClass: document.querySelector('#kisLivePositionsSummary').className,
      itemClass: document.querySelector('#kisLivePositionsList .kis-pos-item').className,
      badge: document.querySelector('#kisLivePositionsList .kis-pos-exit').textContent,
      badgeSignal: document.querySelector('#kisLivePositionsList .kis-pos-exit').getAttribute('data-exit-signal'),
      emptyHidden: document.querySelector('#kisLivePositionsEmpty').classList.contains('hidden'),
    }));
    assert.equal(r.summary, '보유 1종목 · 총 평가손익 -600원 · 청산 신호 1건');
    assert.equal(r.summaryClass.includes('has-alert'), true);
    assert.equal(r.itemClass.includes('kis-pos-alert'), true);
    assert.equal(r.badge, 'STOP_LOSS · 손절 기준 도달');
    assert.equal(r.badgeSignal, 'STOP_LOSS');
    assert.equal(r.emptyHidden, true);
    await page.locator('#kisLivePositionsPanel').scrollIntoViewIfNeeded();
    await page.waitForTimeout(150);
    await shot(page, page.locator('#kisLivePositionsPanel'), '06-stop-loss-panel.png');
    await ctx.close();
  } finally {
    await browser.close();
    server.close();
  }
});
