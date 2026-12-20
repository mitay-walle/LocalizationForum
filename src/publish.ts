// Publish sources, selected translations and game.json in one commit.
// Create a repository and release ZIPs when requested.
// Build on base_tree to preserve unselected languages.
// Use the temporary public_repo grant only for this operation.
import { db } from './db.js';
import { makeZip } from './zip.js';
import { exportLanguage, outBytes, type Game } from './sync.js';
import { readme } from './readme.js';
import { encodeText } from './encoding.js';

const GH = 'https://api.github.com';

/** Committed updates the repository. Released also creates a release.
 *  Exists preserves an existing tag. Skipped means no approvals. Error indicates a failed release. */
export interface LangResult {
  lang: string;
  status: 'committed' | 'released' | 'exists' | 'skipped' | 'error';
  tag?: string;
  error?: string;
}

export interface PublishResult {
  repo: string;
  created: boolean;
  commit: string | null;
  files: number;
  releases: string[];
  langs: LangResult[];
  url: string;
}

export async function gh(token: string, method: string, path: string, body?: unknown, raw?: { contentType: string; data: Uint8Array; base?: string }) {
  const res = await fetch((raw?.base ?? GH) + path, {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: 'application/vnd.github+json',
      'User-Agent': 'loc-forum',
      'X-GitHub-Api-Version': '2022-11-28',
      ...(raw ? { 'Content-Type': raw.contentType } : body !== undefined ? { 'Content-Type': 'application/json' } : {}),
    },
    body: raw ? new Blob([raw.data as BlobPart]) : body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let data: any = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = { message: text.slice(0, 200) };
  }
  return { status: res.status, data };
}

export function ghError(what: string, r: { status: number; data: any }): never {
  const detail = r.data?.errors?.map((e: any) => e.message || e.code).join('; ');
  throw new Error(`${what}: GitHub returned ${r.status} ${r.data?.message ?? ''}${detail ? ' (' + detail + ')' : ''}`);
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export async function publishGame(game: Game, token: string, opts: { version?: string; site: string; langs?: string[] }): Promise<PublishResult> {
  // Publish all languages unless the caller selected a subset.
  const langs = [...new Set(opts.langs ?? game.languages)];
  if (!langs.length) throw new Error('Choose at least one language to publish');
  const unknown = langs.filter((l) => !game.languages.includes(l));
  if (unknown.length) throw new Error(`Unsupported languages for this game: ${unknown.join(', ')}`);
  if (!game.repo || !/^[\w.-]+\/[\w.-]+$/.test(game.repo)) throw new Error('Set a repository in game settings using owner/name');
  const [owner, name] = game.repo.split('/');

  // 1. Find or create the repository.
  let created = false;
  let repo = await gh(token, 'GET', `/repos/${owner}/${name}`);
  if (repo.status === 404) {
    const me = await gh(token, 'GET', '/user');
    if (me.status !== 200) ghError('Could not identify the GitHub user', me);
    const body = { name, description: `${game.title} translation — LocalizationForum`, auto_init: true, has_wiki: false };
    const mine = String(me.data.login).toLowerCase() === owner.toLowerCase();
    const res = await gh(token, 'POST', mine ? '/user/repos' : `/orgs/${owner}/repos`, body);
    if (res.status === 404 && !mine)
      throw new Error(`Unknown account or organization “${owner}”. You are signed in as ${me.data.login}. Check the repository setting.`);
    if (res.status >= 300) ghError('Could not create the repository', res);
    created = true;
    repo = res;
  } else if (repo.status !== 200) ghError('Could not open the repository', repo);
  if (repo.data.permissions && !repo.data.permissions.push) throw new Error(`Your GitHub account cannot write to ${game.repo}`);
  const branch: string = repo.data.default_branch || 'main';

  // 2. Resolve the branch tip, allowing for a newly created repository.
  let ref: { status: number; data: any } = { status: 0, data: null };
  for (let i = 0; i < 8; i++) {
    ref = await gh(token, 'GET', `/repos/${owner}/${name}/git/ref/heads/${encodeURIComponent(branch)}`);
    if (ref.status === 200) break;
    await sleep(800);
  }
  if (ref.status !== 200) ghError('Could not read the branch', ref);
  const parent: string = ref.data.object.sha;
  const parentCommit = await gh(token, 'GET', `/repos/${owner}/${name}/git/commits/${parent}`);
  if (parentCommit.status !== 200) ghError('Could not read the commit', parentCommit);
  const baseTree: string = parentCommit.data.tree.sha;

  // 3. Collect files.
  // Write UTF-8 files without a BOM directly into the tree.
  // Use base64 blobs for other encodings and binary assets.
  type PubFile = { path: string; content: string; encoding: string; data?: Uint8Array };
  const files: PubFile[] = [];
  const sources = await db()<{ path: string; content: string; encoding: string; data: Buffer | null }[]>`
    select path, content, encoding, data from source_files where game_id = ${game.id} order by path`;
  // Preserve original bytes and source encodings.
  for (const f of sources) files.push({ path: `source/${f.path}`, content: f.content, encoding: f.encoding, data: f.data ? new Uint8Array(f.data) : undefined });
  const exports = new Map<string, PubFile[]>();
  for (const lang of langs) {
    const ex = await exportLanguage(game, lang);
    // Include untranslated languages in the repository but skip their releases.
    exports.set(lang, ex.translated ? ex.files : []);
    for (const f of ex.files) files.push({ ...f, path: `${lang}/${f.path}` });
  }
  files.push({
    encoding: 'utf-8',
    path: 'game.json',
    content:
      JSON.stringify(
        { slug: game.slug, title: game.title, format: game.format, format_map: game.format_map ?? {}, sourceLang: game.source_lang, languages: game.languages, forum: opts.site },
        null,
        2,
      ) + '\n',
  });
  // Regenerate the player README on every publish.
  files.push({ path: 'README.md', content: readme(game, opts.site), encoding: 'utf-8' });

  // 4. Split tree requests into batches of roughly 2 MB.
  let tree = baseTree;
  let chunk: typeof files = [];
  let size = 0;
  // Create blobs sequentially to respect GitHub rate limits.
  const treeEntries = async (list: PubFile[]) => {
    const out = [];
    for (const f of list) {
      if (!f.data && f.encoding === 'utf-8') {
        out.push({ path: f.path, mode: '100644', type: 'blob', content: f.content });
        continue;
      }
      const blob = await gh(token, 'POST', `/repos/${owner}/${name}/git/blobs`, { content: Buffer.from(outBytes(f, encodeText)).toString('base64'), encoding: 'base64' });
      if (blob.status >= 300) ghError('Could not write the file', blob);
      out.push({ path: f.path, mode: '100644', type: 'blob', sha: blob.data.sha as string });
    }
    return out;
  };
  const flush = async () => {
    if (!chunk.length) return;
    const r = await gh(token, 'POST', `/repos/${owner}/${name}/git/trees`, {
      base_tree: tree,
      tree: await treeEntries(chunk),
    });
    if (r.status >= 300) ghError('Could not write the files', r);
    tree = r.data.sha;
    chunk = [];
    size = 0;
  };
  for (const f of files) {
    const s = (f.data ? Math.ceil(f.data.length * 1.34) : Buffer.byteLength(f.content)) + f.path.length + 64;
    if (size + s > 2_000_000) await flush();
    chunk.push(f);
    size += s;
  }
  await flush();

  // 5. Commit only when the tree changed.
  let commit: string | null = null;
  if (tree !== baseTree) {
    const c = await gh(token, 'POST', `/repos/${owner}/${name}/git/commits`, {
      message: `Publish translations from LocalizationForum for ${langs.join(', ')}${opts.version ? ` (${opts.version})` : ''}`,
      tree,
      parents: [parent],
    });
    if (c.status >= 300) ghError('Could not create the commit', c);
    const up = await gh(token, 'PATCH', `/repos/${owner}/${name}/git/refs/heads/${encodeURIComponent(branch)}`, { sha: c.data.sha });
    if (up.status >= 300) ghError('Could not update the branch', up);
    commit = c.data.sha;
  }
  const head = commit ?? parent;

  // 6. Publish one release per language with a language-version tag.
  // Handle failures per language so the others can still publish.
  const releases: string[] = [];
  const results: LangResult[] = [];
  for (const lang of langs) {
    if (!opts.version) {
      results.push({ lang, status: 'committed' });
      continue;
    }
    const langFiles = exports.get(lang) ?? [];
    const tag = `${lang}-${opts.version}`;
    if (!langFiles.length) {
      results.push({ lang, status: 'skipped', tag });
      continue;
    }
    try {
      const [ls] = await db()<{ revision: number }[]>`select revision from language_status where game_id = ${game.id} and lang = ${lang}`;
      const revision = ls?.revision ?? 1;
      const credits = await db()<{ login: string; n: number }[]>`
        select u.login, count(*)::int as n from approved a join variants v on v.id = a.variant_id join users u on u.id = v.author_id
        join strings s on s.id = a.string_id where s.game_id = ${game.id} and a.lang = ${lang} and not s.removed
        group by u.login order by n desc, u.login`;
      const body = [
        `${game.title} translation (${lang}), version ${opts.version}, revision ${revision}.`,
        '',
        `Extract the archive into the game directory, keeping the folder structure and replacing existing files.`,
        ...(credits.length ? ['', '**Translators**', ...credits.map((c) => `- @${c.login} — ${c.n}`)] : []),
        '',
        `[Translation forum](${opts.site}#/g/${game.slug}/${lang})`,
      ].join('\n');
      const rel = await gh(token, 'POST', `/repos/${owner}/${name}/releases`, { tag_name: tag, target_commitish: head, name: `${game.title} — ${lang} ${opts.version}`, body });
      if (rel.status === 422) {
        results.push({ lang, status: 'exists', tag, error: `Release ${tag} already exists. Choose another version.` });
        continue;
      }
      if (rel.status >= 300) ghError('Could not create the release', rel);
      const zip = makeZip(langFiles.map((f) => ({ path: f.path, data: outBytes(f, encodeText) })));
      const asset = await gh(token, 'POST', `/repos/${owner}/${name}/releases/${rel.data.id}/assets?name=${encodeURIComponent(`${game.slug}-${tag}.zip`)}`, undefined, {
        contentType: 'application/zip',
        data: zip,
        base: 'https://uploads.github.com',
      });
      if (asset.status >= 300) ghError('Could not attach the archive to the release', asset);
      releases.push(tag);
      results.push({ lang, status: 'released', tag });
    } catch (e) {
      results.push({ lang, status: 'error', tag, error: (e as Error).message });
    }
  }

  return { repo: game.repo, created, commit, files: files.length, releases, langs: results, url: `https://github.com/${game.repo}` };
}
