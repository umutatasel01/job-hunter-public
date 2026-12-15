-- Hardens durable collector advisory locks, enables pg_cron/pg_net, and adds Vault-backed Cron dispatcher.
-- Zero hardcoded secrets, tokens, or project URLs (project base URL & secrets are read from Supabase Vault).

create extension if not exists pg_cron with schema pg_catalog;
create extension if not exists pg_net with schema extensions;

create table if not exists public.radar_collector_locks (
  lock_name text primary key,
  locked_at timestamptz not null default now(),
  expires_at timestamptz not null,
  holder text not null default 'collector'
);
alter table public.radar_collector_locks enable row level security;
revoke all on table public.radar_collector_locks from public, anon, authenticated;
grant select, insert, update, delete on table public.radar_collector_locks to service_role;

create or replace function public.radar_acquire_collector_lock(
  p_lock_name text,
  p_stale_minutes integer default 15
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_name text := coalesce(nullif(trim(p_lock_name), ''), 'radar_default_collector');
  v_lock_id bigint := hashtextextended(v_name, 0);
  v_ttl integer := greatest(5, coalesce(p_stale_minutes, 15));
  v_row public.radar_collector_locks%rowtype;
  v_active_runs integer;
begin
  perform pg_advisory_xact_lock(v_lock_id);
  delete from public.radar_collector_locks where lock_name = v_name and expires_at <= now();

  update public.radar_collection_runs
     set state = 'failed',
         completed_at = now(),
         error_code = coalesce(error_code, 'stale_running_timeout_auto_closed')
   where state = 'running'
     and started_at < now() - make_interval(mins => v_ttl);

  select * into v_row from public.radar_collector_locks where lock_name = v_name;
  if found then
    return jsonb_build_object('acquired', false, 'reason', 'advisory_lock_held', 'lock_name', v_name, 'expires_at', v_row.expires_at);
  end if;

  select count(*) into v_active_runs from public.radar_collection_runs where state = 'running';
  if v_active_runs > 0 then
    return jsonb_build_object('acquired', false, 'reason', 'active_run_in_progress', 'active_runs', v_active_runs);
  end if;

  insert into public.radar_collector_locks (lock_name, locked_at, expires_at, holder)
  values (v_name, now(), now() + make_interval(mins => v_ttl), current_user)
  returning * into v_row;

  return jsonb_build_object('acquired', true, 'lock_name', v_name, 'lock_id', v_lock_id, 'expires_at', v_row.expires_at);
end;
$$;

create or replace function public.radar_release_collector_lock(p_lock_name text)
returns boolean
language plpgsql
security definer
set search_path = public
as $$
declare
  v_name text := coalesce(nullif(trim(p_lock_name), ''), 'radar_default_collector');
  v_deleted integer := 0;
begin
  delete from public.radar_collector_locks where lock_name = v_name;
  get diagnostics v_deleted = row_count;
  return v_deleted > 0;
end;
$$;

revoke all on function public.radar_acquire_collector_lock(text, integer) from public, anon, authenticated;
revoke all on function public.radar_release_collector_lock(text) from public, anon, authenticated;
grant execute on function public.radar_acquire_collector_lock(text, integer) to service_role;
grant execute on function public.radar_release_collector_lock(text) to service_role;

create or replace function public.radar_dispatch_cron_wave(p_wave text)
returns jsonb
language plpgsql
security definer
set search_path = public, extensions, vault
as $$
declare
  v_cb jsonb;
  v_s2s text;
  v_anon text;
  v_base text;
  v_url text;
  v_body jsonb;
  v_req_id bigint;
begin
  if current_setting('request.jwt.claim.role', true) is distinct from 'service_role'
     and current_user not in ('postgres', 'supabase_admin') then
    raise exception 'forbidden: service_role or postgres required';
  end if;

  if p_wave not in ('wave1', 'wave2', 'wave3a', 'wave3b', 'wave4') then
    return jsonb_build_object('dispatched', false, 'reason', 'invalid_wave');
  end if;

  v_cb := public.radar_check_circuit_breaker(0, 'cron');
  if coalesce((v_cb->>'allow_run')::boolean, false) is not true then
    return jsonb_build_object('dispatched', false, 'reason', 'circuit_breaker_tripped', 'circuit_breaker', v_cb);
  end if;

  v_s2s := public.radar_get_cron_secret('job_hunter_cron_s2s_secret');
  v_anon := public.radar_get_cron_secret('job_hunter_supabase_anon_jwt');
  v_base := coalesce(public.radar_get_cron_secret('job_hunter_supabase_url'), '');
  if v_s2s is null or length(v_s2s) < 32 or v_anon is null or length(v_anon) < 32 or v_base = '' then
    return jsonb_build_object('dispatched', false, 'reason', 'vault_secrets_missing');
  end if;

  if p_wave = 'wave1' then
    v_url := rtrim(v_base, '/') || '/functions/v1/ashby-wave1-collector';
    v_body := jsonb_build_object('mode', 'cron');
  else
    v_url := rtrim(v_base, '/') || '/functions/v1/ats-wave-collector';
    v_body := jsonb_build_object('wave', p_wave, 'mode', 'cron');
  end if;

  select net.http_post(
    url := v_url,
    headers := jsonb_build_object(
      'Content-Type', 'application/json',
      'Authorization', 'Bearer ' || v_anon,
      'apikey', v_anon,
      'x-cron-secret', v_s2s
    ),
    body := v_body,
    timeout_milliseconds := 55000
  ) into v_req_id;

  return jsonb_build_object('dispatched', true, 'wave', p_wave, 'http_request_id', v_req_id, 'circuit_breaker', v_cb);
end;
$$;

revoke all on function public.radar_dispatch_cron_wave(text) from public, anon, authenticated;
grant execute on function public.radar_dispatch_cron_wave(text) to service_role;
