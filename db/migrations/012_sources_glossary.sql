-- Дополнительные оригиналы не участвуют в голосовании и экспорте.
create table string_sources (
  string_id bigint not null references strings(id) on delete cascade,
  lang text not null,
  text text not null,
  source_hash text not null,
  primary key (string_id, lang)
);

create table glossary (
  game_id bigint not null references games(id) on delete cascade,
  term text not null,
  lang text not null,
  translation text not null,
  note text not null default '',
  primary key (game_id, lang, term)
);
