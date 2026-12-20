// Test approval history and variant preservation across revisions.
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const url = process.env.TEST_DATABASE_URL;

describe.skipIf(!url)('translation revisions', async () => {
  process.env.DATABASE_URL = url;
  Object.assign(process.env, { JWT_SECRET: 'test-secret-test-secret-test-secret', SYNC_TOKEN: 'sync', ADMIN_LOGINS: 'boss', DEV_AUTH: '1', SITE_ORIGINS: 'http://site.test' });
  const { root } = await import('../src/server.js');
  const { db, closeDb } = await import('../src/db.js');
  const tok: Record<string, string> = {};
  const call = async (who: string | null, method: string, path: string, body?: unknown) => {
    const res = await root.request(`http://api.test/api${path}`, {
      method,
      headers: { 'Content-Type': 'application/json', ...(who ? { Authorization: `Bearer ${tok[who]}` } : {}) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    return { status: res.status, json: text ? JSON.parse(text) : null };
  };
  const strings = async (lang = 'ru', who: string | null = 'owner') =>
    Object.fromEntries((await call(who, 'GET', `/games/rv/strings?lang=${lang}`)).json.strings.map((s: any) => [s.key, s]));
  const rev = (who: string, body: object) => call(who, 'POST', '/games/rv/revision', body);
  const undo = (who: string, body: object) => call(who, 'POST', '/games/rv/revision/undo', body);

  beforeAll(async () => {
    const sql = db();
    await sql.unsafe('drop schema public cascade; create schema public;');
    const dir = join(import.meta.dirname, '..', 'db', 'migrations');
    for (const f of readdirSync(dir).filter((x) => x.endsWith('.sql')).sort()) await sql.unsafe(readFileSync(join(dir, f), 'utf8'));
    for (const n of ['owner', 'mod', 'alice', 'stranger', 'badmod']) {
      const r = await root.request(`http://api.test/api/auth/dev?login=${n}&return=http://site.test/`);
      tok[n] = decodeURIComponent(r.headers.get('location')!.split('#token=')[1]);
    }
    expect((await call('owner', 'POST', '/games', { slug: 'rv', title: 'RV', format: 'json', languages: ['ru', 'uk'] })).status).toBe(201);
    await call('owner', 'POST', '/games/rv/source', { files: [{ path: 'en.json', content: JSON.stringify({ a: 'A', b: 'B', c: 'C' }) }] });
    for (const m of ['mod', 'badmod']) await call('owner', 'POST', '/games/rv/moderators', { login: m, lang: 'ru' });
    await call('owner', 'POST', '/games/rv/bans', { login: 'badmod', reason: 'тест' });
    const s = await strings();
    const v = await call('alice', 'POST', `/strings/${s.a.id}/variants`, { lang: 'ru', text: 'А' });
    expect((await call('owner', 'POST', `/strings/${s.a.id}/approve`, { lang: 'ru', variantId: v.json.id })).status).toBe(200);
    expect((await call('owner', 'POST', `/strings/${s.b.id}/approve`, { lang: 'ru', text: 'Бэ' })).status).toBe(200); // Direct moderator edit without a variant.
    expect((await call('owner', 'POST', `/strings/${s.a.id}/approve`, { lang: 'uk', text: 'А-uk' })).status).toBe(200);
  });
  afterAll(() => closeDb());

  it('permissions and validation', async () => {
    expect((await rev('stranger', { lang: 'ru' })).status).toBe(403);
    expect((await rev('alice', { lang: 'ru' })).status).toBe(403);
    expect((await rev('badmod', { lang: 'ru' })).status).toBe(403); // Banned in this game.
    expect((await rev('mod', { lang: 'uk' })).status).toBe(403); // Moderates Russian only.
    expect((await rev('mod', { lang: 'xx' })).status).toBe(400);
    expect((await rev('mod', { lang: 'ru', stage: 'done' })).status).toBe(400);
    expect((await call(null, 'POST', '/games/rv/revision', { lang: 'ru' })).status).toBe(401);
    expect((await undo('mod', { lang: 'ru' })).status).toBe(409); // The first revision cannot be undone.
  });

  it('new revision archives approvals, keeps texts as variants, clears approvals of that language only', async () => {
    const r = await rev('mod', { lang: 'ru' });
    expect(r.json).toEqual({ revision: 2, archived: 2, stage: 'open', previousStage: 'open' });
    const s = await strings();
    expect(Object.values(s).every((x: any) => x.approved_text === null)).toBe(true);
    // Attribute the new variant to the moderator.
    expect(s.b.variants).toEqual([expect.objectContaining({ text: 'Бэ', author: 'owner', ai: false, was_approved_rev: 1 })]);
    expect(s.a.variants).toEqual([expect.objectContaining({ text: 'А', author: 'alice', was_approved_rev: 1 })]);
    expect(s.c.variants).toEqual([]);
    const g = (await call(null, 'GET', '/games/rv')).json;
    expect(g.status.ru).toMatchObject({ status: 'open', revision: 2 });
    expect(g.status.uk).toMatchObject({ revision: 1 });
    expect(g.stats.find((x: any) => x.lang === 'ru').approved).toBe(0);
    expect(g.stats.find((x: any) => x.lang === 'uk').approved).toBe(1); // Leave the other language unchanged.
    expect((await call(null, 'GET', '/games/rv/strings?lang=ru')).json.revision).toBe(2);
    const [{ n }] = await db()`select count(*)::int as n from approved_history where lang = 'ru' and revision = 1`;
    expect(n).toBe(2);
    // Without approvals, export source text.
    const exp = (await call(null, 'GET', '/games/rv/export?lang=ru')).json;
    expect(JSON.parse(exp.files[0].content)).toEqual({ a: 'A', b: 'B', c: 'C' });
  });

  it('undo restores the previous approvals and stage; refused (409) once something is approved', async () => {
    const u = await undo('mod', { lang: 'ru' });
    expect(u.json).toEqual({ revision: 1, restored: 2, stage: 'open' });
    let s = await strings();
    expect([s.a.approved_text, s.b.approved_text]).toEqual(['А', 'Бэ']);
    expect(s.b.approved_variant).toBe(s.b.variants[0].id); // Link to the generated variant.
    const [{ n }] = await db()`select count(*)::int as n from approved_history where lang = 'ru'`;
    expect(n).toBe(0);

    // Start another revision in review.
    expect((await rev('owner', { lang: 'ru', stage: 'review' })).json).toMatchObject({ revision: 2, archived: 2, stage: 'review', previousStage: 'open' });
    s = await strings();
    expect((await call('mod', 'POST', `/strings/${s.a.id}/approve`, { lang: 'ru', variantId: s.a.variants[0].id })).status).toBe(200);
    const refused = await undo('mod', { lang: 'ru' });
    expect(refused.status).toBe(409);
    expect(refused.json.error).toContain('has 1 approved');
  });

  it('stage Done needs an explicit stage for a new revision', async () => {
    await call('mod', 'POST', '/games/rv/status', { lang: 'ru', status: 'done' });
    expect((await rev('mod', { lang: 'ru' })).status).toBe(422);
    const r = await rev('mod', { lang: 'ru', stage: 'open' });
    expect(r.json).toMatchObject({ revision: 3, archived: 1, stage: 'open', previousStage: 'done' });
    // Undo restores the stage too.
    expect((await undo('mod', { lang: 'ru', stage: 'done' })).json).toEqual({ revision: 2, restored: 1, stage: 'done' });
    // Track the most recent revision that approved this text.
    const s = await strings();
    expect(s.a.approved_text).toBe('А');
  });

  it('archives proposals and votes with zero active approvals and protects new work', async () => {
    const opts = { lang: 'ru', stage: 'open', clean: true };
    const start = await strings();
    const id = start.a.variants[0].id;
    expect((await rev('mod', { ...opts, clean: 'false' })).status).toBe(400);
    expect((await rev('mod', opts)).json).toMatchObject({ archived: 1, archivedVariants: 2, clean: true });
    expect((await strings()).a).toMatchObject({ approved_text: null, variants: [] });
    expect((await strings('uk')).a.approved_text).toBe('А-uk');
    expect((await undo('mod', { lang: 'ru' })).status).toBe(200);
    expect((await strings()).a.variants[0].id).toBe(id);
    await call('alice', 'POST', `/variants/${id}/vote`);
    const old = await call('alice', 'POST', `/strings/${start.a.id}/variants`, { lang: 'ru', text: 'Alt' });
    expect(old.status).toBe(201);
    expect((await rev('mod', opts)).json.archivedVariants).toBe(3);
    expect((await call(null, 'GET', '/games/rv/strings?lang=ru&filter=voting')).json.total).toBe(0);
    const exp = (await call(null, 'GET', '/games/rv/export?lang=ru')).json;
    expect(JSON.parse(exp.files[0].content).a).toBe('A');
    const archive = await call(null, 'GET', '/games/rv/revisions/2?lang=ru');
    expect(archive.json).toMatchObject({ total: 1, approvals: [{ text: 'А', author: 'alice', votes: 1 }] });
    expect((await call('alice', 'DELETE', `/variants/${id}`)).status).toBe(404);
    expect((await call('alice', 'DELETE', `/variants/${id}/vote`)).status).toBe(404);
    expect((await call('mod', 'POST', `/strings/${start.a.id}/approve`, { lang: 'ru', variantId: id })).status).toBe(404);
    expect((await call('alice', 'POST', `/strings/${start.a.id}/variants`, { lang: 'ru', text: 'А' })).status).toBe(201);
    const repeated = await call('alice', 'POST', '/games/rv/translation', {
      lang: 'ru', mode: 'propose', files: [{ path: 'en.json', content: JSON.stringify({ a: 'А', c: 'New' }) }],
    });
    expect(repeated.json).toMatchObject({ proposed: 1, duplicates: 1 });
    const fresh = await call('alice', 'POST', `/strings/${start.a.id}/variants`, { lang: 'ru', text: 'Alt' });
    expect(fresh.status).toBe(201);
    expect(fresh.json.id).not.toBe(old.json.id);
    await call('alice', 'POST', `/variants/${fresh.json.id}/vote`);
    const current = (await strings()).a;
    expect(current.variants).toMatchObject([{ text: 'А', votes: 0 }, { id: fresh.json.id, votes: 1 }]);
    expect((await call('mod', 'POST', `/strings/${start.a.id}/approve`, { lang: 'ru', variantId: current.variants[0].id })).status).toBe(200);
    expect((await strings()).a.approved_text).toBe('А');
    expect(await db()`select u.login from votes x join variants v on v.id = x.variant_id
      join users u on u.id = v.author_id where v.id = ${id} and v.archived_revision = 2`).toMatchObject([{ login: 'alice' }]);
    expect((await undo('mod', { lang: 'ru' })).status).toBe(409);
  });

  it('repairs only exact r2 copies for targeted clean ZanZarah languages', async () => {
    const migration = readFileSync(join(import.meta.dirname, '../db/migrations/016_zanzarah_clean_r3.sql'), 'utf8');
    await db().begin(async tx => {
      for (const table of ['games', 'strings', 'language_status', 'clean_revisions', 'approved', 'approved_history'])
        await tx.unsafe(`create temporary table ${table} on commit drop as select * from public.${table} limit 0`);
      await tx.unsafe(`
        insert into games (id, slug) values (1, 'zanzarah'), (2, 'other');
        insert into strings (id, game_id) select n, case when n = 10 then 2 else 1 end from generate_series(1,10) n;
        insert into language_status (game_id, lang, revision) values
          (1,'ja',3), (1,'ko',3), (1,'zh-Hans',3), (1,'pl',4), (1,'cs',3), (2,'ja',3);
        insert into clean_revisions select game_id,lang,2 from language_status where lang <> 'cs';
        insert into approved (string_id, lang, text, source_hash, approved_at)
          select id, case id when 6 then 'ko' when 7 then 'zh-Hans' when 8 then 'pl' when 9 then 'cs' else 'ja' end,
          'old', 'hash', now() from strings;
        insert into approved_history (game_id, revision, string_id, lang, text, source_hash, approved_at)
          select s.game_id, 2, s.id, a.lang, a.text, a.source_hash, a.approved_at from approved a join strings s on s.id=a.string_id;
        update approved set text='edit' where string_id=2;
        update approved set approved_at=now()+interval '1 second' where string_id=3;
        update approved set moderator_id=42 where string_id=4;
        update approved set variant_id=17 where string_id=5;
      `);
      expect((await tx.unsafe(migration)).count).toBe(1);
      expect((await tx.unsafe(migration)).count).toBe(0);
      expect(await tx`select string_id from approved order by string_id`).toHaveLength(9);
      expect(await tx`select * from approved where string_id=1`).toHaveLength(0);
      expect(await tx`select * from approved_history`).toHaveLength(10);
    });
  });
});
