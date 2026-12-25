import test from 'node:test';
import assert from 'node:assert/strict';
import documents from '../js/strategy-documents.js';
import worker from '../workers/yt-strategy-extractor/src/index.js';
import { docFixture, hwpFixture, officeFixture, pptFixture, xlsFixture, zipFixture } from './document-fixtures.mjs';

const originalFetch = globalThis.fetch;
const docx = zipFixture({ 'word/document.xml': '<w:document xmlns:w="urn:w"><w:body><w:p><w:r><w:t>손절 -4% &amp; 익절 +8%</w:t></w:r></w:p><w:p><w:r><w:t>거래량 1.8배</w:t></w:r></w:p></w:body></w:document>' }, 8);

function json(value, status = 200) { return new Response(JSON.stringify(value), { status, headers: { 'Content-Type': 'application/json' } }); }
function request(body) { return new Request('https://worker.test/api/extract-strategy', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }); }
async function extract(body) { const response = await worker.fetch(request(body), { GEMINI_API_KEY: 'test' }); return { response, data: await response.json() }; }
async function mockGemini(fn) {
  const prompts = [];
  globalThis.fetch = async (input, init = {}) => {
    const url = new URL(typeof input === 'string' ? input : input.url || String(input));
    if (url.hostname === 'generativelanguage.googleapis.com') {
      const body = JSON.parse(init.body || '{}'), text = body.contents?.[0]?.parts?.[0]?.text || '';
      if (text.includes('Pass 2')) return json({ candidates: [{ content: { parts: [{ text: JSON.stringify({ qualityAudit: { checkedItems: ['문서 검수'] } }) }] } }] });
      prompts.push(text);
      return json({ candidates: [{ content: { parts: [{ text: JSON.stringify({ name: '문서 전략', summary: '첨부 문서 기준', market: 'KR', rsiMin: 40, rsiMax: 62, stopLossPct: 4, notes: [] }) }] } }] });
    }
    return new Response('', { status: 404 });
  };
  try { return await fn(prompts); } finally { globalThis.fetch = originalFetch; }
}

test('document detection supports Markdown, CSV/CVS, Office, OpenDocument and HWP', () => {
  for (const [name, expected] of Object.entries({ 'rules.md': 'md', 'rules.markdown': 'markdown', 'rules.csv': 'csv', 'rules.cvs': 'cvs', 'rules.tsv': 'tsv', 'rules.docx': 'docx', 'rules.xlsx': 'xlsx', 'rules.pptx': 'pptx', 'rules.odt': 'odt', 'rules.hwp': 'hwp', 'rules.hwpx': 'hwpx' })) assert.equal(documents.detect(name, 'application/octet-stream').extension, expected);
  assert.equal(documents.detect('no-extension', 'text/markdown').extension, 'md');
  assert.equal(documents.detect('unsafe.exe', 'text/plain'), null);
});

test('plain documents preserve Markdown and CSV structure and decode Korean encodings', async () => {
  const markdown = await documents.parse(Buffer.from('\ufeff# 전략\n- 손절 -4%\n- 익절 +8%'), 'rules.md', 'text/markdown');
  assert.equal(markdown.text, '# 전략\n- 손절 -4%\n- 익절 +8%');
  const csv = await documents.parse(Buffer.from('조건,값\n손절,-4%\n익절,+8%'), 'rules.cvs', 'text/csv');
  assert.match(csv.text, /조건,값\n손절,-4%/);
  const utf16 = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('거래량,1.8배', 'utf16le')]);
  assert.equal((await documents.parse(utf16, 'rules.csv', 'text/csv')).text, '거래량,1.8배');
  const euc = Buffer.from([0xb0, 0xc5, 0xb7, 0xa1, 0xb7, 0xae, 0x2c, 0x31]);
  assert.equal((await documents.parse(euc, 'rules.csv', 'text/csv')).text, '거래량,1');
});

test('Office ZIP documents extract text without executing markup', async () => {
  const word = await documents.parse(docx, 'rules.docx', 'application/octet-stream');
  assert.equal(word.text, '손절 -4% & 익절 +8%\n거래량 1.8배');
  const xlsx = zipFixture({
    'xl/sharedStrings.xml': '<sst><si><t>거래량</t></si><si><t>1.8배</t></si></sst>',
    'xl/workbook.xml': '<workbook xmlns:r="urn:r"><sheets><sheet name="전략" r:id="rId1"/></sheets></workbook>',
    'xl/_rels/workbook.xml.rels': '<Relationships><Relationship Id="rId1" Target="worksheets/sheet1.xml"/></Relationships>',
    'xl/worksheets/sheet1.xml': '<worksheet><sheetData><row><c t="s"><v>0</v></c><c t="s"><v>1</v></c></row><row><c><v>4</v></c></row></sheetData></worksheet>',
  });
  assert.match((await documents.parse(xlsx, 'rules.xlsx')).text, /\[전략\]\n거래량 \| 1\.8배\n4/);
  const pptx = zipFixture({ 'ppt/slides/slide2.xml': '<p:sld><a:t>손절 -4%</a:t></p:sld>', 'ppt/slides/slide1.xml': '<p:sld><a:t>진입 조건</a:t></p:sld>' });
  assert.match((await documents.parse(pptx, 'rules.pptx')).text, /슬라이드 1\]\n진입 조건\n\n\[슬라이드 2\]\n손절 -4%/);
  const odt = zipFixture({ 'content.xml': '<office:document-content><text:p>20일선 눌림목</text:p><text:p>손절 -4%</text:p></office:document-content>' });
  assert.match((await documents.parse(odt, 'rules.odt')).text, /20일선 눌림목\n손절 -4%/);
  const hwpx = zipFixture({ 'Contents/section0.xml': '<hp:sec><hp:p><hp:t>한글 전략</hp:t></hp:p></hp:sec>' });
  assert.equal((await documents.parse(hwpx, 'rules.hwpx')).text, '한글 전략');
});

test('legacy HWP extracts paragraph text from a compound document', async () => {
  const result = await documents.parse(hwpFixture('한글 매매 전략 손절 -4%'), 'rules.hwp');
  assert.equal(result.text, '한글 매매 전략 손절 -4%');
});

test('legacy Office extracts Word pieces, Excel cells and PowerPoint text records', async () => {
  const word = await documents.parse(docFixture('한글 손절 -4%'), 'rules.doc');
  assert.equal(word.text, '한글 손절 -4%');
  const excel = await documents.parse(xlsFixture('거래량', 1.8), 'rules.xls');
  assert.equal(excel.text, '거래량\n1.8');
  const ppt = await documents.parse(pptFixture('전략 손절 -4%'), 'rules.ppt');
  assert.equal(ppt.text, '전략 손절 -4%');
  await assert.rejects(documents.parse(officeFixture({ Other: Buffer.from('not strategy') }), 'rules.doc'), /empty_document/);
});

test('RTF and HTML extract text safely and preserve paragraph structure', async () => {
  const rtf = await documents.parse(Buffer.from(String.raw`{\rtf1\ansi\ansicpg949 손절 \'b0\'c5\'b7\'a1\'b7\'ae\par 익절 +8%}`), 'rules.rtf');
  assert.match(rtf.text, /손절 거래량\n익절 \+8%/);
  const html = await documents.parse(Buffer.from('<html><script>alert(1)</script><p>손절 -4%</p><p>익절 +8%</p></html>'), 'rules.html');
  assert.equal(html.text, '손절 -4%\n익절 +8%');
});

test('document failures are explicit and unsupported files are rejected', async () => {
  await assert.rejects(documents.parse(Buffer.from('bad'), 'rules.exe'), /unsupported_document/);
  await assert.rejects(documents.parse(Buffer.from('not a zip'), 'rules.docx'), /invalid_zip/);
  await assert.rejects(documents.parse(officeFixture({ EncryptedPackage: Buffer.from('encrypted') }), 'rules.doc'), /encrypted_document/);
  await assert.rejects(documents.parse(officeFixture({ EncryptedPackage: Buffer.from('encrypted') }), 'rules.docx'), /encrypted_document/);
  await assert.rejects(documents.parse(Buffer.from('   '), 'empty.txt'), /empty_document/);
});

test('Worker accepts standalone text and binary documents, reports names and includes them in AI prompts', async () => {
  await mockGemini(async (prompts) => {
    const { response, data } = await extract({ documentFiles: [
      { name: 'rules.md', mimeType: 'text/markdown', text: '# 전략\n손절 -4%' },
      { name: 'rules.cvs', mimeType: 'text/csv', text: '조건,값\n거래량,1.8배' },
      { name: 'rules.docx', mimeType: 'application/octet-stream', base64: 'data:application/octet-stream;base64,' + docx.toString('base64') },
    ] });
    assert.equal(response.status, 200);
    assert.equal(data.sourceBreakdown.hasDocuments, true);
    assert.deepEqual(data.sourceBreakdown.documentNames, ['rules.md', 'rules.cvs', 'rules.docx']);
    assert.equal(data.sourceBreakdown.hasYoutube, false);
    assert.match(prompts[0], /\[첨부 문서: rules\.md, rules\.cvs, rules\.docx\]/);
    assert.match(prompts[0], /손절 -4%/);
    assert.match(prompts[0], /\[rules\.md\]\n# 전략\n손절 -4%/);
    assert.match(prompts[0], /\[rules\.cvs\]\n조건,값\n거래량,1\.8배/);
    assert.match(prompts[0], /익절 \+8%/);
    assert.equal(data.strategy.conditionEvidence.stopLossPct, true);
  });
});

test('Worker keeps every document represented when total text exceeds the prompt budget', async () => {
  await mockGemini(async (prompts) => {
    const files = Array.from({ length: 10 }, (_, i) => ({ name: `rules${i}.md`, text: `START_${i}\n${('자료 '.repeat(20) + '\n').repeat(260)}END_${i}` }));
    const { response } = await extract({ documentFiles: files });
    assert.equal(response.status, 200);
    for (let i = 0; i < files.length; i++) {
      assert.match(prompts[0], new RegExp(`\\[rules${i}\\.md\\]`));
      assert.match(prompts[0], new RegExp(`START_${i}`));
      assert.match(prompts[0], new RegExp(`END_${i}`));
    }
  });
});

test('Worker validates document types and keeps multi-video attachment isolation', async () => {
  await mockGemini(async (prompts) => {
    const invalid = await extract({ documentFiles: [{ name: 'unsafe.exe', mimeType: 'application/octet-stream', text: 'bad' }] });
    assert.equal(invalid.response.status, 400);
    assert.equal(invalid.data.error, 'invalid_document');
    const tooMany = await extract({ documentFiles: Array.from({ length: 11 }, (_, i) => ({ name: `rules${i}.md`, text: '규칙' })) });
    assert.equal(tooMany.response.status, 400);
    assert.equal(tooMany.data.error, 'too_many_documents');
    const oversized = await extract({ documentFiles: [{ name: 'large.md', text: '규칙', size: 11 * 1024 * 1024 }] });
    assert.equal(oversized.response.status, 413);
    assert.equal(oversized.data.error, 'payload_too_large');
    const combined = await extract({ pdfText: 'PDF 내용', documentFiles: Array.from({ length: 10 }, (_, i) => ({ name: `rules${i}.md`, text: '규칙' })) });
    assert.equal(combined.response.status, 400);
    assert.equal(combined.data.error, 'too_many_attachments');
    const batch = await extract({ urls: ['https://youtu.be/AAAAAAAAAAA', 'https://youtu.be/BBBBBBBBBBB'], documentFiles: [{ name: 'rules.md', text: '문서 전용 규칙' }] });
    assert.equal(batch.response.status, 200);
    assert.equal(batch.data.attachmentsSkipped, true);
    assert.equal(prompts.some((prompt) => prompt.includes('문서 전용 규칙')), false);
  });
});
