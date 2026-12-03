-- FLOWTRACK website backend: ledger documents, password login, server-side
-- SMS processing. Everything lives in the private `flowtrack` schema; the only
-- way in is these functions, which only the service role (edge functions) may run.

create table if not exists flowtrack.docs (
  id text primary key check (id ~ '^(tx_|raw_|ac_|ct_|rl_|tr_|meta_)[A-Za-z0-9_.:-]+$'),
  body jsonb not null,
  deleted boolean not null default false,
  updated_at timestamptz not null default clock_timestamp()
);
create index if not exists docs_updated_idx on flowtrack.docs (updated_at);

create table if not exists flowtrack.app_auth (
  id int primary key default 1 check (id = 1),
  password_hash text not null,
  failed_attempts int not null default 0,
  locked_until timestamptz,
  updated_at timestamptz not null default now()
);

create table if not exists flowtrack.sessions (
  token_hash text primary key,
  created_at timestamptz not null default now(),
  last_seen_at timestamptz not null default now(),
  expires_at timestamptz not null default now() + interval '60 days',
  user_agent text
);

create table if not exists flowtrack.proc_lock (
  id int primary key default 1 check (id = 1),
  locked_until timestamptz not null default '-infinity',
  last_run_at timestamptz,
  last_result jsonb
);
insert into flowtrack.proc_lock (id) values (1) on conflict do nothing;

alter table flowtrack.docs enable row level security;
alter table flowtrack.app_auth enable row level security;
alter table flowtrack.sessions enable row level security;
alter table flowtrack.proc_lock enable row level security;
revoke all on all tables in schema flowtrack from public, anon, authenticated;

-- ---------------------------------------------------------------- auth
-- Set or reset the website password. Proof of ownership: a valid FLOWTRACK key.
create or replace function public.flowtrack_auth_set_password(p_key text, p_password text)
returns jsonb language plpgsql security definer set search_path = '' as $$
begin
  if not exists (select 1 from flowtrack.ingest_tokens
                  where token_hash = encode(extensions.digest(coalesce(p_key, ''), 'sha256'), 'hex') and revoked_at is null) then
    return jsonb_build_object('status', 'bad_key');
  end if;
  if char_length(coalesce(p_password, '')) < 8 then
    return jsonb_build_object('status', 'weak_password');
  end if;
  insert into flowtrack.app_auth (id, password_hash) values (1, extensions.crypt(p_password, extensions.gen_salt('bf', 10)))
  on conflict (id) do update set password_hash = excluded.password_hash, failed_attempts = 0, locked_until = null, updated_at = now();
  delete from flowtrack.sessions;  -- a new password signs out every device
  return jsonb_build_object('status', 'ok');
end $$;

create or replace function public.flowtrack_auth_login(p_password text, p_user_agent text)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare a flowtrack.app_auth; v_token text;
begin
  select * into a from flowtrack.app_auth where id = 1 for update;
  if not found then return jsonb_build_object('status', 'no_password'); end if;
  if a.locked_until is not null and a.locked_until > now() then
    return jsonb_build_object('status', 'locked', 'until', a.locked_until);
  end if;
  if a.password_hash <> extensions.crypt(coalesce(p_password, ''), a.password_hash) then
    update flowtrack.app_auth set failed_attempts = failed_attempts + 1,
      locked_until = case when failed_attempts + 1 >= 8 then now() + interval '15 minutes' else null end
    where id = 1;
    return jsonb_build_object('status', 'wrong_password');
  end if;
  update flowtrack.app_auth set failed_attempts = 0, locked_until = null where id = 1;
  v_token := 'fts_' || encode(extensions.gen_random_bytes(32), 'hex');
  insert into flowtrack.sessions (token_hash, user_agent) values (encode(extensions.digest(v_token, 'sha256'), 'hex'), left(p_user_agent, 300));
  delete from flowtrack.sessions where expires_at < now();
  return jsonb_build_object('status', 'ok', 'token', v_token);
end $$;

create or replace function public.flowtrack_auth_check(p_token text)
returns boolean language plpgsql security definer set search_path = '' as $$
declare v_hash text := encode(extensions.digest(coalesce(p_token, ''), 'sha256'), 'hex');
begin
  update flowtrack.sessions set last_seen_at = now(), expires_at = greatest(expires_at, now() + interval '60 days')
   where token_hash = v_hash and expires_at > now();
  return found;
end $$;

create or replace function public.flowtrack_auth_logout(p_token text)
returns void language sql security definer set search_path = '' as $$
  delete from flowtrack.sessions where token_hash = encode(extensions.digest(coalesce(p_token, ''), 'sha256'), 'hex');
$$;

create or replace function public.flowtrack_auth_state()
returns jsonb language sql security definer set search_path = '' as $$
  select jsonb_build_object('has_password', exists (select 1 from flowtrack.app_auth));
$$;

-- ---------------------------------------------------------------- documents
create or replace function public.flowtrack_docs_since(p_since timestamptz)
returns jsonb language sql security definer set search_path = '' as $$
  select jsonb_build_object(
    'now', clock_timestamp(),
    'docs', coalesce(jsonb_agg(jsonb_build_object('id', id, 'body', case when deleted then null else body end, 'deleted', deleted, 'updated_at', updated_at) order by updated_at), '[]'::jsonb))
  from flowtrack.docs
  where p_since is null and not deleted or updated_at > p_since;
$$;

-- p_put: [{id, body}], p_del: [id]. Invalid ids are skipped, last write per id wins.
create or replace function public.flowtrack_docs_write(p_put jsonb, p_del jsonb)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare n_put int := 0; n_del int := 0; n_bad int := 0;
begin
  if jsonb_typeof(coalesce(p_put, '[]')) <> 'array' or jsonb_typeof(coalesce(p_del, '[]')) <> 'array' then
    return jsonb_build_object('status', 'bad_request');
  end if;
  select count(*) into n_bad from jsonb_array_elements(coalesce(p_put, '[]')) x
   where not (coalesce(x->>'id', '') ~ '^(tx_|raw_|ac_|ct_|rl_|tr_|meta_)[A-Za-z0-9_.:-]+$' and jsonb_typeof(x->'body') = 'object');
  insert into flowtrack.docs (id, body, deleted, updated_at)
  select distinct on (x->>'id') x->>'id', x->'body', false, clock_timestamp()
    from jsonb_array_elements(coalesce(p_put, '[]')) with ordinality as e(x, n)
   where coalesce(x->>'id', '') ~ '^(tx_|raw_|ac_|ct_|rl_|tr_|meta_)[A-Za-z0-9_.:-]+$' and jsonb_typeof(x->'body') = 'object'
   order by x->>'id', n desc
  on conflict (id) do update set body = excluded.body, deleted = false, updated_at = clock_timestamp();
  get diagnostics n_put = row_count;
  update flowtrack.docs set deleted = true, body = '{}'::jsonb, updated_at = clock_timestamp()
   where id in (select jsonb_array_elements_text(coalesce(p_del, '[]'))) and not deleted;
  get diagnostics n_del = row_count;
  return jsonb_build_object('status', 'ok', 'put', n_put, 'deleted', n_del, 'skipped', n_bad, 'at', clock_timestamp());
end $$;

-- ---------------------------------------------------------------- processing
create or replace function public.flowtrack_proc_lock()
returns boolean language plpgsql security definer set search_path = '' as $$
begin
  update flowtrack.proc_lock set locked_until = now() + interval '60 seconds' where id = 1 and locked_until < now();
  return found;
end $$;

create or replace function public.flowtrack_proc_unlock(p_result jsonb)
returns void language sql security definer set search_path = '' as $$
  update flowtrack.proc_lock set locked_until = '-infinity', last_run_at = now(), last_result = p_result where id = 1;
$$;

-- Pending messages with their arrival time written in Ethiopia time (+03:00).
create or replace function public.flowtrack_inbox_pending(p_limit int)
returns jsonb language sql security definer set search_path = '' as $$
  select coalesce(jsonb_agg(jsonb_build_object(
           'id', id, 'body', body, 'sender', sender,
           'time', coalesce(nullif(device_time, ''), to_char(received_at at time zone 'Africa/Addis_Ababa', 'YYYY-MM-DD"T"HH24:MI:SS') || '+03:00'))
         order by id), '[]'::jsonb)
  from (select * from flowtrack.sms_inbox where imported_at is null order by id limit greatest(1, least(coalesce(p_limit, 100), 500))) s;
$$;

create or replace function public.flowtrack_inbox_mark(p_ids jsonb)
returns int language plpgsql security definer set search_path = '' as $$
declare n int;
begin
  update flowtrack.sms_inbox set imported_at = now()
   where id in (select (jsonb_array_elements_text(coalesce(p_ids, '[]')))::bigint) and imported_at is null;
  get diagnostics n = row_count;
  return n;
end $$;

create or replace function public.flowtrack_status()
returns jsonb language sql security definer set search_path = '' as $$
  select jsonb_build_object(
    'pending', (select count(*) from flowtrack.sms_inbox where imported_at is null),
    'received_total', (select count(*) from flowtrack.sms_inbox),
    'last_received', (select max(received_at) from flowtrack.sms_inbox),
    'last_processed', (select last_run_at from flowtrack.proc_lock where id = 1),
    'last_result', (select last_result from flowtrack.proc_lock where id = 1),
    'key_last_used', (select max(last_used_at) from flowtrack.ingest_tokens where revoked_at is null),
    'has_key', exists (select 1 from flowtrack.ingest_tokens where revoked_at is null));
$$;

-- Replace the phone key (the website generates it; only its hash is stored).
create or replace function public.flowtrack_key_replace(p_new_key text)
returns jsonb language plpgsql security definer set search_path = '' as $$
begin
  if p_new_key !~ '^ft_[0-9a-f]{48}$' then return jsonb_build_object('status', 'bad_key'); end if;
  update flowtrack.ingest_tokens set revoked_at = now() where revoked_at is null;
  insert into flowtrack.ingest_tokens (token_hash, label) values (encode(extensions.digest(p_new_key, 'sha256'), 'hex'), 'iPhone Shortcut');
  return jsonb_build_object('status', 'ok');
end $$;

do $$
declare f text;
begin
  foreach f in array array[
    'flowtrack_auth_set_password(text,text)', 'flowtrack_auth_login(text,text)', 'flowtrack_auth_check(text)',
    'flowtrack_auth_logout(text)', 'flowtrack_auth_state()', 'flowtrack_docs_since(timestamptz)',
    'flowtrack_docs_write(jsonb,jsonb)', 'flowtrack_proc_lock()', 'flowtrack_proc_unlock(jsonb)',
    'flowtrack_inbox_pending(int)', 'flowtrack_inbox_mark(jsonb)', 'flowtrack_status()', 'flowtrack_key_replace(text)']
  loop
    execute format('revoke all on function public.%s from public, anon, authenticated', f);
    execute format('grant execute on function public.%s to service_role', f);
  end loop;
end $$;
