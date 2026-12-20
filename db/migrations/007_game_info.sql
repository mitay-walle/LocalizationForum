-- Game description, links and cover image
alter table games
  add column description text,
  add column links jsonb not null default '[]',
  add column cover_url text;
