-- Production-hardened Supabase Cron security & multi-wave ATS registry migration.
-- Cron stays OFF by default (cron_enabled = false). Paid/external sources stay disabled.

-- 1) Register remaining official free public ATS providers (enabled = false, zero paid actors)
insert into public.radar_sources (id, label, method, stage, enabled, config)
values
  ('smartrecruiters', 'SmartRecruiters company boards', 'company_board_json', 'planned', false, '{"companies":[]}'),
  ('recruitee', 'Recruitee company boards', 'company_board_json', 'planned', false, '{"companies":[]}'),
  ('workable', 'Workable company boards', 'company_board_json', 'planned', false, '{"companies":[]}'),
  ('breezy', 'Breezy HR company boards', 'company_board_json', 'planned', false, '{"companies":[]}')
on conflict (id) do nothing;

-- Enforce paid/external actors remain strictly disabled
update public.radar_sources
   set enabled = false
 where id in ('apify_bebity', 'himalayas', 'remotive', 'brightdata', 'wellfound');

-- 2) Default kill-switch & Free-tier circuit breaker settings (Cron OFF by default)
insert into public.radar_settings (key, value)
values
  ('cron_enabled', 'false'::jsonb),
  ('cron_circuit_breaker_config', jsonb_build_object(
    'max_db_bytes', 419430400,
    'max_edge_invocations_30d', 400000,
    'max_consecutive_failures', 3,
    'max_enabled_paid_sources', 0
  ))
on conflict (key) do nothing;

-- 3) Vault S2S secret lookup (service_role only; fails closed if Vault secret absent)
create or replace function public.radar_get_cron_secret(p_secret_name text default 'job_hunter_cron_s2s_secret')
returns text
language plpgsql
security definer
set search_path = public, vault
as $$
declare
  v_secret text;
begin
  if current_setting('request.jwt.claim.role', true) is distinct from 'service_role'
     and current_user not in ('postgres', 'supabase_admin') then
    raise exception 'forbidden: service_role required';
  end if;

  if to_regclass('vault.decrypted_secrets') is null then
    return null;
  end if;

  select decrypted_secret
    into v_secret
  from vault.decrypted_secrets
  where name = p_secret_name
  limit 1;

  return v_secret;
end;
$$;

revoke all on function public.radar_get_cron_secret(text) from public, anon, authenticated;
grant execute on function public.radar_get_cron_secret(text) to service_role;

-- 4) Advisory lock + concurrency guard (prevents overlapping collector runs)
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
  v_lock_id bigint := hashtextextended(coalesce(p_lock_name, 'radar_default_collector'), 0);
  v_locked boolean;
  v_active_runs integer;
begin
  v_locked := pg_try_advisory_lock(v_lock_id);
  if not v_locked then
    return jsonb_build_object('acquired', false, 'reason', 'advisory_lock_held', 'lock_id', v_lock_id);
  end if;

  -- Auto-close any crashed runs older than TTL so they cannot deadlock future runs
  update public.radar_collection_runs
     set state = 'failed',
         completed_at = now(),
         error_code = coalesce(error_code, 'stale_running_timeout_auto_closed')
   where state = 'running'
     and started_at < now() - make_interval(mins => greatest(5, coalesce(p_stale_minutes, 15)));

  select count(*)
    into v_active_runs
  from public.radar_collection_runs
  where state = 'running';

  if v_active_runs > 0 then
    perform pg_advisory_unlock(v_lock_id);
    return jsonb_build_object('acquired', false, 'reason', 'active_run_in_progress', 'active_runs', v_active_runs);
  end if;

  return jsonb_build_object('acquired', true, 'lock_id', v_lock_id);
end;
$$;

create or replace function public.radar_release_collector_lock(p_lock_name text)
returns boolean
language plpgsql
security definer
set search_path = public
as $$
declare
  v_lock_id bigint := hashtextextended(coalesce(p_lock_name, 'radar_default_collector'), 0);
begin
  return pg_advisory_unlock(v_lock_id);
end;
$$;

revoke all on function public.radar_acquire_collector_lock(text, integer) from public, anon, authenticated;
revoke all on function public.radar_release_collector_lock(text) from public, anon, authenticated;
grant execute on function public.radar_acquire_collector_lock(text, integer) to service_role;
grant execute on function public.radar_release_collector_lock(text) to service_role;

-- 5) Circuit breaker & Free-tier cost/quota check (accepts p_mode='cron' or 'manual')
create or replace function public.radar_check_circuit_breaker(
  p_edge_invocations_30d integer default 0,
  p_mode text default 'cron'
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_cron_enabled boolean := false;
  v_db_bytes bigint := pg_database_size(current_database());
  v_paid_enabled integer := 0;
  v_recent_failures integer := 0;
  v_reasons text[] := array[]::text[];
begin
  select coalesce((value #>> '{}')::boolean, false)
    into v_cron_enabled
  from public.radar_settings
  where key = 'cron_enabled';

  select count(*)
    into v_paid_enabled
  from public.radar_sources
  where enabled = true
    and id in ('apify_bebity', 'himalayas', 'remotive', 'brightdata', 'wellfound');

  select count(*)
    into v_recent_failures
  from (
    select state
    from public.radar_collection_runs
    order by started_at desc
    limit 3
  ) recent
  where recent.state = 'failed';

  if coalesce(p_mode, 'cron') = 'cron' and not v_cron_enabled then
    v_reasons := array_append(v_reasons, 'cron_kill_switch_off');
  end if;
  if v_paid_enabled > 0 then
    v_reasons := array_append(v_reasons, 'paid_sources_enabled');
  end if;
  if v_db_bytes >= 419430400 then
    v_reasons := array_append(v_reasons, 'db_quota_80pct_exceeded');
  end if;
  if coalesce(p_edge_invocations_30d, 0) >= 400000 then
    v_reasons := array_append(v_reasons, 'edge_quota_80pct_exceeded');
  end if;
  if v_recent_failures >= 3 then
    v_reasons := array_append(v_reasons, 'consecutive_failures_limit');
  end if;

  return jsonb_build_object(
    'allow_run', coalesce(array_length(v_reasons, 1), 0) = 0,
    'mode', coalesce(p_mode, 'cron'),
    'cron_enabled', v_cron_enabled,
    'db_bytes', v_db_bytes,
    'paid_sources_enabled', v_paid_enabled,
    'recent_consecutive_failures', v_recent_failures,
    'edge_invocations_30d', coalesce(p_edge_invocations_30d, 0),
    'trip_reasons', to_jsonb(v_reasons)
  );
end;
$$;

revoke all on function public.radar_check_circuit_breaker(integer, text) from public, anon, authenticated;
grant execute on function public.radar_check_circuit_breaker(integer, text) to service_role;
