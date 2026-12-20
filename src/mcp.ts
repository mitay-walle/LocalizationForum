// MCP-сервер форума (Streamable HTTP, без сессий): /api/mcp
// Инструменты вызывают тот же REST API от имени пользователя, поэтому права и проверки — те же, что на сайте.
// Все варианты, предложенные через MCP, помечаются как ИИ (заголовок x-client: mcp).
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js';
import type { Context, Hono } from 'hono';
import { z } from 'zod';
import { userByApiToken } from './auth.js';
import { origin } from './oauth.js';
import { variantLimits } from './limits.js';

const instructions = (L = variantLimits()) => `LocalizationForum — коллективный перевод игр: участники предлагают варианты строк, голосуют, модераторы утверждают.
Правила для переводов:
- сохраняйте плейсхолдеры, теги и переводы строк из оригинала ({0}, {PAWN_label}, %d, <color=…>, \\n) — иначе вариант не примется;
- сверяйте sources (оригиналы на нескольких языках) и glossary в find_strings, полный глоссарий доступен через list_glossary;
- учитывайте context строки (кто говорит, где строка в игре) и уже утверждённые переводы соседних строк для единообразия терминов;
- ваши варианты публикуются от имени пользователя и помечаются на сайте значком «ИИ»; финальное решение принимают модераторы;
- не предлагайте вариант, если уже есть хороший — лучше проголосуйте за него;
- у каждого языка есть этап: «Групповой перевод» (open), «Апрув» (review — предлагать и голосовать могут только модераторы), «Готово» (done — изменения закрыты);
- лимиты против спама (модераторы языка не ограничены): не больше ${L.perUserString} своих вариантов на строку и ${L.perString} вариантов на строку всего, не больше ${L.perHour} вариантов в час; при ошибке 429 подождите, а не повторяйте сразу. Забаненный пользователь может только читать.
Управление играми (create_game, update_game_info, add_language/remove_language, set_format_map, reparse_game, upload/delete/restore/list_source_files):
- создать игру может любой вошедший — он становится её владельцем; остальное — только управляющий игрой (владелец, модератор всех языков, администратор);
- формат каждого файла выбирается по расширению (format_map, «-» — не переводить, копировать как есть); после set_format_map без reparse=true вызовите reparse_game;
- оригиналы загружайте пачками не больше ${MCP_UPLOAD_MB} МБ за вызов (текст — content, двоичные файлы — base64); удалённые файлы 30 дней лежат в корзине и возвращаются restore_source_files вместе с переводами;
- готовый перевод файлами грузите upload_translation_files: mode=propose — как варианты «ИИ» (по умолчанию), mode=approve — сразу утвердить (только управляющим; спросите пользователя); строки, совпадающие с оригиналом, пропускаются;
- не удаляйте файлы и языки без явной просьбы пользователя.`;

type Call = (method: string, path: string, body?: unknown) => Promise<{ status: number; data: any }>;

/** Предел одной пачки upload_source_files (тело запроса на Vercel ≤ ~4.5 МБ). */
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

  tool('whoami', 'Кто я', 'Текущий пользователь форума и игры/языки, где он модератор.', {}, async () => ({ login, ...(await guard('GET', '/api/me')) }), true);

  tool('list_games', 'Список игр', 'Все игры на форуме: slug, название, формат, языки, число строк и утверждённых переводов по языкам.', {}, async () => (await guard('GET', '/api/games')).games, true);

  tool(
    'get_game',
    'Игра',
    'Сводка по игре: языки и статистика (утверждено / на голосовании / устарело / всего), этап и номер ревизии перевода каждого языка (status[lang].status / .revision), можно ли мне управлять игрой. Форматы файлов — по расширению: game.format_map ({".xml": "rimworld", ".png": "-"}, «-» — файл не переводится, копируется как есть) и formats (расширение, формат, файлов, строк).',
    { game: z.string().describe('slug игры') },
    async ({ game }) => guard('GET', `/api/games/${encodeURIComponent(game)}`),
    true,
  );

  tool(
    'find_strings',
    'Найти строки',
    'Строки игры с оригиналом, контекстом, утверждённым переводом и вариантами (id, текст, голоса, автор, ai). По 50 на страницу. Для перевода берите filter=untranslated.',
    {
      game: z.string().describe('slug игры'),
      lang: z.string().describe('код языка перевода, например ru'),
      filter: z.enum(['all', 'untranslated', 'voting', 'approved', 'stale', 'wip']).default('untranslated'),
      query: z.string().optional().describe('поиск по ключу, оригиналу или переводу'),
      file: z.string().optional().describe('только строки из этого файла'),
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
        stage: d.status, // open — групповой перевод, review — апрув (варианты/голоса только у модераторов), done — заморожен
        revision: d.revision, // номер ревизии перевода: новая ревизия снимает все утверждения, их тексты остаются вариантами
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
    'Файлы игры',
    'Файлы игры и прогресс перевода по каждому: approved — утверждено, voting — строк с вариантами без утверждения, total — всего.',
    { game: z.string(), lang: z.string() },
    async ({ game, lang }) => (await guard('GET', `/api/games/${encodeURIComponent(game)}/files?lang=${encodeURIComponent(lang)}`)).files,
    true,
  );

  tool(
    'check_translation',
    'Проверить перевод',
    'Проверить вариант перевода без сохранения: плейсхолдеры, правила языка, ограничения формата файла этой строки (например, у построчных форматов перевод — в одну строку).',
    { string_id: z.number().int(), lang: z.string(), text: z.string() },
    async ({ string_id, lang, text: t }) => guard('POST', `/api/strings/${string_id}/variants`, { lang, text: t, check: true }),
    true,
  );

  tool(
    'propose_translations',
    'Предложить переводы',
    'Предложить варианты перевода (до 50 за раз). Каждый проверяется как на сайте; варианты помечаются как ИИ. Возвращает результат по каждой строке.',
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
    'Голосовать',
    'Поставить (vote=true) или снять (vote=false) свой голос за вариант. У строки на одном языке голос может быть только за один вариант: новый голос снимает прежний (их id — в cleared).',
    { variant_id: z.number().int(), vote: z.boolean().default(true) },
    async ({ variant_id, vote }) => guard(vote ? 'POST' : 'DELETE', `/api/variants/${variant_id}/vote`),
  );

  tool(
    'approve_translation',
    'Утвердить перевод',
    'Только для модераторов: утвердить вариант (variant_id) или свой текст (text) как итоговый перевод строки.',
    { string_id: z.number().int(), lang: z.string(), variant_id: z.number().int().optional(), text: z.string().optional() },
    async ({ string_id, lang, variant_id, text: t }) => {
      if (!variant_id && !t) throw new Error('Укажите variant_id или text');
      return guard('POST', `/api/strings/${string_id}/approve`, { lang, variantId: variant_id, text: t });
    },
  );

  // ---------- управление играми ----------
  const g = (game: string) => `/api/games/${encodeURIComponent(game)}`;

  tool(
    'create_game',
    'Создать игру',
    'Создать новую игру на форуме (вы станете её владельцем). slug — адрес: латиница в нижнем регистре, цифры, дефис. languages — языки перевода (коды вроде ru, uk, pt-BR), без языка оригинала. Формат файлов выбирать не нужно — он определится по расширениям при upload_source_files.',
    {
      slug: z.string().describe('адрес игры, например my-game'),
      title: z.string(),
      source_lang: z.string().default('en').describe('язык оригинала'),
      languages: z.array(z.string()).min(1).describe('языки перевода'),
      description: z.string().optional(),
      links: linkSchema.optional().describe('ссылки: steam / site / gog / itch / other'),
      cover_url: z.string().optional().describe('картинка-обложка (https)'),
      repo: z.string().optional().describe('GitHub-репозиторий перевода owner/name'),
    },
    async ({ slug, title, source_lang, languages, description, links, cover_url, repo }) =>
      guard('POST', '/api/games', { slug, title, sourceLang: source_lang, languages, description, links, cover_url, repo }),
  );

  tool(
    'update_game_info',
    'Изменить игру',
    'Изменить сведения об игре — только переданные поля: название, описание, ссылки (заменяют все прежние), обложку, репозиторий, список языков перевода (целиком; языки с утверждёнными переводами убираются только с force=true).',
    {
      game: z.string(),
      title: z.string().optional(),
      description: z.string().optional(),
      links: linkSchema.optional(),
      cover_url: z.string().optional(),
      repo: z.string().optional(),
      languages: z.array(z.string()).optional(),
      force: z.boolean().optional().describe('подтвердить удаление языков с утверждёнными переводами'),
    },
    async ({ game, ...fields }) => {
      const body = Object.fromEntries(Object.entries(fields).filter(([, v]) => v !== undefined));
      if (!Object.keys(body).filter((k) => k !== 'force').length) throw new Error('Передайте хотя бы одно поле для изменения');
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
    'Добавить язык',
    'Добавить язык перевода в игру (код языка, например uk или pt-BR).',
    { game: z.string(), lang: z.string() },
    async ({ game, lang }) => setLanguages(game, (l) => (l.includes(lang) ? l : [...l, lang])),
  );
  tool(
    'remove_language',
    'Убрать язык',
    'Убрать язык перевода из игры. Если у языка есть утверждённые переводы, нужен force=true (переводы сохранятся, но будут скрыты). Только по явной просьбе пользователя.',
    { game: z.string(), lang: z.string(), force: z.boolean().optional() },
    async ({ game, lang, force }) => setLanguages(game, (l) => l.filter((x) => x !== lang), force),
  );

  tool(
    'set_format_map',
    'Форматы файлов',
    'Задать формат по расширению файла: {".xml": "rimworld", ".json": "json-nested", ".gpc": "gunpoint", ".png": "-"}; «-» — не переводить, копировать как есть; "*" — для остальных расширений. Карта передаётся целиком. Список форматов — GET /api/formats (встроенные: rimworld, json, json-nested, zanzarah (плоский en.json с игровыми тегами), gunpoint, properties, plain-lines). Для немедленного пересчёта передайте reparse=true, иначе вызовите reparse_game.',
    { game: z.string(), format_map: z.record(z.string()), reparse: z.boolean().default(false) },
    async ({ game, format_map, reparse }) => guard('POST', `${g(game)}/settings`, { format_map, reparse }),
  );

  tool(
    'reparse_game',
    'Пересчитать строки',
    'Заново разобрать все загруженные оригиналы по текущей карте форматов. Утверждённые переводы сохраняются там, где ключ и оригинал строки не изменились.',
    { game: z.string() },
    async ({ game }) => guard('POST', `${g(game)}/reparse`),
  );

  tool(
    'list_glossary', 'Глоссарий игры',
    'Термины с описаниями на двух языках, примечаниями и ссылками на спрайты. Фильтры по языку соответствия и фрагменту любого поля.',
    { game: z.string(), lang: z.string().optional(), query: z.string().optional(), limit: z.number().int().min(1).max(500).default(100), offset: z.number().int().nonnegative().default(0) },
    async ({ game, lang, query, limit, offset }) => {
      const qs = new URLSearchParams({ lang: lang ?? '', q: query ?? '', limit: String(limit), offset: String(offset) });
      const result = await guard('GET', `${g(game)}/glossary?${qs}`);
      for (const entry of result.entries) if (entry.sprite_id) entry.sprite_url = `${base}${g(game)}/glossary/sprites/${entry.sprite_id}`;
      return result;
    }, true,
  );

  tool(
    'upsert_glossary', 'Добавить или исправить термины',
    'Управляющий игрой. preview=true проверяет без записи. Необязательный rich_rules заменит все правила оформления вместе с терминами. term — термин основного оригинала, lang — код языка соответствия, translation — перевод, source_description — пояснение на основном языке, description — на языке перевода, note — служебная заметка. Пропущенные описания и заметки сохраняются, пустая строка их очищает. sprite_base64 — PNG в base64 до 512 × 512 и 256 КБ. null удаляет картинку, пропуск сохраняет.',
    { game: z.string(), preview: z.boolean().default(false), rich_rules: z.array(z.record(z.unknown())).optional(), entries: z.array(z.object({ term: z.string().min(1), lang: z.string(), translation: z.string().min(1), description: z.string().max(2000).optional(), source_description: z.string().max(2000).optional(), sprite_base64: z.string().nullable().optional(), note: z.string().optional() })).min(1).max(1000) },
    async ({ game, entries, preview, rich_rules }) => guard('POST', `${g(game)}/glossary`, { entries, preview, rich_rules }),
  );

  tool(
    'get_rich_text', 'Оформление текста игры',
    'Правила, имена и ссылки на спрайты и шрифты. Перед заменой правил прочитайте текущую конфигурацию.',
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
    'get_glossary_entry', 'Карточка термина',
    'Точный термин оригинала. Возвращает переводы и описания на всех языках или только на lang, заметки и ссылки на спрайты.',
    { game: z.string(), term: z.string().trim().min(1), lang: z.string().optional() },
    async ({ game, term, lang }) => {
      const path = `${g(game)}/glossary`;
      const result = await guard('GET', path + '?' + new URLSearchParams({ term, lang: lang ?? '' }));
      for (const entry of result.entries) if (entry.sprite_id) entry.sprite_url = `${base}${path}/sprites/${entry.sprite_id}`;
      return result;
    }, true,
  );

  tool(
    'set_rich_text', 'Настроить оформление текста игры',
    'Заменяет все правила предпросмотра. Правило {open,close,styleName?,font?,color?,size?,bold?,italic?}, {token,sprite} или {token,break:true}. prefix ограничивает правило началом ключа. Для styleName образец — styleName.sample.png. Файлы PNG, WOFF2, TTF, OTF по именам из правил. Файлы без правил удаляются.',
    { game: z.string(), preview: z.boolean().default(false), rules: z.array(z.record(z.unknown())), files: z.array(z.object({ name: z.string(), base64: z.string() })).optional() },
    async ({ game, preview, ...input }) => guard('POST', `${g(game)}/rich-text${preview ? '?preview=1' : ''}`, input),
  );

  tool(
    'import_glossary_zip', 'Импорт полного глоссария',
    'ZIP до 3 МБ в base64, распакованный до 6 МБ, до 1000 пар. В корне по JSON на язык, ключ — общий идентификатор, значение — {text,description,note}. sprites.json связывает идентификаторы с путями sprites/*.png. rich-text.json содержит {rules}, файлы в fonts/ и icons/. preview=false сохраняет совпадения и новые записи.',
    { game: z.string(), archive_base64: z.string().max(4000000), preview: z.boolean().default(true) },
    async ({ game, ...input }) => guard('POST', `${g(game)}/glossary`, input),
  );

  tool(
    'upload_glossary_sprites', 'Импорт спрайтов из ZIP',
    'Управляющий игрой. ZIP до 3 МБ в base64, после распаковки до 6 МБ, UTF-8, до 1000 PNG до 512 × 512 и 256 КиБ каждый. Имя файла без расширения совпадает с термином или переводом указанного языка. preview=true только проверяет, preview=false сохраняет совпадения. replace=true разрешает замену.',
    { game: z.string(), lang: z.string(), archive_base64: z.string().max(4000000), replace: z.boolean().default(false), preview: z.boolean().default(true) },
    async ({ game, ...input }) => guard('POST', `${g(game)}/glossary/sprites`, input),
  );

  tool(
    'delete_glossary_entry', 'Удалить перевод термина',
    'Управляющий игрой. Удаляет только указанную пару термина и языка.',
    { game: z.string(), term: z.string().min(1), lang: z.string() },
    async ({ game, term, lang }) => guard('DELETE', `${g(game)}/glossary`, { term, lang }),
  );

  tool(
    'upload_source_language', 'Загрузить дополнительный оригинал',
    'Управляющий игрой. Весь язык файлами, до 3 МБ за вызов, большие наборы делите по файлам. Совпадение по пути и ключу, для единственного файла допустимо ru.json вместо en.json. Обновляет только совпавшие строки. preview=true для проверки без сохранения. Основной оригинал загружайте через upload_source_files.',
    { game: z.string(), lang: z.string(), files: z.array(z.object({ path: z.string().min(1), content: z.string() })).min(1), preview: z.boolean().default(false) },
    async ({ game, lang, files, preview }) => {
      if (Buffer.byteLength(JSON.stringify(files)) > MCP_UPLOAD_MB * 1_000_000) throw new Error('Разделите файлы на пачки до 3 МБ');
      return guard('POST', `${g(game)}/source/language`, { lang, files, preview });
    },
  );

  tool(
    'remove_source_language', 'Убрать дополнительный оригинал',
    'Управляющий игрой. Удаляет все дополнительные оригиналы указанного языка, сохраняя глоссарий и варианты перевода.',
    { game: z.string(), lang: z.string() },
    async ({ game, lang }) => guard('DELETE', `${g(game)}/source/language`, { lang }),
  );

  tool(
    'list_source_files',
    'Оригинальные файлы',
    'Оригинальные файлы игры: путь, формат разбора («-» — копируется как есть), кодировка, размер в байтах, число строк; trash — удалённые файлы, которые можно вернуть.',
    { game: z.string() },
    async ({ game }) => guard('GET', `${g(game)}/source/files`),
    true,
  );

  tool(
    'upload_source_files',
    'Загрузить оригиналы',
    `Загрузить или обновить оригинальные файлы игры (пути — относительно папки оригинала, например Scripts/Intro.gpc). Текстовый файл — content (+ encoding, по умолчанию utf-8), двоичный (картинка и т. п.) — base64. Не больше ${MCP_UPLOAD_MB} МБ за вызов — большие наборы делите на несколько вызовов. Изменённые строки помечают переводы устаревшими. replace=true — этот вызов содержит ВСЕ файлы игры: остальные будут удалены (в корзину).`,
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
      if (size > MCP_UPLOAD_MB * 1_000_000) throw new Error(`Пачка ${(size / 1e6).toFixed(1)} МБ больше ${MCP_UPLOAD_MB} МБ — разделите файлы на несколько вызовов`);
      const bad = files.find((f) => (f.content === undefined) === (f.base64 === undefined));
      if (bad) throw new Error(`${bad.path}: укажите content (текст) или base64 (байты)`);
      return guard('POST', `${g(game)}/source`, {
        files: files.map((f) => (f.base64 !== undefined ? { path: f.path, content: '', data: f.base64 } : { path: f.path, content: f.content, encoding: f.encoding })),
        paths: replace ? files.map((f) => f.path) : undefined,
      });
    },
  );

  tool(
    'upload_translation_files',
    'Загрузить перевод',
    `Загрузить готовый перевод файлами в родном формате игры (те же пути, что у оригиналов, например Scripts/Intro.gpc или Keyed/Alerts.xml). Строки сопоставляются с оригиналом по файлу и ключу; строки, совпадающие с оригиналом, пропускаются (keep_unchanged=true — не пропускать). Текст — content, байты — base64 (+ encoding, иначе определится сама). mode=approve — сразу утвердить с привязкой к варианту (новые помечаются «ИИ», только управляющим игрой; overwrite=true заменит уже утверждённое), mode=propose — добавить как варианты (помечаются «ИИ», действуют проверки, этапы и лимиты сайта). Для готовых переводов сообщества только управляющим доступны baseline (утверждённое без ИИ) и wip (варианты без ИИ и без приписывания авторства импортёру). Не больше ${MCP_UPLOAD_MB} МБ за вызов.`,
    {
      game: z.string(),
      lang: z.string().describe('язык перевода, например ru'),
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
      if (size > MCP_UPLOAD_MB * 1_000_000) throw new Error(`Пачка ${(size / 1e6).toFixed(1)} МБ больше ${MCP_UPLOAD_MB} МБ — разделите файлы на несколько вызовов`);
      const bad = files.find((f) => (f.content === undefined) === (f.base64 === undefined));
      if (bad) throw new Error(`${bad.path}: укажите content (текст) или base64 (байты)`);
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
    'Удалить оригиналы',
    'Удалить оригинальные файлы игры (в корзину на 30 дней): их строки скрываются, варианты и утверждения сохраняются и вернутся при restore_source_files. Только по явной просьбе пользователя.',
    { game: z.string(), paths: z.array(z.string()).min(1).max(5000) },
    async ({ game, paths }) => guard('POST', `${g(game)}/source/delete`, { paths }),
  );

  tool(
    'restore_source_files',
    'Вернуть оригиналы',
    'Вернуть удалённые оригиналы из корзины: строки возвращаются вместе с вариантами и утверждениями. Пути — из list_source_files → trash.',
    { game: z.string(), paths: z.array(z.string()).min(1).max(5000) },
    async ({ game, paths }) => guard('POST', `${g(game)}/source/restore`, { paths }),
  );

  tool(
    'approve_ai_variants',
    'Утвердить варианты ИИ',
    'Модератор языка. Утвердить единственный ИИ-вариант каждой строки после проверки. Пропускает уже утверждённые строки и строки с несколькими ИИ-вариантами. dry_run=true — только подсчёт.',
    { game: z.string(), lang: z.string(), file: z.string().min(1).optional(), dry_run: z.boolean().default(false) },
    async ({ game, lang, file, dry_run }) => guard('POST', `${g(game)}/approve-ai`, { lang, file, dryRun: dry_run }),
  );

  tool(
    'download_approved_file',
    'Скачать файл перевода',
    'Файл текущей ревизии в кодировке игры, неутверждённые строки остаются оригинальными. Скачайте download_url до смены ревизии или склейте base64 всех частей до декодирования, передавая next_offset в offset до null. Счётчики относятся к файлу.',
    { game: z.string(), lang: z.string(), path: z.string(), offset: z.number().int().nonnegative().default(0) },
    async ({ game, lang, path, offset }) => {
      const ex = await guard('GET', `${g(game)}/export?binary=1&lang=${encodeURIComponent(lang)}&file=${encodeURIComponent(path)}`);
      const file = ex.files.find((f: { path: string }) => f.path === path);
      if (!file || offset > file.data.length) throw new Error('Файл не найден или неверное смещение');
      const base64 = file.data.slice(offset, offset + 16000);
      const end = offset + base64.length;
      const download_url = `${base}${g(game)}/export/raw?${new URLSearchParams({ lang, file: path })}`;
      return { path, download_url, encoding: file.encoding, translated: ex.translated, total: ex.total, base64, next_offset: end < file.data.length ? end : null };
    },
    true,
  );

  tool(
    'start_revision',
    'Начать новую ревизию',
    'Только по явной просьбе пользователя. Модератор языка архивирует все текущие утверждения языка и открывает новую ревизию с сохранением вариантов и голосов. Скачайте нужные файлы заранее.',
    { game: z.string(), lang: z.string(), stage: z.enum(['open', 'review']).default('open') },
    async ({ game, lang, stage }) => guard('POST', `${g(game)}/revision`, { lang, stage }),
  );

  tool(
    'set_stage',
    'Сменить этап перевода',
    'Только для модераторов языка: open — «Групповой перевод» (все предлагают и голосуют), review — «Апрув» (модераторы утверждают итог), done — «Готово» (перевод заморожен).',
    { game: z.string(), lang: z.string(), stage: z.enum(['open', 'review', 'done']) },
    async ({ game, lang, stage }) => guard('POST', `/api/games/${encodeURIComponent(game)}/status`, { lang, status: stage }),
  );

  return server;
}

/**
 * Обработчик /api/mcp. Токен: Authorization: Bearer lf_… или ?token=lf_… (для клиентов без заголовков).
 * Модуль подключается динамически из server.ts — MCP SDK и zod не разбираются при холодном старте обычного API.
 */
export async function mcpHandler(c: Context, app: Hono) {
  const header = c.req.header('authorization');
  const token = header?.startsWith('Bearer ') ? header.slice(7) : c.req.query('token') ?? '';
  const user = token.startsWith('lf_') ? await userByApiToken(token) : null;
  if (!user) {
    return c.json(
      { jsonrpc: '2.0', error: { code: -32001, message: 'Нужна авторизация: подключите коннектор через OAuth или передайте токен с сайта (страница «Токены»).' }, id: null },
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
