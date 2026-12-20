-- Translation stage per game and language
--   open allows everyone to propose translations and vote
--   review restricts contributions to moderators
--   done freezes the translation until the stage changes
create table language_status (
  game_id     bigint not null references games(id) on delete cascade,
  lang        text not null,
  status      text not null default 'open' check (status in ('open', 'review', 'done')),
  updated_by  bigint references users(id) on delete set null,
  updated_at  timestamptz not null default now(),
  primary key (game_id, lang)
);
