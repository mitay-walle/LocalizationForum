-- The game creator receives management permissions.
alter table games add column created_by bigint references users(id) on delete set null;
