alter table glossary
  add column description text not null default '',
  add column source_description text not null default '';

alter table glossary
  add column sprite_id uuid unique,
  add column sprite bytea,
  add constraint glossary_sprite_pair check ((sprite is null) = (sprite_id is null));
