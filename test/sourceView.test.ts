import { expect, it } from 'vitest';
import { clearStyle, draftMap, tagMatches } from '../site/draft.js';
import { selectedSource, termRanges } from '../site/source-view.js';
import { richParts, zzRules, sampleId, lineMarker } from '../site/rich.js';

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

it('resolves distinct forum colors and native samples by font name', () => {
  const fonts = (zzRules as Array<{styleName?:string; color?:string}>).filter(r => r.styleName);
  expect(new Set(fonts.map(r => r.color)).size).toBe(5);
  for (const r of fonts) expect(sampleId({ [r.styleName + '.sample.png']: 'png' }, r)).toBe('png');
  expect(sampleId({ 'abc.ttf.png': 'legacy' }, { font: 'abc.ttf' })).toBe('legacy');
  expect(sampleId({ 'item.png': 'sprite' }, { sprite: 'item.png' })).toBe('sprite');
});

it('converts line breaks only when a game defines a matching marker', () => {
  expect(lineMarker(zzRules, 'dialogue.1')).toBe('~');
  expect(lineMarker([...zzRules, {prefix:'ui.', break:true, token:'[br]'}], 'ui.1')).toBe('[br]');
  expect(lineMarker([], 'other')).toBe('\n');
});

it('maps editable text and inline sprites to exact raw selection offsets', () => {
  const rules = [{open:'{5*',close:'}'}, {token:'~'}, {token:'{202}'}];
  const text = {nodeType:3, data:'Hi'};
  const root = {childNodes:[
    {dataset:{richTip:'0'}, childNodes:[text]},
    {dataset:{richTip:'1'}}, {dataset:{richTip:'2'}},
  ]};
  const map = draftMap(root, rules);
  expect(map.value).toBe('{5*Hi}~{202}');
  expect(map.offsetOf(text, 1)).toBe(4);
  expect(map.pointAt(4)).toEqual([text,1]);
  expect(map.offsetOf(root, 2)).toBe(7);
  expect(map.pointAt(12)).toEqual([root,3]);
});

it('maps the caret after a sprite before the editor line end without exporting it', () => {
  const sprite = {dataset:{richTip:'0'}};
  const root = {childNodes:[sprite, {childNodes:[]}]};
  const rules = [{token:'{701}'}];
  const map = draftMap(root, rules);
  expect(map.value).toBe('{701}');
  expect(map.pointAt(5)).toEqual([root,1]);
  const text = {nodeType:3, data:'test'};
  expect(draftMap({childNodes:[sprite, text, {childNodes:[]}]}, rules).value).toBe('{701}test');
});

it('keeps the caret inside a new inline tag without exporting its editing anchor', () => {
  const text = {nodeType:3, data:'\u200b', parentNode:{hasAttribute: () => true}};
  const root = {childNodes:[{dataset:{richTip:'0', anchor:''}, childNodes:[text]}]};
  const rules = [{open:'{5*', close:'}'}];
  expect(draftMap(root,rules).pointAt(3)).toEqual([text,1]);
  text.data += 'Z';
  expect(draftMap(root,rules).value).toBe('{5*Z}');
  expect(draftMap(root,rules).offsetOf(text,2)).toBe(4);
});

it('completes tags from the active game context at the caret', () => {
  const find = (input:string, key='strings.1') => tagMatches(input, zzRules, key);
  expect(find('Hi {20').start).toBe(3);
  expect(find('Hi {20').matches).toHaveLength(10);
  expect(find('{5').matches[0]).toMatchObject({styleName:'FNT003'});
  expect(find('{5','dialogue.1').matches[0]).toMatchObject({styleName:'FNT000'});
  expect(find('{fnt003').matches).toHaveLength(1);
  expect(find('{FSP000-2').matches[0]).toMatchObject({token:'{202}'});
  for (const text of ['hello','~','{202}','{5*Hello}', '{unknown']) expect(find(text).matches).toEqual([]);
});

it('supports custom delimiters and manual tag suggestions', () => {
  const rules = [{open:'[b]', close:'[/b]'}, {token:'~', break:true}];
  expect(tagMatches('Hi [b', rules, 'key')).toEqual({start:3, matches:[rules[0]]});
  expect(tagMatches('Hi', rules, 'key', true)).toEqual({start:2, matches:rules});
});

it('clears only selected styles and retains sprites and breaks', () => {
  const clean = (v: string, a = 0, b = v.length) => clearStyle(v, a, b, 'strings.1', zzRules);
  expect(clean('{5*abcd}', 4, 6)).toEqual({ value: '{5*a}bc{5*d}', start: 5, end: 7 });
  expect(clean('{5*abcd}', 3, 7)).toEqual({ value: 'abcd', start: 0, end: 4 });
  expect(clean('{5*A{0*B}C}~{200}{1*D}').value).toBe('ABC~{200}D');
  expect(clean('{5*ab}x{0*cd}', 4, 11).value).toBe('{5*a}bxc{0*d}');
  expect(clean('{5*unfinished').value).toBe('{5*unfinished');
  expect(clean('{5*{200}abc}', 4, 9).value).toBe('{200}a{5*bc}');
});

it('exits styles at the caret without changing surrounding text', () => {
  const exit = (v: string, a: number) => clearStyle(v, a, a, 'strings.1', zzRules);
  expect(exit('{5*abcd}', 5)).toEqual({value:'{5*ab}{5*cd}', start:6, end:6});
  expect(exit('{5*abcd}', 3)).toEqual({value:'{5*abcd}', start:0, end:0});
  expect(exit('{5*abcd}', 7)).toEqual({value:'{5*abcd}', start:8, end:8});
  expect(exit('{5*}', 3)).toEqual({value:'', start:0, end:0});
  expect(exit('{5*a{0*bc}d}', 8).value).toBe('{5*a{0*b}}{5*{0*c}d}');
});
