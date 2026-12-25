import { deflateRawSync } from 'node:zlib';

function crc32(data) {
  let crc = 0xffffffff;
  for (const byte of data) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
  }
  return (crc ^ 0xffffffff) >>> 0;
}

export function zipFixture(entries, method = 0) {
  const local = [], central = [];
  let offset = 0;
  for (const [name, content] of Object.entries(entries)) {
    const filename = Buffer.from(name), raw = Buffer.isBuffer(content) ? content : Buffer.from(content);
    const compressed = method === 8 ? deflateRawSync(raw) : raw;
    const crc = crc32(raw);
    const header = Buffer.alloc(30);
    header.writeUInt32LE(0x04034b50, 0); header.writeUInt16LE(20, 4); header.writeUInt16LE(method, 8); header.writeUInt32LE(crc, 14); header.writeUInt32LE(compressed.length, 18); header.writeUInt32LE(raw.length, 22); header.writeUInt16LE(filename.length, 26);
    local.push(header, filename, compressed);
    const entry = Buffer.alloc(46);
    entry.writeUInt32LE(0x02014b50, 0); entry.writeUInt16LE(20, 4); entry.writeUInt16LE(20, 6); entry.writeUInt16LE(method, 10); entry.writeUInt32LE(crc, 16); entry.writeUInt32LE(compressed.length, 20); entry.writeUInt32LE(raw.length, 24); entry.writeUInt16LE(filename.length, 28); entry.writeUInt32LE(offset, 42);
    central.push(entry, filename);
    offset += header.length + filename.length + compressed.length;
  }
  const directory = Buffer.concat(central), end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(Object.keys(entries).length, 8); end.writeUInt16LE(Object.keys(entries).length, 10); end.writeUInt32LE(directory.length, 12); end.writeUInt32LE(offset, 16);
  return Buffer.concat([...local, directory, end]);
}

export function hwpFixture(text) {
  const sector = 512, fatSector = 0, dirSector = 1, headerSector = 2, sectionSector = 10;
  const file = Buffer.alloc((18 + 1) * sector);
  file.set([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1], 0);
  file.writeUInt16LE(0x3e, 24); file.writeUInt16LE(3, 26); file.writeUInt16LE(0xfffe, 28); file.writeUInt16LE(9, 30); file.writeUInt16LE(6, 32);
  file.writeInt32LE(1, 44); file.writeInt32LE(dirSector, 48); file.writeInt32LE(4096, 56); file.writeInt32LE(-2, 60); file.writeInt32LE(0, 64); file.writeInt32LE(-2, 68); file.writeInt32LE(0, 72);
  for (let i = 0; i < 109; i++) file.writeInt32LE(i === 0 ? fatSector : -1, 76 + i * 4);
  const fatOffset = (fatSector + 1) * sector;
  for (let i = 0; i < sector / 4; i++) file.writeInt32LE(-1, fatOffset + i * 4);
  file.writeInt32LE(-3, fatOffset + fatSector * 4); file.writeInt32LE(-2, fatOffset + dirSector * 4);
  for (let i = 0; i < 8; i++) { file.writeInt32LE(i === 7 ? -2 : headerSector + i + 1, fatOffset + (headerSector + i) * 4); file.writeInt32LE(i === 7 ? -2 : sectionSector + i + 1, fatOffset + (sectionSector + i) * 4); }
  function dir(index, name, type, child, left, right, start, size) {
    const off = (dirSector + 1) * sector + index * 128, encoded = Buffer.from(name + '\0', 'utf16le');
    encoded.copy(file, off, 0, 64); file.writeUInt16LE(encoded.length, off + 64); file[off + 66] = type; file[off + 67] = 1;
    file.writeInt32LE(left, off + 68); file.writeInt32LE(right, off + 72); file.writeInt32LE(child, off + 76); file.writeInt32LE(start, off + 116); file.writeUInt32LE(size, off + 120);
  }
  dir(0, 'Root Entry', 5, 1, -1, -1, -2, 0);
  dir(1, 'BodyText', 1, 3, 2, -1, -2, 0);
  dir(2, 'FileHeader', 2, -1, -1, -1, headerSector, 4096);
  dir(3, 'Section0', 2, -1, -1, -1, sectionSector, 4096);
  Buffer.from('HWP Document File V5.00').copy(file, (headerSector + 1) * sector);
  file.writeUInt32LE(0, (headerSector + 1) * sector + 36);
  const textBytes = Buffer.from(text, 'utf16le'), sectionOffset = (sectionSector + 1) * sector;
  file.writeUInt32LE(67 | (textBytes.length << 20), sectionOffset); textBytes.copy(file, sectionOffset + 4);
  return file;
}

export function officeFixture(streams) {
  const sector = 512, miniSector = 64, fatSector = 0, dirSector = 1;
  const names = Object.keys(streams), directorySectors = Math.ceil((names.length + 1) * 128 / sector);
  const allocations = [];
  let next = 1 + directorySectors, miniCount = 0;
  for (const name of names) {
    const data = Buffer.from(streams[name]);
    if (data.length < 4096) {
      const count = Math.ceil(data.length / miniSector);
      allocations.push({ name, data, start: miniCount, count, mini: true }); miniCount += count;
    } else {
      const count = Math.ceil(data.length / sector);
      allocations.push({ name, data, start: next, count, mini: false }); next += count;
    }
  }
  const miniFatCount = miniCount ? Math.max(1, Math.ceil(miniCount * 4 / sector)) : 0;
  const rootCount = miniCount ? Math.max(1, Math.ceil(miniCount * miniSector / sector)) : 0;
  const miniFatStart = miniCount ? next : -2; next += miniFatCount;
  const rootStart = miniCount ? next : -2; next += rootCount;
  const file = Buffer.alloc((next + 1) * sector);
  file.set([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1], 0);
  file.writeUInt16LE(0x3e, 24); file.writeUInt16LE(3, 26); file.writeUInt16LE(0xfffe, 28); file.writeUInt16LE(9, 30); file.writeUInt16LE(6, 32);
  file.writeInt32LE(1, 44); file.writeInt32LE(dirSector, 48); file.writeInt32LE(4096, 56); file.writeInt32LE(miniFatStart, 60); file.writeInt32LE(miniFatCount, 64); file.writeInt32LE(-2, 68); file.writeInt32LE(0, 72);
  for (let i = 0; i < 109; i++) file.writeInt32LE(i === 0 ? fatSector : -1, 76 + i * 4);
  const fatOffset = (fatSector + 1) * sector;
  for (let i = 0; i < sector / 4; i++) file.writeInt32LE(-1, fatOffset + i * 4);
  file.writeInt32LE(-3, fatOffset + fatSector * 4);
  function chain(start, count) { for (let i = 0; i < count; i++) file.writeInt32LE(i === count - 1 ? -2 : start + i + 1, fatOffset + (start + i) * 4); }
  chain(dirSector, directorySectors); if (miniFatCount) chain(miniFatStart, miniFatCount); if (rootCount) chain(rootStart, rootCount);
  if (miniCount) for (let i = 0; i < miniFatCount * sector / 4; i++) file.writeInt32LE(-1, (miniFatStart + 1) * sector + i * 4);
  function dir(index, name, type, child, left, right, start, size) {
    const off = (dirSector + 1) * sector + index * 128, encoded = Buffer.from(name + '\0', 'utf16le');
    encoded.copy(file, off, 0, 64); file.writeUInt16LE(encoded.length, off + 64); file[off + 66] = type; file[off + 67] = 1;
    file.writeInt32LE(left, off + 68); file.writeInt32LE(right, off + 72); file.writeInt32LE(child, off + 76); file.writeInt32LE(start, off + 116); file.writeUInt32LE(size, off + 120);
  }
  dir(0, 'Root Entry', 5, names.length ? 1 : -1, -1, -1, rootStart, miniCount * miniSector);
  allocations.forEach(({ name, data, start, count, mini }, index) => {
    dir(index + 1, name, 2, -1, -1, index + 1 < names.length ? index + 2 : -1, start, data.length);
    if (mini) {
      data.copy(file, (rootStart + 1) * sector + start * miniSector);
      for (let i = 0; i < count; i++) file.writeInt32LE(i === count - 1 ? -2 : start + i + 1, (miniFatStart + 1) * sector + (start + i) * 4);
    } else {
      data.copy(file, (start + 1) * sector); chain(start, count);
    }
  });
  return file;
}

export function docFixture(text) {
  const word = Buffer.alloc(4096), table = Buffer.alloc(21), encoded = Buffer.from(text, 'utf16le');
  word.writeUInt16LE(0x0200, 0x0a); word.writeUInt32LE(0, 0x1a2); word.writeUInt32LE(21, 0x1a6);
  encoded.copy(word, 0x400);
  table[0] = 2; table.writeUInt32LE(16, 1); table.writeUInt32LE(0, 5); table.writeUInt32LE(text.length, 9); table.writeUInt32LE(0x400, 15);
  return officeFixture({ WordDocument: word, '1Table': table });
}

function xlsRecord(type, data) { const header = Buffer.alloc(4); header.writeUInt16LE(type, 0); header.writeUInt16LE(data.length, 2); return Buffer.concat([header, data]); }
function xlsUnicode(text) { const data = Buffer.from(text, 'utf16le'), header = Buffer.alloc(3); header.writeUInt16LE(text.length, 0); header[2] = 1; return Buffer.concat([header, data]); }
export function xlsFixture(label, number) {
  const cell = Buffer.alloc(6); cell.writeUInt16LE(0, 0); cell.writeUInt16LE(0, 2); cell.writeUInt16LE(0, 4);
  const numeric = Buffer.alloc(14); numeric.writeUInt16LE(1, 0); numeric.writeUInt16LE(1, 2); numeric.writeDoubleLE(number, 6);
  return officeFixture({ Workbook: Buffer.concat([xlsRecord(0x0204, Buffer.concat([cell, xlsUnicode(label)])), xlsRecord(0x0203, numeric)]) });
}

export function pptFixture(text) {
  function record(type, data, container = false) { const header = Buffer.alloc(8); header.writeUInt16LE(container ? 15 : 0, 0); header.writeUInt16LE(type, 2); header.writeUInt32LE(data.length, 4); return Buffer.concat([header, data]); }
  const data = record(0x03e8, record(0x0fa0, Buffer.from(text, 'utf16le')), true);
  return officeFixture({ 'PowerPoint Document': data });
}
