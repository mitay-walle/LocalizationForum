const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(bytes) {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

/** Dependency-free ZIP writer using the store method. */
export function makeZip(files) {
  const enc = new TextEncoder();
  const chunks = [];
  const central = [];
  let offset = 0;
  for (const f of files) {
    const name = enc.encode(f.path);
    const data = f.bytes ?? enc.encode(f.content);
    const crc = crc32(data);
    const local = new DataView(new ArrayBuffer(30));
    local.setUint32(0, 0x04034b50, true);
    local.setUint16(4, 20, true);
    local.setUint16(6, 0x0800, true); // UTF-8 filenames
    local.setUint32(14, crc, true);
    local.setUint32(18, data.length, true);
    local.setUint32(22, data.length, true);
    local.setUint16(26, name.length, true);
    chunks.push(local.buffer, name, data);
    const cen = new DataView(new ArrayBuffer(46));
    cen.setUint32(0, 0x02014b50, true);
    cen.setUint16(4, 20, true);
    cen.setUint16(6, 20, true);
    cen.setUint16(8, 0x0800, true);
    cen.setUint32(16, crc, true);
    cen.setUint32(20, data.length, true);
    cen.setUint32(24, data.length, true);
    cen.setUint16(28, name.length, true);
    cen.setUint32(42, offset, true);
    central.push(cen.buffer, name);
    offset += 30 + name.length + data.length;
  }
  const cenSize = central.reduce((s, b) => s + b.byteLength, 0);
  const end = new DataView(new ArrayBuffer(22));
  end.setUint32(0, 0x06054b50, true);
  end.setUint16(8, files.length, true);
  end.setUint16(10, files.length, true);
  end.setUint32(12, cenSize, true);
  end.setUint32(16, offset, true);
  return new Blob([...chunks, ...central, end.buffer], { type: 'application/zip' });
}

// ZIP32, store/deflate. Never extract paths to disk. Bound actual output too.
async function inflate(bytes, size) {
  const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('deflate-raw'));
  const out = new Uint8Array(size);
  let offset = 0;
  for await (const chunk of stream) {
    out.set(chunk, offset);
    offset += chunk.length;
  }
  if (offset !== size) throw Error('size');
  return out;
}

export function spriteFiles(bytes, decompress = inflate, maxBytes = 64 * 1024 * 1024) {
  return readArchive(bytes, decompress, maxBytes, false);
}

export async function readArchive(bytes, decompress = inflate, maxBytes = 64 * 1024 * 1024, includeJson = true) {
  if (bytes.length > maxBytes) throw Error('size');
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.length);
  const u16 = i => view.getUint16(i, true);
  const u32 = i => view.getUint32(i, true);
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let end = bytes.length - 22;
  while (end >= 0 && end >= bytes.length - 65557 &&
    (u32(end) !== 0x06054b50 || end + 22 + u16(end + 20) !== bytes.length)) end--;
  if (end < 0 || end < bytes.length - 65557 || u32(end + 4) || u16(end + 8) !== u16(end + 10)) throw Error('zip');
  let pos = u32(end + 16);
  const count = u16(end + 10);
  if (count > 3000 || pos + u32(end + 12) !== end) throw Error('directory');
  const files = [];
  let total = 0;
  for (let i = 0; i < count; i++) {
    const c = pos;
    if (u32(c) !== 0x02014b50 || u16(c + 28) > 1024) throw Error('entry');
    pos += 46 + u16(c + 28) + u16(c + 30) + u16(c + 32);
    if (pos > end) throw Error('length');
    const path = decoder.decode(bytes.subarray(c + 46, c + 46 + u16(c + 28))).replaceAll('\\', '/');
    const name = path.split('/').pop();
    if (name.startsWith('._') || path.startsWith('__MACOSX/')) continue;
    const json = includeJson && /\.json$/i.test(name);
    const font = includeJson && /\.(woff2|ttf|otf)$/.test(name);
    if (!json && !font && !/\.png$/i.test(name)) continue;
    const size = u32(c + 24), packed = u32(c + 20), local = u32(c + 42), method = u16(c + 10);
    total += size;
    const limit = json ? 16 * 1024 * 1024 : font ? 2097152 : 262144;
    if (files.length >= (includeJson ? 3000 : 1000) || total > maxBytes || packed > limit + 8192 || size < (json ? 2 : font ? 12 : 33) || size > limit ||
        u16(c + 8) & 1 || ![0, 8].includes(method) || u32(local) !== 0x04034b50) throw Error('limits');
    const start = local + 30 + u16(local + 26) + u16(local + 28);
    if (start + packed > u32(end + 16)) throw Error('offset');
    const raw = bytes.subarray(start, start + packed);
    const data = method === 8 ? await decompress(raw, size) : raw;
    if (data.length !== size || crc32(data) !== u32(c + 16)) throw Error('crc');
    if (json || font) {
      files.push({ path, name: name.slice(0, -5), data });
      continue;
    }
    const png = new DataView(data.buffer, data.byteOffset, data.length);
    if (png.getUint32(0) !== 0x89504e47 ||
        png.getUint32(4) !== 0x0d0a1a0a || !png.getUint32(16) || !png.getUint32(20) ||
        png.getUint32(16) > 512 || png.getUint32(20) > 512) throw Error('png');
    files.push({ path, name: name.slice(0, -4), data });
  }
  if (pos !== end || !files.length) throw Error('empty');
  return files;
}

/**
 * @param {{path:string, name:string, data:Uint8Array}[]} files
 * @param {{term:string, translation:string, lang:string, sprite_id:string}[]} entries
 * @param {string} lang
 * @param {boolean} replace
 */
export function matchSprites(files, entries, lang, replace) {
  const key = s => s.trim().normalize('NFC').toLowerCase();
  const index = new Map();
  for (const e of entries) {
    if (e.lang !== lang) continue;
    for (const k of new Set([key(e.term), key(e.translation)])) index.set(k, index.has(k) ? null : e);
  }
  const matches = files.map(file => ({ file, entry: index.get(key(file.name)) }));
  const seen = new Set(), duplicates = new Set();
  for (const { entry } of matches) {
    if (seen.has(entry)) duplicates.add(entry);
    seen.add(entry);
  }
  return matches.map(({ file, entry }) => ({
    file, entry, status: entry === undefined ? 'unknown' : !entry || duplicates.has(entry) ? 'ambiguous'
      : entry.sprite_id && !replace ? 'existing' : 'ready',
  }));
}
