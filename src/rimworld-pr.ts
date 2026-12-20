import { createHash, randomUUID } from 'node:crypto';
import { db } from './db.js';
import { gh, ghError } from './publish.js';
import { cleanTemplate, rimworld, templateMarker } from './formats/rimworld.js';
import type { Game } from './sync.js';

const upstream = 'Ludeon/RimWorld-ru';
const pathPattern = /^(Core|Royalty|Ideology|Biotech|Anomaly|Odyssey)\/(Keyed|DefInjected)\/[\w ./-]+\.xml$/;
type Edit = { key: string; before: string; after: string };
type Change = { path: string; edits: Edit[] };

export async function prPreview(game: Game) {
  if (game.slug !== 'rimworld' || !game.languages.includes('ru')) throw new Error('This operation requires RimWorld-ru');
  const rows = await db()<{ file: string; key: string; text: string }[]>`
    select s.file, s.key, a.text from strings s join approved a on a.string_id = s.id
    where s.game_id = ${game.id} and not s.removed and a.lang = 'ru' and a.source_hash = s.source_hash
    order by s.file, s.position, s.id`;
  const texts = new Map(rows.map(r => [r.file + '\0' + r.key, r.text]));
  const files = await db()<{ path: string; content: string }[]>`
    select path, content from source_files where game_id = ${game.id} and format = 'rimworld' order by path`;
  const changes: Change[] = [];
  for (const { path, content } of files) {
    if (!content.endsWith(templateMarker) || !pathPattern.test(path) || path.includes('..')) continue;
    const edits: Edit[] = [];
    for (const { key, source } of rimworld.parse(path, cleanTemplate(content))) {
      const after = texts.get(path + '\0' + key);
      if (after && after.trim() !== source.trim()) edits.push({ key, before: source, after });
    }
    if (edits.length) changes.push({ path, edits });
  }
  return { changes, digest: createHash('sha256').update(JSON.stringify(changes)).digest('hex') };
}

// Apply only reviewed keys to the latest upstream files. Reject shifted list indices and changed lines.
export function patchUpstream(raw: string, change: Change) {
  const values = new Map(rimworld.parse(change.path, raw).map(r => [r.key, r.source]));
  for (const edit of change.edits) {
    if (values.get(edit.key) !== edit.before) throw new Error('Upstream conflict in ' + change.path + ' · ' + edit.key);
  }
  const content = rimworld.serialize(change.path, change.edits.map(e => ({ key: e.key, source: e.before, text: e.after })), raw + templateMarker);
  const updated = new Map(rimworld.parse(change.path, content).map(r => [r.key, r.source]));
  if (change.edits.some(e => updated.get(e.key) !== e.after)) throw new Error('Could not verify XML in ' + change.path);
  return content;
}

export async function createDraft(token: string, login: string, changes: Change[]) {
  if (!changes.length || changes.length > 30) throw new Error('Select 1–30 files');
  const request = async (method: string, path: string, payload?: unknown) => {
    const res = await gh(token, method, path, payload);
    if (res.status < 200 || res.status >= 300) ghError(path, res);
    return res.data;
  };
  const author = await request('GET', '/user');
  if (author.login.toLowerCase() !== login.toLowerCase()) throw new Error('Sign in with the same GitHub account');
  const repo = '/repos/' + upstream;
  const branch = (await request('GET', repo)).default_branch;
  const base = await request('GET', repo + '/commits/' + encodeURIComponent(branch));
  const tree = [];
  for (const change of changes) {
    if (!pathPattern.test(change.path) || change.path.includes('..')) throw new Error('Invalid path');
    const file = await request('GET', repo + '/contents/' + change.path.split('/').map(encodeURIComponent).join('/') + '?ref=' + base.sha);
    if (file.type !== 'file' || file.encoding !== 'base64') throw new Error('Could not read ' + change.path);
    tree.push({ path: change.path, type: 'blob', mode: '100644', content: patchUpstream(Buffer.from(file.content, 'base64').toString('utf8'), change) });
  }
  const fork = '/repos/' + author.login + '/RimWorld-ru';
  let check = await gh(token, 'GET', fork);
  if (check.status === 404) {
    await request('POST', repo + '/forks', { default_branch_only: true });
    for (let i = 0; i < 6 && check.status === 404; i++) {
      await new Promise(resolve => setTimeout(resolve, 1200));
      check = await gh(token, 'GET', fork);
    }
  }
  if (check.status !== 200 || check.data.parent?.full_name !== upstream) throw new Error('Check the status of the fork at ' + fork);
  const title = 'Update the Russian translation of RimWorld';
  const git = fork + '/git/';
  const newTree = await request('POST', git + 'trees', { base_tree: base.commit.tree.sha, tree });
  const commit = await request('POST', git + 'commits', { message: title, tree: newTree.sha, parents: [base.sha] });
  const name = 'codex/translation-' + randomUUID().slice(0, 10);
  await request('POST', git + 'refs', { ref: 'refs/heads/' + name, sha: commit.sha });
  const pr = await request('POST', repo + '/pulls', { title, base: branch, head: author.login + ':' + name, draft: true,
    body: 'Approved translations from LocalizationForum. Files changed: ' + changes.length + '.' });
  return 'https://github.com/' + upstream + '/pull/' + Number(pr.number);
}
