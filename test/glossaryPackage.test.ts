import { PNG } from 'pngjs';
import { expect, it } from 'vitest';
import { packGlossary, unpackGlossary } from '../site/glossary-package.js';
import { makeZip } from '../site/zip.js';
import { richParts, zzRules } from '../site/rich.js';
import { richRules } from '../src/rich.js';

it('round trips language-specific notes, descriptions, sprites, markup and fonts', async () => {
  const ru = { term: 'Amy', lang: 'ru', translation: 'Эмми', description: 'Героиня', source_description: 'Hero', note: 'NPC', sprite_id: 'a' };
  const de = { ...ru, lang: 'de', translation: 'Amy', description: 'Heldin', source_description: 'Heroine', note: '', sprite_id: '' };
  const png = PNG.sync.write(new PNG({ width: 3, height: 3 }));
  const rich = { rules: zzRules, assets: { 'LOG000-0.png': 'logo', 'FNT000.sample.png': 'sample' } };
  const zip = await packGlossary([ru, de], 'en', async () => png, rich);
  const pkg = await unpackGlossary(new Uint8Array(await zip.arrayBuffer()), 'en');
  expect(pkg.entries).toHaveLength(2);
  expect(pkg.entries[0]).toMatchObject({ lang: 'ru', description: 'Героиня', note: 'NPC', source_description: 'Hero' });
  expect(Buffer.from(pkg.entries[0].png)).toEqual(png);
  expect(pkg.entries[1]).toMatchObject({ lang: 'de', source_description: 'Heroine', note: '', png: undefined });
  expect(pkg.rich?.rules).toEqual(zzRules);
  expect(pkg.rich?.files.map(f => f.name)).toEqual(['LOG000-0.png','FNT000.sample.png']);
});

it('rejects broken term and image references', async () => {
  const files = [{ path: 'en.json', content: '{"a":"Amy"}' }, { path: 'ru.json', content: '{"a":"Эмми"}' }];
  const parse = async () => unpackGlossary(new Uint8Array(await makeZip(files).arrayBuffer()), 'en');
  files.push({ path: 'sprites.json', content: '{"a":"sprites/missing.png"}' });
  await expect(parse()).rejects.toThrow();
  files.pop();
  files[1].content = '{"other":"Эмми"}';
  await expect(parse()).rejects.toThrow();
});

it('renders only configured tags by context and preserves malformed text', () => {
  expect(richRules.parse(zzRules)).toEqual(zzRules);
  expect(richParts('{4*Hi}~~{6001}', 'dialogue.1', zzRules)).toMatchObject([
    {rule: {open: '{4*'}}, {text: 'Hi'}, {end: true}, {rule: {break: true}}, {rule: {break: true}}, {rule: {sprite: 'LOG000-1.png'}},
  ]);
  expect(richParts('{4*Hi}', 'strings.1', zzRules)).toEqual([{text: '{4*Hi}'}]);
  expect(richParts('{4*Hi', 'dialogue.1', zzRules)).toEqual([{text: '{4*Hi'}]);
  expect(richRules.safeParse([{ open: '<x>', close: '</x>', color: 'url(foo)' }]).success).toBe(false);
});
