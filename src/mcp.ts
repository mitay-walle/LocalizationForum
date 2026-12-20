// Stateless Streamable HTTP MCP endpoint at /api/mcp.
// Use the caller's REST permissions and validation rules.
// The MCP header marks regular proposals as AI-generated. Community imports have separate modes.
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js';
import type { Context, Hono } from 'hono';
import { z } from 'zod';
import { userByApiToken } from './auth.js';
import { origin } from './oauth.js';
import { variantLimits } from './limits.js';

const instructions = (L = variantLimits()) => `LocalizationForum is a collaborative game translation platform. Contributors suggest translations and vote. Moderators approve them.
Translation guidelines
- Preserve placeholders, markup and line breaks such as {0}, {PAWN_label}, %d, <color=…> and \\n.
- Check sources and glossary in find_strings. Use list_glossary for all terms.
- Read the context and neighboring approved translations to keep terminology consistent.
- Regular proposals use your account and carry an AI label. Moderators decide which translations to approve.
- Vote for a good existing variant instead of submitting a duplicate.
- In the open stage everyone can contribute. Only moderators can propose or vote during review. The done stage locks changes.
- Limits per string are ${L.perUserString} variants per contributor and ${L.perString} total. Each user may submit ${L.perHour} variants per hour. Zero means unlimited. Language moderators are exempt. Wait after HTTP 429. Banned users have read-only access.
Game management
- Any signed-in user can create a game and become its owner. Management requires ownership, game-wide moderation rights or administrator access.
- Map file extensions in format_map. Use - for pass-through. Call reparse_game after set_format_map unless reparse=true.
- Upload sources in batches of up to ${MCP_UPLOAD_MB} MB using content for text and base64 for binary data. Use restore_source_files within 30 days to recover files and translations.
- For upload_translation_files use propose for AI variants. Ask before approving directly. Managers can import accepted community translations as baseline and pending community contributions as wip. Identical source text is skipped by default.
- Remove files or languages only on explicit request.`;

type Call = (method: string, path: string, body?: unknown) => Promise<{ status: number; data: any }>;

/** Leave room for JSON overhead under the Vercel request limit. */
const MCP_UPLOAD_MB = 3;
const linkSchema = z.array(z.object({ kind: z.enum(['steam', 'site', 'gog', 'itch', 'other']), url: z.string().url(), title: z.string().optional() }));

const text = (data: unknown) => ({ content: [{ type: 'text' as const, text: typeof data === 'string' ? data : JSON.stringify(data, null, 1) }] });
const failText = (msg: string) => ({ ...text(msg), isError: true });

function buildServer(call: Call, login: string, base: string) {
  const server = new McpServer({ name: 'localization-forum', version: '1.6.0' }, { instructions: instructions() });
  const guard = async (method: string, path: string, body?: unknown) => {
    const r = await call(method, path, body);
    if (r.status >= 400) throw new Error(r.data?.error ? `${r.data.error}${r.data.issues ? ': ' + r.data.issues.map((i: any) => i.message).join('; ') : ''}` : `HTTP ${r.status}`);
    return r.data;
  };
  const tool = <S extends z.ZodRawShape>(name: string, title: string, description: string, shape: S, run: (a: z.objectOutputType<S, z.ZodTypeAny>) => Promise<unknown>, readOnly = false) =>
    server.registerTool(
      name,
      { title, description, inputSchema: shape, annotations: { readOnlyHint: readOnly, openWorldHint: false } },
      (async (args: any) => {
        try {
          return text(await run(args));
        } catch (e) {
          return failText((e as Error).message);
        }
      }) as any,
    );

  tool('whoami', 'Who am I', 'Return the signed-in user and their moderation assignments.', {}, async () => ({ login, ...(await guard('GET', '/api/me')) }), true);

  tool('list_games', 'List games', 'List game slugs, titles, formats, languages and translation progress.', {}, async () => (await guard('GET', '/api/games')).games, true);

  tool(
    'get_game',
    'Get game',
    'Read language settings and counts of approved, stale and pending translations.',
    { game: z.string().describe('Game slug') },
    async ({ game }) => guard('GET', `/api/games/${encodeURIComponent(game)}`),
    true,
  );

  tool(
    'find_strings',
    'Find strings',
    'Read sources, context, approvals and variants with IDs, text, votes, authors and AI flags. Pages contain 50 strings. Use untranslated for outstanding work or wip for imported suggestions.',
    {
      game: z.string().describe('Game slug'),
      lang: z.string().describe('Target language code, e.g. ru'),
      filter: z.enum(['all', 'untranslated', 'voting', 'approved', 'stale', 'wip']).default('untranslated'),
      query: z.string().optional().describe('Search keys, sources and translations'),
      file: z.string().optional().describe('Restrict results to this file'),
      page: z.number().int().min(1).default(1),
    },
    async ({ game, lang, filter, query, file, page }) => {
      const qs = new URLSearchParams({ lang, filter, page: String(page) });
      if (query) qs.set('q', query);
      if (file) qs.set('file', file);
      const d = await guard('GET', `/api/games/${encodeURIComponent(game)}/strings?${qs}`);
      return {
        page: d.page,
        pages: Math.ceil(d.total / d.pageSize),
        total: d.total,
        canModerate: d.canModerate,
        stage: d.status, // Open allows contributions, review restricts editing to moderators and done locks the language.
        revision: d.revision, // New revisions clear approvals but retain their texts as variants.
        strings: d.strings.map((s: any) => ({
          id: s.id,
          file: s.file,
          key: s.key,
          source: s.source,
          sources: s.sources,
          glossary: s.glossary?.length ? s.glossary : undefined,
          context: s.context ?? undefined,
          approved: s.approved_text ?? undefined,
          stale: s.stale || undefined,
          variants: s.variants.map((v: any) => ({ id: v.id, text: v.text, votes: v.votes, author: v.author, ai: v.ai || undefined, mine: v.mine || undefined, was_approved_in_revision: v.was_approved_rev ?? undefined })),
        })),
      };
    },
    true,
  );

  tool(
    'list_files',
    'List game files',
    'List game files and translation progress per file, including approved, stale and total counts.',
    { game: z.string(), lang: z.string() },
    async ({ game, lang }) => (await guard('GET', `/api/games/${encodeURIComponent(game)}/files?lang=${encodeURIComponent(lang)}`)).files,
    true,
  );

  tool(
    'check_translation',
    'Check translation',
    'Validate placeholders, markup, language rules and encoding without saving.',
    { string_id: z.number().int(), lang: z.string(), text: z.string() },
    async ({ string_id, lang, text: t }) => guard('POST', `/api/strings/${string_id}/variants`, { lang, text: t, check: true }),
    true,
  );

  tool(
    'propose_translations',
    'Propose translations',
    'Submit up to 50 AI variants. The forum validates each one and returns individual results.',
    {
      lang: z.string(),
      items: z
        .array(z.object({ string_id: z.number().int(), text: z.string().min(1) }))
        .min(1)
        .max(50),
    },
    async ({ lang, items }) => {
      const results = [];
      for (const it of items) {
        const r = await call('POST', `/api/strings/${it.string_id}/variants`, { lang, text: it.text });
        results.push(
          r.status < 300
            ? { string_id: it.string_id, ok: true, variant_id: r.data.id, warnings: r.data.issues?.map((i: any) => i.message) }
            : { string_id: it.string_id, ok: false, error: r.data?.error, issues: r.data?.issues?.map((i: any) => i.message) },
        );
      }
      return { proposed: results.filter((r) => r.ok).length, failed: results.filter((r) => !r.ok).length, results };
    },
  );

  tool(
    'vote',
    'Vote',
    'Set vote=true to vote or false to withdraw. A new vote replaces the previous vote for this string and language. The cleared field lists displaced votes.',
    { variant_id: z.number().int(), vote: z.boolean().default(true) },
    async ({ variant_id, vote }) => guard(vote ? 'POST' : 'DELETE', `/api/variants/${variant_id}/vote`),
  );

  tool(
    'approve_translation',
    'Approve translation',
    'Moderators can approve an existing variant_id or supply edited text for a string.',
    { string_id: z.number().int(), lang: z.string(), variant_id: z.number().int().optional(), text: z.string().optional() },
    async ({ string_id, lang, variant_id, text: t }) => {
      if (!variant_id && !t) throw new Error('Provide variant_id or text');
      return guard('POST', `/api/strings/${string_id}/approve`, { lang, variantId: variant_id, text: t });
    },
  );

  // Game management
  const g = (game: string) => `/api/games/${encodeURIComponent(game)}`;

  tool(
    'create_game',
    'Create game',
    'Create a game you own. Use lowercase Latin letters, digits and hyphens in the slug. Supply target language codes such as ru, uk or pt-BR, excluding the source language. Uploads infer file formats from extensions.',
    {
      slug: z.string().describe('Game slug, e.g. my-game'),
      title: z.string(),
      source_lang: z.string().default('en').describe('Source language'),
      languages: z.array(z.string()).min(1).describe('Target languages'),
      description: z.string().optional(),
      links: linkSchema.optional().describe('Links to Steam, the official site, GOG, itch.io or another site'),
      cover_url: z.string().optional().describe('HTTPS cover image URL'),
      repo: z.string().optional().describe('GitHub translation repository in owner/name form'),
    },
    async ({ slug, title, source_lang, languages, description, links, cover_url, repo }) =>
      guard('POST', '/api/games', { slug, title, sourceLang: source_lang, languages, description, links, cover_url, repo }),
  );

  tool(
    'update_game_info',
    'Update game',
    'Update only the supplied game details. Requires game management rights.',
    {
      game: z.string(),
      title: z.string().optional(),
      description: z.string().optional(),
      links: linkSchema.optional(),
      cover_url: z.string().optional(),
      repo: z.string().optional(),
      languages: z.array(z.string()).optional(),
      force: z.boolean().optional().describe('Confirm hiding languages that have approved translations'),
    },
    async ({ game, ...fields }) => {
      const body = Object.fromEntries(Object.entries(fields).filter(([, v]) => v !== undefined));
      if (!Object.keys(body).filter((k) => k !== 'force').length) throw new Error('Provide at least one field to update');
      await guard('POST', `${g(game)}/settings`, body);
      return (await guard('GET', g(game))).game;
    },
  );

  const setLanguages = async (game: string, change: (langs: string[]) => string[], force?: boolean) => {
    const cur: string[] = (await guard('GET', g(game))).game.languages;
    const languages = change(cur);
    await guard('POST', `${g(game)}/settings`, { languages, force: !!force });
    return { languages };
  };
  tool(
    'add_language',
    'Add language',
    'Add a target language by code, e.g. ru or pt-BR. Requires game management rights.',
    { game: z.string(), lang: z.string() },
    async ({ game, lang }) => setLanguages(game, (l) => (l.includes(lang) ? l : [...l, lang])),
  );
  tool(
    'remove_language',
    'Remove language',
    'Hide a target language without deleting its translations. Set force=true to confirm if approvals exist.',
    { game: z.string(), lang: z.string(), force: z.boolean().optional() },
    async ({ game, lang, force }) => setLanguages(game, (l) => l.filter((x) => x !== lang), force),
  );

  tool(
    'set_format_map',
    'Set file formats',
    'Supply the entire extension map, e.g. {".xml":"rimworld",".json":"json-nested",".gpc":"gunpoint",".png":"-"}. Use - for pass-through and * for other extensions. GET /api/formats lists available formats including zanzarah for flat JSON with game markup. Set reparse=true to apply immediately or run reparse_game later.',
    { game: z.string(), format_map: z.record(z.string()), reparse: z.boolean().default(false) },
    async ({ game, format_map, reparse }) => guard('POST', `${g(game)}/settings`, { format_map, reparse }),
  );

  tool(
    'reparse_game',
    'Reparse strings',
    'Reparse all stored originals using the current format map.',
    { game: z.string() },
    async ({ game }) => guard('POST', `${g(game)}/reparse`),
  );

  tool(
    'list_glossary', 'List glossary terms',
    'Find bilingual terms, descriptions, notes and sprite links. Optionally filter by language and query.',
    { game: z.string(), lang: z.string().optional(), query: z.string().optional(), limit: z.number().int().min(1).max(500).default(100), offset: z.number().int().nonnegative().default(0) },
    async ({ game, lang, query, limit, offset }) => {
      const qs = new URLSearchParams({ lang: lang ?? '', q: query ?? '', limit: String(limit), offset: String(offset) });
      const result = await guard('GET', `${g(game)}/glossary?${qs}`);
      for (const entry of result.entries) if (entry.sprite_id) entry.sprite_url = `${base}${g(game)}/glossary/sprites/${entry.sprite_id}`;
      return result;
    }, true,
  );

  tool(
    'upsert_glossary', 'Add or update glossary terms',
    'Managers can validate with preview=true. Provide term in the primary source language, lang and translation. Omit source_description, description and note to keep them or supply empty strings to clear them. Use sprite_base64 for a PNG up to 512 × 512 pixels and 256 KiB. Null removes the sprite. Optional rich_rules replaces all formatting rules.',
    { game: z.string(), preview: z.boolean().default(false), rich_rules: z.array(z.record(z.unknown())).optional(), entries: z.array(z.object({ term: z.string().min(1), lang: z.string(), translation: z.string().min(1), description: z.string().max(2000).optional(), source_description: z.string().max(2000).optional(), sprite_base64: z.string().nullable().optional(), note: z.string().optional() })).min(1).max(1000) },
    async ({ game, entries, preview, rich_rules }) => guard('POST', `${g(game)}/glossary`, { entries, preview, rich_rules }),
  );

  tool(
    'get_rich_text', 'Get rich text settings',
    'Read rules, sprite and font names and asset URLs before replacing the configuration.',
    { game: z.string() },
    async ({ game }) => {
      const path = `${g(game)}/rich-text`;
      const { rich_text } = await guard('GET', path);
      const assets = rich_text?.assets ?? {};
      return { rules: rich_text?.rules ?? [], assets,
        urls: Object.fromEntries(Object.entries(assets).map(([name, id]) => [name, `${base}${path}/${id}`])) };
    }, true,
  );

  tool(
    'get_glossary_entry', 'Get glossary entry',
    'Look up an exact source term. Return translations, descriptions, notes and sprite links for all languages or just lang.',
    { game: z.string(), term: z.string().trim().min(1), lang: z.string().optional() },
    async ({ game, term, lang }) => {
      const path = `${g(game)}/glossary`;
      const result = await guard('GET', path + '?' + new URLSearchParams({ term, lang: lang ?? '' }));
      for (const entry of result.entries) if (entry.sprite_id) entry.sprite_url = `${base}${path}/sprites/${entry.sprite_id}`;
      return result;
    }, true,
  );

  tool(
    'set_rich_text', 'Set rich text rules',
    'Replace all preview rules. Use {open,close,styleName?,font?,color?,size?,bold?,italic?}, {token,sprite} or {token,break:true}. An optional prefix restricts matching to keys starting with that prefix. Use styleName.sample.png for samples. Unreferenced PNG, WOFF2, TTF and OTF files are removed. Set preview=true to validate.',
    { game: z.string(), preview: z.boolean().default(false), rules: z.array(z.record(z.unknown())), files: z.array(z.object({ name: z.string(), base64: z.string() })).optional() },
    async ({ game, preview, ...input }) => guard('POST', `${g(game)}/rich-text${preview ? '?preview=1' : ''}`, input),
  );

  tool(
    'import_glossary_zip', 'Import glossary package',
    'Provide a base64 ZIP up to 3 MB, 6 MB unpacked and 1,000 pairs. Use a JSON file per language at the root with shared IDs mapped to {text,description,note}. Map IDs to sprites/*.png in sprites.json. Optional rich-text.json contains {rules} with assets in fonts/ and icons/. Set preview=false to save.',
    { game: z.string(), archive_base64: z.string().max(4000000), preview: z.boolean().default(true) },
    async ({ game, ...input }) => guard('POST', `${g(game)}/glossary`, input),
  );

  tool(
    'upload_glossary_sprites', 'Import glossary sprites',
    'Managers can match sprites from a base64 ZIP up to 3 MB. Preview matches before saving with preview=false. Set replace=true to overwrite existing images.',
    { game: z.string(), lang: z.string(), archive_base64: z.string().max(4000000), replace: z.boolean().default(false), preview: z.boolean().default(true) },
    async ({ game, ...input }) => guard('POST', `${g(game)}/glossary/sprites`, input),
  );

  tool(
    'delete_glossary_entry', 'Delete term translation',
    'Managers can delete a single term and language pair.',
    { game: z.string(), term: z.string().min(1), lang: z.string() },
    async ({ game, term, lang }) => guard('DELETE', `${g(game)}/glossary`, { term, lang }),
  );

  tool(
    'upload_source_language', 'Upload additional source language',
    'Managers can upload a language in batches of up to 3 MB. Match by path and key. A single file may use a different name. Only matching strings change. Set preview=true to check. Use upload_source_files for the primary language.',
    { game: z.string(), lang: z.string(), files: z.array(z.object({ path: z.string().min(1), content: z.string() })).min(1), preview: z.boolean().default(false) },
    async ({ game, lang, files, preview }) => {
      if (Buffer.byteLength(JSON.stringify(files)) > MCP_UPLOAD_MB * 1_000_000) throw new Error('Split files into batches of up to 3 MB');
      return guard('POST', `${g(game)}/source/language`, { lang, files, preview });
    },
  );

  tool(
    'remove_source_language', 'Remove additional source language',
    'Managers can remove all alternative sources for the specified language.',
    { game: z.string(), lang: z.string() },
    async ({ game, lang }) => guard('DELETE', `${g(game)}/source/language`, { lang }),
  );

  tool(
    'list_source_files',
    'List source files',
    'List original paths, parser formats, encodings and file sizes. The response includes the trash.',
    { game: z.string() },
    async ({ game }) => guard('GET', `${g(game)}/source/files`),
    true,
  );

  tool(
    'upload_source_files',
    'Upload source files',
    `Upload game-relative paths such as Scripts/Intro.gpc. Use content with optional encoding (default utf-8) for text and base64 for binary files. Limit each request to ${MCP_UPLOAD_MB} MB. Source changes mark existing translations stale. Only set replace=true if this request contains every source file. Missing files will move to the trash.`,
    {
      game: z.string(),
      files: z
        .array(z.object({ path: z.string().min(1), content: z.string().optional(), base64: z.string().optional(), encoding: z.string().optional() }))
        .min(1)
        .max(500),
      replace: z.boolean().default(false),
    },
    async ({ game, files, replace }) => {
      const size = files.reduce((n, f) => n + (f.base64?.length ?? Buffer.byteLength(f.content ?? '')) + f.path.length, 0);
      if (size > MCP_UPLOAD_MB * 1_000_000) throw new Error(`Batch size ${(size / 1e6).toFixed(1)} MB exceeds ${MCP_UPLOAD_MB} MB. Split the files across requests.`);
      const bad = files.find((f) => (f.content === undefined) === (f.base64 === undefined));
      if (bad) throw new Error(`${bad.path} requires either content or base64`);
      return guard('POST', `${g(game)}/source`, {
        files: files.map((f) => (f.base64 !== undefined ? { path: f.path, content: '', data: f.base64 } : { path: f.path, content: f.content, encoding: f.encoding })),
        paths: replace ? files.map((f) => f.path) : undefined,
      });
    },
  );

  tool(
    'upload_translation_files',
    'Upload translation files',
    `Supply native translation files matching original paths and keys. Use content for text or base64 with optional encoding for bytes. Set keep_unchanged=true to include text identical to the source. The default propose mode creates validated AI variants. Managers can approve AI translations with approve, import accepted community translations with baseline or submit pending community variants with wip. Community imports carry no AI label or importer attribution. Use overwrite=true to replace approvals. Limit each request to ${MCP_UPLOAD_MB} MB.`,
    {
      game: z.string(),
      lang: z.string().describe('Target language code, e.g. ru'),
      files: z
        .array(z.object({ path: z.string().min(1), content: z.string().optional(), base64: z.string().optional(), encoding: z.string().optional() }))
        .min(1)
        .max(500),
      mode: z.enum(['approve', 'propose', 'baseline', 'wip']).default('propose'),
      overwrite: z.boolean().default(false),
      keep_unchanged: z.boolean().default(false),
    },
    async ({ game, lang, files, mode, overwrite, keep_unchanged }) => {
      const size = files.reduce((n, f) => n + (f.base64?.length ?? Buffer.byteLength(f.content ?? '')) + f.path.length, 0);
      if (size > MCP_UPLOAD_MB * 1_000_000) throw new Error(`Batch size ${(size / 1e6).toFixed(1)} MB exceeds ${MCP_UPLOAD_MB} MB. Split the files across requests.`);
      const bad = files.find((f) => (f.content === undefined) === (f.base64 === undefined));
      if (bad) throw new Error(`${bad.path} requires either content or base64`);
      return guard('POST', `${g(game)}/translation`, {
        lang,
        mode,
        overwrite,
        keepUnchanged: keep_unchanged,
        files: files.map((f) => (f.base64 !== undefined ? { path: f.path, content: '', data: f.base64, encoding: f.encoding } : { path: f.path, content: f.content })),
      });
    },
  );

  tool(
    'delete_source_files',
    'Delete originals',
    'Move original files to the trash for 30 days using paths or a directory prefix. Preserve translations for restoration.',
    { game: z.string(), paths: z.array(z.string()).min(1).max(5000) },
    async ({ game, paths }) => guard('POST', `${g(game)}/source/delete`, { paths }),
  );

  tool(
    'restore_source_files',
    'Restore originals',
    'Reparse trashed files and restore translations for matching keys. Skip paths already uploaded again.',
    { game: z.string(), paths: z.array(z.string()).min(1).max(5000) },
    async ({ game, paths }) => guard('POST', `${g(game)}/source/restore`, { paths }),
  );

  tool(
    'approve_ai_variants',
    'Approve AI variants',
    'Language moderators can approve validated strings with a single AI variant. Skip existing approvals and ambiguous suggestions. Use dry_run=true to count only.',
    { game: z.string(), lang: z.string(), file: z.string().min(1).optional(), dry_run: z.boolean().default(false) },
    async ({ game, lang, file, dry_run }) => guard('POST', `${g(game)}/approve-ai`, { lang, file, dryRun: dry_run }),
  );

  tool(
    'download_approved_file',
    'Download translation file',
    'Read a current revision file in the game encoding. Unapproved strings retain the source. Download via download_url or concatenate base64 chunks using next_offset until null before decoding. Counts refer to this file.',
    { game: z.string(), lang: z.string(), path: z.string(), offset: z.number().int().nonnegative().default(0) },
    async ({ game, lang, path, offset }) => {
      const ex = await guard('GET', `${g(game)}/export?binary=1&lang=${encodeURIComponent(lang)}&file=${encodeURIComponent(path)}`);
      const file = ex.files.find((f: { path: string }) => f.path === path);
      if (!file || offset > file.data.length) throw new Error('File not found or invalid offset');
      const base64 = file.data.slice(offset, offset + 16000);
      const end = offset + base64.length;
      const download_url = `${base}${g(game)}/export/raw?${new URLSearchParams({ lang, file: path })}`;
      return { path, download_url, encoding: file.encoding, translated: ex.translated, total: ex.total, base64, next_offset: end < file.data.length ? end : null };
    },
    true,
  );

  tool(
    'get_revision_history',
    'Read archived approvals',
    'Read 50 archived approvals per page, including the previous text, author, votes and approval details.',
    { game: z.string(), lang: z.string(), revision: z.number().int().positive(), page: z.number().int().positive().default(1) },
    async ({ game, lang, revision, page }) => guard('GET', `${g(game)}/revisions/${revision}?lang=${encodeURIComponent(lang)}&page=${page}`),
    true,
  );

  tool(
    'start_revision',
    'Start revision',
    'Only on explicit request. By default reopen approvals for voting. With clean=true start at zero approvals and proposals. Archive approvals, variants, authors and votes. Export uses source text until new approvals.',
    { game: z.string(), lang: z.string(), stage: z.enum(['open', 'review']).default('open'), clean: z.boolean().default(false) },
    async ({ game, lang, stage, clean }) => guard('POST', `${g(game)}/revision`, { lang, stage, clean }),
  );

  tool(
    'set_stage',
    'Set translation stage',
    'Language moderators can set open for contributions, review for moderation or done to freeze changes.',
    { game: z.string(), lang: z.string(), stage: z.enum(['open', 'review', 'done']) },
    async ({ game, lang, stage }) => guard('POST', `/api/games/${encodeURIComponent(game)}/status`, { lang, status: stage }),
  );

  return server;
}

/**
 * Accept bearer tokens and a query parameter for clients without header support.
 * Load the SDK dynamically so ordinary API calls avoid its startup cost.
 */
export async function mcpHandler(c: Context, app: Hono) {
  const header = c.req.header('authorization');
  const token = header?.startsWith('Bearer ') ? header.slice(7) : c.req.query('token') ?? '';
  const user = token.startsWith('lf_') ? await userByApiToken(token) : null;
  if (!user) {
    return c.json(
      { jsonrpc: '2.0', error: { code: -32001, message: 'Connect via OAuth or use a personal access token from the Tokens page.' }, id: null },
      401,
      { 'WWW-Authenticate': `Bearer resource_metadata="${origin(c)}/.well-known/oauth-protected-resource"` },
    );
  }
  const call: Call = async (method, path, body) => {
    const res = await app.request(path, {
      method,
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', 'x-client': 'mcp' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const raw = await res.text();
    let data: any = null;
    try {
      data = raw ? JSON.parse(raw) : null;
    } catch {
      data = { error: raw.slice(0, 200) };
    }
    return { status: res.status, data };
  };
  const server = buildServer(call, user.login, origin(c));
  const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
  await server.connect(transport);
  return transport.handleRequest(c.req.raw);
}
