import { expect, it } from 'vitest';
import { selectedSource, termRanges } from '../site/source-view.js';
import { richParts, zzRules } from '../site/rich.js';

it('selects one available original with fallback for a missing row', () => {
  const row = { source: 'Air', sources: { en: 'Air', ru: 'Воздух' } };
  expect(selectedSource(row, 'en', 'ru')).toEqual({ code: 'ru', value: 'Воздух' });
  expect(selectedSource(row, 'en', 'de')).toEqual({ code: 'en', value: 'Air' });
});

it('matches only visible language, grouping translations and preferring longer terms', () => {
  const terms = [
    { term: 'Ice', lang: 'ru', translation: 'Лёд' },
    { term: 'Ice Crystal', lang: 'ru', translation: 'Ледяной кристалл' },
    { term: 'Ice', lang: 'fr', translation: 'Glace' },
    { term: 'A+B', lang: 'ru', translation: 'A+B' },
  ];
  expect(termRanges('Ice crystal, ice, nice, A+B', terms, 'en', 'en').map(h => h.indexes)).toEqual([[1], [0,2], [3]]);
  expect(termRanges('Лёд, лёд, полёт, Ice', terms, 'en', 'ru').map(h => h.indexes)).toEqual([[0],[0]]);
});

it('renders marked credits in both original and proposed text', () => {
  for (const title of ['Author & Scripting', '作者和脚本', 'Авторы и скрипты']) {
    const parts = richParts('02{5*' + title + '}~~Blättgen, Sascha~Nitsche, Michael', 'strings.02_5_author', zzRules);
    expect(parts).toMatchObject([{text:'02'}, {rule:{styleName:'FNT003'}}, {text:title}, {end:true}, {rule:{break:true}}, {rule:{break:true}}, {text:'Blättgen, Sascha'}, {rule:{break:true}}, {text:'Nitsche, Michael'}]);
  }
  expect(richParts('hello','x',[{open:'',close:'}'}])).toEqual([{text:'hello'}]);
});

it('preserves all literal markers and the original text in markup view', () => {
  const input = '07{5*Special Thanks to…}~~{6001}~{5*Thanks to…}';
  const parts = richParts(input, 'strings.07', zzRules);
  expect(parts.map(part => 'marker' in part ? part.marker : part.text).join('')).toBe(input);
  expect(parts.map(part => 'marker' in part ? part.marker : null).filter(Boolean)).toEqual(['{5*', '}', '~', '~', '{6001}', '~', '{5*', '}']);
});

it('maps native sprite slots and all five font styles by row context', () => {
  const assets = zzRules as Array<{sprite?:string; styleName?:string}>;
  expect(new Set(assets.map(r => r.sprite).filter(Boolean)).size).toBe(156);
  expect(new Set(assets.map(r => r.styleName).filter(Boolean)).size).toBe(5);
  expect(richParts('{401}', 'strings.example', zzRules)).toMatchObject([{rule:{sprite:'CLS000-1.png'}}]);
  expect(richParts('{401}', 'dialogue.example', zzRules)).toEqual([{text:'{401}'}]);
  expect(richParts('{100}', 'FNT001.example', zzRules)).toMatchObject([{rule:{sprite:'INF000-0.png'}}]);
  expect(richParts('{383}', 'dialogue.example', zzRules)).toMatchObject([{rule:{sprite:'ITM000-83.png'}}]);
});
