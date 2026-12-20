import { validateVariant, type Rule, type MarkupRule } from './validate.js';
import { createHash } from 'node:crypto';
import { db } from './db.js';
import { PASSTHROUGH, extOf, fileFormat, formatsForExtension, mappedFormat, resolveFormat, suggestFormat, type Format, type OutString } from './formats/index.js';
import { decodeBytes, detectEncoding, fixXmlDeclaration, isEncoding, looksBinary } from './encoding.js';

export interface InFile {
  path: string;
  content: string;
  /** Source encoding detected by the browser. Defaults to UTF-8. */
  encoding?: string;
  /** Raw file bytes supplied as base64 or Uint8Array. */
  data?: string | Uint8Array | null;
}

/** An exported file with its target encoding. */
export interface OutFile {
  path: string;
  content: string;
  encoding: string;
  data?: Uint8Array;
}

/** Get the final bytes for export. */
export const outBytes = (f: OutFile, encode: (text: string, enc: string) => Uint8Array) => f.data ?? encode(f.content, f.encoding);

export interface Game {
  id: number;
  slug: string;
  title: string;
  repo: string | null;
  format: string;
  source_lang: string;
  languages: string[];
  rules: Record<string, unknown>;
  rich_text?: { rules?: MarkupRule[] } | null;
  /** Map extensions to formats, e.g. {".xml": "rimworld", ".png": "-"}. */
  format_map?: Record<string, string>;
  description?: string | null;
  links?: GameLink[];
  cover_url?: string | null;
  /** Map languages to encodings. Unspecified languages retain the source encoding. */
  encodings?: Record<string, string>;
  source_encoding?: string | null;
}

export type LinkKind = 'steam' | 'site' | 'gog' | 'itch' | 'other';
export interface GameLink {
  kind: LinkKind;
  url: string;
  title?: string;
}

export const hashSource = (s: string) => createHash('sha1').update(s).digest('hex');
const norm = (p: string) => p.replace(/\\/g, '/').replace(/^\.?\//, '');

const toBytes = (d: string | Uint8Array) => (typeof d === 'string' ? new Uint8Array(Buffer.from(d, 'base64')) : d);

/** Cache format lookups for the duration of one operation. */
function formatCache() {
  const cache = new Map<string, Promise<Format | null>>();
  return (slug: string) => {
    if (!cache.has(slug)) cache.set(slug, resolveFormat(slug));
    return cache.get(slug)!;
  };
}

/** Limit raw files to leave room for base64 expansion on Vercel. */
export const RAW_MAX_BYTES = 3_000_000;

interface Prepared {
  path: string;
  format: string; // Format slug or PASSTHROUGH
  content: string;
  encoding: string;
  data: Uint8Array | null; // Original binary data for pass-through files
}

/**
 * Resolve each file using its extension or the wildcard.
 * For a new extension, test registered parsers against samples
 * and persist the result. Use - if none extracts strings.
 * Extensionless paths use the game default when there is no wildcard.
 */
async function prepareFiles(game: Game, files: InFile[]) {
  const [g] = await db()<{ format: string; format_map: Record<string, string> }[]>`select format, format_map from games where id = ${game.id}`;
  const map: Record<string, string> = { ...(g?.format_map ?? {}) };
  const added: Record<string, string> = {};
  const errors: string[] = [];
  const items = files.map((f) => {
    const path = norm(f.path);
    const bytes = f.data != null ? toBytes(f.data) : null;
    // Decode text uploads and non-binary byte arrays.
    const binary = !!bytes && looksBinary(bytes);
    const encoding = bytes ? (binary ? 'binary' : detectEncoding(bytes)) : isEncoding(f.encoding) ? f.encoding : 'utf-8';
    const text = bytes ? (binary ? null : decodeBytes(bytes, encoding)) : (f.content ?? '');
    return { path, ext: extOf(path), bytes, encoding, text };
  });

  // Infer new mappings from this batch.
  if (map['*'] === undefined) {
    const fresh = new Map<string, { path: string; text: string }[]>();
    for (const it of items) {
      if (!it.ext || it.ext in map) continue;
      if (!fresh.has(it.ext)) fresh.set(it.ext, []);
      if (it.text !== null) fresh.get(it.ext)!.push({ path: it.path, text: it.text });
    }
    for (const [ext, samples] of fresh) {
      const slug = samples.length ? await suggestFormat(ext, samples, g?.format || null) : null;
      map[ext] = added[ext] = slug ?? PASSTHROUGH;
    }
  }

  // Warn when a supported extension is explicitly set to pass through.
  for (const ext of new Set(items.filter((it) => it.text !== null && map[it.ext] === PASSTHROUGH && !(it.ext in added)).map((it) => it.ext))) {
    const fits = await formatsForExtension(ext);
    if (fits.length) errors.push(`Files with extension ${ext} pass through unchanged. To translate them, select a format in game settings (${fits.join(', ')}).`);
  }

  const out: Prepared[] = [];
  for (const it of items) {
    let slug = mappedFormat(map, it.path) ?? (g?.format || PASSTHROUGH);
    if (slug === 'rimworld' && /(^|\/)LanguageInfo\.xml$/i.test(it.path)) slug = PASSTHROUGH;
    if (slug !== PASSTHROUGH && it.text === null) {
      errors.push(`${it.path} is binary. Saved it unchanged despite the ${slug} mapping for ${it.ext || it.path}.`);
      slug = PASSTHROUGH;
    }
    if (slug !== PASSTHROUGH) {
      out.push({ path: it.path, format: slug, content: it.text!, encoding: it.encoding, data: null });
    } else if (it.bytes) {
      if (it.bytes.length > RAW_MAX_BYTES) {
        errors.push(`${it.path} exceeds ${RAW_MAX_BYTES / 1_000_000} MB and was skipped`);
        continue;
      }
      out.push({ path: it.path, format: PASSTHROUGH, content: '', encoding: it.encoding === 'binary' ? 'binary' : it.encoding, data: it.bytes });
    } else {
      // Preserve the source encoding of pass-through text.
      out.push({ path: it.path, format: PASSTHROUGH, content: it.text ?? '', encoding: it.encoding, data: null });
    }
  }
  if (Object.keys(added).length) await db()`update games set format_map = format_map || ${db().json(added as never)} where id = ${game.id}`;
  return { files: out, added, errors };
}

async function parsePrepared(files: Prepared[]) {
  const fmt = formatCache();
  const parsed: { file: string; key: string; source: string; context: string | null; position: number }[] = [];
  const errors: string[] = [];
  for (const f of files) {
    if (f.format === PASSTHROUGH) continue;
    const format = await fmt(f.format);
    if (!format) {
      errors.push(`${f.path} uses unknown format ${f.format}`);
      continue;
    }
    try {
      format.parse(f.path, f.content).forEach((s, i) =>
        parsed.push({ file: f.path, key: s.key, source: s.source, context: s.context ?? null, position: i }),
      );
    } catch (e) {
      errors.push(`${f.path}: ${(e as Error).message}`);
    }
  }
  return { parsed, errors };
}

/**
 * Import game sources using the extension map.
 * Insert new keys and update changed sources so earlier approvals become stale.
 * Mark missing keys as removed and store unparsed files unchanged.
 */
export async function importSource(game: Game, files: InFile[]) {
  const prep = await prepareFiles(game, files);
  const { parsed, errors } = await parsePrepared(prep.files);
  errors.unshift(...prep.errors);
  const raw = prep.files.filter((f) => f.format === PASSTHROUGH).length;

  const sql = db();
  return sql.begin(async (tx) => {
    // Store complete originals without normalizing line endings.
    // Line formats use them as templates and publishing includes them under source/.
    {
      const originals = prep.files.map((f) => ({ game_id: game.id, path: f.path, content: f.content, encoding: f.encoding, format: f.format, data: f.data ? Buffer.from(f.data) : null }));
      for (let i = 0; i < originals.length; i += 200) {
        await tx`insert into source_files ${tx(originals.slice(i, i + 200), 'game_id', 'path', 'content', 'encoding', 'format', 'data')}
          on conflict (game_id, path) do update set content = excluded.content, encoding = excluded.encoding,
            format = excluded.format, data = excluded.data, updated_at = now()`;
      }
      await tx`update games set source_encoding = (
        select encoding from source_files where game_id = ${game.id} and data is null group by encoding order by count(*) desc, encoding limit 1)
        where id = ${game.id}`;
    }
    const existing = await tx<{ id: number; file: string; key: string; source_hash: string; removed: boolean }[]>`
      select id, file, key, source_hash, removed from strings where game_id = ${game.id} and file = any(${prep.files.map(f => f.path)})`;
    const byKey = new Map(existing.map((r) => [`${r.file}\u0000${r.key}`, r]));

    let added = 0, changed = 0, unchanged = 0;
    const seen = new Set<string>();
    const rows = parsed
      .filter((p) => {
        const k = `${p.file}\u0000${p.key}`;
        if (seen.has(k)) return false; // Keep the first occurrence of each key in the file.
        seen.add(k);
        return true;
      })
      .map((p) => {
        const h = hashSource(p.source);
        const old = byKey.get(`${p.file}\u0000${p.key}`);
        if (!old) added++;
        else if (old.source_hash !== h) changed++;
        else unchanged++;
        return { game_id: game.id, file: p.file, key: p.key, source: p.source, context: p.context, source_hash: h, position: p.position };
      });

    for (let i = 0; i < rows.length; i += 1000) {
      const batch = rows.slice(i, i + 1000);
      await tx`
        insert into strings ${tx(batch, 'game_id', 'file', 'key', 'source', 'context', 'source_hash', 'position')}
        on conflict (game_id, file, key) do update set
          source = excluded.source,
          context = excluded.context,
          position = excluded.position,
          removed = false,
          updated_at = case when strings.source_hash <> excluded.source_hash or strings.removed then now() else strings.updated_at end,
          source_hash = excluded.source_hash`;
    }

    // Only remove missing keys from this batch. finalizeSource handles absent files.
    const batchFiles = new Set(prep.files.map((f) => f.path));
    const gone = existing
      .filter((r) => !r.removed && batchFiles.has(r.file) && !seen.has(`${r.file}\u0000${r.key}`))
      .map((r) => r.id);
    if (gone.length) await tx`update strings set removed = true, updated_at = now() where id = any(${gone})`;
    await tx`update games set updated_at = now() where id = ${game.id}`;

    // Report new mappings and the number of pass-through files.
    return { added, changed, removed: gone.length, unchanged, errors, formats: prep.added, raw };
  });
}

/** After the last batch, mark strings from absent files as removed. */
export async function finalizeSource(game: Game, paths: string[]) {
  const keep = paths.map(norm);
  const res = await db()`
    update strings set removed = true, updated_at = now()
    where game_id = ${game.id} and not removed and not (file = any(${keep}))`;
  // Keep missing originals in the trash for 30 days.
  await db()`
    insert into source_files_trash (game_id, path, content, encoding, format, data)
    select game_id, path, content, encoding, format, data from source_files where game_id = ${game.id} and not (path = any(${keep}))
    on conflict (game_id, path) do update set content = excluded.content, encoding = excluded.encoding, format = excluded.format,
      data = excluded.data, deleted_by = null, deleted_at = now()`;
  await db()`delete from source_files where game_id = ${game.id} and not (path = any(${keep}))`;
  return { removed: res.count };
}

/** Retention period for deleted originals in days. */
export const TRASH_DAYS = 30;

/**
 * Move files to source_files_trash and mark their strings as removed.
 * Keep variants and approvals so restoring the file also restores contributions.
 * Match all paths under a directory prefix.
 */
export async function deleteSource(game: Game, sel: { paths?: string[]; prefix?: string }, userId: number | null) {
  const sql = db();
  return sql.begin(async (tx) => {
    await tx`delete from source_files_trash where deleted_at < now() - make_interval(days => ${TRASH_DAYS})`;
    const paths = sel.prefix !== undefined
      ? (await tx<{ path: string }[]>`
          select path from source_files where game_id = ${game.id} and starts_with(path, ${sel.prefix})
          union select distinct file from strings where game_id = ${game.id} and not removed and starts_with(file, ${sel.prefix})`).map((r) => r.path)
      : [...new Set((sel.paths ?? []).map(norm))];
    const moved = await tx<{ path: string }[]>`
      insert into source_files_trash (game_id, path, content, encoding, format, data, deleted_by)
      select game_id, path, content, encoding, format, data, ${userId} from source_files where game_id = ${game.id} and path = any(${paths})
      on conflict (game_id, path) do update set content = excluded.content, encoding = excluded.encoding, format = excluded.format,
        data = excluded.data, deleted_by = excluded.deleted_by, deleted_at = now()
      returning path`;
    await tx`delete from source_files where game_id = ${game.id} and path = any(${paths})`;
    const hidden = await tx<{ file: string }[]>`
      update strings set removed = true, updated_at = now() where game_id = ${game.id} and not removed and file = any(${paths}) returning file`;
    if (moved.length || hidden.length) await tx`update games set updated_at = now() where id = ${game.id}`;
    const deleted = [...new Set([...moved.map((r) => r.path), ...hidden.map((r) => r.file)])].sort();
    return { deleted, files: moved.length, strings: hidden.length };
  });
}

/**
 * Reparse trashed files with the current format map and reactivate matching keys.
 * Preserve their variants and approvals. Skip files already uploaded again.
 */
export async function restoreSource(game: Game, paths: string[]) {
  const want = [...new Set(paths.map(norm))];
  const rows = await db()<{ path: string; content: string; encoding: string; data: Buffer | null }[]>`
    select t.path, t.content, t.encoding, t.data from source_files_trash t
    where t.game_id = ${game.id} and t.path = any(${want})
      and not exists (select 1 from source_files s where s.game_id = t.game_id and s.path = t.path)`;
  const skipped = want.filter((p) => !rows.some((r) => r.path === p));
  if (!rows.length) return { restored: [] as string[], files: 0, strings: 0, skipped, errors: [] as string[] };
  const res = await importSource(game, rows.map((r) => ({ path: r.path, content: r.content, encoding: r.encoding, data: r.data ? new Uint8Array(r.data) : null })));
  const restored = rows.map((r) => r.path).sort();
  await db()`delete from source_files_trash where game_id = ${game.id} and path = any(${restored})`;
  const [{ n }] = await db()<{ n: number }[]>`select count(*)::int as n from strings where game_id = ${game.id} and not removed and file = any(${restored})`;
  return { restored, files: restored.length, strings: n, skipped, errors: res.errors };
}

/**
 * Import an existing translation into unapproved rows.
 * Set overwrite=true to replace existing approvals as well.
 */
/** A translation matched by file and key. */
export interface MatchedTranslation {
  string_id: number;
  file: string;
  key: string;
  source: string;
  source_hash: string;
  text: string;
}

/**
 * Parse translation files and match each key to its source.
 * Accept content or base64 data with an explicit or detected encoding.
 * Skip text identical to the source by default.
 */
export async function matchTranslation(game: Game, lang: string, files: InFile[], opts: { keepUnchanged?: boolean; reference?: boolean } = {}) {
  // Use the original file's parser when available, otherwise consult the game map.
  const src = new Map((await db()<{ path: string; format: string | null }[]>`select path, format from source_files where game_id = ${game.id}`).map((r) => [r.path, r.format]));
  const [g] = await db()<{ format: string; format_map: Record<string, string> }[]>`select format, format_map from games where id = ${game.id}`;
  const originals = [...src].filter(([, format]) => format !== PASSTHROUGH);
  const prepared: Prepared[] = files.map((f) => {
    let path = norm(f.path);
    // A single-file source language may use ru.json in place of en.json.
    if (opts.reference && files.length === 1 && originals.length === 1 && !src.has(path)
        && extOf(path) === extOf(originals[0][0])) path = originals[0][0];
    let content = f.content ?? '';
    if (f.data != null) {
      const bytes = typeof f.data === 'string' ? new Uint8Array(Buffer.from(f.data, 'base64')) : f.data;
      content = decodeBytes(bytes, isEncoding(f.encoding) ? f.encoding : detectEncoding(bytes));
    }
    return { path, format: src.get(path) ?? (g ? fileFormat(g, path) : undefined) ?? PASSTHROUGH, content, encoding: 'utf-8', data: null };
  });
  const { parsed, errors } = await parsePrepared(prepared);
  const strings = await db()<{ id: number; file: string; key: string; source: string; source_hash: string }[]>`
    select id, file, key, source, source_hash from strings where game_id = ${game.id} and not removed
      ${opts.reference ? db()`` : db()`and file = any(${prepared.map(f => f.path)})`}`;
  const byKey = new Map(strings.map((s) => [`${s.file}\u0000${s.key}`, s]));
  const rows: MatchedTranslation[] = [];
  const unknownSample: string[] = [];
  let unknown = 0;
  let unchanged = 0;
  for (const p of parsed) {
    const s = byKey.get(`${p.file}\u0000${p.key}`);
    if (!s) {
      unknown++;
      if (unknownSample.length < 10) unknownSample.push(`${p.file} / ${p.key}`);
      continue;
    }
    if (!opts.reference && (p.source === 'TODO' || !p.source.trim())) continue;
    if (!opts.keepUnchanged && p.source === s.source) { unchanged++; continue; }
    rows.push({ string_id: s.id, file: s.file, key: s.key, source: s.source, source_hash: s.source_hash, text: p.source });
  }
  return { rows, unknown, unknownSample, total: strings.length, unchanged, errors, formats: new Map(prepared.map((f) => [f.path, f.format])) };
}

/** Managers may import approved translations and optionally overwrite existing ones. */
export async function importTranslation(game: Game, lang: string, files: InFile[], overwrite = false, opts: { keepUnchanged?: boolean; aiAuthor?: number } = {}) {
  const { rows: matched, unknown, unchanged, errors, formats } = await matchTranslation(game, lang, files, opts);
  const sql = db();
  const rejected: { file: string; key: string; issues: string[] }[] = [];
  const valid = matched.filter((r) => {
    const format = formats.get(r.file);
    if (format !== 'zanzarah') return true;
    const issues = validateVariant(r.source, r.text, game.rules[lang] as Rule[], format, game.rich_text?.rules, r.key).filter((i) => i.level === 'error');
    if (issues.length) rejected.push({ file: r.file, key: r.key, issues: issues.map((i) => i.message) });
    return !issues.length;
  });
  const rows = valid.map((r) => ({ string_id: r.string_id, lang, text: r.text, source_hash: r.source_hash }));
  let imported = 0;
  for (let i = 0; i < rows.length; i += 1000) {
    const batch = rows.slice(i, i + 1000);
    if (opts.aiAuthor !== undefined) {
      const author = opts.aiAuthor;
      imported += await sql.begin(async (tx) => {
        // Create variants only for rows actually imported.
        const written = await tx`
          insert into approved ${tx(batch, 'string_id', 'lang', 'text', 'source_hash')}
          on conflict (string_id, lang) do update set text = excluded.text, source_hash = excluded.source_hash,
            variant_id = null, approved_at = now() where ${overwrite}
          returning string_id, text`;
        if (!written.length) return 0;
        const variants = written.map((r) => ({ string_id: r.string_id, text: r.text, lang, author_id: author, ai: true }));
        await tx`insert into variants ${tx(variants, 'string_id', 'lang', 'text', 'author_id', 'ai')}
          on conflict (string_id, lang, text) where archived_revision is null do nothing`;
        await tx`update approved a set variant_id = v.id, moderator_id = ${author}
          from active_variants v where v.string_id = a.string_id and v.lang = a.lang and v.text = a.text
          and a.lang = ${lang} and a.string_id = any(${written.map((r) => r.string_id)})`;
        return written.length;
      });
      continue;
    }
    const res = overwrite
      ? await sql`insert into approved ${sql(batch, 'string_id', 'lang', 'text', 'source_hash')}
          on conflict (string_id, lang) do update set text = excluded.text, source_hash = excluded.source_hash,
            variant_id = null, moderator_id = null, approved_at = now()`
      : await sql`insert into approved ${sql(batch, 'string_id', 'lang', 'text', 'source_hash')}
          on conflict (string_id, lang) do nothing`;
    imported += res.count;
  }
  return { imported, ...(rejected.length ? { rejected: rejected.length, rejectedSample: rejected.slice(0, 20) } : {}), skipped: rows.length - imported, unknown, unchanged, errors };
}

/** Use the language override or preserve the source encoding. */
export const targetEncoding = (game: Pick<Game, 'encodings'>, lang: string, originalEncoding: string | undefined) =>
  game.encodings?.[lang] || originalEncoding || 'utf-8';

/** Serialize each translated file in its own format and output encoding. */
export async function exportLanguage(game: Game, lang: string, onlyFile?: string | string[]): Promise<{ files: OutFile[]; translated: number; total: number }> {
  const fmt = formatCache();
  const src = await db()<{ path: string; content: string; encoding: string; format: string | null; data: Buffer | null }[]>`
    select path, content, encoding, format, data from source_files where game_id = ${game.id} ${onlyFile ? db()`and path = any(${[onlyFile].flat()})` : db()``}`;
  const byPath = new Map(src.map((r) => [r.path, r]));
  // Fetch encoding preferences if the supplied game lacks them.
  const [gameRow] = await db()<{ encodings: Record<string, string>; format: string; format_map: Record<string, string> }[]>`
    select encodings, format, format_map from games where id = ${game.id}`;
  // Prefer the original parser, then fall back to the extension map.
  const formatOf = (path: string) => byPath.get(path)?.format ?? fileFormat(gameRow ?? game, path);
  const encodings = game.encodings ?? gameRow?.encodings ?? {};
  const out = (path: string, content: string): OutFile => {
    const encoding = targetEncoding({ encodings }, lang, byPath.get(path)?.encoding);
    // Keep the XML declaration consistent with the encoded bytes.
    return { path, content: path.toLowerCase().endsWith('.xml') ? fixXmlDeclaration(content, encoding) : content, encoding };
  };
  const rows = await db()<{ file: string; key: string; source: string; text: string | null }[]>`
    select s.file, s.key, s.source, a.text
    from strings s
    left join approved a on a.string_id = s.id and a.lang = ${lang}
    where s.game_id = ${game.id} and not s.removed
    ${onlyFile ? db()`and s.file = any(${[onlyFile].flat()})` : db()``}
    order by s.file, s.position`;

  const byFile = new Map<string, (typeof rows)[number][]>();
  for (const r of rows) {
    if (!byFile.has(r.file)) byFile.set(r.file, []);
    byFile.get(r.file)!.push(r);
  }

  // Export every file and use source text for untranslated strings.
  // This preserves complete lists, scripts and references.
  const files: OutFile[] = [];
  let translated = 0;
  for (const [file, list] of byFile) {
    const orig = byPath.get(file);
    if (orig?.format === PASSTHROUGH) continue; // Ignore residual rows from a previous parser for pass-through files.
    const slug = formatOf(file);
    const format = slug && slug !== PASSTHROUGH ? await fmt(slug) : null;
    if (!format) continue;
    translated += list.filter((r) => r.text !== null).length;
    const all: OutString[] = list.map((r) => ({ key: r.key, source: r.source, text: r.text ?? r.source }));
    if (format.skeleton) {
      // Apply translations to the stored template.
      if (!orig) continue;
      files.push(out(file, format.serialize(file, all, orig.content)));
    } else {
      files.push(out(file, format.serialize(file, all)));
    }
  }
  for (const [path, r] of byPath) {
    if (byFile.has(path) && r.format !== PASSTHROUGH) continue;
    if (r.format === PASSTHROUGH) {
      // Retain raw bytes or encode the original text without changing its encoding.
      files.push(r.data ? { path, content: '', encoding: 'binary', data: new Uint8Array(r.data) } : { path, content: r.content, encoding: r.encoding });
      continue;
    }
    // Include templates that contain no translatable strings.
    const slug = formatOf(path);
    const format = slug && slug !== PASSTHROUGH ? await fmt(slug) : null;
    if (format?.skeleton) files.push(out(path, r.content));
  }
  files.sort((a, b) => a.path.localeCompare(b.path));
  const total = rows.filter((r) => byPath.get(r.file)?.format !== PASSTHROUGH).length;
  return { files, translated, total };
}
