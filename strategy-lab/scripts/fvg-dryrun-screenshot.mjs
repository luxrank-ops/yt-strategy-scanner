// strategy-lab/scripts/fvg-dryrun-screenshot.mjs — 실데이터 dry-run 리포트 JSON을 390px 앱 화면으로 렌더해 스크린샷 저장
// (읽기 전용: 로컬 index.html + 라우팅 목 응답. 외부 네트워크·LIVE Worker 호출 없음)
// 사용: node strategy-lab/scripts/fvg-dryrun-screenshot.mjs [report.json] [outDir]
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '../..');
const reportPath = process.argv[2] || '/workspace/reports/fvg-16kst-v2-2026-12-28/dryrun-report-2026-12-28.json';
const outDir = process.argv[3] || path.dirname(reportPath);
const report = JSON.parse(fs.readFileSync(reportPath, 'utf8'));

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

async function main() {
  const server = await startServer();
  const browser = await chromium.launch({ headless: true });
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, serviceWorkers: 'block' });
  const page = await context.newPage();
  const pageErrors = [];
  page.on('pageerror', (e) => pageErrors.push(String(e)));
  const fvgLatest = {
    ok: true, hasReport: true, report,
    archive: [{ dateKey: report.dateKey, sessionLabel: report.sessionLabel, proQualifiedCount: report.summary?.proQualifiedCount || 0, retestNowCount: report.summary?.retestNowCount || 0, verifiedCandidateCount: report.summary?.verifiedCandidateCount || 0 }],
    config: { enableUs0630: false, scheduleLabel: '평일 매일 16:00 KST 자동 생성' },
    paperValidation: report.paperValidation || { completedTrades: 0, closedTrades: 0, targetTrades: 30, progressPct: 0, readyForLive: false },
  };
  await page.route('**/*', async (route) => {
    const req = route.request();
    const url = new URL(req.url());
    if (url.hostname === '127.0.0.1') return route.continue();
    if (url.hostname.endsWith('.workers.dev')) {
      const headers = { 'access-control-allow-origin': '*', 'access-control-allow-methods': 'GET, POST, OPTIONS', 'access-control-allow-headers': 'Content-Type, Authorization', 'content-type': 'application/json' };
      if (req.method() === 'OPTIONS') return route.fulfill({ status: 204, headers });
      if (url.pathname === '/api/fvg-report/latest') return route.fulfill({ status: 200, headers, body: JSON.stringify(fvgLatest) });
      if (url.pathname === '/api/alerts/config') return route.fulfill({ status: 200, headers, body: JSON.stringify({ ok: true, configured: false, enabled: false, source: 'none', maskedChatId: '', cronSchedule: '평일 5분', lastCronRun: null, history: [] }) });
      if (url.pathname === '/api/strategies') return route.fulfill({ status: 200, headers, body: JSON.stringify({ ok: true, persisted: true, unlimited: true, strategies: [], health: { total: 0 }, duplicates: { groups: 0, duplicateCount: 0 } }) });
      if (url.pathname === '/api/paper-trade') return route.fulfill({ status: 200, headers, body: JSON.stringify({ ok: true, usdKrw: 1450, account: { initialSeedKrw: 10000000, cashKrw: 10000000, positions: [], history: [], realizedPnlKrw: 0, wins: 0, losses: 0 } }) });
      if (url.pathname === '/api/auto-trade/rules') return route.fulfill({ status: 200, headers, body: JSON.stringify({ ok: true, kis: { mode: 'simulation', modeLabel: '안전 시뮬레이션 (계좌 미연동)', maskedAccount: '미연동' }, killSwitch: { active: false, reason: '' }, rules: [] }) });
      if (url.pathname === '/api/trade/status') return route.fulfill({ status: 200, headers, body: JSON.stringify({ ok: true, usdKrw: 1450, usdKrwSource: 'fallback', kis: { mode: 'simulation', modeLabel: '안전 시뮬레이션 (계좌 미연동)', maskedAccount: '미연동' }, killSwitch: { active: false, reason: '' } }) });
      return route.fulfill({ status: 200, headers, body: JSON.stringify({ ok: true, status: 'ok' }) });
    }
    if (req.resourceType() === 'script') return route.fulfill({ status: 200, contentType: 'application/javascript', body: '' });
    if (req.resourceType() === 'stylesheet') return route.fulfill({ status: 200, contentType: 'text/css', body: '' });
    return route.fulfill({ status: 204, body: '' });
  });

  await page.goto(`http://127.0.0.1:${server.address().port}/`, { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => Boolean(window.__fvgSmcUi));
  const secClose = page.locator('#btnCloseSecModal');
  if (await secClose.isVisible().catch(() => false)) await secClose.click();
  await page.waitForFunction(() => document.querySelectorAll('#fvgResultsList > *').length >= 10, null, { timeout: 15000 });
  await page.evaluate(() => { if (typeof window.__applyAppTab === 'function') window.__applyAppTab('fvg', false); });
  await page.waitForFunction(() => document.body.getAttribute('data-active-tab') === 'fvg');

  fs.mkdirSync(outDir, { recursive: true });
  await page.locator('#fvgConclusionBox').scrollIntoViewIfNeeded();
  await page.screenshot({ path: path.join(outDir, '06-fvg-v2-dryrun-summary-390.png'), fullPage: false });
  await page.locator('#fvgResultsList > *').first().scrollIntoViewIfNeeded();
  await page.screenshot({ path: path.join(outDir, '07-fvg-v2-dryrun-top-card-390.png'), fullPage: false });
  await page.selectOption('#fvgSortSelect', 'winrate');
  await page.waitForTimeout(200);
  await page.locator('#fvgResultsList > *').first().scrollIntoViewIfNeeded();
  await page.screenshot({ path: path.join(outDir, '08-fvg-v2-dryrun-winrate-sort-390.png'), fullPage: false });

  const info = await page.evaluate(() => ({
    cards: document.querySelectorAll('#fvgResultsList > *').length,
    firstCard: (document.querySelector('#fvgResultsList > *')?.textContent || '').slice(0, 160),
    conclusion: document.querySelector('#fvgConclusionBox')?.textContent || '',
    overflow: document.documentElement.scrollWidth <= window.innerWidth + 2,
  }));
  console.log(JSON.stringify({ ...info, pageErrors, shots: ['06-fvg-v2-dryrun-summary-390.png', '07-fvg-v2-dryrun-top-card-390.png', '08-fvg-v2-dryrun-winrate-sort-390.png'] }, null, 1));
  await context.close();
  await browser.close();
  server.close();
}

main().catch((e) => { console.error('[dryrun-shot] 실패:', String(e?.message || e)); process.exit(1); });
