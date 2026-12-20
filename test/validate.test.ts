import { describe, expect, it } from 'vitest';
import { validateVariant } from '../src/validate.js';

const errors = (src: string, dst: string) => validateVariant(src, dst).filter((i) => i.level === 'error').map((i) => i.message);

describe('placeholders', () => {
  it('accepts reordered placeholders', () => {
    expect(errors('{0} killed {1}', '{1} убит игроком {0}')).toEqual([]);
  });
  it('flags missing and extra', () => {
    expect(errors('Hello {0}', 'Привет')).toEqual(['Missing {0}']);
    expect(errors('Hello', 'Привет {0}')).toEqual(['Extra {0} is absent from the source']);
  });
  it('normalizes RimWorld conditional macros', () => {
    expect(errors('{PAWN_gender ? He : She} left', '{PAWN_gender ? Он ушёл : Она ушла}')).toEqual([]);
  });
  it('checks printf and tags but ignores tag attributes', () => {
    expect(errors('Ammo: %d/%d', 'Патроны: %d')).toEqual(['Missing %d (expected 2, found 1)']);
    expect(errors('<color=#f00>Hot</color>', '<color=#ff0000>Жарко</color>')).toEqual([]);
    expect(errors('<b>Hot</b>', 'Жарко')).toHaveLength(2);
  });
  it('missing \\n is only a warning', () => {
    const r = validateVariant('a\\nb', 'а б');
    expect(r).toEqual([{ level: 'warn', message: 'Missing \\n' }]);
  });
  it('rules', () => {
    const r = validateVariant('a - b', 'а - б', [{ pattern: '\\s-\\s', message: 'dash', level: 'warn' }, { pattern: '[', message: 'broken' }]);
    expect(r).toEqual([{ level: 'warn', message: 'dash' }]);
  });
  it('empty', () => {
    expect(errors('x', '  ')).toEqual(['Translation is empty']);
  });
});

describe('ZanZarah', () => {
  const check = (src: string, dst: string) => validateVariant(src, dst, [], 'zanzarah').filter((i) => i.level === 'error');
  it('translates labels and percentages while retaining real printf codes', () => {
    expect(check('80% slower 60% faster 80% energy %s', '80% медленнее 60% быстрее 80% энергии %s')).toEqual([]);
    expect(check('<free>', '<свободно>')).toEqual([]);
    expect(check('<new key>', '<nouvelle touche>')).toEqual([]);
    expect(check('{4*Name}~~{5*}{*}{6001}{*Guard}', '{4*Имя}~~{5*}{*}{6001}{*Страж}')).toEqual([]);
    expect(check('%s', 'текст').length).toBeGreaterThan(0);
    expect(errors('<free>', '<свободно>').length).toBeGreaterThan(0);
    expect(errors('20', '30')).toEqual([]);
  });
  it('warns for configured icons, styles and line breaks but rejects unknown tokens', () => {
    const rules = [{ prefix: 'strings.', token: '{200}', sprite: 'orb.png' }, {open:'{0*',close:'}'}];
    const validate = (src: string, dst: string, key = 'strings.1') =>
      validateVariant(src, dst, [], 'zanzarah', rules, key).map(i => i.level);
    expect(validate('Hi', '{200}Hello')).toEqual(['warn']);
    expect(validate('{200}', '{200}{200}')).toEqual(['warn']);
    expect(validate('{200}', 'Hi')).toEqual(['warn']);
    expect(validate('Hi', '{0*Hi}')).toEqual(['warn']);
    expect(validate('{0*Hi}', 'Hi')).toEqual(['warn']);
    expect(validate('Hi', '{0*Hi')).toContain('error');
    expect(validate('Hi', 'Hi~~')).toEqual(['warn']);
    expect(validate('~~', '~')).toEqual(['warn', 'warn']);
    expect(validate('Hi', '{200}', 'dialogue.1')).toEqual(['error']);
    expect(validate('Hi', '{999}')).toEqual(['error']);
    expect(validate('Hi', '{200} 20')).toEqual(['warn', 'error']);
  });
  it('rejects damaged syntax, extra markers and changed amounts', () => {
    for (const [a, b] of [['{4*Name}', '{4}'], ['{4*Name}', '{4*}'], ['{5*}', ''], ['{*}', '{*}{*}'],
      ['{6001}', '{6002}'], ['80%', '80'], ['09', '9'], ['20', '30']])
      expect(check(a, b || 'текст').length).toBeGreaterThan(0);
  });
});

it('scopes configurable rules to matching keys', () => {
  const rules = [{ keyPattern: '[rR]eportString$', pattern: '[.]$', message: 'Final period' }];
  const check = (key: string) => validateVariant('Text', 'Text.', rules, 'rimworld', [], key);
  expect(check('Job.reportString')).toEqual([{ level: 'warn', message: 'Final period' }]);
  expect(check('Job.description')).toEqual([]);
  expect(check('')).toEqual([]);
});

it('recognizes bare job targets only for RimWorld report strings', () => {
  const check = (text: string, key = 'Maintain.reportString') =>
    validateVariant('maintaining TargetA.', text, [], 'rimworld', [], key);
  expect(check('обслуживает {lookup: {TargetA}; Case; 3}')).toEqual([]);
  expect(check('обслуживает TargetA')).toEqual([]);
  expect(check('обслуживает {TargetB}')).toHaveLength(2);
  expect(check('обслуживает {TargetA}', 'Maintain.label')).toHaveLength(1);
});
