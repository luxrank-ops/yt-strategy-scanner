/* Shared document attachment parsing for the PWA and extraction Worker. No document is rendered or executed. */
(function (root, factory) {
  var api = factory();
  root.YTStrategyDocuments = api;
  if (typeof module === 'object' && module.exports) module.exports = api;
})(typeof globalThis === 'object' ? globalThis : this, function () {
  'use strict';

  var MAX_FILES = 10;
  var MAX_TEXT_CHARS = 16000;
  var MAX_TOTAL_TEXT_CHARS = 60000;
  var MAX_RAW_BYTES = 6 * 1024 * 1024;
  var MAX_UPLOAD_BYTES = 10 * 1024 * 1024;
  var MAX_ZIP_BYTES = 24 * 1024 * 1024;
  var MAX_ZIP_ENTRIES = 500;

  var FORMATS = {
    txt: { kind: 'text', label: 'TXT', mime: 'text/plain' }, log: { kind: 'text', label: 'LOG', mime: 'text/plain' },
    md: { kind: 'text', label: 'Markdown', mime: 'text/markdown' }, markdown: { kind: 'text', label: 'Markdown', mime: 'text/markdown' },
    csv: { kind: 'text', label: 'CSV', mime: 'text/csv' }, cvs: { kind: 'text', label: 'CSV', mime: 'text/csv' }, tsv: { kind: 'text', label: 'TSV', mime: 'text/tab-separated-values' },
    json: { kind: 'text', label: 'JSON', mime: 'application/json' }, xml: { kind: 'text', label: 'XML', mime: 'application/xml' },
    html: { kind: 'html', label: 'HTML', mime: 'text/html' }, htm: { kind: 'html', label: 'HTML', mime: 'text/html' },
    rtf: { kind: 'rtf', label: 'RTF', mime: 'application/rtf' },
    docx: { kind: 'zip', label: 'Word', mime: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' },
    xlsx: { kind: 'zip', label: 'Excel', mime: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' },
    pptx: { kind: 'zip', label: 'PowerPoint', mime: 'application/vnd.openxmlformats-officedocument.presentationml.presentation' },
    odt: { kind: 'zip', label: 'OpenDocument', mime: 'application/vnd.oasis.opendocument.text' },
    ods: { kind: 'zip', label: 'OpenDocument', mime: 'application/vnd.oasis.opendocument.spreadsheet' },
    odp: { kind: 'zip', label: 'OpenDocument', mime: 'application/vnd.oasis.opendocument.presentation' },
    hwpx: { kind: 'zip', label: '한글', mime: 'application/hwp+zip' },
    doc: { kind: 'legacy', label: 'Word', mime: 'application/msword' },
    xls: { kind: 'legacy', label: 'Excel', mime: 'application/vnd.ms-excel' },
    ppt: { kind: 'legacy', label: 'PowerPoint', mime: 'application/vnd.ms-powerpoint' },
    hwp: { kind: 'legacy', label: '한글', mime: 'application/x-hwp' }
  };

  var MIME_EXT = {};
  Object.keys(FORMATS).forEach(function (ext) { if (!MIME_EXT[FORMATS[ext].mime]) MIME_EXT[FORMATS[ext].mime] = ext; });
  Object.assign(MIME_EXT, {
    'text/x-markdown': 'md', 'text/x-csv': 'csv', 'application/csv': 'csv', 'text/comma-separated-values': 'csv',
    'text/tab-separated-values': 'tsv', 'text/rtf': 'rtf', 'application/x-rtf': 'rtf', 'text/xml': 'xml',
    'application/vnd.hancom.hwp': 'hwp', 'application/haansofthwp': 'hwp', 'application/x-hwp': 'hwp',
    'application/vnd.hancom.hwpx': 'hwpx', 'application/hwp+zip': 'hwpx', 'application/x-hwp+zip': 'hwpx',
    'application/vnd.ms-word': 'doc', 'application/vnd.ms-excel.sheet.macroenabled.12': 'xls',
    'application/vnd.openxmlformats-officedocument.wordprocessingml.template': 'docx',
    'application/vnd.openxmlformats-officedocument.spreadsheetml.template': 'xlsx',
    'application/vnd.openxmlformats-officedocument.presentationml.slideshow': 'pptx'
  });

  function detect(name, mime) {
    var filename = String(name || '').trim();
    var extension = (filename.match(/\.([a-z0-9]+)$/i) || [])[1];
    var type = String(mime || '').split(';')[0].trim().toLowerCase();
    if (extension) extension = FORMATS[extension.toLowerCase()] ? extension.toLowerCase() : '';
    else extension = MIME_EXT[type] || '';
    if (!extension || !FORMATS[extension]) return null;
    return Object.assign({ extension: extension }, FORMATS[extension]);
  }

  function bytesOf(value) {
    if (value instanceof Uint8Array) return value;
    if (value instanceof ArrayBuffer) return new Uint8Array(value);
    if (ArrayBuffer.isView(value)) return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
    return null;
  }

  function decode(bytes, encoding) {
    var data = bytesOf(bytes);
    if (!data) return '';
    if (data.length >= 2 && data[0] === 0xff && data[1] === 0xfe) return new TextDecoder('utf-16le').decode(data.subarray(2));
    if (data.length >= 2 && data[0] === 0xfe && data[1] === 0xff) return new TextDecoder('utf-16be').decode(data.subarray(2));
    if (encoding) {
      try { return new TextDecoder(encoding).decode(data); } catch (e) {}
    }
    try { return new TextDecoder('utf-8', { fatal: true }).decode(data).replace(/^\uFEFF/, ''); } catch (e) {}
    try { return new TextDecoder('euc-kr').decode(data).replace(/^\uFEFF/, ''); } catch (e) {}
    return new TextDecoder('windows-1252').decode(data);
  }

  function normalize(text) {
    return String(text || '').replace(/\r\n?/g, '\n').replace(/\u0000/g, '').replace(/\uFEFF/g, '').replace(/[ \t]+\n/g, '\n').replace(/\n{4,}/g, '\n\n\n').trim();
  }

  function limit(text) { return normalize(text).slice(0, MAX_TEXT_CHARS).trim(); }

  function base64Bytes(value) {
    var raw = String(value || '').trim();
    if (raw.indexOf(',') >= 0) raw = raw.slice(raw.indexOf(',') + 1);
    raw = raw.replace(/\s+/g, '').replace(/-/g, '+').replace(/_/g, '/');
    if (!raw || !/^[A-Za-z0-9+/]*={0,2}$/.test(raw) || raw.length % 4 === 1) return null;
    if (Math.floor(raw.length * 3 / 4) > MAX_RAW_BYTES) return null;
    try {
      var binary = atob(raw), out = new Uint8Array(binary.length);
      for (var i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
      return out;
    } catch (e) { return null; }
  }

  function xmlDecode(value) {
    return String(value || '').replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
      .replace(/&(#x[0-9a-f]+|#\d+|amp|lt|gt|quot|apos|nbsp);/gi, function (match, key) {
        if (key.charAt(0) === '#') { var n = key.charAt(1).toLowerCase() === 'x' ? parseInt(key.slice(2), 16) : Number(key.slice(1)); return n > 0 && n <= 0x10ffff ? String.fromCodePoint(n) : ''; }
        return { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' }[key.toLowerCase()] || '';
      });
  }

  function tagText(value) { return xmlDecode(String(value || '').replace(/<[^>]*>/g, '')); }
  function attr(value, name) { var re = new RegExp('(?:^|\\s)(?:[\\w.-]+:)?' + name + '\\s*=\\s*([\'"])(.*?)\\1', 'i'); var m = String(value || '').match(re); return m ? xmlDecode(m[2]) : ''; }
  function blocks(value, tag) { var re = new RegExp('<(?:[\\w.-]+:)?' + tag + '(?=[\\s>])[^>]*>([\\s\\S]*?)<\\/(?:[\\w.-]+:)?' + tag + '\\s*>', 'gi'); var out = [], m; while ((m = re.exec(value || ''))) out.push(m[1]); return out; }
  function words(value, tag) { var re = new RegExp('<(?:[\\w.-]+:)?' + tag + '(?=[\\s>])[^>]*>([\\s\\S]*?)<\\/(?:[\\w.-]+:)?' + tag + '\\s*>', 'gi'); var out = [], m; while ((m = re.exec(value || ''))) out.push(tagText(m[1])); return out; }

  function xmlParagraphs(xml, paragraph, textTag) {
    var result = blocks(xml, paragraph).map(function (p) {
      var values = words(p, textTag);
      if (values.length) return values.join('');
      return tagText(p.replace(/<(?:[\w.-]+:)?(?:tab|br|line-break)\b[^>]*>/gi, ' '));
    }).filter(function (s) { return s.trim(); });
    if (result.length) return result.join('\n');
    return tagText(String(xml || '').replace(/<\/(?:[\w.-]+:)?(?:p|row|tr|h)\s*>/gi, '\n'));
  }

  function sortNumber(a, b, re) { var x = Number((a.match(re) || [])[1] || 0), y = Number((b.match(re) || [])[1] || 0); return x - y || a.localeCompare(b); }

  function zipEntries(data) {
    var bytes = bytesOf(data);
    if (!bytes || bytes.length < 22) throw new Error('invalid_zip');
    var view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength), end = -1;
    for (var i = bytes.length - 22; i >= Math.max(0, bytes.length - 65557); i--) { if (view.getUint32(i, true) === 0x06054b50) { end = i; break; } }
    if (end < 0) throw new Error('invalid_zip');
    var count = view.getUint16(end + 10, true), start = view.getUint32(end + 16, true);
    if (count > MAX_ZIP_ENTRIES || start + 46 > bytes.length) throw new Error('zip_limit');
    var entries = {}, pos = start, total = 0;
    for (var n = 0; n < count; n++) {
      if (pos + 46 > bytes.length || view.getUint32(pos, true) !== 0x02014b50) throw new Error('invalid_zip');
      var flags = view.getUint16(pos + 8, true), method = view.getUint16(pos + 10, true);
      var compressed = view.getUint32(pos + 20, true), size = view.getUint32(pos + 24, true);
      var nameLen = view.getUint16(pos + 28, true), extraLen = view.getUint16(pos + 30, true), commentLen = view.getUint16(pos + 32, true), local = view.getUint32(pos + 42, true);
      var name = decode(bytes.subarray(pos + 46, pos + 46 + nameLen), flags & 0x800 ? 'utf-8' : 'windows-1252');
      if (flags & 1) throw new Error('encrypted_document');
      if (size === 0xffffffff || compressed === 0xffffffff || size > MAX_ZIP_BYTES || total + size > MAX_ZIP_BYTES) throw new Error('zip_limit');
      if (name && !name.endsWith('/') && !name.includes('..')) {
        if (local + 30 > bytes.length || view.getUint32(local, true) !== 0x04034b50) throw new Error('invalid_zip');
        var offset = local + 30 + view.getUint16(local + 26, true) + view.getUint16(local + 28, true);
        if (offset + compressed > bytes.length) throw new Error('invalid_zip');
        entries[name.toLowerCase()] = { name: name, method: method, size: size, data: bytes.subarray(offset, offset + compressed) };
        total += size;
      }
      pos += 46 + nameLen + extraLen + commentLen;
    }
    return entries;
  }

  async function unzip(entries, name) {
    var entry = entries[String(name || '').toLowerCase()];
    if (!entry) return '';
    if (entry.method === 0) return decode(entry.data);
    if (entry.method !== 8) throw new Error('unsupported_compression');
    if (typeof DecompressionStream !== 'function') throw new Error('zip_unavailable');
    var stream = new Response(entry.data).body.pipeThrough(new DecompressionStream('deflate-raw'));
    var reader = stream.getReader(), chunks = [], length = 0;
    while (true) {
      var next = await reader.read(); if (next.done) break;
      length += next.value.length; if (length > MAX_ZIP_BYTES) { await reader.cancel(); throw new Error('zip_limit'); }
      chunks.push(next.value);
    }
    var out = new Uint8Array(length), offset = 0;
    chunks.forEach(function (chunk) { out.set(chunk, offset); offset += chunk.length; });
    return decode(out);
  }

  function sheetRows(xml, shared) {
    return blocks(xml, 'row').map(function (row) {
      var cells = [], re = /<(?:[\w.-]+:)?c(?=[\s>])([^>]*)>([\s\S]*?)<\/(?:[\w.-]+:)?c\s*>/gi, m;
      while ((m = re.exec(row))) {
        var type = attr(m[1], 't'), raw = words(m[2], 'v')[0] || '';
        var value = type === 's' ? (shared[Number(raw)] || '') : (type === 'inlineStr' ? words(m[2], 't').join('') : raw || words(m[2], 't').join(''));
        if (value) cells.push(value);
      }
      return cells.join(' | ');
    }).filter(Boolean).join('\n');
  }

  async function extractOffice(bytes, ext) {
    var entries = zipEntries(bytes), output = [];
    if (ext === 'docx') {
      var doc = await unzip(entries, 'word/document.xml');
      if (!doc) throw new Error('invalid_document');
      output.push(xmlParagraphs(doc, 'p', 't'));
    } else if (ext === 'xlsx') {
      var sharedXml = await unzip(entries, 'xl/sharedStrings.xml');
      var shared = blocks(sharedXml, 'si').map(function (si) { return words(si, 't').join(''); });
      var workbook = await unzip(entries, 'xl/workbook.xml');
      var rels = await unzip(entries, 'xl/_rels/workbook.xml.rels');
      var targets = {}, relRe = /<[^>]*Relationship(?=[\s>])([^>]*)\/?\s*>/gi, rel;
      while ((rel = relRe.exec(rels))) targets[attr(rel[1], 'Id')] = attr(rel[1], 'Target');
      var names = [], sheetRe = /<(?:[\w.-]+:)?sheet(?=[\s>])([^>]*)\/?\s*>/gi, sheet;
      while ((sheet = sheetRe.exec(workbook))) {
        var id = attr(sheet[1], 'id'), target = targets[id] || '';
        if (target) names.push({ name: attr(sheet[1], 'name'), path: target.charAt(0) === '/' ? target.slice(1) : 'xl/' + target });
      }
      if (!names.length) names = Object.keys(entries).filter(function (key) { return /^xl\/worksheets\/sheet\d+\.xml$/.test(key); }).sort(function (a, b) { return sortNumber(a, b, /sheet(\d+)/); }).map(function (key, index) { return { name: '시트 ' + (index + 1), path: key }; });
      for (var i = 0; i < names.length && i < 50; i++) {
        var xml = await unzip(entries, names[i].path), rows = sheetRows(xml, shared);
        if (rows) output.push('[' + (names[i].name || ('시트 ' + (i + 1))) + ']\n' + rows);
      }
    } else if (ext === 'pptx') {
      var slides = Object.keys(entries).filter(function (key) { return /^ppt\/slides\/slide\d+\.xml$/.test(key); }).sort(function (a, b) { return sortNumber(a, b, /slide(\d+)/); });
      for (var s = 0; s < slides.length && s < 100; s++) {
        var slide = await unzip(entries, slides[s]), text = words(slide, 't').join('\n');
        if (text) output.push('[슬라이드 ' + (s + 1) + ']\n' + text);
      }
    } else if (ext === 'hwpx') {
      var sections = Object.keys(entries).filter(function (key) { return /contents\/section\d+\.xml$/.test(key); }).sort(function (a, b) { return sortNumber(a, b, /section(\d+)/); });
      for (var h = 0; h < sections.length && h < 100; h++) output.push(xmlParagraphs(await unzip(entries, sections[h]), 'p', 't'));
    } else {
      var content = await unzip(entries, 'content.xml');
      if (!content) throw new Error('invalid_document');
      if (ext === 'ods') {
        var tables = blocks(content, 'table');
        tables.forEach(function (table, index) {
          var rows = blocks(table, 'table-row').map(function (row) {
            return blocks(row, 'table-cell').map(function (cell) { return tagText(cell).trim(); }).filter(Boolean).join(' | ');
          }).filter(Boolean);
          if (rows.length) output.push('[시트 ' + (index + 1) + ']\n' + rows.join('\n'));
        });
      } else {
        var paragraphs = blocks(content, 'p').concat(blocks(content, 'h')).map(tagText).filter(function (p) { return p.trim(); });
        if (paragraphs.length) output.push(paragraphs.join('\n'));
        else output.push(tagText(content));
      }
    }
    return output.filter(Boolean).join('\n\n');
  }

  function cfb(data) {
    var bytes = bytesOf(data), v = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    if (bytes.length < 512 || v.getUint32(0, true) !== 0xe011cfd0 || v.getUint32(4, true) !== 0xe11ab1a1) return null;
    var shift = v.getUint16(30, true), miniShift = v.getUint16(32, true);
    if (shift < 9 || shift > 16 || miniShift < 6 || miniShift > 12) return null;
    var sectorSize = 1 << shift, miniSize = 1 << miniShift;
    var fatIds = [], i;
    for (i = 0; i < 109; i++) { var id = v.getInt32(76 + i * 4, true); if (id >= 0) fatIds.push(id); }
    var difat = v.getInt32(68, true), difatCount = v.getInt32(72, true), seen = {};
    while (difat >= 0 && difatCount-- > 0 && !seen[difat]) {
      seen[difat] = true; var sector = (difat + 1) * sectorSize;
      if (sector + sectorSize > bytes.length) break;
      for (i = 0; i < sectorSize / 4 - 1; i++) { var next = v.getInt32(sector + i * 4, true); if (next >= 0) fatIds.push(next); }
      difat = v.getInt32(sector + sectorSize - 4, true);
    }
    var fat = [];
    fatIds.forEach(function (sid) { var off = (sid + 1) * sectorSize; if (off + sectorSize <= bytes.length) for (var j = 0; j < sectorSize / 4; j++) fat.push(v.getInt32(off + j * 4, true)); });
    function chain(start, table, unit, base) {
      var out = [], visited = {}, current = start;
      while (current >= 0 && current < table.length && !visited[current]) {
        visited[current] = true; var offset = base + current * unit;
        if (offset + unit > bytes.length) break;
        out.push(bytes.subarray(offset, offset + unit)); current = table[current];
      }
      var result = new Uint8Array(out.length * unit); out.forEach(function (part, index) { result.set(part, index * unit); }); return result;
    }
    var dir = chain(v.getInt32(48, true), fat, sectorSize, sectorSize);
    var entries = [], dv = new DataView(dir.buffer, dir.byteOffset, dir.byteLength);
    for (i = 0; i + 128 <= dir.length; i += 128) {
      var len = dv.getUint16(i + 64, true), nameBytes = dir.subarray(i, i + Math.max(0, len - 2));
      var name = new TextDecoder('utf-16le').decode(nameBytes);
      entries.push({ name: name, type: dir[i + 66], left: dv.getInt32(i + 68, true), right: dv.getInt32(i + 72, true), child: dv.getInt32(i + 76, true), start: dv.getInt32(i + 116, true), size: dv.getUint32(i + 120, true) });
    }
    if (!entries.length) return null;
    var root = entries[0], miniFat = [];
    var mf = chain(v.getInt32(60, true), fat, sectorSize, sectorSize), mv = new DataView(mf.buffer, mf.byteOffset, mf.byteLength);
    for (i = 0; i + 4 <= mf.length; i += 4) miniFat.push(mv.getInt32(i, true));
    var mini = chain(root.start, fat, sectorSize, sectorSize);
    var streams = {}, visitedDirs = {};
    // Mini-stream chains reference offsets in the root mini stream, not the file.
    function miniChain(start) {
      var out = [], visited = {}, current = start;
      while (current >= 0 && current < miniFat.length && !visited[current]) { visited[current] = true; var off = current * miniSize; if (off + miniSize > mini.length) break; out.push(mini.subarray(off, off + miniSize)); current = miniFat[current]; }
      var result = new Uint8Array(out.length * miniSize); out.forEach(function (part, index) { result.set(part, index * miniSize); }); return result;
    }
    function walkFixed(index, prefix) {
      if (index < 0 || index >= entries.length || visitedDirs[index]) return;
      visitedDirs[index] = true;
      var e = entries[index]; if (e.left >= 0) walkFixed(e.left, prefix); if (e.right >= 0) walkFixed(e.right, prefix);
      var path = prefix ? prefix + '/' + e.name : e.name;
      if (e.type === 1 && e.child >= 0) walkFixed(e.child, path);
      if (e.type === 2 && e.size > 0 && e.size <= MAX_ZIP_BYTES) streams[path.toLowerCase()] = (e.size < v.getInt32(56, true) ? miniChain(e.start) : chain(e.start, fat, sectorSize, sectorSize)).subarray(0, e.size);
    }
    if (root.child >= 0) walkFixed(root.child, '');
    return streams;
  }

  async function inflateRaw(data) {
    if (typeof DecompressionStream !== 'function') throw new Error('zip_unavailable');
    var formats = data.length >= 2 && data[0] === 0x78 ? ['deflate', 'deflate-raw'] : ['deflate-raw', 'deflate'];
    for (var i = 0; i < formats.length; i++) {
      try {
        var stream = new Response(data).body.pipeThrough(new DecompressionStream(formats[i]));
        var reader = stream.getReader(), chunks = [], length = 0;
        while (true) { var next = await reader.read(); if (next.done) break; length += next.value.length; if (length > MAX_ZIP_BYTES) { await reader.cancel(); throw new Error('zip_limit'); } chunks.push(next.value); }
        var out = new Uint8Array(length), offset = 0; chunks.forEach(function (chunk) { out.set(chunk, offset); offset += chunk.length; }); return out;
      } catch (e) { if (e.message === 'zip_limit') throw e; }
    }
    return data;
  }

  function hwpText(data) {
    var bytes = bytesOf(data), view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength), result = [], pos = 0;
    while (pos + 4 <= bytes.length) {
      var header = view.getUint32(pos, true), tag = header & 0x3ff, size = (header >>> 20) & 0xfff; pos += 4;
      if (size === 0xfff) { if (pos + 4 > bytes.length) break; size = view.getUint32(pos, true); pos += 4; }
      if (pos + size > bytes.length) break;
      if (tag === 67) {
        var text = '', end = pos + size;
        for (var j = pos; j + 1 < end; j += 2) {
          var code = view.getUint16(j, true);
          if (code === 9) text += '\t';
          else if (code === 10 || code === 13) text += '\n';
          else if (code >= 1 && code <= 31 && code !== 9 && code !== 10 && code !== 13) { if ([1,2,3,4,5,6,7,8,11,12,14,15,16,17,18,21,22,23].includes(code)) j += 14; }
          else if (code >= 32) text += String.fromCharCode(code);
        }
        if (text.trim()) result.push(text.trim());
      }
      pos += size;
    }
    return result.join('\n');
  }

  function u16(view, offset) { return offset + 2 <= view.byteLength ? view.getUint16(offset, true) : 0; }
  function u32(view, offset) { return offset + 4 <= view.byteLength ? view.getUint32(offset, true) : 0; }
  function dataView(data) { return new DataView(data.buffer, data.byteOffset, data.byteLength); }

  function wordText(streams) {
    var word = streams.worddocument; if (!word || word.length < 0x1a8) return '';
    var view = dataView(word), table = streams[(u16(view, 0x0a) & 0x0200) ? '1table' : '0table'];
    if (!table) return '';
    var pos = u32(view, 0x1a2), end = pos + u32(view, 0x1a6), tv = dataView(table), parts = [];
    while (pos + 4 <= end && pos + 4 <= table.length) {
      var type = table[pos++];
      if (type === 1) { var skip = u16(tv, pos); pos += 2 + skip; continue; }
      if (type !== 2) break;
      var size = u32(tv, pos); pos += 4; if (pos + size > table.length) break;
      var count = (size - 4) / 12; if (count < 1 || count > 100000 || count % 1) break;
      var cp = pos, pcd = pos + (count + 1) * 4;
      for (var i = 0; i < count; i++) {
        var chars = u32(tv, cp + (i + 1) * 4) - u32(tv, cp + i * 4), fc = u32(tv, pcd + i * 8 + 2), compressed = Boolean(fc & 0x40000000);
        var offset = compressed ? (fc & 0x3fffffff) / 2 : (fc & 0x3fffffff), length = chars * (compressed ? 1 : 2);
        if (offset < 0 || offset + length > word.length || length > MAX_ZIP_BYTES) continue;
        var text = compressed ? decode(word.subarray(offset, offset + length), 'windows-1252') : new TextDecoder('utf-16le').decode(word.subarray(offset, offset + length));
        parts.push(text.replace(/\u0007/g, '\t').replace(/[\u000b\u000c\u000d]/g, '\n'));
      }
      break;
    }
    return parts.join('');
  }

  function xlsString(data, offset) {
    var view = dataView(data), count = u16(view, offset), flags = data[offset + 2] || 0, pos = offset + 3;
    if (flags & 8) pos += 2;
    if (flags & 4) pos += 4;
    var length = count * (flags & 1 ? 2 : 1);
    if (pos + length > data.length) return { text: '', next: data.length };
    var text = flags & 1 ? new TextDecoder('utf-16le').decode(data.subarray(pos, pos + length)) : decode(data.subarray(pos, pos + length), 'windows-1252');
    return { text: text, next: pos + length };
  }

  function xlsText(data) {
    if (!data) return '';
    var view = dataView(data), pos = 0, shared = [], rows = {}, sst = null;
    while (pos + 4 <= data.length) {
      var type = u16(view, pos), size = u16(view, pos + 2), start = pos + 4; pos = start + size;
      if (pos > data.length) break;
      var part = data.subarray(start, pos), pv = dataView(part);
      if (type === 0x00fc) {
        var strings = u32(pv, 4), cursor = 8;
        for (var i = 0; i < strings && cursor + 3 <= part.length; i++) { var item = xlsString(part, cursor); if (!item.text) break; shared.push(item.text); cursor = item.next; }
        sst = shared;
      } else if (type === 0x00fd && part.length >= 10) {
        var row = u16(pv, 0), col = u16(pv, 2), index = u32(pv, 6);
        if (!rows[row]) rows[row] = {}; rows[row][col] = sst ? (sst[index] || '') : '';
      } else if (type === 0x0204 && part.length >= 9) {
        var label = xlsString(part, 6), row2 = u16(pv, 0), col2 = u16(pv, 2);
        if (!rows[row2]) rows[row2] = {}; rows[row2][col2] = label.text;
      } else if (type === 0x0203 && part.length >= 14) {
        var row3 = u16(pv, 0), col3 = u16(pv, 2), number = pv.getFloat64(6, true);
        if (!rows[row3]) rows[row3] = {}; rows[row3][col3] = Number.isFinite(number) ? String(number) : '';
      }
    }
    var output = Object.keys(rows).sort(function (a, b) { return Number(a) - Number(b); }).map(function (row) { return Object.keys(rows[row]).sort(function (a, b) { return Number(a) - Number(b); }).map(function (col) { return rows[row][col]; }).filter(Boolean).join(' | '); }).filter(Boolean);
    return output.join('\n') || shared.join('\n');
  }

  function pptText(data) {
    if (!data) return '';
    var view = dataView(data), parts = [];
    function walk(start, end) {
      var pos = start;
      while (pos + 8 <= end) {
        var ver = u16(view, pos) & 15, type = u16(view, pos + 2), size = u32(view, pos + 4), next = pos + 8 + size;
        if (next > end || size > MAX_ZIP_BYTES) break;
        if (ver === 15) walk(pos + 8, next);
        if (type === 0x0fa0 || type === 0x0fa8) {
          var raw = data.subarray(pos + 8, next), text = type === 0x0fa0 ? new TextDecoder('utf-16le').decode(raw) : decode(raw, 'windows-1252');
          if (text.trim()) parts.push(text.trim());
        }
        pos = next;
      }
    }
    walk(0, data.length);
    return parts.join('\n');
  }

  async function extractLegacy(bytes, ext) {
    if (ext === 'doc' && decode(bytes.subarray(0, 16)).includes('{\\rtf')) return extractRtf(decode(bytes));
    var streams = cfb(bytes);
    if (!streams) { var plain = decode(bytes); if (plain && !/\u0000/.test(plain) && /[가-힣A-Za-z0-9]/.test(plain)) return plain; throw new Error('invalid_document'); }
    if (streams.encryptedpackage || streams.encryptioninfo) throw new Error('encrypted_document');
    if (ext === 'hwp') {
      var header = streams.fileheader, flags = header && header.length >= 40 ? new DataView(header.buffer, header.byteOffset, header.byteLength).getUint32(36, true) : 0;
      if (flags & 2) throw new Error('encrypted_document');
      var sections = Object.keys(streams).filter(function (key) { return /^bodytext\/section\d+$/.test(key); }).sort(function (a, b) { return sortNumber(a, b, /section(\d+)/); });
      var parts = [];
      for (var i = 0; i < sections.length; i++) { var data = streams[sections[i]]; if (flags & 1) data = await inflateRaw(data); parts.push(hwpText(data)); }
      return parts.filter(Boolean).join('\n\n');
    }
    if (ext === 'doc') return wordText(streams);
    if (ext === 'xls') return xlsText(streams.workbook || streams.book);
    if (ext === 'ppt') return pptText(streams['powerpoint document']);
    return '';
  }

  function extractRtf(value) {
    var source = String(value || ''), codepage = (source.match(/\\ansicpg(\d+)/i) || [])[1] || '1252';
    var encoding = { '949': 'euc-kr', '65001': 'utf-8', '932': 'shift_jis', '936': 'gbk', '950': 'big5' }[codepage] || 'windows-' + codepage;
    var text = source.replace(/\{\\(?:fonttbl|colortbl|stylesheet|info|pict|object|header|footer)[^{}]*(?:\{[^{}]*\}[^{}]*)*\}/gi, '');
    text = text.replace(/\\(?:par|line)\b\s*/gi, '\n').replace(/\\tab\b\s*/gi, '\t');
    text = text.replace(/\\u(-?\d+)\??/gi, function (match, n) { var value = Number(n); return value < 0 ? String.fromCharCode(value + 65536) : String.fromCharCode(value); });
    text = text.replace(/(?:\\'[0-9a-f]{2})+/gi, function (run) {
      var hex = run.match(/[0-9a-f]{2}/gi), data = new Uint8Array(hex.map(function (byte) { return parseInt(byte, 16); }));
      try { return new TextDecoder(encoding).decode(data); } catch (e) { return new TextDecoder('windows-1252').decode(data); }
    });
    text = text.replace(/\\[a-z]+-?\d* ?/gi, '').replace(/\\([{}\\])/g, '$1').replace(/[{}]/g, '');
    return text;
  }

  async function parse(bytes, name, mime) {
    var format = detect(name, mime), data = bytesOf(bytes);
    if (!format || !data) throw new Error('unsupported_document');
    if (data.length > MAX_UPLOAD_BYTES) throw new Error('file_too_large');
    var text = '';
    if (format.kind === 'text') text = decode(data);
    else if (format.kind === 'html') text = tagText(decode(data).replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1>/gi, '').replace(/<\/(p|div|h[1-6]|li|tr)\s*>/gi, '\n').replace(/<br\b[^>]*>/gi, '\n'));
    else if (format.kind === 'rtf') text = extractRtf(decode(data));
    else if (format.kind === 'zip') {
      if (data.length >= 8 && data[0] === 0xd0 && data[1] === 0xcf) {
        var streams = cfb(data);
        if (streams && (streams.encryptedpackage || streams.encryptioninfo)) throw new Error('encrypted_document');
      }
      text = await extractOffice(data, format.extension);
    } else text = await extractLegacy(data, format.extension);
    text = limit(text);
    if (!text) throw new Error('empty_document');
    return { text: text, format: format.extension, label: format.label, mimeType: format.mime };
  }

  function message(error) {
    var code = error && error.message ? error.message : String(error || '');
    if (code === 'unsupported_document') return '지원하지 않는 문서 형식입니다. PDF, Word, Excel, PowerPoint, 한글, Markdown, CSV, TXT 등을 첨부해 주세요.';
    if (code === 'file_too_large') return '파일당 최대 10MB까지만 첨부할 수 있습니다.';
    if (code === 'encrypted_document') return '암호화된 문서입니다. 암호를 해제하거나 PDF/TXT로 저장해 다시 첨부해 주세요.';
    if (code === 'zip_unavailable') return '이 브라우저에서는 문서 압축을 해제할 수 없습니다. 최신 브라우저를 사용하거나 PDF/TXT로 저장해 주세요.';
    if (code === 'zip_limit') return '문서가 너무 복잡하거나 큽니다. 핵심 페이지만 PDF/TXT로 저장해 다시 첨부해 주세요.';
    if (code === 'empty_document' || code === 'invalid_document' || code === 'invalid_zip') return '문서에서 텍스트를 읽지 못했습니다. 암호·손상 여부를 확인하거나 PDF/TXT로 저장해 다시 첨부해 주세요.';
    return '문서를 읽지 못했습니다. 파일이 손상되지 않았는지 확인해 주세요.';
  }

  return { MAX_FILES: MAX_FILES, MAX_TEXT_CHARS: MAX_TEXT_CHARS, MAX_TOTAL_TEXT_CHARS: MAX_TOTAL_TEXT_CHARS, MAX_RAW_BYTES: MAX_RAW_BYTES, MAX_UPLOAD_BYTES: MAX_UPLOAD_BYTES, detect: detect, parse: parse, limit: limit, normalize: normalize, base64Bytes: base64Bytes, message: message };
});
