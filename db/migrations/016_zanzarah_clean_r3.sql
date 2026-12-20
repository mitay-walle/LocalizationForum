-- Repair only exact copies left by the first implementation of clean revisions.
-- The immutable r2 approval and its original variant and votes stay in history.
delete from approved a
using games g, language_status ls, clean_revisions cr, strings s, approved_history h
where g.slug = 'zanzarah' and ls.game_id = g.id and ls.revision = 3
  and ls.lang in ('zh-Hant', 'ja', 'hi', 'pl', 'tr', 'th', 'cs', 'es-419')
  and cr.game_id = g.id and cr.lang = ls.lang and cr.revision = 2
  and s.game_id = g.id and s.id = a.string_id and a.lang = ls.lang
  and h.game_id = g.id and h.lang = ls.lang and h.revision = 2 and h.string_id = s.id
  and a.text = h.text and a.source_hash = h.source_hash
  and a.variant_id is not distinct from h.variant_id
  and a.moderator_id is not distinct from h.moderator_id
  and a.approved_at = h.approved_at;
