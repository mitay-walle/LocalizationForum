import { expect, it } from 'vitest';
import { progress } from '../site/progress.js';
import { brandPath } from '../site/brands.js';

it('counts distinct work and reserves 100% for completion', () => {
  const ratio = (review: number) => progress({ total: 52424, approved: 52424, review, voting: review }, 'ru');
  expect(ratio(342).ready).toBe(52082);
  expect(ratio(342).percent + ratio(342).proposals).toBeCloseTo(100);
  expect(ratio(3).label).toBe('99,994%');
  expect(ratio(2).label).toBe('99,996%');
  expect(ratio(0).label).toBe('100%');
  expect(progress({ total: 10, approved: 6, voting: 4, review: 1 }, 'en')).toMatchObject({ label: '50%', proposals: 40 });
  expect(progress({ total: 0, approved: 0 }, 'en').label).toBe('0%');
});

it('recognizes site logos by hostname', () => {
  const github = brandPath('https://github.com/Ludeon/RimWorld-ru');
  expect(github).toBeTruthy();
  expect(brandPath('https://github.com/Ludeon/RimWorld-ru/wiki')).toBe(github);
  expect(brandPath('https://store.steampowered.com/app/294100/')).not.toBe(github);
  expect(brandPath('https://othergithub.com')).toBeNull();
});

import { fileParts, fileTree } from '../site/file-tree.js';

it('keeps duplicate filenames separate and preserves root files and sort order', () => {
  const list = ['Root.xml', 'Core/Keyed/Jobs.xml', 'Royalty/Keyed/Jobs.xml'].map(file => ({ file }));
  const root = fileTree(list);
  expect(root.files).toEqual([list[0]]);
  expect(fileParts(list[1].file)).toEqual({ name: 'Jobs.xml', directory: 'Core/Keyed' });
  expect(root.folders.get('Royalty').folders.get('Keyed').files).toEqual([list[2]]);
});
