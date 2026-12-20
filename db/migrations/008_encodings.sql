-- Game file encodings
-- source_files.encoding records the original file encoding.
-- games.encodings overrides the output encoding per target language.
-- games.source_encoding records the most common source encoding.
alter table source_files add column encoding text not null default 'utf-8';
alter table games
  add column encodings jsonb not null default '{}',
  add column source_encoding text;
