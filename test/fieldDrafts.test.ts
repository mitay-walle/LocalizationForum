import { expect, it } from 'vitest';
import { fieldDrafts } from '../site/field-drafts.js';

function setup() {
  const values = new Map<string,string>();
  const store = {
    get: (k: string) => values.get(k) ?? null,
    set: (k: string, v: string | null) => v == null ? values.delete(k) : values.set(k,v),
  };
  return (user = 'ann') => fieldDrafts(store, () => user);
}
const input = (value = '') => ({ type:'textarea', value, name:'description' });

it('restores serialized markup only for the same user, game, language and row', () => {
  const session = setup();
  const d = session(), field = input();
  const id = ['translation','game','ru',42];
  d.bind(field, id);
  field.value = '{5*Hi}~~{200}';
  d.save(field);
  const loaded = input();
  expect(session().bind(loaded,id)).toBe(true);
  expect(loaded.value).toBe(field.value);
  expect(session('bob').bind(input(),id)).toBe(false);
  for (const other of [['translation','game','ru',43], ['translation','game','pl',42], ['translation','other','ru',42]])
    expect(session().bind(input(),other)).toBe(false);
  field.value = '';
  d.save(field);
  expect(session().bind(input(),id)).toBe(false);
});

it('retains edits made during submission and ignores outdated or sensitive fields', () => {
  const session = setup();
  const d = session(), field = input('server'), id = ['form'];
  d.bind(field,id);
  field.value = 'first';
  d.save(field);
  const done = d.pending({ querySelectorAll: () => [field] });
  field.value = 'second';
  d.save(field);
  done();
  const restored = input('server');
  expect(session().bind(restored,id)).toBe(true);
  expect(restored.value).toBe('second');
  expect(session().bind(input('changed'),id)).toBe(false);
  for (const extra of [{type:'password'}, {type:'file'}, {name:'confirm'}, {readOnly:true}])
    expect(session().bind({...input('server'),...extra},id)).toBe(false);
  d.clear(field);
  expect(session().bind(input('server'),id)).toBe(false);
});
