-- Select file formats by extension.
-- games.format_map maps extensions to parsers. Use - for pass-through.
--   Use the optional wildcard for unmatched extensions. Retain games.format
--   for compatibility with older game repositories and format inference.
-- source_files.format records the parser used at import.
-- source_files.data preserves unparsed binary assets.
alter table games add column format_map jsonb not null default '{}';
alter table source_files
  add column format text,
  add column data bytea;

-- Backfill existing files from the original per-game format.
update source_files sf set format = g.format from games g where g.id = sf.game_id;
update games g set format_map = coalesce((
  select jsonb_object_agg(e.ext, g.format)
  from (
    select distinct lower(substring(f.path from '[^/.][^/]*([.][^./]+)$')) as ext
    from (select path from source_files where game_id = g.id union select file from strings where game_id = g.id) f(path)
  ) e
  where e.ext is not null
), '{}');
