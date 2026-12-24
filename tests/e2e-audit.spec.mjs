// ==========================================================================
// tests/e2e-audit.spec.mjs — microsoft/playwright PC + 모바일(393px) 자동 E2E 검증 스위트
// 매 배포 시 콘솔 에러 0건, 중복 ID 0건, 모바일 가로 넘침 0px, 모달 열기/닫기, 서버 Zod 10대 진단을 자동 검증!
// ==========================================================================

import { chromium } from 'playwright';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';

const ROOT = process.cwd();
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.css': 'text/css; charset=utf-8',
};

function startStaticServer() {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      const cleanPath = (req.url || '/').split('?')[0];
      const rel = cleanPath === '/' ? 'index.html' : cleanPath.replace(/^\/+/, '');
      const full = path.resolve(ROOT, rel);
      if (!full.startsWith(ROOT) || !fs.existsSync(full) || fs.statSync(full).isDirectory()) {
        res.writeHead(404);
        res.end('Not Found');
        return;
      }
      const ext = path.extname(full).toLowerCase();
      res.writeHead(200, { 'Content-Type': MIME[ext] || 'application/octet-stream' });
      fs.createReadStream(full).pipe(res);
    });
    server.listen(4173, '127.0.0.1', () => resolve(server));
  });
}

async function runViewportAudit(browser, name, viewport) {
  const context = await browser.newContext({ viewport });
  const page = await context.newPage();
  const pageErrors = [];
  const consoleErrors = [];

  page.on('pageerror', (err) => pageErrors.push(String(err)));
  page.on('console', (msg) => {
    if (msg.type() === 'error') {
      const txt = msg.text();
      // PIN 잠금 활성으로 인한 예상된 401 응답은 정상 보안 동작이므로 제외
      if (!/401|Unauthorized|Failed to load resource/i.test(txt)) {
        consoleErrors.push(txt);
      }
    }
  });

  await page.goto('http://127.0.0.1:4173/', { waitUntil: 'domcontentloaded', timeout: 25000 });
  await page.waitForTimeout(1200);

  // 1. 중복 ID 0건 & 가로 오버플로우 0px 검증
  const metrics = await page.evaluate(() => {
    const els = Array.from(document.querySelectorAll('[id]'));
    const seen = new Set();
    const dups = [];
    for (const el of els) {
      if (seen.has(el.id)) dups.push(el.id);
      seen.add(el.id);
    }
    return {
      totalIds: els.length,
      dups,
      scrollWidth: document.documentElement.scrollWidth,
      innerWidth: window.innerWidth,
      hasWatchdog: Boolean(window.__ytWatchdog),
      hasSecurity: Boolean(window.__ytSecurity),
      hasBacktest: Boolean(window.__ytBacktest),
      hasHf: Boolean(window.__hfOnStockAnalyzed),
    };
  });

  console.log(`[${name}] METRICS:`, metrics);
  if (metrics.dups.length > 0) throw new Error(`[${name}] Duplicate IDs found: ${metrics.dups.join(', ')}`);
  if (metrics.scrollWidth > metrics.innerWidth + 2) {
    throw new Error(`[${name}] Horizontal overflow detected: scrollWidth=${metrics.scrollWidth} > innerWidth=${metrics.innerWidth}`);
  }
  if (!metrics.hasWatchdog || !metrics.hasSecurity || !metrics.hasBacktest || !metrics.hasHf) {
    throw new Error(`[${name}] Missing frontend module(s): ${JSON.stringify(metrics)}`);
  }

  // PIN 잠금 모달이 자동으로 떠 있으면 닫고 UI 인터랙션 테스트 진행
  const secClose = page.locator('#btnCloseSecModal');
  if (await secClose.isVisible().catch(() => false)) {
    await secClose.click();
    await page.waitForTimeout(200);
  }

  // 2. 핵심 모달 열기 & 닫기 검증 (HF AI 모달 + 앱 설치 모달 + 테마 전환)
  await page.click('#btnHfConfig');
  await page.waitForSelector('#hfModalBackdrop', { state: 'visible', timeout: 5000 });
  await page.click('#btnCloseHfModal');
  await page.waitForSelector('#hfModalBackdrop', { state: 'hidden', timeout: 5000 });

  await page.click('#btnAppInstall');
  await page.waitForSelector('#installModalBackdrop', { state: 'visible', timeout: 5000 });
  await page.click('#btnCloseInstallModal');
  await page.waitForSelector('#installModalBackdrop', { state: 'hidden', timeout: 5000 });

  // 3. 다크 <-> 라이트 테마 전환 검증
  const themeBefore = await page.evaluate(() => document.documentElement.getAttribute('data-theme'));
  await page.click('#btnThemeToggle');
  await page.waitForTimeout(200);
  const themeAfter = await page.evaluate(() => document.documentElement.getAttribute('data-theme'));
  if (themeBefore === themeAfter) throw new Error(`[${name}] Theme toggle failed`);

  if (pageErrors.length > 0) throw new Error(`[${name}] Page errors: ${pageErrors.join(' | ')}`);
  if (consoleErrors.length > 0) throw new Error(`[${name}] Console errors: ${consoleErrors.join(' | ')}`);

  await context.close();
  console.log(`[${name}] ✅ PASS (0 errors, 0 overflow, modals & theme verified)`);
}

async function runBackendZodDeepAudit() {
  const res = await fetch('https://yt-strategy-extractor.luxrank.workers.dev/api/system/deep-audit', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ notifyOnFail: false }),
  });
  const data = await res.json();
  console.log('[BACKEND_ZOD_AUDIT]', {
    http: res.status,
    score: data.totalScore,
    passed: data.passedCount,
    warn: data.warnCount,
    fail: data.failCount,
  });
  for (const c of (data.checks || [])) {
    console.log(`  - [${c.status.toUpperCase()}] ${c.name} (${c.ms}ms): ${c.detail}`);
  }
  if (!res.ok || data.failCount > 0) {
    throw new Error(`Backend Zod Deep Audit failed with ${data.failCount} failure(s)`);
  }
}

async function main() {
  const server = await startStaticServer();
  const browser = await chromium.launch({ headless: true });
  try {
    await runViewportAudit(browser, 'Desktop-1280', { width: 1280, height: 800 });
    await runViewportAudit(browser, 'Mobile-393', { width: 393, height: 851 });
    await runBackendZodDeepAudit();
    console.log('\n🎉 ALL E2E WATCHDOG CHECKS PASSED (Desktop + Mobile + Backend 10-Layer Zod Audit)');
  } finally {
    await browser.close();
    server.close();
  }
}

main().catch((err) => {
  console.error('❌ E2E AUDIT FAILED:', err);
  process.exit(1);
});
