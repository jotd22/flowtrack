-- Store one SMS (idempotent) and report a likely transfer between own accounts.
create or replace function public.flowtrack_ingest(p_key text, p_body text, p_sender text, p_device_time text, p_preview jsonb)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_hash text := encode(extensions.digest(coalesce(p_key, ''), 'sha256'), 'hex');
  v_norm text := lower(regexp_replace(btrim(coalesce(p_body, '')), '\s+', ' ', 'g'));
  v_id bigint;
  v_match jsonb;
begin
  if not exists (select 1 from flowtrack.ingest_tokens where token_hash = v_hash and revoked_at is null) then
    return jsonb_build_object('status', 'unauthorized');
  end if;
  update flowtrack.ingest_tokens set last_used_at = now() where token_hash = v_hash;
  if char_length(v_norm) < 10 then return jsonb_build_object('status', 'empty'); end if;
  insert into flowtrack.sms_inbox (body, body_hash, sender, device_time, token_hash, preview)
  values (btrim(p_body), encode(extensions.digest(v_norm, 'sha256'), 'hex'), left(p_sender, 100), left(p_device_time, 64), v_hash, p_preview)
  on conflict (body_hash) do nothing
  returning id into v_id;
  if v_id is not null and p_preview ? 'amount' and p_preview->>'amount' is not null then
    select jsonb_build_object('provider', i.preview->>'provider', 'direction', i.preview->>'direction') into v_match
      from flowtrack.sms_inbox i
     where i.id <> v_id and i.received_at > now() - interval '2 hours'
       and i.preview->>'amount' = p_preview->>'amount'
       and i.preview->>'direction' is distinct from p_preview->>'direction'
       and i.preview->>'provider' is distinct from p_preview->>'provider'
     order by i.id desc limit 1;
  end if;
  return jsonb_build_object('status', case when v_id is null then 'duplicate' else 'stored' end, 'id', v_id, 'transfer_match', v_match);
end $$;

-- Daily / weekly summary for the evening phone alert (Ethiopia time).
create or replace function public.flowtrack_summary(p_key text, p_period text)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_hash text := encode(extensions.digest(coalesce(p_key, ''), 'sha256'), 'hex');
  v_tz text := 'Africa/Addis_Ababa';
  v_from timestamptz;
  r record;
begin
  if not exists (select 1 from flowtrack.ingest_tokens where token_hash = v_hash and revoked_at is null) then
    return jsonb_build_object('status', 'unauthorized');
  end if;
  update flowtrack.ingest_tokens set last_used_at = now() where token_hash = v_hash;
  v_from := (case when p_period = 'week' then date_trunc('week', now() at time zone v_tz)
                  else date_trunc('day', now() at time zone v_tz) end) at time zone v_tz;
  select count(*) as n,
         coalesce(sum((preview->>'amount')::numeric) filter (where preview->>'direction' = 'in'), 0) as money_in,
         coalesce(sum(coalesce((preview->>'total')::numeric, (preview->>'amount')::numeric)) filter (where preview->>'direction' = 'out'), 0) as money_out,
         coalesce(sum((preview->>'charges')::numeric), 0) as charges,
         count(*) filter (where preview->>'amount' is null or (preview->>'confidence')::numeric < 0.8) as to_review,
         count(*) filter (where imported_at is null) as not_imported
    into r from flowtrack.sms_inbox where received_at >= v_from;
  return jsonb_build_object('status', 'ok', 'period', coalesce(p_period, 'today'), 'count', r.n, 'money_in', r.money_in,
    'money_out', r.money_out, 'charges', r.charges, 'to_review', r.to_review, 'not_imported', r.not_imported);
end $$;

revoke all on function public.flowtrack_ingest(text, text, text, text, jsonb) from public, anon, authenticated;
grant execute on function public.flowtrack_ingest(text, text, text, text, jsonb) to service_role;
revoke all on function public.flowtrack_summary(text, text) from public, anon, authenticated;
grant execute on function public.flowtrack_summary(text, text) to service_role;
