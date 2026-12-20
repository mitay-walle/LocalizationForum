// Detect and decode game files in the browser.
// Keep these encoding identifiers in sync with the server.

/** The -bom suffix indicates a byte order mark. */
export const ENCODINGS = [
  'utf-8', 'utf-8-bom', 'utf-16le-bom', 'utf-16be-bom',
  'windows-1252', 'windows-1251', 'windows-1250', 'iso-8859-1', 'koi8-r',
  'shift_jis', 'gb18030', 'big5', 'euc-kr',
];

/** TextDecoder handles the BOM. */
const DECODER_LABEL = { 'utf-8-bom': 'utf-8', 'utf-16le-bom': 'utf-16le', 'utf-16be-bom': 'utf-16be' };

/** Fallback for non-UTF-8 files without a BOM. */
export const LEGACY_GUESS = 'windows-1252';

/**
 * Check the BOM first and then validate UTF-8.
 * Fall back to a legacy single-byte encoding.
 */
export function detectEncoding(bytes) {
  const b = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  if (b[0] === 0xef && b[1] === 0xbb && b[2] === 0xbf) return 'utf-8-bom';
  if (b[0] === 0xff && b[1] === 0xfe) return 'utf-16le-bom';
  if (b[0] === 0xfe && b[1] === 0xff) return 'utf-16be-bom';
  try {
    new TextDecoder('utf-8', { fatal: true }).decode(b);
    return 'utf-8';
  } catch {
    return LEGACY_GUESS;
  }
}

/** Decode bytes using the selected encoding. */
export function decodeBytes(bytes, encoding) {
  const label = DECODER_LABEL[encoding] || encoding;
  return new TextDecoder(label).decode(bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes));
}

/** Unicode encodings support all target languages. */
export const isUnicode = (encoding) => /^utf-/.test(encoding);

/**
 * Detect binary assets such as images, audio and archives.
 * Upload binary assets unchanged.
 */
export function looksBinary(bytes) {
  const b = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  if ((b[0] === 0xff && b[1] === 0xfe) || (b[0] === 0xfe && b[1] === 0xff)) return false;
  const n = Math.min(b.length, 8192);
  for (let i = 0; i < n; i++) if (b[i] === 0) return true;
  return false;
}
