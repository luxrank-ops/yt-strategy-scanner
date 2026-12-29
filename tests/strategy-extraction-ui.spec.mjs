import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import inputs from '../js/strategy-inputs.js';
import { zipFixture } from './document-fixtures.mjs';

const ROOT = process.cwd();
const A = 'AAAAAAAAAAA';
const B = 'BBBBBBBBBBB';
const titles = { [A]: '20일선 눌림목 전략', [B]: 'RSI 과매도 매매법' };
const urls = { [A]: `https://youtu.be/${A}`, [B]: `https://www.youtube.com/shorts/${B}` };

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

async function waitDone(page) {
  await page.waitForFunction(() => document.querySelector('#analyzeBtn')?.disabled === false && document.querySelector('#analyzeStatus')?.textContent.trim() !== '');
}

async function fill(page, url, memo) {
  await page.locator('#ytUrl').fill(url);
  if (memo !== undefined) {
    if (!(await page.locator('#manualWrap').evaluate((el) => el.open))) await page.locator('#manualWrap summary').click();
    await page.locator('#manualTranscript').fill(memo);
  }
}

async function analyze(page) {
  const started = await page.locator('#analyzeBtn').evaluate((button) => {
    button.click();
    return button.disabled;
  });
  assert.equal(started, true);
  await waitDone(page);
}

test('PWA isolates multi-video notes, shows failures, allows manual matching and preserves single input', { timeout: 60000 }, async () => {
  const server = await startServer();
  const browser = await launchBrowser();
  const context = await browser.newContext({ viewport: { width: 393, height: 851 }, serviceWorkers: 'block' });
  const page = await context.newPage();
  const requests = [];
  const errors = [];
  let failB = false;
  let metadataAvailable = true;
  page.on('pageerror', (error) => errors.push(String(error)));
  await page.route('**/*', async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.hostname === '127.0.0.1') return route.continue();
    if (url.hostname.endsWith('.workers.dev')) {
      const headers = { 'access-control-allow-origin': '*', 'access-control-allow-methods': 'GET, POST, OPTIONS', 'access-control-allow-headers': 'Content-Type, Authorization', 'content-type': 'application/json' };
      if (request.method() === 'OPTIONS') return route.fulfill({ status: 204, headers });
      if (url.pathname === '/api/extract-video-metadata') {
        if (!metadataAvailable) return route.fulfill({ status: 404, headers, body: '{}' });
        const body = request.postDataJSON();
        const parsed = inputs.parseVideoInputs(body.urls || body.url);
        return route.fulfill({ status: 200, headers, body: JSON.stringify({ videos: parsed.videos.map((video) => ({ ...video, title: titles[video.videoId] || '' })) }) });
      }
      if (url.pathname === '/api/extract-strategy') {
        const body = request.postDataJSON();
        const id = inputs.parseYouTubeId(body.url);
        requests.push({ id, body });
        if (id === B && failB) return route.fulfill({ status: 502, headers, body: JSON.stringify({ error: 'gemini_failed', reason: 'bad_request_400', message: 'B 영상 테스트 오류' }) });
        return route.fulfill({ status: 200, headers, body: JSON.stringify({ version: 'test', strategy: { name: titles[id] || '수동 전략', summary: '개별 추출', market: 'ALL', maRule: 'PRICE_NEAR_MA20', rsiMin: 40, rsiMax: 62 }, video: { title: titles[id] || '', url: inputs.canonicalVideoUrl(id), inputUrl: body.url, videoId: id }, analysis_status: { notes: [] }, sourceBreakdown: { hasYoutube: true } }) });
      }
      if (url.pathname === '/api/scan') return route.fulfill({ status: 200, headers, body: JSON.stringify({ results: [] }) });
      if (url.pathname === '/api/strategies' && request.method() === 'POST') return route.fulfill({ status: 200, headers, body: JSON.stringify({ ok: true, id: 'saved-test' }) });
      return route.fulfill({ status: 200, headers, body: JSON.stringify({ ok: true, status: 'ok', hasGeminiKey: true, strategies: [], registry: { activePromptVersion: 'p1' } }) });
    }
    if (request.resourceType() === 'script') return route.fulfill({ status: 200, contentType: 'application/javascript', body: '' });
    if (request.resourceType() === 'stylesheet') return route.fulfill({ status: 200, contentType: 'text/css', body: '' });
    return route.fulfill({ status: 204, body: '' });
  });
  try {
    const address = `http://127.0.0.1:${server.address().port}/`;
    await page.goto(address, { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => Boolean(window.YTStrategyInputs));
    assert.equal(await page.locator('#extractionGuidelines').count(), 0);
    assert.equal(await page.getByText('운영 지침 · 여러 영상과 메모', { exact: true }).count(), 0);
    assert.equal(fs.existsSync(path.join(ROOT, 'OPERATING_GUIDELINES.md')), true);
    const securityClose = page.locator('#btnCloseSecModal');
    if (await securityClose.isVisible().catch(() => false)) await securityClose.click();

    assert.equal(await page.locator('#btnPasteImage, #btnAudioTranscribe, #audioFileInput').count(), 0);
    assert.equal(await page.getByText(/클립보드 이미지 붙여넣기|음성·오디오 매매법 받아쓰기|Whisper/).count(), 0);
    assert.equal(await page.locator('#pdfDropZone').isVisible(), true);
    assert.doesNotMatch(await page.locator('#pdfDropZone').textContent(), /Ctrl\+V|클립보드/);
    assert.doesNotMatch(await page.locator('#pdfDropZone').getAttribute('aria-label'), /Ctrl\+V|클립보드/);
    assert.match(await page.locator('#pdfFileInput').getAttribute('accept'), /application\/pdf/);
    assert.match(await page.locator('#pdfFileInput').getAttribute('accept'), /image\/png/);
    assert.doesNotMatch(await page.locator('#pdfFileInput').getAttribute('accept'), /audio/);
    assert.equal(await page.locator('#manualWrap').count(), 1);
    assert.equal(await page.locator('#manualTranscript').count(), 1);

    const png = await page.evaluate(() => {
      const canvas = document.createElement('canvas');
      canvas.width = canvas.height = 2;
      canvas.getContext('2d').fillRect(0, 0, 2, 2);
      return canvas.toDataURL('image/png').split(',')[1];
    });
    const paste = await page.evaluate((base64) => {
      const data = new DataTransfer();
      data.items.add(new File([Uint8Array.from(atob(base64), (c) => c.charCodeAt(0))], 'pasted.png', { type: 'image/png' }));
      const event = new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData: data });
      document.querySelector('#manualTranscript').dispatchEvent(event);
      return event.defaultPrevented;
    }, png);
    assert.equal(paste, false);
    assert.equal(await page.locator('#pdfFileList .pdf-item').count(), 0);
    assert.equal(await page.locator('#pdfStatus').evaluate((el) => el.classList.contains('hidden')), true);

    const [chooser] = await Promise.all([
      page.waitForEvent('filechooser'),
      page.locator('#pdfDropZone').click(),
    ]);
    await chooser.setFiles({ name: 'uploaded.png', mimeType: 'image/png', buffer: Buffer.from(png, 'base64') });
    await page.waitForFunction(() => document.querySelector('#pdfFileList')?.textContent.includes('uploaded.png'));
    assert.equal(await page.getByText('이미지 AI 분석', { exact: true }).count(), 1);
    await page.locator('#pdfFileInput').setInputFiles({ name: 'uploaded.pdf', mimeType: 'application/pdf', buffer: Buffer.from('%PDF-1.4\n1 0 obj\n<< /Type /Catalog >>\nendobj\n%%EOF') });
    await page.waitForFunction(() => document.querySelector('#pdfFileList')?.textContent.includes('uploaded.pdf'));
    assert.equal(await page.getByText('원본 AI 분석', { exact: true }).count(), 1);
    await fill(page, urls[A], '직접 입력한 메모입니다. 거래량이 1.8배 터질 때 분할 매수.');
    await analyze(page);
    assert.equal(requests.at(-1).body.imageFiles[0].name, 'uploaded.png');
    assert.equal(requests.at(-1).body.pdfFiles[0].name, 'uploaded.pdf');
    assert.match(requests.at(-1).body.manualTranscript, /직접 입력한 메모/);
    while (await page.locator('#pdfFileList button').count()) await page.locator('#pdfFileList button').first().click();
    requests.length = 0;

    await fill(page, `${urls[A]}, ${urls[B]}\nhttps://www.youtube.com/watch?v=${A}`, `[${titles[A]}]\nA 전용 진입\n\n[${titles[B]}]\nB 전용 진입`);
    await analyze(page);
    assert.equal(requests.length, 2);
    assert.match(requests[0].body.manualTranscript, /A 전용/); assert.doesNotMatch(requests[0].body.manualTranscript, /B 전용/);
    assert.match(requests[1].body.manualTranscript, /B 전용/); assert.doesNotMatch(requests[1].body.manualTranscript, /A 전용/);
    assert.equal(await page.locator('#extractionJobs [data-status="success"]').count(), 2);
    assert.match(await page.locator('#analyzeStatus').textContent(), /중복 1개/);
    assert.match(await page.locator('#strategyCard').textContent(), /20일선 눌림목 전략/);
    await page.locator(`#extractionJobs [data-job-id="${B}"] button`).first().click();
    await page.waitForFunction(() => document.querySelector('#strategyCard')?.textContent.includes('RSI 과매도 매매법'));
    assert.match(await page.locator('#strategyCard').textContent(), /B 전용/); assert.doesNotMatch(await page.locator('#strategyCard').textContent(), /A 전용/);
    await page.locator(`#extractionJobs [data-job-id="${B}"] button`).nth(1).click();
    await page.locator('#confirmSaveBtn').click();
    await page.waitForFunction(() => JSON.parse(localStorage.getItem('scanner_saved_strategies') || '[]').length > 0);
    const saved = await page.evaluate(() => JSON.parse(localStorage.getItem('scanner_saved_strategies'))[0]);
    assert.equal(saved.video.title, titles[B]);
    assert.equal(saved.strategy.sourceUrl, urls[B]);
    assert.match(saved.strategy.matchedMemos[0].text, /B 전용/);

    failB = true;
    requests.length = 0;
    await fill(page, `${urls[A]} ${urls[B]}`, '');
    await analyze(page);
    assert.equal(await page.locator(`#extractionJobs [data-job-id="${A}"]`).getAttribute('data-status'), 'success');
    assert.equal(await page.locator(`#extractionJobs [data-job-id="${B}"]`).getAttribute('data-status'), 'error');
    assert.match(await page.locator(`#extractionJobs [data-job-id="${B}"]`).textContent(), /B 영상 테스트 오류/);
    failB = false;
    await page.locator(`#extractionJobs [data-job-id="${B}"] button`).click();
    await page.waitForFunction((id) => document.querySelector(`[data-job-id="${id}"]`)?.dataset.status === 'success', B);
    assert.equal(requests.filter((r) => r.id === B).length, 2);

    requests.length = 0;
    await fill(page, `${urls[A]} ${urls[B]}`, '[매매법]\n공통으로 보이는 설명');
    await analyze(page);
    assert.equal(await page.locator('#extractionUnmatched .extraction-unmatched').count(), 1);
    assert.equal(requests.filter((r) => r.body.manualTranscript).length, 0);
    await page.locator('#extractionUnmatched select').selectOption(B);
    await page.locator('#extractionUnmatched button').click();
    await page.waitForFunction(() => document.querySelector('#extractionUnmatched')?.classList.contains('hidden'));
    assert.match(requests.at(-1).body.manualTranscript, /공통으로 보이는 설명/);
    assert.equal(requests.at(-1).id, B);

    requests.length = 0;
    await fill(page, urls[A], '20일선 위에서 거래량이 1.8배 터질 때 분할 매수. 손절 -4%.');
    await analyze(page);
    assert.equal(requests.length, 1);
    assert.match(requests[0].body.manualTranscript, /1\.8배/);
    assert.equal(await page.locator('#extractionJobs').evaluate((el) => el.classList.contains('hidden')), true);
    assert.match(await page.locator('#strategyCard').textContent(), /20일선 눌림목 전략/);

    metadataAvailable = false;
    requests.length = 0;
    await fill(page, `${urls[A]} ${urls[B]}`, `[${titles[A]}]\nA 전용\n\n[${titles[B]}]\nB 전용`);
    await analyze(page);
    assert.equal(requests.filter((r) => r.id === A && r.body.manualTranscript.includes('A 전용')).length, 1);
    assert.equal(requests.filter((r) => r.id === B && r.body.manualTranscript.includes('B 전용')).length, 1);
    assert.equal(requests.filter((r) => r.id === A && r.body.manualTranscript.includes('B 전용')).length, 0);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 2), true);
    await page.setViewportSize({ width: 1280, height: 800 });
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 2), true);
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
    server.close();
  }
});

test('save warns about duplicate and similar strategies and requires explicit separate saving', { timeout: 60000 }, async () => {
  const server = await startServer();
  const browser = await launchBrowser();
  const context = await browser.newContext({ viewport: { width: 393, height: 851 }, serviceWorkers: 'block' });
  const page = await context.newPage();
  const strategy = { market: 'KR', maRule: 'PRICE_NEAR_MA20', rsiMin: 40, rsiMax: 62, volumeRatio: 1.8, buyBandPct: 1.5, stopLossPct: 4, sellTargetPct: 8.5, takeProfitPct: 16, timeframe: '일봉 스윙', entryConditions: ['20일선 지지와 거래량 증가를 확인한다.'] };
  const existing = { id: 'existing', name: '기존 매매법', category: '기타', strategy: { ...strategy, name: '기존 매매법', sourceUrl: urls[A] }, video: { videoId: A, title: titles[A], url: inputs.canonicalVideoUrl(A) } };
  const serverItems = [existing];
  const saves = [];
  const errors = [];
  page.on('pageerror', (error) => errors.push(String(error)));
  await context.addInitScript((item) => localStorage.setItem('scanner_saved_strategies', JSON.stringify([item])), existing);
  await page.route('**/*', async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.hostname === '127.0.0.1') return route.continue();
    if (url.hostname.endsWith('.workers.dev')) {
      const headers = { 'access-control-allow-origin': '*', 'access-control-allow-methods': 'GET, POST, OPTIONS', 'access-control-allow-headers': 'Content-Type, Authorization', 'content-type': 'application/json' };
      if (request.method() === 'OPTIONS') return route.fulfill({ status: 204, headers });
      if (url.pathname === '/api/extract-strategy') {
        const body = request.postDataJSON();
        const id = inputs.parseYouTubeId(body.url);
        return route.fulfill({ status: 200, headers, body: JSON.stringify({ version: 'test', strategy: { ...strategy, name: titles[id], ...(id === B ? { stopLossPct: 7 } : {}) }, video: { title: titles[id], url: inputs.canonicalVideoUrl(id), inputUrl: body.url, videoId: id }, analysis_status: { notes: [] } }) });
      }
      if (url.pathname === '/api/strategies' && request.method() === 'POST') {
        const body = request.postDataJSON(); saves.push(body); serverItems.push(body);
        return route.fulfill({ status: 200, headers, body: JSON.stringify({ ok: true, persisted: true, id: body.id }) });
      }
      if (url.pathname === '/api/strategies') return route.fulfill({ status: 200, headers, body: JSON.stringify({ ok: true, persisted: true, strategies: serverItems }) });
      if (url.pathname === '/api/scan') return route.fulfill({ status: 200, headers, body: JSON.stringify({ results: [] }) });
      return route.fulfill({ status: 200, headers, body: JSON.stringify({ ok: true, status: 'ok', hasGeminiKey: true, strategies: [], registry: { activePromptVersion: 'p1' } }) });
    }
    if (request.resourceType() === 'script') return route.fulfill({ status: 200, contentType: 'application/javascript', body: '' });
    if (request.resourceType() === 'stylesheet') return route.fulfill({ status: 200, contentType: 'text/css', body: '' });
    return route.fulfill({ status: 204, body: '' });
  });
  try {
    await page.goto(`http://127.0.0.1:${server.address().port}/`, { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => Boolean(window.YTStrategyDuplicates));
    const securityClose = page.locator('#btnCloseSecModal');
    if (await securityClose.isVisible().catch(() => false)) await securityClose.click();

    await fill(page, urls[A], '');
    await analyze(page);
    await page.locator('#openSaveBtn').click();
    await page.locator('#saveNameInput').fill('다른 이름');
    assert.equal(await page.locator('#saveDuplicatePanel').isVisible(), true);
    assert.equal(await page.locator('#saveDuplicateList [data-kind="duplicate"]').count(), 1);
    assert.match(await page.locator('#saveDuplicateList').textContent(), /이미 저장됨.*기존 매매법/);
    await page.locator('#confirmSaveBtn').click();
    assert.equal(saves.length, 0);
    assert.equal(await page.evaluate(() => JSON.parse(localStorage.getItem('scanner_saved_strategies')).length), 1);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 2), true);

    await page.locator('#saveDuplicateList button').first().click();
    assert.equal(await page.locator('body').getAttribute('data-active-tab'), 'vault');
    assert.equal(await page.locator('#libList [data-library-id="existing"]').evaluate((el) => el.classList.contains('is-duplicate-highlight')), true);
    assert.equal(await page.locator('#saveNameInput').inputValue(), '다른 이름');
    await page.locator('.mob-tab-btn[data-tab-target="scan"]').click();
    await page.locator('#saveAnywayBtn').click();
    await page.waitForFunction(() => document.querySelector('#saveStatus')?.textContent.includes('저장됨') && !document.querySelector('#confirmSaveBtn')?.disabled);
    assert.equal(saves.length, 1);
    assert.equal(saves[0].name, '다른 이름');
    assert.equal(await page.evaluate(() => JSON.parse(localStorage.getItem('scanner_saved_strategies')).length), 2);
    assert.equal(await page.locator('#saveDuplicatePanel').isVisible(), false);

    await fill(page, urls[B], '');
    await analyze(page);
    await page.locator('#openSaveBtn').click();
    assert.equal(await page.locator('#saveDuplicatePanel').isVisible(), true);
    assert.ok(await page.locator('#saveDuplicateList [data-kind="similar"]').count() >= 1);
    assert.match(await page.locator('#saveDuplicateList').textContent(), /다른 출처/);
    assert.match(await page.locator('#saveDuplicateList').textContent(), /손절: 기존 -4% \/ 새 -7%/);
    await page.locator('#stopLossPct').fill('4');
    await page.locator('#stopLossPct').dispatchEvent('input');
    assert.doesNotMatch(await page.locator('#saveDuplicateList').textContent(), /손절: 기존/);
    await page.locator('#marketSelect').selectOption('US');
    assert.equal(await page.locator('#saveDuplicatePanel').isVisible(), false);
    await page.locator('#confirmSaveBtn').click();
    await page.waitForFunction(() => document.querySelector('#saveStatus')?.textContent.includes('저장됨') && !document.querySelector('#confirmSaveBtn')?.disabled);
    assert.equal(saves.length, 2);
    await page.setViewportSize({ width: 1280, height: 800 });
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 2), true);
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
    server.close();
  }
});

test('scan results label the applied strategy, keep it through edits and filters, and fit mobile and desktop', { timeout: 60000 }, async () => {
  const server = await startServer();
  const browser = await launchBrowser();
  const context = await browser.newContext({ viewport: { width: 393, height: 851 }, serviceWorkers: 'block' });
  const page = await context.newPage();
  const initialName = '서버 확정 전략';
  const libraryName = '저장된 거래량 돌파 전략';
  const emptyName = '빈 결과 확인 전략';
  const longName = '장기추세확인후20일선눌림목에서분할매수하고거래량이평균대비두배이상증가하면추가진입' + 'LONGSTRATEGY'.repeat(2);
  const libraryItem = { id: 'scan-library', name: libraryName, category: '기타', strategy: { name: libraryName, market: 'KR', maRule: 'MA5_ABOVE_MA20', rsiMin: 45, rsiMax: 70, volumeRatio: 1.8, stopLossPct: 7 } };
  const stock = { code: '005930', symbol: '005930.KS', name: '삼성전자', market: 'KR', exchange: 'KOSPI', sector: '반도체', grade: 'S', score: 93, price: 70000, changePct: 1.2, rsi: 55, volRatio: 1.8, macd: '상승', rr: 3.2, buyLow: 69000, buyHigh: 71000, stopLoss: 66500, sellTarget: 75000, takeProfit: 80000, reasons: ['테스트 진입 조건'], chart: [{ date: '2026-12-23', open: 68000, high: 70000, low: 67500, close: 69000 }, { date: '2026-12-24', open: 69000, high: 71000, low: 68500, close: 70000 }] };
  const secondStock = { ...stock, code: '000660', symbol: '000660.KS', name: 'SK하이닉스', grade: 'A', score: 85 };
  const requests = [];
  const errors = [];
  let mode = 'initial';
  page.on('pageerror', (error) => errors.push(String(error)));
  await page.route('**/*', async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.hostname === '127.0.0.1') return route.continue();
    if (url.hostname.endsWith('.workers.dev')) {
      const headers = { 'access-control-allow-origin': '*', 'access-control-allow-methods': 'GET, POST, OPTIONS', 'access-control-allow-headers': 'Content-Type, Authorization', 'content-type': 'application/json' };
      if (request.method() === 'OPTIONS') return route.fulfill({ status: 204, headers });
      if (url.pathname === '/api/scan') {
        requests.push(request.postDataJSON().strategy);
        if (mode === 'fail') return route.fulfill({ status: 503, headers, body: JSON.stringify({ error: '스캔 실패 테스트' }) });
        const base = { scannedAt: '2026-12-25T01:30:00Z', source: 'yahoo-finance-live', failedCount: 0 };
        if (mode === 'fallback') return route.fulfill({ status: 200, headers, body: JSON.stringify({ ...base, count: 1, stocks: [stock] }) });
        if (mode === 'empty') return route.fulfill({ status: 200, headers, body: JSON.stringify({ ...base, count: 0, strategy: { name: emptyName }, results: [] }) });
        if (mode === 'blank') return route.fulfill({ status: 200, headers, body: JSON.stringify({ ...base, count: 0, strategy: { name: '   ' }, results: [] }) });
        if (mode === 'long') return route.fulfill({ status: 200, headers, body: JSON.stringify({ ...base, count: 1, strategy: { name: longName }, results: [stock] }) });
        return route.fulfill({ status: 200, headers, body: JSON.stringify({ ...base, count: 2, strategy: { name: initialName, stopLossPct: 5 }, results: [stock, secondStock] }) });
      }
      if (url.pathname === '/api/strategies') return route.fulfill({ status: 200, headers, body: JSON.stringify({ ok: true, persisted: true, strategies: [libraryItem] }) });
      return route.fulfill({ status: 200, headers, body: JSON.stringify({ ok: true, status: 'ok', hasGeminiKey: true, strategies: [], registry: { activePromptVersion: 'p1' } }) });
    }
    if (request.resourceType() === 'script') return route.fulfill({ status: 200, contentType: 'application/javascript', body: '' });
    if (request.resourceType() === 'stylesheet') return route.fulfill({ status: 200, contentType: 'text/css', body: '' });
    return route.fulfill({ status: 204, body: '' });
  });

  async function scan(button, count) {
    await page.locator(button).click();
    await page.waitForFunction(() => !document.querySelector('#scanBtn').disabled && !document.querySelector('#rescanBtn').disabled);
    assert.equal(requests.length, count);
  }

  async function assertNoOverflow() {
    const fits = await page.evaluate(() => {
      const selectors = ['#step3Card', '#scanStrategy', '#scanStrategyName', '#resultList .stock-card', '#resultList .stock-strategy', '#resultList .stock-strategy-name'];
      return { document: document.documentElement.scrollWidth <= window.innerWidth + 2, elements: selectors.every((selector) => {
        const el = document.querySelector(selector);
        return !el || el.scrollWidth <= el.clientWidth + 2;
      }) };
    });
    assert.deepEqual(fits, { document: true, elements: true });
  }

  try {
    await page.goto(`http://127.0.0.1:${server.address().port}/`, { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => Boolean(window.YTStrategyDuplicates) && Boolean(window.__ytStrategyBridge));
    const securityClose = page.locator('#btnCloseSecModal');
    if (await securityClose.isVisible().catch(() => false)) await securityClose.click();
    assert.equal(await page.locator('#scanStrategy').isVisible(), false);
    assert.equal(await page.locator('#resultList .stock-card').count(), 0);
    assert.equal(requests.length, 0);

    await scan('#scanBtn', 1);
    assert.equal(requests[0].name, '20일선 눌림목 스윙');
    assert.equal(await page.locator('#scanStrategy').isVisible(), true);
    assert.equal(await page.locator('#scanStrategyName').textContent(), initialName);
    assert.match(await page.locator('#step3Card .card-head-left').textContent(), /실종목 스캔 결과\s*적용 매매법:\s*서버 확정 전략/);
    assert.deepEqual(await page.locator('#resultList .stock-strategy-name').allTextContents(), [initialName, initialName]);
    assert.equal(await page.locator('#resultList .stock-card').count(), 2);
    assert.match(await page.locator('#resultList .stock-card').first().getAttribute('aria-label'), /적용 매매법: 서버 확정 전략/);
    assert.match(await page.locator('#scanMeta').textContent(), /2종목/);
    await assertNoOverflow();

    await page.locator('#gradeFilter [data-grade="A"]').click();
    assert.equal(await page.locator('#resultList .stock-card').count(), 1);
    assert.equal(await page.locator('#resultList .stock-name').textContent(), 'SK하이닉스85점');
    assert.equal(await page.locator('#scanStrategyName').textContent(), initialName);
    assert.equal(await page.locator('#resultList .stock-strategy-name').textContent(), initialName);
    await page.locator('#gradeFilter [data-grade="B"]').click();
    assert.match(await page.locator('#resultEmpty').textContent(), /선택한 등급/);
    assert.equal(await page.locator('#scanStrategy').isVisible(), true);
    assert.equal(await page.locator('#scanStrategyName').textContent(), initialName);
    await page.locator('#gradeFilter [data-grade="ALL"]').click();

    await page.locator('#stopLossPct').fill('8');
    assert.equal(await page.locator('#scanStrategyName').textContent(), initialName);
    assert.deepEqual(await page.locator('#resultList .stock-strategy-name').allTextContents(), [initialName, initialName]);
    await page.locator('#resultList .detail-open-btn').first().click();
    const detail = page.locator('#detailSheet .d-sec-title').filter({ hasText: '실행 매매전략 시나리오' });
    assert.match(await detail.textContent(), /서버 확정 전략/);
    assert.match(await page.locator('#detailSheet .d-kpi.stop').textContent(), /-5%/);
    await page.locator('#detailBackBtn').click();

    await page.locator('.mob-tab-btn[data-tab-target="vault"]').click();
    await page.locator('#libList [data-library-id="scan-library"] button').first().click();
    await page.locator('.mob-tab-btn[data-tab-target="scan"]').click();
    assert.equal(await page.locator('#scanStrategyName').textContent(), initialName);
    assert.deepEqual(await page.locator('#resultList .stock-strategy-name').allTextContents(), [initialName, initialName]);
    assert.equal(requests.length, 1);

    mode = 'fail';
    await scan('#rescanBtn', 2);
    assert.equal(requests[1].name, libraryName);
    assert.match(await page.locator('#scanStatus').textContent(), /스캔 실패 테스트/);
    assert.equal(await page.locator('#scanStrategyName').textContent(), initialName);
    assert.deepEqual(await page.locator('#resultList .stock-strategy-name').allTextContents(), [initialName, initialName]);

    mode = 'fallback';
    await scan('#rescanBtn', 3);
    assert.equal(requests[2].name, libraryName);
    assert.equal(await page.locator('#scanStrategyName').textContent(), libraryName);
    assert.deepEqual(await page.locator('#resultList .stock-strategy-name').allTextContents(), [libraryName]);
    assert.match(await page.locator('#scanMeta').textContent(), /1종목/);

    mode = 'empty';
    await scan('#rescanBtn', 4);
    assert.equal(await page.locator('#scanStrategyName').textContent(), emptyName);
    assert.equal(await page.locator('#scanStrategy').isVisible(), true);
    assert.equal(await page.locator('#resultList .stock-card').count(), 0);
    assert.match(await page.locator('#resultEmpty').textContent(), /표시할 종목이 없습니다/);
    await page.locator('#gradeFilter [data-grade="S"]').click();
    assert.equal(await page.locator('#scanStrategyName').textContent(), emptyName);
    await page.locator('#gradeFilter [data-grade="ALL"]').click();
    mode = 'blank';
    await scan('#rescanBtn', 5);
    assert.equal(await page.locator('#scanStrategyName').textContent(), libraryName);
    assert.equal(await page.locator('#resultList .stock-card').count(), 0);

    mode = 'long';
    await scan('#rescanBtn', 6);
    assert.equal(await page.locator('#scanStrategyName').textContent(), longName);
    assert.equal(await page.locator('#resultList .stock-strategy-name').textContent(), longName);
    await assertNoOverflow();
    await page.setViewportSize({ width: 1280, height: 800 });
    await assertNoOverflow();
    mode = 'initial';
    await scan('#rescanBtn', 7);
    const adjacent = await page.evaluate(() => {
      const title = document.querySelector('#step3Title').getBoundingClientRect();
      const badge = document.querySelector('#scanStrategy').getBoundingClientRect();
      return badge.left >= title.right && Math.abs(badge.top - title.top) < 15;
    });
    assert.equal(adjacent, true);
    await assertNoOverflow();
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
    server.close();
  }
});

test('document attachments accept Markdown, CSV/CVS and Office files for standalone analysis', { timeout: 60000 }, async () => {
  const server = await startServer();
  const browser = await launchBrowser();
  const context = await browser.newContext({ viewport: { width: 393, height: 851 }, serviceWorkers: 'block' });
  const page = await context.newPage();
  const requests = [], errors = [];
  page.on('pageerror', (error) => errors.push(String(error)));
  await page.route('**/*', async (route) => {
    const request = route.request(), url = new URL(request.url());
    if (url.hostname === '127.0.0.1') return route.continue();
    if (url.hostname.endsWith('.workers.dev')) {
      const headers = { 'access-control-allow-origin': '*', 'access-control-allow-methods': 'GET, POST, OPTIONS', 'access-control-allow-headers': 'Content-Type, Authorization', 'content-type': 'application/json' };
      if (request.method() === 'OPTIONS') return route.fulfill({ status: 204, headers });
      if (url.pathname === '/api/extract-strategy') {
        requests.push(request.postDataJSON());
        return route.fulfill({ status: 200, headers, body: JSON.stringify({ strategy: { name: '문서 전략', summary: '첨부 문서 기준', market: 'KR' }, sourceBreakdown: { hasDocuments: true, documentNames: request.postDataJSON().documentFiles.map((file) => file.name) } }) });
      }
      return route.fulfill({ status: 200, headers, body: JSON.stringify({ ok: true, status: 'ok', hasGeminiKey: true, strategies: [], registry: { activePromptVersion: 'p1' } }) });
    }
    if (request.resourceType() === 'script') return route.fulfill({ status: 200, contentType: 'application/javascript', body: '' });
    if (request.resourceType() === 'stylesheet') return route.fulfill({ status: 200, contentType: 'text/css', body: '' });
    return route.fulfill({ status: 204, body: '' });
  });
  try {
    await page.goto(`http://127.0.0.1:${server.address().port}/`, { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => Boolean(window.YTStrategyDocuments));
    const securityClose = page.locator('#btnCloseSecModal');
    if (await securityClose.isVisible().catch(() => false)) await securityClose.click();
    const accept = await page.locator('#pdfFileInput').getAttribute('accept');
    for (const ext of ['.md', '.csv', '.cvs', '.docx', '.xlsx', '.pptx', '.hwp']) assert.ok(accept.includes(ext));
    assert.match(await page.locator('#pdfDropZone').textContent(), /Markdown\(\.md\).*CSV\(\.csv\/\.cvs\)/);
    await page.locator('#pdfFileInput').setInputFiles([
      { name: 'rules.md', mimeType: 'text/markdown', buffer: Buffer.from('# 전략\n손절 -4%') },
      { name: 'rules.csv', mimeType: 'text/csv', buffer: Buffer.from('조건,값\n거래량,1.8배') },
      { name: 'legacy.cvs', mimeType: 'application/octet-stream', buffer: Buffer.from('조건,값\n익절,+8%') },
      { name: 'notes.txt', mimeType: 'text/plain', buffer: Buffer.from('20일선 눌림목 전략') },
      { name: 'rules.docx', mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', buffer: zipFixture({ 'word/document.xml': '<w:document><w:p><w:t>Word 문서 전략</w:t></w:p></w:document>' }, 8) },
    ]);
    await analyze(page);
    assert.equal(requests.length, 1);
    assert.equal(requests[0].documentFiles.length, 5);
    assert.equal(await page.locator('#pdfFileList .pdf-item').count(), 5);
    assert.match(await page.locator('#pdfFileList').textContent(), /Markdown 텍스트/);
    assert.match(await page.locator('#pdfFileList').textContent(), /CSV 텍스트/);
    assert.match(await page.locator('#pdfFileList').textContent(), /Word 텍스트/);
    assert.deepEqual(requests[0].documentFiles.map((file) => file.name), ['rules.md', 'rules.csv', 'legacy.cvs', 'notes.txt', 'rules.docx']);
    assert.match(requests[0].documentFiles[0].text, /손절 -4%/);
    assert.match(requests[0].documentFiles[4].text, /Word 문서 전략/);
    assert.equal(requests[0].pdfFiles.length, 0);
    assert.match(await page.locator('#strategyCard').textContent(), /문서 rules\.md, rules\.csv/);
    await page.locator('#pdfFileList button').first().click();
    assert.equal(await page.locator('#pdfFileList .pdf-item').count(), 4);
    await page.locator('#pdfFileInput').setInputFiles({ name: 'unsafe.exe', mimeType: 'application/octet-stream', buffer: Buffer.from('bad') });
    await page.waitForFunction(() => document.querySelector('#pdfStatus')?.textContent.includes('지원하지 않는 파일'));
    assert.equal(await page.locator('#pdfFileList .pdf-item').count(), 4);
    while (await page.locator('#pdfFileList button').count()) await page.locator('#pdfFileList button').first().click();
    await page.locator('#pdfFileInput').setInputFiles(Array.from({ length: 11 }, (_, i) => ({ name: `file${i}.md`, mimeType: 'text/markdown', buffer: Buffer.from('규칙 ' + i) })));
    await page.waitForFunction(() => document.querySelector('#pdfStatus')?.textContent.includes('최대 10개'));
    assert.equal(await page.locator('#pdfFileList .pdf-item').count(), 10);
    assert.deepEqual(errors, []);
  } finally {
    await browser.close(); server.close();
  }
});

test('KIS hub shows connected balances beside server mode and links them to investment limits', { timeout: 60000 }, async () => {
  const server = await startServer();
  const browser = await launchBrowser();
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, serviceWorkers: 'block' });
  const page = await context.newPage();
  const stock = { code: '066570', symbol: '066570.KS', name: 'LG전자', market: 'KR', exchange: 'KOSPI', price: 177600, buyLow: 174000, stopLoss: 170000, sellTarget: 190000, takeProfit: 205000, strategyType: 'DAY_TRADING', timeframe: '5m' };
  const balanceCalls = [];
  const orders = [];
  const modeChanges = [];
  const errors = [];
  let mode = 'paper';
  let available = 900000;
  let fail = false;
  let cashOnly = false;
  page.on('pageerror', (error) => errors.push(String(error)));
  await page.route('**/*', async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.hostname === '127.0.0.1') return route.continue();
    if (url.hostname.endsWith('.workers.dev')) {
      const headers = { 'access-control-allow-origin': '*', 'access-control-allow-methods': 'GET, POST, OPTIONS', 'access-control-allow-headers': 'Content-Type, Authorization', 'content-type': 'application/json' };
      if (request.method() === 'OPTIONS') return route.fulfill({ status: 204, headers });
      const kis = { hasKisCredentials: mode !== 'simulation', mode, modeLabel: mode === 'live' ? 'KIS 실전 계좌' : (mode === 'paper' ? 'KIS 모의투자 계좌' : '안전 시뮬레이션 (계좌 미연동)'), maskedAccount: mode === 'simulation' ? '미연동' : '****-7070' };
      if (url.pathname === '/api/trade/status') return route.fulfill({ status: 200, headers, body: JSON.stringify({ ok: true, usdKrw: 1450, usdKrwSource: 'test', kis, killSwitch: { active: false } }) });
      if (url.pathname === '/api/trade/mode') {
        const body = request.postDataJSON(); modeChanges.push(body); mode = body.mode;
        return route.fulfill({ status: 200, headers, body: JSON.stringify({ ok: true, kis: { ...kis, hasKisCredentials: true, maskedAccount: '****-7070', mode, modeLabel: mode === 'live' ? 'KIS 실전 계좌' : 'KIS 모의투자 계좌' } }) });
      }
      if (url.pathname === '/api/auto-trade/rules') return route.fulfill({ status: 200, headers, body: JSON.stringify({ ok: true, kis, rules: [] }) });
      if (url.pathname === '/api/auto-trade/balance') {
        balanceCalls.push(Object.fromEntries(url.searchParams));
        if (mode === 'simulation') return route.fulfill({ status: 503, headers, body: JSON.stringify({ ok: false, error: 'kis_not_configured', message: 'KIS 계좌가 연결되어 있지 않습니다.', kis }) });
        if (fail) return route.fulfill({ status: 502, headers, body: JSON.stringify({ ok: false, error: 'kis_balance_unavailable', message: '테스트 잔고 조회 실패', kis }) });
        const buying = cashOnly ? null : available;
        return route.fulfill({ status: 200, headers, body: JSON.stringify({ ok: true, kis, balance: { market: 'KR', currency: 'KRW', mode, available: buying, availableKrw: buying, cash: 1200000, cashKrw: 1200000, netAssets: 5000000, netAssetsKrw: 5000000, fxRate: 1, fxSource: 'native', checkedAt: '2026-12-25T05:30:00Z' } }) });
      }
      if (url.pathname === '/api/auto-trade/execute') {
        orders.push(request.postDataJSON());
        return route.fulfill({ status: 200, headers, body: JSON.stringify({ ok: true, order: { message: '주문 테스트 접수' } }) });
      }
      return route.fulfill({ status: 200, headers, body: JSON.stringify({ ok: true, status: 'ok', hasGeminiKey: true, strategies: [], registry: { activePromptVersion: 'p1' } }) });
    }
    if (request.resourceType() === 'script') return route.fulfill({ status: 200, contentType: 'application/javascript', body: '' });
    if (request.resourceType() === 'stylesheet') return route.fulfill({ status: 200, contentType: 'text/css', body: '' });
    return route.fulfill({ status: 204, body: '' });
  });

  async function waitBalance(text) { await page.waitForFunction((expected) => document.querySelector('#thKisBalanceValue')?.textContent === expected, text); }
  async function refresh() { await page.locator('#thKisBalanceRefresh').click(); }

  try {
    await page.goto(`http://127.0.0.1:${server.address().port}/`, { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => Boolean(window.__ytSynergyBridge) && document.querySelector('#kisModePill')?.textContent.includes('모의투자'));
    await page.evaluate((item) => window.__ytSynergyBridge.openTradeHub(item, 'C'), stock);
    await waitBalance('900,000원');
    assert.equal(await page.locator('#thSeedInput').inputValue(), '900000');
    assert.ok(Number(await page.locator('#thKisBudget').inputValue()) <= 900000);
    assert.match(await page.locator('#thKisModeNotice').textContent(), /KIS 모의투자 계좌.*7070/);
    assert.equal(await page.locator('#thTimeframeSelect').inputValue(), '5m');
    assert.match(await page.locator('#thKisBalanceMeta').textContent(), /모의투자 잔고\(가상자금\).*예수금 1,200,000원.*순자산 5,000,000원/);
    assert.equal(await page.locator('#thKisBalanceApply').isEnabled(), true);
    assert.deepEqual(balanceCalls[0], { market: 'KR', code: '066570', price: '177600', exchange: 'KOSPI' });
    const desktop = await page.evaluate(() => {
      const mode = document.querySelector('#thKisModeNotice').getBoundingClientRect();
      const balance = document.querySelector('.kis-balance').getBoundingClientRect();
      return balance.left >= mode.right - 1 && Math.abs(balance.top - mode.top) < 2;
    });
    assert.equal(desktop, true);

    await page.locator('#thKisBalanceApply').click();
    assert.equal(await page.locator('#thSeedInput').inputValue(), '900000');
    assert.equal(await page.locator('#thKisBudget').inputValue(), '900000');
    assert.match(await page.locator('#thStatus').textContent(), /900,000원/);
    await page.locator('#thKisBudget').fill('400000');
    available = 700000;
    await refresh(); await waitBalance('700,000원');
    assert.equal(await page.locator('#thSeedInput').inputValue(), '700000');
    assert.equal(await page.locator('#thKisBudget').inputValue(), '400000');
    await page.locator('#thSeedInput').fill('500000');
    available = 650000;
    await refresh(); await waitBalance('650,000원');
    assert.equal(await page.locator('#thSeedInput').inputValue(), '500000');
    assert.equal(await page.locator('#thKisBudget').inputValue(), '400000');
    await page.locator('#thKisBudget').fill('800000');
    assert.match(await page.locator('#thKisBudgetHint').textContent(), /150,000원 많습니다/);
    assert.equal(await page.locator('#thKisBudget').getAttribute('aria-invalid'), 'true');
    await page.locator('#thKisBudget').fill('400000');
    assert.equal(await page.locator('#thKisBudget').getAttribute('aria-invalid'), null);
    await page.locator('#thKisQty').fill('1');
    await page.locator('#thKisExecBtn').click();
    await page.waitForFunction(() => document.querySelector('#thStatus')?.textContent.includes('주문 테스트 접수'));
    assert.equal(orders.length, 1);
    assert.equal(orders[0].budgetKrw, 400000);

    fail = true;
    await refresh();
    await page.waitForFunction(() => document.querySelector('#thKisBalanceMeta')?.textContent.includes('새로고침 실패'));
    assert.equal(await page.locator('#thKisBalanceApply').isDisabled(), true);
    assert.equal(await page.locator('#thSeedInput').inputValue(), '500000');
    fail = false; available = 0;
    await refresh(); await waitBalance('0원');
    assert.equal(await page.locator('#thKisBalanceApply').isEnabled(), true);
    await page.locator('#thKisBalanceApply').click();
    assert.equal(await page.locator('#thSeedInput').inputValue(), '0');
    assert.equal(await page.locator('#thKisBudget').inputValue(), '0');
    await page.locator('#thKisExecBtn').click();
    assert.match(await page.locator('#thStatus').textContent(), /1원 이상/);
    assert.equal(orders.length, 1);

    await page.setViewportSize({ width: 393, height: 851 });
    const mobile = await page.evaluate(() => {
      const mode = document.querySelector('#thKisModeNotice').getBoundingClientRect();
      const balance = document.querySelector('.kis-balance').getBoundingClientRect();
      const box = document.querySelector('.kis-balance');
      return { stacked: balance.top >= mode.bottom - 1, fits: box.scrollWidth <= box.clientWidth + 2 && document.documentElement.scrollWidth <= window.innerWidth + 2 };
    });
    assert.deepEqual(mobile, { stacked: true, fits: true });
    mode = 'simulation';
    await refresh(); await waitBalance('미연동');
    assert.equal(await page.locator('#thKisBalanceApply').isDisabled(), true);
    assert.equal(await page.locator('#thSeedInput').inputValue(), '500000');
    available = 1234567;
    // [v22.11] 실전 전환 확인은 window.confirm 이 아니라 앱 내 모달(#kisModeConfirmBackdrop)이다.
    await page.locator('#btnThModeLive').click();
    await page.locator('#btnKisModeConfirmOk').click();
    await waitBalance('1,234,567원');
    assert.deepEqual(modeChanges, [{ mode: 'live', confirm: 'LIVE_MODE_CONFIRMED' }]);
    assert.match(await page.locator('#thKisModeNotice').textContent(), /실전 계좌/);
    assert.match(await page.locator('#thKisBalanceMeta').textContent(), /실전 계좌 잔고/);
    cashOnly = true;
    await refresh(); await waitBalance('1,200,000원');
    assert.match(await page.locator('#thKisBalanceLabel').textContent(), /예수금/);
    assert.match(await page.locator('#thKisBalanceMeta').textContent(), /주문가능금액 미확인/);
    assert.match(await page.locator('#thKisBudgetHint').textContent(), /예수금 기준/);
    await page.locator('#thKisBalanceApply').click();
    assert.equal(await page.locator('#thKisBudget').inputValue(), '1200000');
    await page.locator('#thSeedInput').fill('0');
    cashOnly = false;
    await refresh(); await waitBalance('1,234,567원');
    assert.equal(await page.locator('#thSeedInput').inputValue(), '0');
    await page.locator('#thKisBalanceApply').click();
    assert.equal(await page.locator('#thSeedInput').inputValue(), '1234567');
    mode = 'simulation';
    await refresh(); await waitBalance('미연동');
    assert.equal(await page.locator('#thSeedInput').inputValue(), '0');
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
    server.close();
  }
});
