alter table games add column rich_text jsonb;

create table rich_assets (
  game_id bigint not null references games(id) on delete cascade,
  id uuid primary key,
  mime text not null,
  content bytea not null
);
create index rich_assets_game on rich_assets(game_id);
