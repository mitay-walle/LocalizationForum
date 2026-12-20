-- Keep historical IDs and foreign keys intact, including votes and credits.
alter table variants add column archived_revision integer;
create unique index variants_active_text on variants (string_id, lang, text) where archived_revision is null;
alter table variants drop constraint variants_string_id_lang_text_key;
create view active_variants as select * from variants where archived_revision is null;

-- An empty revision also needs a marker for safe undo.
create table clean_revisions (
  game_id bigint not null references games(id) on delete cascade,
  lang text not null,
  revision integer not null,
  primary key (game_id, lang, revision)
);
