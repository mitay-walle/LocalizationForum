import { expect, it } from 'vitest';
import { previewText, sharePage } from '../src/share.js';
import type { Game } from '../src/sync.js';

const game = {
  title: 'RimWorld',
  links: [{ kind: 'steam', url: 'https://store.steampowered.com/app/294100/' }],
  rich_text: { rules: [{ open: '<i>', close: '</i>' }, { token: '~', break: true }] },
} as Game;

it('uses rendered offsets for highlighted text and falls back when the line changed', () => {
  const params = new URLSearchParams('span=0-11-6oskxh&mode=preview');
  expect(previewText(game, 'job', '<i>maintaining</i>~TargetA.', params)).toBe('maintaining');
  expect(previewText(game, 'job', '<i>repairing</i>~TargetA.', params)).toBe('repairing TargetA.');
});

it('escapes user content and uses the filename and Steam cover', async () => {
  const page = String(await sharePage(game, 'Core/Jobs.xml', '"><script>bad()</script>', '/#/g/rw/ru?line=1', 'https://example.test/'));
  expect(page).toContain('content="Jobs.xml · RimWorld"');
  expect(page).toContain('/294100/header.jpg');
  expect(page).not.toContain('<script>bad()');
  expect(page).toContain('href="/#/g/rw/ru?line=1"');
});
