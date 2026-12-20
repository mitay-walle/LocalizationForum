import { expect, it, vi } from 'vitest';
import { createDraft } from '../src/rimworld-pr.js';

it('creates a draft against upstream from a new fork branch without changing master', async () => {
  const calls: { url: string; method: string; body: any }[] = [];
  const path = 'Core/Keyed/Alerts.xml';
  const xml = '<LanguageData><A>Текст</A></LanguageData>';
  const replies = [
    { login: 'owner' }, { default_branch: 'master' }, { sha: 'base', commit: { tree: { sha: 'old' } } },
    { type: 'file', encoding: 'base64', content: Buffer.from(xml).toString('base64') },
    { parent: { full_name: 'Ludeon/RimWorld-ru' } }, { sha: 'tree' }, { sha: 'commit' }, {}, { number: 123 },
  ];
  vi.stubGlobal('fetch', async (url: string, opts: RequestInit) => {
    calls.push({ url, method: opts.method!, body: opts.body ? JSON.parse(String(opts.body)) : null });
    return Response.json(replies.shift());
  });
  try {
    const link = await createDraft('mock', 'owner', [{ path, edits: [{ key: 'A', before: 'Текст', after: 'Правка' }] }]);
    expect(link).toBe('https://github.com/Ludeon/RimWorld-ru/pull/123');
    expect(calls[5].url).toBe('https://api.github.com/repos/owner/RimWorld-ru/git/trees');
    expect(calls[5].body.tree[0].content).toBe(xml.replace('Текст', 'Правка'));
    expect(calls[7].body.ref).toMatch(/^refs\/heads\/codex\//);
    expect(calls[8].body).toMatchObject({ draft: true, base: 'master', head: 'owner:' + calls[7].body.ref.slice(11) });
  } finally {
    vi.unstubAllGlobals();
  }
});
