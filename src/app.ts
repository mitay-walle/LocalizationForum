import { previewText, sharePage } from './share.js';
import { richRules } from './rich.js';
import { unpackGlossary } from '../site/glossary-package.js';
import { inflateRawSync } from 'node:zlib';
import { spriteFiles, matchSprites } from '../site/zip.js';
import { randomUUID } from 'node:crypto';
import { PNG } from 'pngjs';
import { Hono, type Context } from 'hono';
import { cors } from 'hono/cors';
import { HTTPException } from 'hono/http-exception';
import { allowedReturn, currentUser, isModerator, signSession, signState, upsertUser, verifyState, type User } from './auth.js';
import { db } from './db.js';
import { SignJWT, jwtVerify } from 'jose';
import { env, list } from './env.js';
import { PASSTHROUGH, fileFormat, isBuiltin, isMapKey, listFormats, resolveFormat, validateLinesConfig, makeLinesFormat } from './formats/index.js';
import { TRASH_DAYS, deleteSource, exportLanguage, finalizeSource, importSource, importTranslation, matchTranslation, outBytes, restoreSource, targetEncoding, type Game, type GameLink, type InFile } from './sync.js';
import { ENCODINGS, encodeText, encodingSupport, isEncoding, unrepresentable } from './encoding.js';
import { validateVariant, type Rule } from './validate.js';
import { variantLimits } from './limits.js';

const PAGE = 50;

export const app = new Hono().basePath('/api');

// Vercel CDN caching for anonymous reads
// Vercel skips requests with Authorization and responses with Vary: Cookie.
// It strips CDN directives before sending the response to the browser.
// Only cache anonymous requests. Signed-in responses include private fields such as mine, canModerate and ban.
// Vary by Origin so each site gets its own Access-Control-Allow-Origin header.
// Register before CORS so we see its final headers and preserve Vary.
const PUBLIC_READS: [RegExp, string][] = [
  [/^\/api\/games\/[^/]+\/export$/, 'public, s-maxage=300, stale-while-revalidate=3600'],
  [/^\/api\/(games(\/[^/]+(\/(files|strings|credits))?)?|formats(\/[^/]+)?)$/, 'public, s-maxage=60, stale-while-revalidate=600'],
];
app.use('*', async (c, next) => {
  await next();
  if (c.req.method !== 'GET') return;
  const rule = PUBLIC_READS.find(([re]) => re.test(c.req.path));
  if (!rule) return;
  if (!c.req.header('authorization') && !c.req.header('cookie') && c.res.status === 200) {
    c.header('Cache-Control', rule[1]);
    const vary = c.res.headers.get('Vary');
    if (!vary?.split(',').some((v) => v.trim().toLowerCase() === 'origin')) c.header('Vary', vary ? `${vary}, Origin` : 'Origin');
  } else {
    c.header('Cache-Control', 'private, no-store');
  }
});

app.use(
  '*',
  cors({
    origin: (origin, c) => (list('SITE_ORIGINS').includes(origin) || origin === new URL(c.req.url).origin ? origin : null),
    allowHeaders: ['Authorization', 'Content-Type', 'X-Sync-Token', 'Mcp-Session-Id', 'Mcp-Protocol-Version'],
    exposeHeaders: ['WWW-Authenticate', 'Mcp-Session-Id'],
    allowMethods: ['GET', 'POST', 'DELETE', 'OPTIONS'],
    maxAge: 86400,
  }),
);

app.onError((err, c) => {
  if (err instanceof HTTPException) return c.json({ error: err.message }, err.status);
  console.error(err);
  return c.json({ error: 'Internal server error' }, 500);
});

const fail = (status: 400 | 401 | 403 | 404 | 409 | 422 | 429, message: string): never => {
  throw new HTTPException(status, { message });
};

async function requireUser(c: Context): Promise<User> {
  const u = await currentUser(c);
  if (!u) fail(401, 'Sign in with GitHub to continue');
  return u!;
}

async function gameBySlug(slug: string): Promise<Game> {
  const [g] = await db()<Game[]>`
    select id, slug, title, repo, format, format_map, source_lang, languages, rules, rich_text, description, links, cover_url, encodings, source_encoding from games where slug = ${slug}`;
  if (!g) fail(404, 'Game not found');
  return g!;
}

async function stringWithGame(id: number) {
  const [row] = await db()<(Game & { string_id: number; key: string; source: string; source_hash: string; file: string })[]>`
    select s.id as string_id, s.key, s.source, s.source_hash, s.file,
           g.id, g.slug, g.title, g.repo, g.format, g.format_map, g.source_lang, g.languages, g.rules, g.encodings, g.rich_text
    from strings s join games g on g.id = s.game_id
    where s.id = ${id} and not s.removed`;
  if (!row) fail(404, 'String not found');
  return row!;
}

function checkLang(game: Game, lang: unknown): string {
  if (typeof lang !== 'string' || !game.languages.includes(lang)) fail(400, 'This game does not support that language');
  return lang as string;
}

async function body<T>(c: Context): Promise<T> {
  try {
    return (await c.req.json()) as T;
  } catch {
    return fail(400, 'Expected JSON');
  }
}

/** Validate placeholders, language rules and format-specific constraints. */
type SourceInfo = { encoding: string; format: string | null };

async function checkText(g: Game & { source: string; key: string; file?: string }, lang: string, text: string, info?: SourceInfo, existing = false) {
  // Prefer the format used during import, then fall back to the extension map.
  let src = info;
  if (!src && g.file) [src] = await db()<SourceInfo[]>`select encoding, format from source_files where game_id = ${g.id} and path = ${g.file}`;
  const slug = src?.format ?? (g.file ? fileFormat(g, g.file) : g.format);
  if (existing && slug !== 'zanzarah') return [];
  const issues = validateVariant(g.source, text, g.rules[lang] as Rule[], slug, g.rich_text?.rules, g.key);
  const format = slug && slug !== PASSTHROUGH ? await resolveFormat(slug) : null;
  for (const m of format?.validate?.(text) ?? []) issues.unshift({ level: 'error', message: m });
  // Check characters against the target encoding for this language and file.
  const enc = targetEncoding(g, lang, src?.encoding);
  const bad = unrepresentable(text, enc);
  if (bad.length)
    issues.unshift({
      level: 'error',
      message: `${enc} cannot encode ${bad.slice(0, 5).map((c) => `“${c}”`).join(', ')}. Choose another encoding in game settings.`,
    });
  return issues;
}

// Translation stages

export const STATUSES = ['open', 'review', 'done'] as const;
type Status = (typeof STATUSES)[number];
const STATUS_TITLE: Record<Status, string> = { open: 'Open', review: 'Review', done: 'Done' };

async function langRevision(gameId: number, lang: string): Promise<number> {
  const [r] = await db()<{ revision: number }[]>`select revision from language_status where game_id = ${gameId} and lang = ${lang}`;
  return r?.revision ?? 1;
}

async function langStatus(gameId: number, lang: string): Promise<Status> {
  const [r] = await db()<{ status: Status }[]>`select status from language_status where game_id = ${gameId} and lang = ${lang}`;
  return r?.status ?? 'open';
}

/**
 * Check whether the current stage allows submissions, votes or approvals.
 * Open allows contributions. Review restricts changes to moderators. Done locks the translation.
 */
async function requireStage(user: User, gameId: number, lang: string, action: 'propose' | 'vote' | 'approve') {
  await requireNotBanned(user, gameId);
  const st = await langStatus(gameId, lang);
  if (st === 'done') fail(403, 'This translation is locked. A moderator must switch it to Review or Open before editing.');
  if (st === 'review' && action !== 'approve' && !(await isModerator(user, gameId, lang)))
    fail(403, 'This translation is under review. Only moderators can submit variants or vote.');
}

// Bans and contribution limits

export interface Ban {
  id: number;
  game: string | null;
  reason: string;
  until: Date | null;
}

/** Check for active global bans and, when gameId is set, game bans. Ignore expired bans. */
async function activeBan(userId: number, gameId: number | null): Promise<Ban | null> {
  const [b] = await db()<Ban[]>`
    select b.id, g.slug as game, b.reason, b.until from bans b left join games g on g.id = b.game_id
    where b.user_id = ${userId} and (b.game_id is null or b.game_id = ${gameId})
      and (b.until is null or b.until > now())
    order by b.game_id nulls first, b.until desc nulls first
    limit 1`;
  return b ?? null;
}

const fmtUntil = (d: Date | null) => (d ? `until ${new Date(d).toISOString().slice(0, 16).replace('T', ' ')} UTC` : 'permanently');

/** Banned users retain read access within the scope of the ban. */
async function requireNotBanned(user: User, gameId: number | null) {
  const b = await activeBan(user.id, gameId);
  if (b) fail(403, `You are banned ${b.game ? 'from this game' : 'from the forum'} (${fmtUntil(b.until)})${b.reason ? `. Reason: ${b.reason}` : ''}. You can still read translations.`);
}

// Utilities

app.get('/health', async (c) => {
  await db()`select 1`;
  return c.json({ ok: true });
});

// GitHub sign-in

app.get('/auth/login', async (c) => {
  const ret = c.req.query('return') ?? new URL(c.req.url).origin + '/';
  if (!allowedReturn(ret, c.req.url)) fail(400, 'Invalid return URL');
  const url = new URL('https://github.com/login/oauth/authorize');
  url.searchParams.set('client_id', env('GITHUB_CLIENT_ID'));
  url.searchParams.set('redirect_uri', new URL('/api/auth/callback', c.req.url).toString());
  url.searchParams.set('state', await signState(ret));
  url.searchParams.set('allow_signup', 'true');
  return c.redirect(url.toString());
});

app.get('/auth/callback', async (c) => {
  const code = c.req.query('code');
  const state = c.req.query('state');
  if (!code || !state) fail(400, 'Missing code or state');
  // Sign-in and publishing share a callback. The signed state identifies the flow.
  const pub = await readPublishState(state!);
  if (pub) return handlePublishCallback(c, pub);
  let ret: string;
  try {
    ret = await verifyState(state!);
  } catch {
    return fail(400, 'Your sign-in session expired. Try again.');
  }
  const tokenRes = await fetch('https://github.com/login/oauth/access_token', {
    method: 'POST',
    headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
    body: JSON.stringify({ client_id: env('GITHUB_CLIENT_ID'), client_secret: env('GITHUB_CLIENT_SECRET'), code }),
  });
  const token = (await tokenRes.json()) as { access_token?: string; error_description?: string };
  if (!token.access_token) fail(400, `GitHub: ${token.error_description ?? 'sign-in failed'}`);
  const ghRes = await fetch('https://api.github.com/user', {
    headers: { Authorization: `Bearer ${token.access_token}`, 'User-Agent': 'loc-forum', Accept: 'application/vnd.github+json' },
  });
  if (!ghRes.ok) fail(400, 'GitHub did not return a user profile');
  const gh = (await ghRes.json()) as { id: number; login: string; avatar_url?: string };
  const user = await upsertUser(gh);
  // Discard the GitHub token after identifying the user.
  const session = await signSession(user.id);
  return c.redirect(`${ret}#token=${encodeURIComponent(session)}`);
});

/** Local sign-in without GitHub requires DEV_AUTH=1 and is disabled on Vercel. */
app.get('/auth/dev', async (c) => {
  if (process.env.DEV_AUTH !== '1' || process.env.VERCEL) fail(404, 'Not found');
  const login = c.req.query('login') ?? 'dev';
  const id = 1_000_000_000 + [...login].reduce((h, ch) => (h * 31 + ch.charCodeAt(0)) % 1_000_000, 7);
  const user = await upsertUser({ id, login });
  const ret = c.req.query('return') ?? new URL(c.req.url).origin + '/';
  return c.redirect(`${ret}#token=${encodeURIComponent(await signSession(user.id))}`);
});

app.get('/me', async (c) => {
  const u = await currentUser(c);
  if (!u) return c.json({ user: null });
  const mods = await db()<{ slug: string; lang: string }[]>`
    select g.slug, m.lang from moderators m join games g on g.id = m.game_id where m.user_id = ${u.id}`;
  // Active bans with game = null apply site-wide.
  const bans = await db()<Ban[]>`
    select b.id, g.slug as game, b.reason, b.until from bans b left join games g on g.id = b.game_id
    where b.user_id = ${u.id} and (b.until is null or b.until > now()) order by b.created_at`;
  return c.json({ user: u, moderates: mods, bans });
});

// Read endpoints

app.get('/games', async (c) => {
  const rows = await db()`
    select g.slug, g.title, g.repo, g.format, g.format_map, g.source_lang, g.languages, g.cover_url, g.links,
      left(g.description, 300) as description,
      (select count(*)::int from strings s where s.game_id = g.id and not s.removed) as total,
      coalesce((select jsonb_object_agg(lang, n) from (
        select a.lang, count(*)::int as n from approved a join strings s on s.id = a.string_id
        where s.game_id = g.id and not s.removed and a.source_hash = s.source_hash group by a.lang) t), '{}') as approved,
      coalesce((select jsonb_object_agg(lang, counts) from (
        select v.lang, jsonb_build_object('voting', count(distinct s.id),
          'review', count(distinct s.id) filter (where a.source_hash = s.source_hash)) as counts
        from active_variants v join strings s on s.id = v.string_id
        left join approved a on a.string_id = s.id and a.lang = v.lang
        where s.game_id = g.id and not s.removed and v.text is distinct from a.text
        group by v.lang) t), '{}') as proposals,
      coalesce((select jsonb_object_agg(ls.lang, ls.status) from language_status ls where ls.game_id = g.id), '{}') as status
    from games g order by g.title`;
  return c.json({ games: rows });
});

/**
 * Count files and strings by extension. Compare the configured format
 * with the actual parser used during import to identify files that need reparsing.
 */
async function extensionStats(g: Game) {
  const rows = await db()<{ ext: string; files: number; strings: number; parsed: string[] }[]>`
    with f as (
      select path, format from source_files where game_id = ${g.id}
      union all
      select distinct s.file, null from strings s where s.game_id = ${g.id} and not s.removed
        and not exists (select 1 from source_files sf where sf.game_id = s.game_id and sf.path = s.file)
    )
    select coalesce(lower(substring(f.path from '[^/.][^/]*([.][^./]+)$')), '') as ext,
      count(*)::int as files,
      coalesce(sum((select count(*) from strings s where s.game_id = ${g.id} and s.file = f.path and not s.removed)), 0)::int as strings,
      coalesce(array_agg(distinct f.format) filter (where f.format is not null), '{}') as parsed
    from f group by 1 order by 1`;
  const map = g.format_map ?? {};
  return rows.map((r) => ({ ...r, format: (r.ext ? map[r.ext] : undefined) ?? map['*'] ?? (g.format || null) }));
}

// A string may be approved and still have other proposals. Count it once per filter.
function hasAlternative(lang?: string, communityOnly = false) {
  const sql = db();
  return sql`exists (select 1 from active_variants v
    where v.string_id = s.id and v.lang = ${lang ?? sql`l.lang`}
      and v.text is distinct from a.text
      ${communityOnly ? sql`and v.author_id is null and not v.ai` : sql``})`;
}

app.get('/games/:slug', async (c) => {
  const g = await gameBySlug(c.req.param('slug'));
  const sql = db();
  const stats = await sql`
    select l.lang,
      count(*) filter (where a.string_id is not null and a.source_hash = s.source_hash)::int as approved,
      count(*) filter (where a.string_id is not null and a.source_hash <> s.source_hash)::int as stale,
      count(*) filter (where ${hasAlternative()})::int as voting,
      count(*) filter (where a.source_hash = s.source_hash and ${hasAlternative()})::int as review,
      ${g.slug === 'rimworld' ? sql`count(*) filter (where ${hasAlternative(undefined, true)})::int as wip,` : sql``}
      count(*)::int as total
    from unnest(${g.languages}::text[]) as l(lang)
    cross join strings s
    left join approved a on a.string_id = s.id and a.lang = l.lang
    where s.game_id = ${g.id} and not s.removed
    group by l.lang`;
  const user = await currentUser(c);
  const st = await db()<{ lang: string; status: Status; revision: number; updated_at: string; by: string | null }[]>`
    select ls.lang, ls.status, ls.revision, ls.updated_at, u.login as by from language_status ls left join users u on u.id = ls.updated_by
    where ls.game_id = ${g.id}`;
  const status = Object.fromEntries(g.languages.map((l) => [l, st.find((x) => x.lang === l) ?? { lang: l, status: 'open', revision: 1 }]));
  const moderates = Object.fromEntries(await Promise.all(g.languages.map(async (l) => [l, await isModerator(user, g.id, l)])));
  const ban = user ? await activeBan(user.id, g.id) : null;
  const formats = await extensionStats(g);
  const references = await db()<{ lang: string; count: number }[]>`
    select r.lang, count(*) filter (where not s.removed and r.source_hash = s.source_hash)::int as count
    from string_sources r join strings s on s.id = r.string_id where s.game_id = ${g.id} group by r.lang order by r.lang`;
  return c.json({ game: { ...g, source_languages: [g.source_lang, ...references.map((r) => r.lang)] }, references, stats, formats, status, moderates, canManage: await isModerator(user, g.id, '*'), ban, limits: variantLimits() });
});

app.get('/games/:slug/files', async (c) => {
  const g = await gameBySlug(c.req.param('slug'));
  const lang = checkLang(g, c.req.query('lang'));
  const files = await db()`
    select s.file, count(*)::int as total, count(*) filter (where a.source_hash = s.source_hash)::int as approved,
      count(*) filter (where ${hasAlternative(lang)})::int as voting,
      count(*) filter (where a.source_hash = s.source_hash and ${hasAlternative(lang)})::int as review
    from strings s left join approved a on a.string_id = s.id and a.lang = ${lang}
    where s.game_id = ${g.id} and not s.removed
    group by s.file order by s.file`;
  return c.json({ files });
});

app.get('/share/:slug/:lang', async c => {
  const game = await gameBySlug(c.req.param('slug'));
  const lang = checkLang(game, c.req.param('lang'));
  const query = new URLSearchParams();
  for (const key of ['line', 'variant', 'approved', 'source', 'mode', 'span']) {
    const value = c.req.query(key);
    if (value) query.set(key, value);
  }
  const line = Number(query.get('line'));
  const variant = Number(query.get('variant'));
  if (!Number.isSafeInteger(line) || line < 1 || !Number.isSafeInteger(variant) || variant < 0) fail(400, 'Invalid link');
  const target = '/#/g/' + encodeURIComponent(game.slug) + '/' + encodeURIComponent(lang) + '?' + query;
  const [row] = await db()`
    select s.file, s.key, coalesce(nullif(r.text, ''), s.source) as source, a.text as approved, v.text as variant
    from strings s
    left join string_sources r on r.string_id = s.id and r.source_hash = s.source_hash and r.lang = ${query.get('source')}
    left join approved a on a.string_id = s.id and a.lang = ${lang}
    left join active_variants v on v.string_id = s.id and v.lang = ${lang} and v.id = ${variant}
    where s.id = ${line} and s.game_id = ${game.id} and not s.removed`;
  const value = query.get('approved') === '1' ? row?.approved : variant ? row?.variant : row?.source;
  if (value == null) return c.redirect(target);
  const text = previewText(game, row.key, value, query);
  const canonical = new URL(c.req.path, c.req.url);
  canonical.search = query.toString();
  return c.html(sharePage(game, row.file, text, target, canonical.href));
});

app.get('/games/:slug/strings', async (c) => {
  const g = await gameBySlug(c.req.param('slug'));
  const lang = checkLang(g, c.req.query('lang'));
  const file = c.req.query('file') || null;
  const filter = c.req.query('filter') ?? 'all';
  const q = (c.req.query('q') ?? '').trim();
  let page = Math.max(1, Number(c.req.query('page') ?? 1) || 1);
  const target = Number(c.req.query('line'));
  if (!file && !q && filter === 'all' && Number.isSafeInteger(target) && target > 0) {
    const [rank] = await db()<{ n: number }[]>`
      select count(*)::int as n from strings s join strings t on t.game_id = s.game_id
      where t.id = ${target} and t.game_id = ${g.id} and not t.removed and not s.removed
        and (s.file, s.position, s.id) < (t.file, t.position, t.id)`;
    page = Math.floor(rank.n / PAGE) + 1;
  }
  const sql = db();
  const user = await currentUser(c);

  const cond = {
    all: sql`true`,
    untranslated: sql`a.string_id is null`,
    wip: hasAlternative(lang, true),
    voting: hasAlternative(lang),
    approved: sql`a.string_id is not null and a.source_hash = s.source_hash`,
    stale: sql`a.string_id is not null and a.source_hash <> s.source_hash`,
  }[filter];
  if (!cond) fail(400, 'Unknown filter');
  const like = `%${q.replace(/[\\%_]/g, (m) => '\\' + m)}%`;

  const rows = await sql<{
    id: number; file: string; key: string; source: string; context: string | null; extra_sources: Record<string, string> | null;
    approved_text: string | null; approved_variant: number | null; stale: boolean | null; approved_by: string | null; total: number;
  }[]>`
    select s.id, s.file, s.key, s.source, s.context,
      (select jsonb_object_agg(r.lang, r.text) from string_sources r
       where r.string_id = s.id and r.source_hash = s.source_hash) as extra_sources,
      a.text as approved_text, a.variant_id as approved_variant,
      (a.source_hash <> s.source_hash) as stale, m.login as approved_by,
      count(*) over ()::int as total
    from strings s
    left join approved a on a.string_id = s.id and a.lang = ${lang}
    left join users m on m.id = a.moderator_id
    where s.game_id = ${g.id} and not s.removed
      and (${file}::text is null or s.file = ${file})
      and ${cond!}
      and (${q} = '' or s.key ilike ${like} or s.source ilike ${like} or a.text ilike ${like}
        or exists (select from string_sources r where r.string_id = s.id and r.source_hash = s.source_hash and r.text ilike ${like}))
    order by s.file, s.position, s.id
    limit ${PAGE} offset ${(page - 1) * PAGE}`;

  type Variant = { id: number; string_id: number; text: string; author: string | null; votes: number; mine: boolean; ai: boolean; created_at: string };
  const ids = rows.map((r) => r.id);
  const variants: Variant[] = ids.length
    ? await sql<Variant[]>`
        select v.id, v.string_id, v.text, u.login as author, v.created_at, v.ai,
          (select count(*)::int from votes x where x.variant_id = v.id) as votes,
          exists (select 1 from votes x where x.variant_id = v.id and x.user_id = ${user?.id ?? 0}) as mine,
          (select max(h.revision) from approved_history h where h.string_id = v.string_id and h.lang = v.lang and h.text = v.text) as was_approved_rev
        from active_variants v left join users u on u.id = v.author_id
        where v.string_id = any(${ids}) and v.lang = ${lang}
        order by v.created_at, v.id`
    : [];

  const glossary = await glossaryRows(g.id);
  const byString = new Map<number, Variant[]>();
  for (const v of variants) {
    if (!byString.has(v.string_id)) byString.set(v.string_id, []);
    byString.get(v.string_id)!.push(v);
  }

  return c.json({
    page,
    pageSize: PAGE,
    total: rows[0]?.total ?? 0,
    canModerate: await isModerator(user, g.id, lang),
    status: await langStatus(g.id, lang),
    revision: await langRevision(g.id, lang),
    limits: variantLimits(),
    strings: rows.map(({ total: _t, extra_sources, ...r }) => ({
      ...r, sources: { [g.source_lang]: r.source, ...extra_sources },
      glossary: matchingTerms(glossary, r.source, lang, extra_sources ?? {}),
      variants: byString.get(r.id) ?? [],
    })),
  });
});

/** Export game files for the web client and the game repository workflow. */
app.get('/games/:slug/export', async (c) => {
  const g = await gameBySlug(c.req.param('slug'));
  const lang = checkLang(g, c.req.query('lang'));
  let paths: string[] | undefined;
  let next: number | null = null;
  if (c.req.query('cursor') !== undefined) {
    const cursor = Number(c.req.query('cursor'));
    if (!Number.isSafeInteger(cursor) || cursor < 0) fail(400, 'cursor');
    const sizes = await db()<{ path: string; size: number }[]>`
      select path, coalesce(octet_length(data), octet_length(content), 0) as size
      from source_files where game_id = ${g.id} order by path offset ${cursor}`;
    paths = [];
    let bytes = 0;
    for (const row of sizes) {
      if (paths.length && bytes + row.size > 1400000) { next = cursor + paths.length; break; }
      paths.push(row.path);
      bytes += row.size + row.path.length + 100;
    }
  }
  const ex = await exportLanguage(g, lang, paths ?? c.req.query('file'));
  // Use ?binary=1 for base64 bytes in the target encoding, including any BOM.
  if (c.req.query('binary') === '1')
    return c.json({ ...ex, ...(paths ? { next } : {}), format: g.format, format_map: g.format_map, lang, files: ex.files.map((f) => ({ path: f.path, encoding: f.encoding, data: Buffer.from(outBytes(f, encodeText)).toString('base64') })) });
  // Otherwise return text, with binary assets in the base64 data field.
  return c.json({
    format: g.format, format_map: g.format_map, lang, ...ex,
    files: ex.files.map((f) => (f.data ? { path: f.path, content: '', encoding: f.encoding, data: Buffer.from(f.data).toString('base64') } : f)),
  });
});

/** Credit authors of approved variants. */
app.get('/games/:slug/credits', async (c) => {
  const g = await gameBySlug(c.req.param('slug'));
  const lang = checkLang(g, c.req.query('lang'));
  const translators = await db()`
    select u.login, count(*)::int as strings
    from approved a join variants v on v.id = a.variant_id join users u on u.id = v.author_id
    join strings s on s.id = a.string_id
    where s.game_id = ${g.id} and a.lang = ${lang} and not s.removed
    group by u.login order by strings desc, u.login`;
  const moderators = await db()`
    select distinct u.login from moderators m join users u on u.id = m.user_id
    where m.game_id = ${g.id} and (m.lang = ${lang} or m.lang = '*') order by u.login`;
  return c.json({ translators, moderators });
});

// Submissions and votes

// Filter before applying proposal quotas so a full file only spends quota on changes.
async function cleanBaseline(gameId: number, lang: string, ids: number[]) {
  const rows = await db()<{ string_id: number; text: string }[]>`
    select a.string_id, a.text from language_status ls
    join clean_revisions cr on cr.game_id = ls.game_id and cr.lang = ls.lang and cr.revision = ls.revision - 1
    join strings s on s.game_id = ls.game_id
    join approved a on a.string_id = s.id and a.lang = ls.lang and a.source_hash = s.source_hash
    where ls.game_id = ${gameId} and ls.lang = ${lang} and s.id = any(${ids})`;
  return new Map(rows.map(r => [r.string_id, r.text]));
}

app.post('/strings/:id/variants', async (c) => {
  const user = await requireUser(c);
  const s = await stringWithGame(Number(c.req.param('id')));
  const { lang, text, check } = await body<{ lang: string; text: string; check?: boolean }>(c);
  checkLang(s, lang);
  const value = String(text ?? '').replace(/\r\n/g, '\n');
  const issues = await checkText(s, lang, value);
  if (check) return c.json({ issues }); // Validate without saving.
  await requireStage(user, s.id, lang, 'propose');
  if (issues.some((i) => i.level === 'error')) return c.json({ error: 'Variant failed validation', issues }, 422);
  if ((await cleanBaseline(s.id, lang, [s.string_id])).get(s.string_id) === value)
    fail(422, 'This text is already approved');
  // Serialize limit checks per user to avoid concurrent submissions exceeding the limit.
  const exempt = await isModerator(user, s.id, lang);
  const L = variantLimits();
  const v = await db().begin(async (sql) => {
    await sql`select pg_advisory_xact_lock(${user.id})`;
    if (!exempt) {
      const [n] = await sql<{ hour: number; mine: number; total: number }[]>`
        select
          (select count(*)::int from variants where author_id = ${user.id} and created_at > now() - interval '1 hour') as hour,
          (select count(*)::int from active_variants where string_id = ${s.string_id} and lang = ${lang} and author_id = ${user.id}) as mine,
          (select count(*)::int from active_variants where string_id = ${s.string_id} and lang = ${lang}) as total`;
      if (L.perHour && n.hour >= L.perHour) fail(429, `Hourly limit reached (${L.perHour} variants). Try again later.`);
      if (L.perUserString && n.mine >= L.perUserString)
        fail(422, `You have reached the limit of ${L.perUserString} variants for this string. Delete one of yours or vote for an existing variant.`);
      if (L.perString && n.total >= L.perString) fail(422, `This string already has ${L.perString} variants. Vote for an existing one.`);
    }
    const [row] = await sql<{ id: number }[]>`
      insert into variants (string_id, lang, text, author_id, ai)
      values (${s.string_id}, ${lang}, ${value}, ${user.id}, ${c.req.header('x-client') === 'mcp'})
      on conflict (string_id, lang, text) where archived_revision is null do nothing
      returning id`;
    return row;
  });
  if (!v) fail(422, 'This variant already exists');
  return c.json({ id: v!.id, issues }, 201);
});

app.delete('/variants/:id', async (c) => {
  const user = await requireUser(c);
  const [v] = await db()<{ id: number; author_id: number | null; game_id: number; lang: string }[]>`
    select v.id, v.author_id, s.game_id, v.lang from active_variants v join strings s on s.id = v.string_id where v.id = ${Number(c.req.param('id'))}`;
  if (!v) fail(404, 'Variant not found');
  if (v!.author_id !== user.id && !(await isModerator(user, v!.game_id, v!.lang))) fail(403, 'You can only delete your own variants');
  await requireStage(user, v!.game_id, v!.lang, 'propose');
  await db()`delete from active_variants where id = ${v!.id}`;
  return c.json({ ok: true });
});

async function variantScope(id: number) {
  const [v] = await db()<{ game_id: number; lang: string }[]>`
    select s.game_id, v.lang from active_variants v join strings s on s.id = v.string_id where v.id = ${id}`;
  if (!v) fail(404, 'Variant not found');
  return v!;
}

app.post('/variants/:id/vote', async (c) => {
  const user = await requireUser(c);
  const id = Number(c.req.param('id'));
  const vs = await variantScope(id);
  await requireStage(user, vs.game_id, vs.lang, 'vote');
  // One vote per string and language. Voting again toggles or moves the vote.
  // Use a transaction and a per-user advisory lock to prevent duplicate votes.
  const { cleared, inserted } = await db().begin(async (sql) => {
    await sql`select pg_advisory_xact_lock(${user.id})`;
    const gone = await sql<{ variant_id: number }[]>`
      delete from votes x using active_variants o, active_variants v
      where v.id = ${id} and o.string_id = v.string_id and o.lang = v.lang and o.id <> v.id
        and x.variant_id = o.id and x.user_id = ${user.id}
      returning x.variant_id`;
    const res = await sql`insert into votes (variant_id, user_id) select ${id}, ${user.id} where exists (select 1 from active_variants where id = ${id}) on conflict do nothing`;
    return { cleared: gone.map((r) => r.variant_id).sort((a, b) => a - b), inserted: res.count };
  });
  if (!inserted) {
    const [exists] = await db()`select 1 from active_variants where id = ${id}`;
    if (!exists) fail(404, 'Variant not found');
  }
  return c.json({ ...(await voteCount(id, user.id)), cleared });
});

app.delete('/variants/:id/vote', async (c) => {
  const user = await requireUser(c);
  const id = Number(c.req.param('id'));
  const vs = await variantScope(id);
  await requireStage(user, vs.game_id, vs.lang, 'vote');
  await db()`delete from votes where variant_id = ${id} and user_id = ${user.id} and exists (select 1 from active_variants where id = ${id})`;
  return c.json(await voteCount(id, user.id));
});

async function voteCount(variantId: number, userId: number) {
  const [r] = await db()<{ votes: number; mine: boolean }[]>`
    select count(*)::int as votes, bool_or(user_id = ${userId}) is true as mine from votes where variant_id = ${variantId}`;
  return r;
}

// Moderation

// Approve only unambiguous candidates and preserve existing approvals.
app.post('/games/:slug/approve-ai', async (c) => {
  const user = await requireUser(c);
  const game = await gameBySlug(c.req.param('slug')!);
  const b = await body<{ lang: string; file?: string; dryRun?: boolean }>(c);
  const lang = checkLang(game, b.lang);
  if (!(await isModerator(user, game.id, lang))) fail(403, 'Only moderators can approve translations');
  await requireStage(user, game.id, lang, 'approve');
  const sql = db();
  const candidates = await sql<(SourceInfo & {
    id: number; string_id: number; file: string; key: string; source: string; source_hash: string; text: string; choices: number;
  })[]>`
    select v.id, v.string_id, s.file, s.key, s.source, s.source_hash, v.text, f.format, f.encoding,
      count(*) over (partition by s.id) as choices
    from strings s join active_variants v on v.string_id = s.id and v.lang = ${lang}
    left join source_files f on f.game_id = s.game_id and f.path = s.file
    where s.game_id = ${game.id} and not s.removed and v.ai
      ${b.file == null ? sql`` : sql`and s.file = ${b.file}`}
      and not exists (select from approved a where a.string_id = s.id and a.lang = v.lang)`;
  const ids: number[] = [];
  const hashes: string[] = [];
  const conflicts = new Set<number>();
  const rejected = [];
  for (const r of candidates) {
    if (r.choices > 1) {
      conflicts.add(r.string_id);
      continue;
    }
    const issues = (await checkText({ ...game, key: r.key, file: r.file, source: r.source }, lang, r.text, r)).filter((i) => i.level === 'error');
    if (issues.length) rejected.push({ file: r.file, key: r.key, issues });
    else {
      ids.push(r.id);
      hashes.push(r.source_hash);
    }
  }
  let approved = 0;
  if (!b.dryRun && ids.length) {
    const res = await sql`insert into approved (string_id, lang, text, variant_id, source_hash, moderator_id)
      select s.id, v.lang, v.text, v.id, s.source_hash, ${user.id}
      from active_variants v join strings s on s.id = v.string_id
      join unnest(${ids}::bigint[], ${hashes}::text[]) checked(id, hash) on checked.id = v.id and checked.hash = s.source_hash
      where v.ai and v.lang = ${lang} and s.game_id = ${game.id} and not s.removed
      on conflict (string_id, lang) do nothing`;
    approved = res.count;
    if (approved) await notifyRepo(game);
  }
  return c.json({ approved, eligible: ids.length, ambiguous: conflicts.size, rejected: rejected.length, rejectedSample: rejected.slice(0, 20) });
});

app.post('/strings/:id/approve', async (c) => {
  const user = await requireUser(c);
  const s = await stringWithGame(Number(c.req.param('id')));
  const { lang, variantId, text } = await body<{ lang: string; variantId?: number; text?: string }>(c);
  checkLang(s, lang);
  if (!(await isModerator(user, s.id, lang))) fail(403, 'Only moderators can approve translations');
  await requireStage(user, s.id, lang, 'approve');

  let value: string;
  let vid: number | null = null;
  if (variantId) {
    const [v] = await db()<{ id: number; text: string }[]>`
      select id, text from active_variants where id = ${variantId} and string_id = ${s.string_id} and lang = ${lang}`;
    if (!v) fail(404, 'Variant not found');
    value = v!.text;
    vid = v!.id;
  } else {
    // Validate moderator edits just like new submissions.
    value = String(text ?? '').replace(/\r\n/g, '\n');
  }
  const issues = await checkText(s, lang, value, undefined, vid !== null);
  if (issues.some((i) => i.level === 'error')) return c.json({ error: 'Text failed validation', issues }, 422);
  await db()`
    insert into approved (string_id, lang, text, variant_id, source_hash, moderator_id)
    values (${s.string_id}, ${lang}, ${value!}, ${vid}, ${s.source_hash}, ${user.id})
    on conflict (string_id, lang) do update set
      text = excluded.text, variant_id = excluded.variant_id, source_hash = excluded.source_hash,
      moderator_id = excluded.moderator_id, approved_at = now()`;
  await notifyRepo(s);
  return c.json({ ok: true });
});

app.delete('/strings/:id/approve', async (c) => {
  const user = await requireUser(c);
  const s = await stringWithGame(Number(c.req.param('id')));
  const lang = checkLang(s, c.req.query('lang'));
  if (!(await isModerator(user, s.id, lang))) fail(403, 'Only moderators can revoke approval');
  await requireStage(user, s.id, lang, 'approve');
  await db()`delete from approved where string_id = ${s.string_id} and lang = ${lang}`;
  await notifyRepo(s);
  return c.json({ ok: true });
});

/**
 * Notify the game workflow at most once every ten minutes per game.
 * The repository_dispatch workflow waits ten minutes before exporting.
 * That delay includes approvals made while dispatch was throttled.
 */
export const DISPATCH_INTERVAL_MIN = 10;
async function notifyRepo(g: Game) {
  const token = process.env.GITHUB_DISPATCH_TOKEN;
  if (!token || !g.repo) return;
  const due = await db()`
    update games set dispatched_at = now()
    where id = ${g.id} and (dispatched_at is null or dispatched_at < now() - ${DISPATCH_INTERVAL_MIN} * interval '1 minute') returning id`;
  if (!due.length) return;
  try {
    await fetch(`https://api.github.com/repos/${g.repo}/dispatches`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json', 'User-Agent': 'loc-forum' },
      body: JSON.stringify({ event_type: 'translations-updated' }),
      signal: AbortSignal.timeout(3000),
    });
  } catch (e) {
    console.warn('dispatch failed', e);
  }
}

// Administration

app.post('/admin/moderators', async (c) => {
  const user = await requireUser(c);
  if (!user.is_admin) fail(403, 'Administrator access required');
  const { game, lang, login, remove } = await body<{ game: string; lang: string; login: string; remove?: boolean }>(c);
  const g = await gameBySlug(game);
  if (lang !== '*') checkLang(g, lang);
  const [u] = await db()<{ id: number }[]>`select id from users where lower(login) = lower(${login})`;
  if (!u) fail(404, 'This user has never signed in');
  if (remove) await db()`delete from moderators where game_id = ${g.id} and lang = ${lang} and user_id = ${u!.id}`;
  else await db()`insert into moderators (game_id, lang, user_id) values (${g.id}, ${lang}, ${u!.id}) on conflict do nothing`;
  return c.json({ ok: true });
});

// Game repository sync via GitHub Actions and X-Sync-Token

function requireSync(c: Context) {
  const t = c.req.header('x-sync-token');
  if (!t || t !== env('SYNC_TOKEN')) fail(401, 'Bad sync token');
}

interface GameMeta {
  slug: string;
  title: string;
  /** Legacy game.json fallback. Individual extensions use format_map. */
  format?: string;
  format_map?: Record<string, string>;
  sourceLang?: string;
  languages: string[];
  repo?: string;
}

/**
 * Validate the format map, e.g. {".xml": "rimworld", ".png": "-", "*": "plain-lines"}.
 * Normalize dotted extensions to lowercase. Allow * as a fallback and - for pass-through.
 */
async function cleanFormatMap(raw: unknown): Promise<Record<string, string>> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) fail(400, 'Expected a format_map object like { ".xml": "rimworld", ".png": "-" }');
  const out: Record<string, string> = {};
  const entries = Object.entries(raw as Record<string, unknown>);
  if (entries.length > 200) fail(400, 'Too many extensions in format_map');
  for (const [k0, v] of entries) {
    const k = String(k0).trim().toLowerCase();
    if (!isMapKey(k)) fail(400, `Invalid format_map key “${k0}”. Use an extension like ".xml" or "*".`);
    if (typeof v !== 'string' || (v !== PASSTHROUGH && !(await resolveFormat(v)))) fail(400, `Unknown format “${String(v)}” for ${k}`);
    out[k] = v as string;
  }
  return out;
}

async function upsertGame(meta: GameMeta, rules: Record<string, Rule[]> = {}): Promise<Game> {
  if (!/^[a-z0-9][a-z0-9-]{0,62}$/.test(meta.slug ?? '')) fail(400, 'Use lowercase Latin letters, digits and hyphens in the slug');
  if (meta.format && !(await resolveFormat(meta.format))) fail(400, `Unknown format ${meta.format}`);
  // Merge game.json overrides without dropping other extensions.
  const map = meta.format_map !== undefined ? await cleanFormatMap(meta.format_map) : {};
  if (!Array.isArray(meta.languages) || !meta.languages.length) fail(400, 'Provide a nonempty languages array');
  const [existing] = await db()`select g.source_lang from games g join strings s on s.game_id = g.id
    join string_sources r on r.string_id = s.id where g.slug = ${meta.slug}
    and (r.lang = any(${meta.languages}) or r.lang = ${meta.sourceLang ?? 'en'}) limit 1`;
  if (existing) fail(409, 'An additional source language cannot also be the primary source or a target language');
  const [g] = await db()<Game[]>`
    insert into games (slug, title, format, format_map, source_lang, languages, repo, rules)
    values (${meta.slug}, ${meta.title ?? meta.slug}, ${meta.format || ''}, ${db().json(map as never)}, ${meta.sourceLang ?? 'en'},
            ${meta.languages}, ${meta.repo ?? null}, ${db().json(rules as never)})
    on conflict (slug) do update set
      title = excluded.title, format = coalesce(${meta.format || null}, games.format), source_lang = excluded.source_lang,
      format_map = games.format_map || excluded.format_map,
      languages = excluded.languages, repo = coalesce(excluded.repo, games.repo), rules = excluded.rules,
      updated_at = now()
    returning id, slug, title, repo, format, format_map, source_lang, languages, rules, rich_text`;
  return g;
}

/**
 * Import a batch of sources or, when lang is present, translations.
 * Keep requests below about 4 MB. Finish a full import with /admin/import/finish.
 */
app.post('/admin/import', async (c) => {
  requireSync(c);
  const b = await body<{ game: GameMeta; rules?: Record<string, Rule[]>; files: InFile[]; lang?: string; overwrite?: boolean }>(c);
  if (!Array.isArray(b.files)) fail(400, 'Expected an array of {path, content} files');
  const g = await upsertGame(b.game, b.rules);
  if (b.lang) {
    checkLang(g, b.lang);
    return c.json(await importTranslation(g, b.lang, b.files, !!b.overwrite));
  }
  return c.json(await importSource(g, b.files));
});

app.post('/admin/import/finish', async (c) => {
  requireSync(c);
  const b = await body<{ slug: string; paths: string[] }>(c);
  const g = await gameBySlug(b.slug);
  if (!Array.isArray(b.paths) || !b.paths.length) fail(400, 'Provide the paths of all files under source/');
  return c.json(await finalizeSource(g, b.paths));
});

// Game management for signed-in users

const SLUG_RE = /^[a-z0-9][a-z0-9-]{0,62}$/;
const LANG_RE = /^[a-z]{2,3}(-[A-Za-z0-9]{2,8})?$/;

/** The owner, global game moderators (*) and administrators can manage a game. */
async function canManage(user: User | null, gameId: number) {
  return isModerator(user, gameId, '*');
}

async function requireManager(c: Context): Promise<{ user: User; game: Game }> {
  const user = await requireUser(c);
  const game = await gameBySlug(c.req.param('slug')!);
  if (!(await canManage(user, game.id))) fail(403, 'Only the owner, game-wide moderators and administrators can manage this game');
  if (c.req.method !== 'GET') await requireNotBanned(user, game.id); // Banned managers retain read access only.
  return { user, game };
}

function cleanLanguages(list: unknown, sourceLang: string): string[] {
  if (!Array.isArray(list)) fail(400, 'Specify at least one target language');
  const langs = [...new Set((list as unknown[]).map((l) => String(l).trim()).filter(Boolean))];
  const bad = langs.filter((l) => !LANG_RE.test(l));
  if (bad.length) fail(400, `Invalid language code ${bad.join(', ')}. Use a code like ru, uk or pt-BR.`);
  if (langs.includes(sourceLang)) fail(400, 'The source language cannot be a target language');
  if (!langs.length) fail(400, 'Specify at least one target language');
  return langs;
}



const LINK_KINDS = ['steam', 'site', 'gog', 'itch', 'other'] as const;

/** Allow HTTP(S) URLs without whitespace, up to max characters. */
function cleanUrl(v: unknown, what: string, max = 500): string {
  const s = String(v ?? '').trim();
  let u: URL | null = null;
  try {
    u = new URL(s);
  } catch {
    /* Handled below. */
  }
  if (!u || !['http:', 'https:'].includes(u.protocol) || s.length > max || /\s/.test(s)) fail(400, `${what} must be an HTTP(S) URL of up to ${max} characters`);
  return s;
}

/** Omitted description, links and cover fields stay unchanged. Use null or [] to clear them. */
function cleanInfo(b: { description?: unknown; links?: unknown; cover_url?: unknown }) {
  const out: { description?: string | null; links?: GameLink[]; cover_url?: string | null } = {};
  if (b.description !== undefined) {
    const d = String(b.description ?? '').replace(/\r\n/g, '\n').trim();
    if (d.length > 5000) fail(400, 'Game descriptions are limited to 5,000 characters');
    out.description = d || null;
  }
  if (b.cover_url !== undefined) out.cover_url = String(b.cover_url ?? '').trim() ? cleanUrl(b.cover_url, 'Cover') : null;
  if (b.links !== undefined) {
    if (!Array.isArray(b.links)) fail(400, 'Expected an array of {kind, url, title?} links');
    const list = b.links as { kind?: unknown; url?: unknown; title?: unknown }[];
    if (list.length > 10) fail(400, 'Provide up to 10 links');
    out.links = list.map((l) => {
      const kind = String(l?.kind ?? '') as GameLink['kind'];
      if (!LINK_KINDS.includes(kind)) fail(400, `Choose one of these link types: ${LINK_KINDS.join(', ')}`);
      const title = String(l?.title ?? '').trim();
      if (title.length > 100) fail(400, 'Link labels are limited to 100 characters');
      return { kind, url: cleanUrl(l?.url, 'Link'), ...(title ? { title } : {}) };
    });
  }
  return out;
}

/** Create a game and grant its creator ownership and moderation rights for all languages. */
app.post('/games', async (c) => {
  const user = await requireUser(c);
  await requireNotBanned(user, null);
  const b = await body<{ slug: string; title: string; format?: string; format_map?: Record<string, string>; sourceLang?: string; languages: string[]; repo?: string; description?: string; links?: unknown; cover_url?: string }>(c);
  const slug = String(b.slug ?? '').trim();
  const title = String(b.title ?? '').trim();
  const sourceLang = String(b.sourceLang ?? 'en').trim() || 'en';
  if (!SLUG_RE.test(slug)) fail(400, 'Use lowercase Latin letters, digits and hyphens in the slug');
  if (!title || title.length > 200) fail(400, 'Enter a game title');
  // Choose formats by extension during upload. The default format is optional.
  if (b.format && !(await resolveFormat(String(b.format)))) fail(400, 'Unknown file format');
  const formatMap = b.format_map !== undefined ? await cleanFormatMap(b.format_map) : {};
  if (!LANG_RE.test(sourceLang)) fail(400, 'Invalid source language code');
  const languages = cleanLanguages(b.languages, sourceLang);
  const repo = b.repo?.trim() || null;
  if (repo && !/^[\w.-]+\/[\w.-]+$/.test(repo)) fail(400, 'Use owner/name for the repository');
  const info = cleanInfo(b);
  const sql = db();
  const created = await sql.begin(async (tx) => {
    const [g] = await tx<{ id: number }[]>`
      insert into games (slug, title, format, format_map, source_lang, languages, repo, created_by, description, links, cover_url)
      values (${slug}, ${title}, ${b.format ? String(b.format) : ''}, ${sql.json(formatMap as never)}, ${sourceLang}, ${languages}, ${repo}, ${user.id},
              ${info.description ?? null}, ${sql.json((info.links ?? []) as never)}, ${info.cover_url ?? null})
      on conflict (slug) do nothing returning id`;
    if (!g) return null;
    await tx`insert into moderators (game_id, lang, user_id) values (${g.id}, '*', ${user.id})`;
    return g;
  });
  if (!created) fail(422, 'This game slug is already taken');
  return c.json({ slug }, 201);
});

/** Load game management settings. */
app.get('/games/:slug/manage', async (c) => {
  const { game } = await requireManager(c);
  const moderators = await db()`
    select u.login, u.avatar_url, m.lang from moderators m join users u on u.id = m.user_id
    where m.game_id = ${game.id} order by m.lang, u.login`;
  const [files] = await db()<{ files: number; strings: number }[]>`
    select count(distinct file)::int as files, count(*)::int as strings from strings where game_id = ${game.id} and not removed`;
  // Count original files by encoding and list available output encodings.
  const fileEncodings = await db()<{ encoding: string; files: number }[]>`
    select encoding, count(*)::int as files from source_files where game_id = ${game.id} and data is null group by encoding order by files desc, encoding`;
  return c.json({ game, moderators, ...files, fileEncodings, encodingSupport: encodingSupport(game.languages), encodingList: ENCODINGS });
});

/** Update the title, languages, repository and translation rules. */
app.post('/games/:slug/settings', async (c) => {
  const { game } = await requireManager(c);
  const b = await body<{
    title?: string; languages?: string[]; repo?: string | null; rules?: Record<string, Rule[]>; format?: string; format_map?: Record<string, string>;
    description?: string | null; links?: unknown; cover_url?: string | null; force?: boolean; encodings?: Record<string, string | null>;
  }>(c);
  // Update the default format and extension map. Existing files retain
  // their recorded source_files.format until reparsed.
  let format = game.format;
  if (b.format !== undefined && b.format !== game.format) {
    if (b.format && !(await resolveFormat(String(b.format)))) fail(400, 'Unknown format');
    format = String(b.format ?? '');
  }
  const formatMap = b.format_map !== undefined ? await cleanFormatMap(b.format_map) : game.format_map ?? {};
  const title = b.title !== undefined ? String(b.title).trim() : game.title;
  if (!title || title.length > 200) fail(400, 'Enter a game title');
  const languages = b.languages !== undefined ? cleanLanguages(b.languages, game.source_lang) : game.languages;
  if (b.languages !== undefined) {
    const [conflict] = await db()`select r.lang from string_sources r join strings s on s.id = r.string_id
      where s.game_id = ${game.id} and r.lang = any(${languages}) limit 1`;
    if (conflict) fail(409, `${conflict.lang} is already a source language`);
  }
  // Require confirmation before hiding a language with approved translations.
  const dropped = game.languages.filter((l) => !languages.includes(l));
  if (dropped.length && !b.force) {
    const busy = await db()<{ lang: string; n: number }[]>`
      select a.lang, count(*)::int as n from approved a join strings s on s.id = a.string_id
      where s.game_id = ${game.id} and a.lang = any(${dropped}) group by a.lang`;
    if (busy.length)
      fail(422, `Approved translations exist for ${busy.map((x) => `${x.lang} (${x.n})`).join(', ')}. Confirm with force to hide the language and keep its translations.`);
  }
  const info = cleanInfo(b);
  // Map target languages to output encodings. Omit a language to retain the source encoding.
  let encodings = game.encodings ?? {};
  if (b.encodings !== undefined) {
    if (!b.encodings || typeof b.encodings !== 'object' || Array.isArray(b.encodings)) fail(400, 'Expected an encodings object like { "ru": "windows-1251" }');
    encodings = {};
    for (const [l, e] of Object.entries(b.encodings)) {
      if (!e) continue;
      if (!languages.includes(l)) fail(400, `Cannot set encoding for unsupported language ${l}`);
      if (!isEncoding(e)) fail(400, `Unknown encoding ${e}. Available encodings: ${ENCODINGS.join(', ')}`);
      encodings[l] = e;
    }
  }
  const repo = b.repo === undefined ? game.repo : b.repo?.trim() || null;
  if (repo && !/^[\w.-]+\/[\w.-]+$/.test(repo)) fail(400, 'Use owner/name for the repository');
  let rules = game.rules;
  if (b.rules !== undefined) {
    if (typeof b.rules !== 'object' || Array.isArray(b.rules)) fail(400, 'Expected a rules object like { "ru": [ … ] }');
    for (const [lang, list] of Object.entries(b.rules)) {
      if (!Array.isArray(list)) fail(400, `rules.${lang} must be an array`);
      for (const r of list) {
        if (typeof r?.pattern !== 'string' || typeof r?.message !== 'string') fail(400, `Each rule in rules.${lang} needs a pattern and a message`);
        if (r.keyPattern !== undefined) {
          if (typeof r.keyPattern !== 'string') fail(400, 'keyPattern must be a string');
          try { new RegExp(r.keyPattern, 'u'); }
          catch { fail(400, `Invalid keyPattern in rules.${lang}: ${r.keyPattern}`); }
        }
        try {
          new RegExp(r.pattern, r.flags ?? 'u');
        } catch {
          fail(400, `Invalid regular expression in rules.${lang}: ${r.pattern}`);
        }
      }
    }
    rules = b.rules;
  }
  await db()`
    update games set title = ${title}, languages = ${languages}, repo = ${repo}, format = ${format},
      format_map = ${db().json(formatMap as never)},
      rules = ${db().json(rules as never)},
      description = ${info.description !== undefined ? info.description : game.description ?? null},
      links = ${db().json((info.links ?? game.links ?? []) as never)},
      cover_url = ${info.cover_url !== undefined ? info.cover_url : game.cover_url ?? null},
      encodings = ${db().json(encodings as never)},
      updated_at = now()
    where id = ${game.id}`;
  // Count files whose last parser differs from the current configuration.
  const parsed = await db()<{ path: string; format: string | null }[]>`select path, format from source_files where game_id = ${game.id}`;
  const reparse = parsed.filter((f) => (fileFormat({ format, format_map: formatMap }, f.path) ?? PASSTHROUGH) !== (f.format ?? format)).length;
  // Reparse stored originals affected by the new map.
  if (reparse && b.format_map !== undefined && (b as { reparse?: boolean }).reparse) {
    const reparsed = await reparseGame(await gameBySlug(game.slug));
    return c.json({ ok: true, format_map: formatMap, reparse: 0, reparsed });
  }
  return c.json({ ok: true, format_map: formatMap, reparse });
});

type Term = { term: string; lang: string; translation: string; description: string; source_description: string; note: string };

function readSprite(value: string | null | undefined) {
  if (value == null) return { sprite: null, sprite_id: null };
  if (typeof value !== 'string' || value.length > 350000) return fail(400, 'Upload a PNG sprite up to 256 KiB');
  const bytes = Buffer.from(value, 'base64');
  if (bytes.length < 33 || bytes.length > 262144 || bytes.readUInt32BE(16) > 512 || bytes.readUInt32BE(20) > 512)
    return fail(400, 'Use a PNG up to 512 × 512 pixels and 256 KiB');
  try {
    const png = PNG.sync.read(bytes);
    return { sprite: PNG.sync.write(png), sprite_id: randomUUID() };
  } catch {
    return fail(400, 'Could not read the PNG');
  }
}

app.get('/games/:slug/rich-text', async c => {
  const [game] = await db()`select rich_text from games where slug = ${c.req.param('slug')}`;
  if (!game) return fail(404, 'Game not found');
  c.header('Cache-Control', 'no-store');
  return c.json({ rich_text: game.rich_text });
});

app.get('/games/:slug/rich-text/:id', async c => {
  const id = c.req.param('id');
  if (!/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(id)) return fail(404, 'File not found');
  const [asset] = await db()`select a.mime, a.content from rich_assets a join games g on g.id = a.game_id
    where a.id = ${id} and g.slug = ${c.req.param('slug')}`;
  if (!asset) return fail(404, 'File not found');
  return new Response(new Uint8Array(asset.content), { headers: {
    'Content-Type': asset.mime, 'Cache-Control': 'public, max-age=86400, immutable', 'X-Content-Type-Options': 'nosniff',
  } });
});

app.post('/games/:slug/rich-text', async c => {
  const { game } = await requireManager(c);
  const input = await body<{ rules: unknown; files?: { name: string; base64: string }[] }>(c);
  const rich = prepareRich(input);
  if (c.req.query('preview') === '1') return c.json({ ok: true });
  return c.json(await db().begin(async sql => saveRich(sql, game.id, rich)));
});

function prepareRich(input: { rules: unknown; files?: { name: string; base64: string }[] }) {
  const parsed = richRules.safeParse(input.rules);
  if (!parsed.success) return fail(400, 'Rich text — ' + parsed.error.issues[0].path.join('.') + ' ' + parsed.error.issues[0].message);
  const rules = parsed.data;
  const names = new Set<string>();
  const samples = new Set<string>();
  for (const r of rules) {
    if ('sprite' in r) names.add(r.sprite);
    if ('styleName' in r && r.styleName) samples.add(r.styleName + '.sample.png');
    if ('font' in r && r.font?.includes('.')) names.add(r.font);
  }
  const files = input.files ?? [];
  if (!Array.isArray(files) || files.length > 512) return fail(400, 'Provide an array of up to 512 files');
  const uploads = new Map<string, { mime: string; content: Buffer }>();
  for (const f of files) {
    if (samples.has(f?.name) || (typeof f?.name === 'string' && /\.(woff2|ttf|otf)\.png$/.test(f.name) && names.has(f.name.slice(0, -4))))
      names.add(f.name);
    if (!names.has(f?.name) || uploads.has(f.name) || typeof f.base64 !== 'string' || f.base64.length > 2800000)
      return fail(400, 'File is missing from the rules, duplicated or larger than 2 MiB');
    if (f.name.endsWith('.png')) {
      uploads.set(f.name, { mime: 'image/png', content: readSprite(f.base64).sprite! });
    } else {
      const ext = f.name.split('.').pop()!;
      const content = Buffer.from(f.base64, 'base64');
      const signature = { woff2: 0x774f4632, otf: 0x4f54544f, ttf: 0x00010000 }[ext];
      if (content.length < 12 || content.length > 2097152 || content.readUInt32BE() !== signature)
        return fail(400, 'Check font ' + f.name);
      uploads.set(f.name, { mime: 'font/' + ext, content });
    }
  }
  return { rules, names, uploads, samples };
}

async function saveRich(sql: import('postgres').TransactionSql, gameId: number, { rules, names, uploads, samples }: ReturnType<typeof prepareRich>) {
  const assets: Record<string, string> = {};
  const [row] = await sql`select rich_text from games where id = ${gameId} for update`;
  // Keep the paired PNG across rule-only edits and uploads split across requests.
  for (const sample of samples) if (row.rich_text?.assets?.[sample]) names.add(sample);
  for (const font of [...names]) {
    if (/\.(woff2|ttf|otf)$/.test(font) && row.rich_text?.assets?.[font + '.png']) names.add(font + '.png');
  }
  const inserts = [];
  for (const name of names) {
    const upload = uploads.get(name);
    if (upload) {
      const id = randomUUID();
      inserts.push({ game_id: gameId, id, ...upload });
      assets[name] = id;
    } else if (row.rich_text?.assets?.[name]) {
      assets[name] = row.rich_text.assets[name];
    }
  }
  if (inserts.length) await sql`insert into rich_assets ${sql(inserts, 'game_id', 'id', 'mime', 'content')}`;
  await sql`update games set rich_text = ${sql.json({ rules, assets } as never)} where id = ${gameId}`;
  await sql`delete from rich_assets where game_id = ${gameId} and not (id = any(${sql.array(Object.values(assets))}::uuid[]))`;
  return { rules, assets, missing: [...names].filter(name => !assets[name]) };
}

app.get('/games/:slug/glossary/sprites/:id', async (c) => {
  const id = c.req.param('id');
  if (!/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(id)) return fail(404, 'Sprite not found');
  const [row] = await db()<{ sprite: Buffer }[]>`select t.sprite from glossary t join games g on g.id = t.game_id
    where t.sprite_id = ${id} and g.slug = ${c.req.param('slug')}`;
  if (!row) return fail(404, 'Sprite not found');
  return new Response(new Uint8Array(row.sprite), { headers: {
    'Content-Type': 'image/png', 'Cache-Control': 'public, max-age=86400, immutable', 'X-Content-Type-Options': 'nosniff',
  } });
});

function glossaryRows(gameId: number) {
  return db()<(Term & {sprite_id: string})[]>`select term, lang, translation, description, source_description, note, coalesce(sprite_id::text, '') as sprite_id from glossary where game_id = ${gameId} order by term, lang`;
}

function matchingTerms(entries: Term[], source: string, target: string, extra: Record<string, string>) {
  const primary = source.toLowerCase();
  const parallel = new Map(Object.entries(extra).map(([code, value]) => [code, value.toLowerCase()]));
  function contains(text: string, value: string) {
    const term = value.toLowerCase();
    if (!term) return false;
    for (let i = text.indexOf(term); i >= 0; i = text.indexOf(term, i + 1)) {
      if (!/[\p{L}\p{N}]/u.test(text[i - 1] ?? '') && !/[\p{L}\p{N}]/u.test(text[i + term.length] ?? '')) return true;
    }
    return false;
  }
  return entries.filter(entry => {
    const alt = parallel.get(entry.lang);
    return ((entry.lang === target || alt !== undefined) && contains(primary, entry.term))
      || (alt !== undefined && contains(alt, entry.translation));
  });
}

app.get('/games/:slug/glossary', async (c) => {
  const game = await gameBySlug(c.req.param('slug'));
  const lang = c.req.query('lang');
  const q = c.req.query('q')?.toLowerCase();
  const term = c.req.query('term');
  const entries = (await glossaryRows(game.id)).filter((r) => (!term || r.term === term) && (!lang || r.lang === lang)
    && (!q || [r.term, r.translation, r.description, r.source_description, r.note].some((v) => v.toLowerCase().includes(q))));
  const offset = Math.max(0, Number(c.req.query('offset')) || 0);
  const limit = Math.min(1000, Math.max(1, Number(c.req.query('limit')) || 1000));
  return c.json({ source_lang: game.source_lang, total: entries.length, entries: entries.slice(offset, offset + limit) });
});

// Accept a ZIP via MCP or batches unpacked by the browser.
app.post('/games/:slug/glossary/sprites', async (c) => {
  const { game } = await requireManager(c);
  type Item = { term: string; translation: string; sprite_id: string; sprite_base64: string };
  const b = await body<{ lang: string; archive_base64?: string; replace?: boolean; preview?: boolean; items?: Item[] }>(c);
  if (!b.lang || typeof b.lang !== 'string') return fail(400, 'Specify a glossary language');
  let items = b.items;
  let report;
  if (b.archive_base64 !== undefined) {
    if (typeof b.archive_base64 !== 'string' || b.archive_base64.length > 4000000) return fail(400, 'ZIP files must be at most 3 MB');
    const files = await spriteFiles(Buffer.from(b.archive_base64, 'base64'),
      async (bytes: Uint8Array, size: number) => inflateRawSync(bytes, { maxOutputLength: size }), 6000000)
      .catch(() => fail(400, 'Check the ZIP archive and PNG dimensions'));
    const matches = matchSprites(files, await glossaryRows(game.id), b.lang, b.replace === true);
    report = matches.map(({ file, entry, status }) => ({ path: file.path, term: entry?.term, status }));
    items = matches.filter(m => m.status === 'ready').map(({ file, entry }) => ({
      term: entry.term, translation: entry.translation, sprite_id: entry.sprite_id, sprite_base64: Buffer.from(file.data).toString('base64'),
    }));
    if (!items.length) return c.json({ saved: 0, report });
  }
  if (!Array.isArray(items) || !items.length || items.length > 1000) return fail(400, 'Provide between 1 and 1,000 sprites');
  const rows = items.map(r => {
    if (!r || typeof r.term !== 'string' || typeof r.translation !== 'string' || typeof r.sprite_id !== 'string' ||
      typeof r.sprite_base64 !== 'string') return fail(400, 'Invalid sprite mapping');
    const png = readSprite(r.sprite_base64);
    return { term: r.term, translation: r.translation, old: r.sprite_id, id: png.sprite_id!, data: png.sprite!.toString('base64') };
  });
  if (b.preview === true) return c.json({ saved: 0, report });
  await db().begin(async sql => {
    const changed = await sql`update glossary g set sprite_id = s.id, sprite = decode(s.data, 'base64')
      from jsonb_to_recordset(${sql.json(rows)}) as s(term text, translation text, old text, id uuid, data text)
      where g.game_id = ${game.id} and g.lang = ${b.lang} and g.term = s.term and g.translation = s.translation
      and coalesce(g.sprite_id::text, '') = s.old and (${b.replace === true} or g.sprite_id is null)`;
    if (changed.count !== rows.length) fail(409, 'The glossary changed. Refresh the page and check the matches.');
  });
  return c.json({ saved: rows.length, report });
});

app.post('/games/:slug/glossary', async (c) => {
  const { game } = await requireManager(c);
  const input = await body<{ entries: (Term & { sprite_base64?: string | null })[]; rich_rules?: unknown[]; archive_base64?: string; preview?: boolean }>(c);
  let entries = input.entries;
  let rich: ReturnType<typeof prepareRich> | undefined;
  if (input.rich_rules !== undefined) {
    if (input.archive_base64 !== undefined) fail(400, 'Provide either rich_rules or a ZIP archive');
    rich = prepareRich({ rules: input.rich_rules });
  }
  if (input.archive_base64 !== undefined) {
    if (typeof input.archive_base64 !== 'string' || input.archive_base64.length > 4000000) return fail(400, 'ZIP files must be at most 3 MB');
    const unpacked = await unpackGlossary(Buffer.from(input.archive_base64, 'base64'), game.source_lang,
      async (bytes: Uint8Array, size: number) => inflateRawSync(bytes, { maxOutputLength: size }), 6000000)
      .catch(() => fail(400, 'Check the language JSON files, sprites.json and PNG files in the archive'));
    if (unpacked.rich) rich = prepareRich({ rules: unpacked.rich.rules,
      files: unpacked.rich.files.map(f => ({ name: f.name, base64: Buffer.from(f.data).toString('base64') })) });
    entries = unpacked.entries.map(({ png, ...entry }) => png ? { ...entry, sprite_base64: Buffer.from(png).toString('base64') } : entry);
  }
  if (!Array.isArray(entries) || !entries.length || entries.length > 1000) fail(400, 'Provide between 1 and 1,000 terms');
  const seen = new Set<string>();
  // Older clients omit descriptions. Update only fields supplied by the caller.
  const optional = ['description', 'source_description', 'note'] as const;
  const groups = new Map<string, (Term & ReturnType<typeof readSprite>)[]>();
  for (const r of entries) {
    if (!r || typeof r.term !== 'string' || typeof r.translation !== 'string' || typeof r.lang !== 'string'
      || !LANG_RE.test(r.lang) || r.lang === game.source_lang || optional.some((k) => r[k] !== undefined && typeof r[k] !== 'string'))
      fail(400, 'Term, language and translation are required');
    const term = r.term.trim(), translation = r.translation.trim(), note = r.note?.trim() ?? '';
    if (!term || !translation || term.length > 250 || translation.length > 500 || note.length > 1000)
      fail(400, 'Check the term (1–250 characters), translation (1–500) and note (up to 1,000)');
    if (r.description?.length > 2000 || r.source_description?.length > 2000)
      fail(400, 'Descriptions are limited to 2,000 characters per language');
    const key = r.lang + '/' + term;
    if (seen.has(key)) fail(400, `Duplicate term ${key}`);
    seen.add(key);
    const mask = [...optional, 'sprite_base64' as const].filter((k) => r[k] !== undefined).join(',');
    if (!groups.has(mask)) groups.set(mask, []);
    groups.get(mask)!.push({ ...readSprite(r.sprite_base64), lang: r.lang, term, translation, note, description: r.description?.trim() ?? '', source_description: r.source_description?.trim() ?? '' });
  }
  if (input.preview === true) return c.json({ saved: 0, richRules: rich?.rules.length, pairs: entries.length, languages: [...new Set(entries.map(e => e.lang))], sprites: entries.filter(e => e.sprite_base64).length });
  await db().begin(async (sql) => {
    if (rich) await saveRich(sql, game.id, rich);
    for (const [mask, group] of groups) {
      const fields = mask.split(',');
      const rows = group.map((r) => ({ ...r, game_id: game.id }));
      await sql`insert into glossary ${sql(rows, 'game_id', 'term', 'lang', 'translation', 'note', 'description', 'source_description', 'sprite', 'sprite_id')}
        on conflict (game_id, lang, term) do update set translation = excluded.translation,
          sprite = ${fields.includes('sprite_base64') ? sql`excluded.sprite` : sql`glossary.sprite`},
          sprite_id = ${fields.includes('sprite_base64') ? sql`excluded.sprite_id` : sql`glossary.sprite_id`},
          note = ${fields.includes('note') ? sql`excluded.note` : sql`glossary.note`},
          description = ${fields.includes('description') ? sql`excluded.description` : sql`glossary.description`},
          source_description = ${fields.includes('source_description') ? sql`excluded.source_description` : sql`glossary.source_description`}`;
    }
  });
  return c.json({ saved: entries.length });
});

app.delete('/games/:slug/glossary', async (c) => {
  const { game } = await requireManager(c);
  const { term, lang } = await body<{ term: string; lang: string }>(c);
  if (typeof term !== 'string' || typeof lang !== 'string' || !term || !lang) fail(400, 'Term and language are required');
  const res = await db()`delete from glossary where game_id = ${game.id} and lang = ${lang} and term = ${term}`;
  return c.json({ deleted: res.count });
});

app.post('/games/:slug/source/language', async (c) => {
  const { game } = await requireManager(c);
  const { lang, files, preview } = await body<{ lang: string; files: InFile[]; preview?: boolean }>(c);
  if (typeof lang !== 'string' || !LANG_RE.test(lang) || lang === game.source_lang || game.languages.includes(lang))
    fail(400, 'Choose a separate source language that is not a target language');
  if (!Array.isArray(files) || !files.length || files.some((f) => !f || typeof f.path !== 'string' || !f.path))
    fail(400, 'Source files are required');
  const { rows, total, unknown, unknownSample, errors } = await matchTranslation(game, lang, files, { keepUnchanged: true, reference: true });
  if (errors.length) fail(422, errors.slice(0, 5).join('\n'));
  if (new Set(rows.map((r) => r.string_id)).size !== rows.length) fail(422, 'Duplicate keys in source files');
  if (!preview && !rows.length) fail(422, 'No matching strings. Check the file paths and keys.');
  if (!preview) await db().begin(async (tx) => {
    for (let i = 0; i < rows.length; i += 1000) {
      const batch = rows.slice(i, i + 1000).map(({ string_id, text, source_hash }) => ({ string_id, lang, text, source_hash }));
      await tx`insert into string_sources ${tx(batch, 'string_id', 'lang', 'text', 'source_hash')}
        on conflict (string_id, lang) do update set text = excluded.text, source_hash = excluded.source_hash`;
    }
  });
  return c.json({ lang, total, matched: rows.length, missing: total - rows.length, unknown, unknownSample, saved: preview ? 0 : rows.length });
});

app.delete('/games/:slug/source/language', async (c) => {
  const { game } = await requireManager(c);
  const { lang } = await body<{ lang: string }>(c);
  if (typeof lang !== 'string' || !lang || lang === game.source_lang) fail(400, 'Specify an additional language');
  const res = await db()`delete from string_sources r using strings s where s.id = r.string_id and s.game_id = ${game.id} and r.lang = ${lang}`;
  return c.json({ deleted: res.count });
});

/**
 * Upload source files in batches below about 4 MB.
 * Send replace=true with the full path list only on the final batch.
 */
app.post('/games/:slug/source', async (c) => {
  const { game } = await requireManager(c);
  const b = await body<{ files: InFile[]; paths?: string[] }>(c);
  if (!Array.isArray(b.files)) fail(400, 'Expected an array of {path, content} files');
  const res = await importSource(game, b.files);
  const removed = Array.isArray(b.paths) && b.paths.length ? (await finalizeSource(game, b.paths)).removed : 0;
  return c.json({ ...res, removed: res.removed + removed });
});

// Source file management

/** List paths, formats, encodings and sizes of stored originals. */
app.get('/games/:slug/source/files', async (c) => {
  const { game } = await requireManager(c);
  const files = await db()`
    select f.path, f.format, f.encoding, coalesce(octet_length(f.data), octet_length(f.content))::int as size,
      (select count(*) from strings s where s.game_id = f.game_id and s.file = f.path and not s.removed)::int as strings,
      f.updated_at
    from source_files f where f.game_id = ${game.id} order by f.path`;
  const trash = await db()`
    select t.path, t.format, coalesce(octet_length(t.data), octet_length(t.content))::int as size, t.deleted_at, u.login as deleted_by
    from source_files_trash t left join users u on u.id = t.deleted_by
    where t.game_id = ${game.id} and t.deleted_at > now() - make_interval(days => ${TRASH_DAYS}) order by t.deleted_at desc, t.path`;
  return c.json({ files, trash, trashDays: TRASH_DAYS });
});

/** Download the original bytes using the source encoding for text. */
/** Use ?file= for the path because Vercel reserves path. */
const fileParam = (c: Context): string => c.req.query('file') ?? (c.req.queries('path') ?? []).filter((p) => !p.startsWith('games/')).pop() ?? '';

app.get('/games/:slug/source/raw', async (c) => {
  const { game } = await requireManager(c);
  const path = fileParam(c);
  const [f] = await db()<{ content: string; encoding: string; data: Buffer | null }[]>`
    select content, encoding, data from source_files where game_id = ${game.id} and path = ${path}`;
  if (!f) fail(404, 'File not found');
  const bytes = f!.data ? new Uint8Array(f!.data) : encodeText(f!.content, f!.encoding);
  return attachment(path, bytes);
});

app.get('/games/:slug/export/raw', async (c) => {
  const game = await gameBySlug(c.req.param('slug'));
  const lang = checkLang(game, c.req.query('lang'));
  const path = fileParam(c);
  const ex = await exportLanguage(game, lang, path);
  const file = ex.files.find((f) => f.path === path);
  if (!file) return fail(404, 'File not found');
  return attachment(path, outBytes(file, encodeText));
});

function attachment(path: string, bytes: Uint8Array) {
  const name = path.split('/').pop() || 'file';
  return new Response(bytes as BodyInit, {
    headers: {
      'Content-Type': 'application/octet-stream',
      'Content-Disposition': `attachment; filename="${name.replace(/[^\w.-]/g, '_')}"; filename*=UTF-8''${encodeURIComponent(name)}`,
      'Cache-Control': 'private, no-store',
    },
  });
}

const MAX_PATHS = 5000;
const cleanPaths = (v: unknown): string[] => {
  if (!Array.isArray(v) || !v.length || v.some((p) => typeof p !== 'string' || !p.trim())) fail(400, 'Provide a nonempty array of file paths');
  if ((v as string[]).length > MAX_PATHS) fail(400, `Provide at most ${MAX_PATHS} paths per request`);
  return v as string[];
};

/** Delete one original by its file parameter. */
app.delete('/games/:slug/source', async (c) => {
  const { user, game } = await requireManager(c);
  const path = fileParam(c) || undefined;
  if (!path) fail(400, 'Specify a path');
  return c.json(await deleteSource(game, { paths: [path!] }, user.id));
});

/** Delete selected paths or a directory prefix. */
app.post('/games/:slug/source/delete', async (c) => {
  const { user, game } = await requireManager(c);
  const b = await body<{ paths?: string[]; prefix?: string }>(c);
  if (b.prefix !== undefined) {
    if (typeof b.prefix !== 'string' || !b.prefix.trim()) fail(400, 'Specify a path prefix such as "Scripts/"');
    return c.json(await deleteSource(game, { prefix: b.prefix }, user.id));
  }
  return c.json(await deleteSource(game, { paths: cleanPaths(b.paths) }, user.id));
});

/** Restore trashed originals and their associated strings. */
app.post('/games/:slug/source/restore', async (c) => {
  const { game } = await requireManager(c);
  const b = await body<{ paths?: string[] }>(c);
  return c.json(await restoreSource(game, cleanPaths(b.paths)));
});

/** Rebuild strings from stored files using the current format map. */
async function reparseGame(game: Game) {
  const rows = await db()<{ path: string; content: string; encoding: string; data: Buffer | null }[]>`
    select path, content, encoding, data from source_files where game_id = ${game.id}`;
  if (!rows.length) fail(422, 'No stored originals. Upload the source files again.');
  const files: InFile[] = rows.map((r) => ({ path: r.path, content: r.content, encoding: r.encoding, data: r.data ? new Uint8Array(r.data) : null }));
  const res = await importSource(game, files);
  const removed = (await finalizeSource(game, files.map((f) => f.path))).removed;
  return { ...res, removed: res.removed + removed };
}

/** Reparse saved originals without requiring a new upload. */
app.post('/games/:slug/reparse', async (c) => {
  const { game } = await requireManager(c);
  return c.json(await reparseGame(game));
});

/** Import an existing translation from the site. */
/**
 * Match translation files in the native game format.
 * The default approve mode requires a manager and writes approvals.
 * Propose mode applies normal contribution checks and limits.
 * Skip unchanged translations unless keepUnchanged is set.
 */
app.post('/games/:slug/translation', async (c) => {
  const b = await body<{ lang: string; files: InFile[]; overwrite?: boolean; mode?: 'approve' | 'propose' | 'baseline' | 'wip'; ai?: boolean; keepUnchanged?: boolean }>(c);
  if (!Array.isArray(b.files)) fail(400, 'Expected an array of {path, content} or {path, data (base64), encoding} files');
  if ((b.mode ?? 'approve') === 'approve' || b.mode === 'baseline') {
    const { game, user } = await requireManager(c);
    checkLang(game, b.lang);
    return c.json(await importTranslation(game, b.lang, b.files, !!b.overwrite, { keepUnchanged: !!b.keepUnchanged, aiAuthor: b.mode !== 'baseline' && (b.ai === true || c.req.header('x-client') === 'mcp') ? user.id : undefined }));
  }
  if (b.mode !== 'propose' && b.mode !== 'wip') fail(400, 'Use approve, propose, baseline or wip for mode');
  const community = b.mode === 'wip';
  const { user, game } = community ? await requireManager(c) :
    { user: await requireUser(c), game: await gameBySlug(c.req.param('slug')!) };
  const lang = checkLang(game, b.lang);
  await requireNotBanned(user, game.id);
  await requireStage(user, game.id, lang, 'propose');
  const { rows, unknown, unchanged, errors } = await matchTranslation(game, lang, b.files, { keepUnchanged: !!b.keepUnchanged });
  // Report rejected rows individually so the rest of the batch can proceed.
  const rejected: { file: string; key: string; issues: string[] }[] = [];
  const sources = await db()<(SourceInfo & { path: string })[]>`select path, encoding, format from source_files where game_id = ${game.id}`;
  const byPath = new Map(sources.map((f) => [f.path, f]));
  const warnings: typeof rejected = [];
  const ok: typeof rows = [];
  const baseline = await cleanBaseline(game.id, lang, rows.map(r => r.string_id));
  let matching = 0;
  for (const r of rows) {
    if (baseline.get(r.string_id) === r.text) {
      matching++;
      continue;
    }
    const issues = (await checkText({ ...game, key: r.key, source: r.source, file: r.file }, lang, r.text, byPath.get(r.file))).filter((i) => i.level === 'error');
    if (community && byPath.get(r.file)?.format === 'rimworld' && r.text.length <= 10000) {
      // Upstream grammar rules and lookup expressions can differ from English.
      if (issues.length) warnings.push({ file: r.file, key: r.key, issues: issues.map(i => i.message) });
      ok.push(r);
    } else if (issues.length) rejected.push({ file: r.file, key: r.key, issues: issues.map((i) => i.message) });
    else ok.push(r);
  }
  const exempt = await isModerator(user, game.id, lang);
  const L = variantLimits();
  const ai = !community && c.req.header('x-client') === 'mcp';
  const res = await db().begin(async (sql) => {
    await sql`select pg_advisory_xact_lock(${user.id})`;
    let list = ok;
    let limited = 0;
    if (!exempt && list.length) {
      const ids = list.map((r) => r.string_id);
      const [h] = await sql<{ hour: number }[]>`select count(*)::int as hour from variants where author_id = ${user.id} and created_at > now() - interval '1 hour'`;
      const counts = await sql<{ string_id: number; mine: number; total: number }[]>`
        select string_id, count(*) filter (where author_id = ${user.id})::int as mine, count(*)::int as total
        from active_variants where lang = ${lang} and string_id = any(${ids}) group by string_id`;
      const byId = new Map(counts.map((r) => [r.string_id, r]));
      const allowed = list.filter((r) => {
        const n = byId.get(r.string_id);
        return !((L.perUserString && (n?.mine ?? 0) >= L.perUserString) || (L.perString && (n?.total ?? 0) >= L.perString));
      });
      const room = L.perHour ? Math.max(0, L.perHour - h.hour) : allowed.length;
      limited = list.length - Math.min(allowed.length, room);
      list = allowed.slice(0, room);
    }
    let proposed = 0;
    for (let i = 0; i < list.length; i += 1000) {
      const batch = list.slice(i, i + 1000).map((r) => ({ string_id: r.string_id, lang, text: r.text, author_id: community ? null : user.id, ai }));
      const ins = await sql`insert into variants ${sql(batch, 'string_id', 'lang', 'text', 'author_id', 'ai')} on conflict (string_id, lang, text) where archived_revision is null do nothing`;
      proposed += ins.count;
    }
    return { proposed, duplicates: matching + list.length - proposed, limited };
  });
  return c.json({ ...res, ...(warnings.length ? { warnings: warnings.length, warningSample: warnings.slice(0, 5) } : {}), rejected: rejected.length, rejectedSample: rejected.slice(0, 20), unknown, unchanged, errors });
});

/** Grant or revoke moderator rights. A wildcard covers every language. */
app.post('/games/:slug/moderators', async (c) => {
  const { user, game } = await requireManager(c);
  const { lang, login, remove } = await body<{ lang: string; login: string; remove?: boolean }>(c);
  if (lang !== '*') checkLang(game, lang);
  const [u] = await db()<{ id: number }[]>`select id from users where lower(login) = lower(${String(login ?? '').trim()})`;
  if (!u) fail(404, 'This user has never signed in');
  if (remove) {
    if (u!.id === user.id && lang === '*' && !user.is_admin) fail(422, 'You cannot revoke your own management rights');
    await db()`delete from moderators where game_id = ${game.id} and lang = ${lang} and user_id = ${u!.id}`;
  } else {
    await db()`insert into moderators (game_id, lang, user_id) values (${game.id}, ${lang}, ${u!.id}) on conflict do nothing`;
  }
  return c.json({ ok: true });
});

// Game and site bans

async function listBans(gameId: number | null) {
  const sql = db();
  return sql`
    select b.id, u.login, b.reason, b.until, b.created_at, c.login as by, g.slug as game
    from bans b join users u on u.id = b.user_id left join users c on c.id = b.created_by left join games g on g.id = b.game_id
    where ${gameId === null ? sql`b.game_id is null` : sql`b.game_id = ${gameId}`} and (b.until is null or b.until > now())
    order by b.created_at desc`;
}

/**
 * Omitting days creates a permanent ban. Purge removes unapproved contributions.
 * Keep approved translations and the variants they reference.
 */
async function createBan(by: User, gameId: number | null, b: { login?: string; reason?: string; days?: number | null; purge?: boolean }) {
  const sql = db();
  const [target] = await sql<{ id: number; login: string; is_admin: boolean }[]>`
    select id, login, is_admin from users where lower(login) = lower(${String(b.login ?? '').trim()})`;
  if (!target) fail(404, 'This user has never signed in');
  if (target!.id === by.id) fail(422, 'You cannot ban yourself');
  if (target!.is_admin && !by.is_admin) fail(403, 'Only an administrator can ban another administrator');
  const reason = String(b.reason ?? '').trim();
  if (!reason || reason.length > 500) fail(400, 'Enter a ban reason of up to 500 characters');
  let days: number | null = null;
  if (b.days !== undefined && b.days !== null) {
    days = Number(b.days);
    if (!Number.isFinite(days) || days <= 0 || days > 3650) fail(400, 'Set a duration of 1–3,650 days or omit it for a permanent ban');
  }
  return sql.begin(async (tx) => {
    const [ban] = await tx<{ id: number; until: Date | null }[]>`
      insert into bans (user_id, game_id, reason, until, created_by)
      values (${target!.id}, ${gameId}, ${reason}, ${days === null ? null : tx`now() + ${days}::float8 * interval '1 day'`}, ${by.id})
      returning id, until`;
    const purged = { variants: 0, votes: 0 };
    if (b.purge) {
      const scope = gameId === null ? tx`true` : tx`s.game_id = ${gameId}`;
      const votes = await tx`
        delete from votes x using active_variants v, strings s
        where x.variant_id = v.id and v.string_id = s.id and x.user_id = ${target!.id} and ${scope}`;
      const vars = await tx`
        delete from active_variants v using strings s
        where v.string_id = s.id and v.author_id = ${target!.id} and ${scope}
          and not exists (select 1 from approved a where a.variant_id = v.id)`;
      purged.votes = votes.count;
      purged.variants = vars.count;
    }
    return { ok: true, id: ban.id, login: target!.login, until: ban.until, purged };
  });
}

/** Lift a ban by ID or all bans for a login within the current scope. */
async function removeBan(gameId: number | null, c: Context) {
  const sql = db();
  const id = Number(c.req.query('id') || 0);
  const login = c.req.query('login');
  if (!id && !login) fail(400, 'Specify an ID or login');
  const scope = gameId === null ? sql`game_id is null` : sql`game_id = ${gameId}`;
  const res = id
    ? await sql`delete from bans where id = ${id} and ${scope}`
    : await sql`delete from bans where user_id in (select id from users where lower(login) = lower(${login!})) and ${scope}`;
  if (!res.count) fail(404, 'Ban not found');
  return { ok: true, removed: res.count };
}

app.get('/games/:slug/bans', async (c) => {
  const { game } = await requireManager(c);
  return c.json({ bans: await listBans(game.id) });
});
app.post('/games/:slug/bans', async (c) => {
  const { user, game } = await requireManager(c);
  return c.json(await createBan(user, game.id, await body(c)), 201);
});
app.delete('/games/:slug/bans', async (c) => {
  const { game } = await requireManager(c);
  return c.json(await removeBan(game.id, c));
});

async function requireAdmin(c: Context) {
  const user = await requireUser(c);
  if (!user.is_admin) fail(403, 'Administrator access required');
  return user;
}
app.get('/admin/bans', async (c) => {
  await requireAdmin(c);
  return c.json({ bans: await listBans(null) });
});
app.post('/admin/bans', async (c) => {
  const user = await requireAdmin(c);
  return c.json(await createBan(user, null, await body(c)), 201);
});
app.delete('/admin/bans', async (c) => {
  await requireAdmin(c);
  return c.json(await removeBan(null, c));
});

/** Only administrators may delete an entire game. */
app.delete('/games/:slug', async (c) => {
  const user = await requireUser(c);
  if (!user.is_admin) fail(403, 'Only an administrator can delete a game');
  const g = await gameBySlug(c.req.param('slug'));
  await db()`delete from games where id = ${g.id}`;
  return c.json({ ok: true });
});


// Configurable file formats

const FORMAT_SLUG_RE = /^[a-z0-9][a-z0-9-]{1,40}$/;

app.get('/formats', async (c) => c.json({ formats: await listFormats() }));

/** Preview parsed strings and check whether the sample round-trips. */
app.post('/formats/preview', async (c) => {
  await requireUser(c);
  const b = await body<{ config?: unknown; format?: string; path: string; content: string }>(c);
  let format;
  try {
    format = b.config !== undefined ? makeLinesFormat('preview', b.config) : await resolveFormat(String(b.format));
  } catch (e) {
    return fail(422, (e as Error).message);
  }
  if (!format) fail(404, 'Format not found');
  const path = String(b.path ?? 'file');
  const content = String(b.content ?? '');
  if (content.length > 2_000_000) fail(400, 'File too large to preview');
  const matches = format!.matches(path);
  let strings: { key: string; source: string; context?: string }[] = [];
  let roundTrip: boolean | null = null;
  try {
    strings = format!.parse(path, content);
    if (format!.skeleton) {
      roundTrip = format!.serialize(path, strings.map((s) => ({ key: s.key, source: s.source, text: s.source })), content) === content;
    }
  } catch (e) {
    return fail(422, `Could not parse file: ${(e as Error).message}`);
  }
  return c.json({ matches, count: strings.length, roundTrip, strings: strings.slice(0, 200) });
});

/** Create a custom line format. */
app.post('/formats', async (c) => {
  const user = await requireUser(c);
  await requireNotBanned(user, null);
  const b = await body<{ slug: string; title: string; config: unknown }>(c);
  const slug = String(b.slug ?? '').trim();
  const title = String(b.title ?? '').trim();
  if (!FORMAT_SLUG_RE.test(slug)) fail(400, 'Use 2–41 lowercase Latin letters, digits or hyphens for the format ID');
  if (isBuiltin(slug)) fail(422, 'A built-in format already uses this ID');
  if (!title || title.length > 120) fail(400, 'Enter a format name');
  let config;
  try {
    config = validateLinesConfig(b.config);
  } catch (e) {
    return fail(422, (e as Error).message);
  }
  const res = await db()`
    insert into custom_formats (slug, title, config, created_by) values (${slug}, ${title}, ${db().json(config as never)}, ${user.id})
    on conflict (slug) do nothing`;
  if (!res.count) fail(422, 'This format ID is taken');
  return c.json({ slug }, 201);
});

/** Authors may edit their own formats. Administrators may edit any format. */
app.post('/formats/:slug', async (c) => {
  const user = await requireUser(c);
  await requireNotBanned(user, null);
  const slug = c.req.param('slug');
  const [f] = await db()<{ created_by: number | null }[]>`select created_by from custom_formats where slug = ${slug}`;
  if (!f) fail(404, 'Format not found. To customize a built-in format or preset, create a copy.');
  if (f!.created_by !== user.id && !user.is_admin) fail(403, 'Only the format author or an administrator can edit this format');
  const b = await body<{ title?: string; config?: unknown }>(c);
  let config;
  try {
    config = b.config !== undefined ? validateLinesConfig(b.config) : undefined;
  } catch (e) {
    return fail(422, (e as Error).message);
  }
  await db()`
    update custom_formats set
      title = coalesce(${b.title?.trim() || null}, title),
      config = coalesce(${config ? db().json(config as never) : null}, config),
      updated_at = now()
    where slug = ${slug}`;
  const games = await db()<{ slug: string }[]>`
    select slug from games where format = ${slug} or exists (select 1 from jsonb_each_text(format_map) m where m.value = ${slug})`;
  return c.json({ ok: true, games: games.map((g) => g.slug) });
});


// Publish to GitHub

app.get('/games/:slug/pr-preview', async c => {
  const { game } = await requireManager(c);
  const { prPreview } = await import('./rimworld-pr.js');
  c.header('Cache-Control', 'no-store');
  return c.json(await prPreview(game));
});

const VERSION_RE = /^[0-9A-Za-z][0-9A-Za-z._-]{0,39}$/;
const jwtKey = () => new TextEncoder().encode(env('JWT_SECRET'));

/** Request temporary access to public repositories. Never store the GitHub token. */
app.post('/games/:slug/publish/start', async (c) => {
  const { user, game } = await requireManager(c);
  const b = await body<{ version?: string; return?: string; langs?: string[]; prDigest?: string; selected?: number[] }>(c);
  const version = String(b.version ?? '').trim();
  if (version && !VERSION_RE.test(version)) fail(400, 'Use Latin letters, digits, dots and hyphens for versions, e.g. 1.0 or 1.6.2');
  // Leave unselected language directories untouched.
  const langs = Array.isArray(b.langs) ? [...new Set(b.langs.map(String))] : [];
  if (!langs.length) fail(400, 'Choose at least one language to publish');
  const unknown = langs.filter((l) => !game.languages.includes(l));
  if (unknown.length) fail(400, `Unsupported languages for this game: ${unknown.join(', ')}`);
  const pr = b.prDigest;
  const selected = b.selected;
  if (pr && (!Array.isArray(selected) || !selected.length || selected.length > 30 ||
    new Set(selected).size !== selected.length || selected.some(i => !Number.isSafeInteger(i) || i < 0)))
    fail(400, 'Select 1–30 files');
  if (pr !== undefined && (game.slug !== 'rimworld' || typeof pr !== 'string' || !/^[a-f0-9]{64}$/.test(pr)
      || langs.length !== 1 || langs[0] !== 'ru')) fail(400, 'Check the PR preview');
  if (!pr && !game.repo) fail(400, 'Set the repository to owner/name and save the game settings first');
  const ret = b.return ?? '';
  if (!allowedReturn(ret, c.req.url)) fail(400, 'Invalid return URL');
  const state = await new SignJWT({ typ: 'publish', pr, selected: pr ? selected : undefined, gid: game.id, uid: user.id, ver: version, langs, ret })
    .setProtectedHeader({ alg: 'HS256' })
    .setExpirationTime('15m')
    .sign(jwtKey());
  const url = new URL('https://github.com/login/oauth/authorize');
  url.searchParams.set('client_id', env('GITHUB_CLIENT_ID'));
  url.searchParams.set('redirect_uri', new URL('/api/auth/callback', c.req.url).toString());
  url.searchParams.set('scope', 'public_repo');
  url.searchParams.set('state', state);
  return c.json({ url: url.toString() });
});

type PublishState = { pr?: string; selected?: number[]; gid: number; uid: number; ver: string; langs?: string[]; ret: string };

async function readPublishState(state: string): Promise<PublishState | null> {
  try {
    const { payload } = await jwtVerify(state, jwtKey());
    return payload.typ === 'publish' ? (payload as unknown as PublishState) : null;
  } catch {
    return null;
  }
}

/** Exchange the callback code, publish and return the result to the site. */
async function handlePublishCallback(c: Context, st: PublishState) {
  const [g] = await db()<Game[]>`select id, slug, title, repo, format, format_map, source_lang, languages, rules, encodings from games where id = ${st.gid}`;
  const back = (result: unknown) => c.redirect(`${st.ret}#/g/${encodeURIComponent(g?.slug ?? '')}/settings?pub=${encodeURIComponent(JSON.stringify(result))}`);
  if (!g) return back({ error: 'Game not found' });
  const [u] = await db()<User[]>`select id, login, avatar_url, is_admin from users where id = ${st.uid}`;
  if (!(await isModerator(u ?? null, g.id, '*'))) return back({ error: 'You cannot manage this game' });
  if (c.req.query('error')) return back({ error: 'GitHub access was not granted' });

  const tokenRes = await fetch('https://github.com/login/oauth/access_token', {
    method: 'POST',
    headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
    body: JSON.stringify({
      client_id: env('GITHUB_CLIENT_ID'),
      client_secret: env('GITHUB_CLIENT_SECRET'),
      code: c.req.query('code'),
      redirect_uri: new URL('/api/auth/callback', c.req.url).toString(),
    }),
  });
  const tok = (await tokenRes.json().catch(() => ({}))) as { access_token?: string; error_description?: string };
  if (!tok.access_token) return back({ error: `GitHub: ${tok.error_description ?? 'authorization failed'}` });
  try {
    if (st.pr) {
      const { prPreview, createDraft } = await import('./rimworld-pr.js');
      const preview = await prPreview(g);
      if (preview.digest !== st.pr) throw new Error('The translation changed. Preview the changes again.');
      return c.redirect(await createDraft(tok.access_token, u.login, preview.changes.filter((_, i) => st.selected?.includes(i))));
    }
    const site = new URL(st.ret);
    const { publishGame } = await import('./publish.js'); // Load ZIP and GitHub code only when publishing.
    const langs = (st.langs ?? g.languages).filter((l) => g.languages.includes(l));
    const result = await publishGame(g, tok.access_token, { version: st.ver || undefined, site: site.origin + site.pathname, langs });
    return back(result);
  } catch (e) {
    return back({ error: (e as Error).message });
  }
}


// Translation stage changes

/** Language moderators, managers and administrators can change the stage. */
app.post('/games/:slug/status', async (c) => {
  const user = await requireUser(c);
  const g = await gameBySlug(c.req.param('slug'));
  const { lang, status } = await body<{ lang: string; status: string }>(c);
  checkLang(g, lang);
  if (!STATUSES.includes(status as Status)) fail(400, 'Choose the open, review or done stage');
  if (!(await isModerator(user, g.id, lang))) fail(403, 'Only moderators of this language can change its stage');
  await requireNotBanned(user, g.id);
  await db()`
    insert into language_status (game_id, lang, status, updated_by) values (${g.id}, ${lang}, ${status}, ${user.id})
    on conflict (game_id, lang) do update set status = excluded.status, updated_by = excluded.updated_by, updated_at = now()`;
  return c.json({ ok: true, status, title: STATUS_TITLE[status as Status] });
});

// Translation revisions

/** Check moderation rights and bans before starting a revision. */
async function revisionScope(c: Context, undo = false) {
  const user = await requireUser(c);
  const g = await gameBySlug(c.req.param('slug')!);
  const b = await body<{ lang: string; stage?: string; clean?: boolean }>(c);
  const lang = checkLang(g, b.lang);
  if (!(await isModerator(user, g.id, lang))) fail(403, 'Only moderators of this language can start a revision');
  await requireNotBanned(user, g.id);
  // Start the revision in the open stage.
  if (b.stage != null && !(undo ? STATUSES : ['open', 'review']).includes(String(b.stage) as Status))
    fail(400, 'Choose open or review for the new revision');
  if (b.clean !== undefined && typeof b.clean !== 'boolean') fail(400, 'clean must be a boolean');
  return { user, g, lang, clean: b.clean === true, stage: (b.stage ?? null) as Status | null };
}

/**
 * Archive the current approvals in approved_history and preserve their texts
 * as variants, including direct moderator edits that had no variant.
 * Increment the revision number and apply the requested stage if supplied.
 */
app.post('/games/:slug/revision', async (c) => {
  const { user, g, lang, stage, clean } = await revisionScope(c);
  const current = await langStatus(g.id, lang);
  if (current === 'done' && !stage) fail(422, 'This translation is locked. Choose review or open for the new revision.');
  const result = await db().begin(async (tx) => {
    await tx`insert into language_status (game_id, lang, status, updated_by) values (${g.id}, ${lang}, ${current}, ${user.id}) on conflict do nothing`;
    const [ls] = await tx<{ revision: number; status: Status }[]>`
      select revision, status from language_status where game_id = ${g.id} and lang = ${lang} for update`;
    // Only the traditional mode promotes direct approvals to proposals.
    if (!clean) await tx`
      insert into variants (string_id, lang, text, author_id, ai)
      select a.string_id, a.lang, a.text, case when v.id is null then a.moderator_id else v.author_id end, coalesce(v.ai, false)
      from approved a join strings s on s.id = a.string_id
      left join variants v on v.id = a.variant_id
      where s.game_id = ${g.id} and a.lang = ${lang} and (a.variant_id is null or v.archived_revision is not null)
      on conflict (string_id, lang, text) where archived_revision is null do nothing`;
    const archived = await tx`
      insert into approved_history (game_id, lang, revision, string_id, text, variant_id, source_hash, moderator_id, approved_at)
      select ${g.id}, a.lang, ${ls.revision}, a.string_id, a.text,
        case when ${clean} then a.variant_id else coalesce(a.variant_id,
          (select v.id from active_variants v where v.string_id = a.string_id and v.lang = a.lang and v.text = a.text)) end,
        a.source_hash, a.moderator_id, a.approved_at
      from approved a join strings s on s.id = a.string_id
      where s.game_id = ${g.id} and a.lang = ${lang}`;
    let archivedVariants = 0;
    if (clean) {
      await tx`insert into clean_revisions (game_id, lang, revision) values (${g.id}, ${lang}, ${ls.revision})`;
      const moved = await tx`update variants v set archived_revision = ${ls.revision}
        from strings s where s.id = v.string_id and s.game_id = ${g.id}
          and v.lang = ${lang} and v.archived_revision is null`;
      archivedVariants = moved.count;
    } else await tx`delete from approved a using strings s where s.id = a.string_id and s.game_id = ${g.id} and a.lang = ${lang}`;
    const [next] = await tx<{ revision: number; status: Status }[]>`
      update language_status set revision = revision + 1, status = ${stage ?? ls.status}, updated_by = ${user.id}, updated_at = now()
      where game_id = ${g.id} and lang = ${lang} returning revision, status`;
    return { revision: next.revision, archived: archived.count, stage: next.status, previousStage: ls.status, ...(clean ? { clean, archivedVariants } : {}) };
  });
  return c.json(result);
});

/** Undo the new revision by restoring the previous approvals. */
app.post('/games/:slug/revision/undo', async (c) => {
  const { user, g, lang, stage } = await revisionScope(c, true);
  const result = await db().begin(async (tx) => {
    const [ls] = await tx<{ revision: number; status: Status }[]>`
      select revision, status from language_status where game_id = ${g.id} and lang = ${lang} for update`;
    if (!ls || ls.revision <= 1) fail(409, 'The first revision cannot be undone');
    const prev = ls.revision - 1;
    const clean = await tx`delete from clean_revisions where game_id = ${g.id} and lang = ${lang} and revision = ${prev} returning revision`;
    if (clean.length) {
      const changes = await tx`
        with baseline as (select string_id, text, variant_id, source_hash, moderator_id, approved_at
          from approved_history where game_id = ${g.id} and lang = ${lang} and revision = ${prev}),
        current_rows as (select a.* from approved a join strings s on s.id = a.string_id
          where s.game_id = ${g.id} and a.lang = ${lang})
        select 1 from baseline b full join current_rows a using (string_id)
        where (a.string_id,a.text,a.variant_id,a.source_hash,a.moderator_id,a.approved_at)
          is distinct from (b.string_id,b.text,b.variant_id,b.source_hash,b.moderator_id,b.approved_at)
        union all select 1 from active_variants v join strings s on s.id = v.string_id
          where s.game_id = ${g.id} and v.lang = ${lang} limit 1`;
      if (changes.length) fail(409, 'Cannot undo a clean revision after new contributions or approval changes');
      await tx`update variants v set archived_revision = null from strings s where s.id = v.string_id
        and s.game_id = ${g.id} and v.lang = ${lang} and v.archived_revision = ${prev}`;
    }
    const [{ n }] = await tx<{ n: number }[]>`
      select count(*)::int as n from approved a join strings s on s.id = a.string_id where s.game_id = ${g.id} and a.lang = ${lang}`;
    if (!clean.length && n) fail(409, `Revision ${ls.revision} has ${n} approved strings. Undo would discard them.`);
    const restored = await tx`
      insert into approved (string_id, lang, text, variant_id, source_hash, moderator_id, approved_at)
      select string_id, lang, text, variant_id, source_hash, moderator_id, coalesce(approved_at, now())
      from approved_history where game_id = ${g.id} and lang = ${lang} and revision = ${prev}
      on conflict (string_id, lang) do nothing`;
    await tx`delete from approved_history where game_id = ${g.id} and lang = ${lang} and revision = ${prev}`;
    const [next] = await tx<{ revision: number; status: Status }[]>`
      update language_status set revision = ${prev}, status = ${stage ?? ls.status}, updated_by = ${user.id}, updated_at = now()
      where game_id = ${g.id} and lang = ${lang} returning revision, status`;
    return { revision: next.revision, restored: clean.length ? n : restored.count, stage: next.status };
  });
  return c.json(result);
});
