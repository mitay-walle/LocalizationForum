-- Keep deleted originals in the trash for 30 days.
-- Mark their strings as removed and retain variants and approvals
-- so that restoring a file also restores its translations.
create table source_files_trash (
  game_id     bigint not null references games(id) on delete cascade,
  path        text not null,
  content     text not null,
  encoding    text not null default 'utf-8',
  format      text,
  data        bytea,
  deleted_by  bigint references users(id) on delete set null,
  deleted_at  timestamptz not null default now(),
  primary key (game_id, path)
);
create index source_files_trash_deleted_idx on source_files_trash (deleted_at);
