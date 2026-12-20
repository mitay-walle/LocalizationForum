import { PNG } from 'pngjs';
import { deflateRawSync } from 'node:zlib';
import { expect, it } from 'vitest';
import { makeZip, matchSprites, spriteFiles } from '../site/zip.js';

const image = PNG.sync.write(new PNG({ width: 3, height: 3 }));
const zip = async (names: string[]) => Buffer.from(await makeZip(names.map(path => ({ path, bytes: image }))).arrayBuffer());

it('skips duplicate targets, colliding translations and metadata', async () => {
  const files = await spriteFiles(await zip(['a/Amy.PNG', 'b/Эмми.png', 'Имя.png', '__MACOSX/._Amy.png', 'README']));
  const entries = [['Amy', 'Эмми'], ['First', 'Имя'], ['Second', 'Имя']].map(([term, translation]) =>
    ({ term, translation, lang: 'ru', sprite_id: '' }));
  expect(matchSprites(files, entries, 'ru', true).map(m => m.status)).toEqual(['ambiguous', 'ambiguous', 'ambiguous']);
  expect(matchSprites(files, entries, 'en', true).every(m => m.status === 'unknown')).toBe(true);
});

it('reads deflated PNGs, checks CRC and bounds expansion', async () => {
  const data = await zip(['Amy.png']);
  const start = 30 + data.readUInt16LE(26);
  const packed = deflateRawSync(image);
  const bytes = Buffer.concat([data.subarray(0, start), packed, data.subarray(start + image.length)]);
  const central = start + packed.length;
  bytes.writeUInt16LE(8, 8);
  bytes.writeUInt16LE(8, central + 10);
  bytes.writeUInt32LE(packed.length, 18);
  bytes.writeUInt32LE(packed.length, central + 20);
  bytes.writeUInt32LE(central, bytes.length - 6);
  expect(Buffer.from((await spriteFiles(bytes))[0].data)).toEqual(image);
  bytes.writeUInt32LE(image.length - 1, central + 24);
  await expect(spriteFiles(bytes)).rejects.toThrow();
  data[start] ^= 1;
  await expect(spriteFiles(data)).rejects.toThrow();
  await expect(spriteFiles(data.subarray(0, 10))).rejects.toThrow();
});
