import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import inputs from '../js/strategy-inputs.js';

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
