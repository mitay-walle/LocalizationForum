-- A null game_id denotes a site-wide ban.
-- Banned users retain read access but cannot contribute.
create table bans (
  id          bigserial primary key,
  user_id     bigint not null references users(id) on delete cascade,
  game_id     bigint references games(id) on delete cascade,
  reason      text not null default '',
  until       timestamptz,
  created_by  bigint references users(id) on delete set null,
  created_at  timestamptz not null default now()
);
create index bans_user_idx on bans (user_id);
create index bans_game_idx on bans (game_id);

-- Count submissions across all games for the hourly limit.
create index variants_author_created_idx on variants (author_id, created_at);
