-- FLOWTRACK SMS inbox. Isolated schema, not exposed through the REST API.
create schema if not exists flowtrack;
revoke all on schema flowtrack from public, anon, authenticated;
create extension if not exists pgcrypto with schema extensions;

create table flowtrack.ingest_tokens (
  token_hash text primary key,            -- sha256 hex of the phone key; the key itself is never stored
  label text not null default 'iPhone',
  created_at timestamptz not null default now(),
  last_used_at timestamptz,
  revoked_at timestamptz
);

create table flowtrack.sms_inbox (
  id bigint generated always as identity primary key,
  body text not null check (char_length(body) between 10 and 4000),
  body_hash text not null unique,         -- idempotency key: same message stored once
  sender text check (char_length(sender) <= 100),
  device_time text check (char_length(device_time) <= 64),
  received_at timestamptz not null default now(),
  token_hash text references flowtrack.ingest_tokens(token_hash),
  preview jsonb,
  imported_at timestamptz
);
create index sms_inbox_pending_idx on flowtrack.sms_inbox (id) where imported_at is null;

alter table flowtrack.ingest_tokens enable row level security;
alter table flowtrack.sms_inbox enable row level security;
revoke all on all tables in schema flowtrack from public, anon, authenticated;
