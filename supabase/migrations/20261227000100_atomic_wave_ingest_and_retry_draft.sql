-- LOCAL MIGRATION DRAFT ONLY — DO NOT APPLY TO LIVE SUPABASE WITHOUT EXPLICIT OWNER APPROVAL
-- Purpose:
-- 1) Provide single-transaction atomic upsert + touch + complete-wave closure RPC
--    (public.radar_ingest_wave_atomic) preserving preferred_source_id ownership protection,
--    so failed/partial scans or DB write errors NEVER close existing jobs and NEVER report 'succeeded'.
-- 2) Add a dedicated public.radar_check_wave_circuit_breaker(..., p_wave) RPC WITHOUT dropping or
--    modifying the existing 2-arg public.radar_check_circuit_breaker(integer, text), guaranteeing
--    100% backward compatibility for legacy Edge Functions (9a833d0) before and after rollback.
-- 3) Does NOT enable cron or modify radar_settings.cron_enabled.

begin;

create or replace function public.radar_ingest_wave_atomic(
  p_run_id uuid,
  p_wave text,
  p_run_key text,
  p_items jsonb,
  p_touch_ids uuid[] default '{}',
  p_close_ids uuid[] default '{}',
  p_returned integer default 0,
  p_state text default 'succeeded',
  p_cost numeric default 0,
  p_metrics jsonb default '{}'
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  r public.radar_collection_runs%rowtype;
  x jsonb;
  j jsonb;
  v_id uuid;
  v_count integer;
  v_touched integer := 0;
  v_closed integer := 0;
begin
  select * into r from public.radar_collection_runs where id = p_run_id for update;
  if not found then
    raise exception 'run not found';
  end if;
  if r.state = 'succeeded' then
    return jsonb_build_object('id', r.id, 'accepted', r.accepted_count, 'replayed', true);
  end if;
  if r.state not in ('starting', 'running', 'ingesting') then
    raise exception 'run cannot ingest in current state: %', r.state;
  end if;
  if jsonb_typeof(p_items) <> 'array'
     or jsonb_array_length(p_items) > 1000
     or p_returned < jsonb_array_length(p_items)
     or p_state not in ('succeeded', 'partial')
     or jsonb_typeof(p_metrics) <> 'object' then
    raise exception 'invalid atomic ingest batch';
  end if;

  -- Safety invariant: NEVER close existing jobs on a partial/incomplete wave!
  if p_state <> 'succeeded' and coalesce(array_length(p_close_ids, 1), 0) > 0 then
    raise exception 'closure forbidden on non-succeeded wave state: %', p_state;
  end if;

  -- 1) Upsert new/updated/reopened items + record observations (preserving preferred_source_id ownership!)
  for x in select value from jsonb_array_elements(p_items) loop
    j := x -> 'job';
    if jsonb_typeof(x -> 'raw') <> 'object'
       or length(coalesce(j ->> 'description', '')) > 150000
       or length(coalesce(j ->> 'identity_key', '')) > 2000 then
      raise exception 'invalid item';
    end if;

    insert into public.radar_jobs (
      identity_key, title, company, location, work_type, source_url, apply_url,
      description, country_restrictions, source_claims, preferred_source_id,
      published_at, expires_at, is_closed, closure_evidence
    )
    values (
      j ->> 'identity_key',
      j ->> 'title',
      j ->> 'company',
      coalesce(j ->> 'location', ''),
      coalesce(j ->> 'work_type', 'unknown'),
      j ->> 'source_url',
      j ->> 'apply_url',
      coalesce(j ->> 'description', ''),
      nullif(j -> 'country_restrictions', 'null'),
      coalesce(j -> 'source_claims', '{}'::jsonb),
      r.source_id,
      (j ->> 'published_at')::timestamptz,
      (j ->> 'expires_at')::timestamptz,
      false,
      null
    )
    on conflict (identity_key) do update set
      last_seen_at = now(),
      title = case
        when radar_jobs.preferred_source_id is null or radar_jobs.preferred_source_id = excluded.preferred_source_id
        then excluded.title else radar_jobs.title
      end,
      company = case
        when radar_jobs.preferred_source_id is null or radar_jobs.preferred_source_id = excluded.preferred_source_id
        then excluded.company else radar_jobs.company
      end,
      location = case
        when radar_jobs.preferred_source_id is null or radar_jobs.preferred_source_id = excluded.preferred_source_id
        then excluded.location else radar_jobs.location
      end,
      work_type = case
        when radar_jobs.preferred_source_id is null or radar_jobs.preferred_source_id = excluded.preferred_source_id
        then excluded.work_type else radar_jobs.work_type
      end,
      source_url = case
        when radar_jobs.preferred_source_id is null or radar_jobs.preferred_source_id = excluded.preferred_source_id
        then excluded.source_url else radar_jobs.source_url
      end,
      apply_url = case
        when radar_jobs.preferred_source_id is null or radar_jobs.preferred_source_id = excluded.preferred_source_id
        then excluded.apply_url else radar_jobs.apply_url
      end,
      description = case
        when radar_jobs.preferred_source_id is null or radar_jobs.preferred_source_id = excluded.preferred_source_id or length(radar_jobs.description) < 300
        then case when excluded.description <> '' then excluded.description else radar_jobs.description end
        else radar_jobs.description
      end,
      published_at = case
        when radar_jobs.preferred_source_id is null or radar_jobs.preferred_source_id = excluded.preferred_source_id
        then coalesce(excluded.published_at, radar_jobs.published_at) else radar_jobs.published_at
      end,
      expires_at = case
        when radar_jobs.preferred_source_id is null or radar_jobs.preferred_source_id = excluded.preferred_source_id
        then excluded.expires_at else radar_jobs.expires_at
      end,
      source_claims = radar_jobs.source_claims || excluded.source_claims,
      is_closed = case
        when radar_jobs.preferred_source_id is null or radar_jobs.preferred_source_id = excluded.preferred_source_id
        then false else radar_jobs.is_closed
      end,
      closure_evidence = case
        when radar_jobs.preferred_source_id is null or radar_jobs.preferred_source_id = excluded.preferred_source_id
        then null else radar_jobs.closure_evidence
      end
    returning id into v_id;

    insert into public.radar_job_observations (job_id, run_id, provider_job_id, raw)
    values (v_id, r.id, x ->> 'provider_job_id', x -> 'raw')
    on conflict (run_id, job_id) do nothing;
  end loop;

  -- 2) Touch unchanged active jobs in bulk (owner-scoped)
  if coalesce(array_length(p_touch_ids, 1), 0) > 0 then
    update public.radar_jobs
       set last_seen_at = now(),
           is_closed = case
             when preferred_source_id is null or preferred_source_id = r.source_id then false
             else is_closed
           end,
           closure_evidence = case
             when preferred_source_id is null or preferred_source_id = r.source_id then null
             else closure_evidence
           end
     where id = any(p_touch_ids);
    get diagnostics v_touched = row_count;
  end if;

  -- 3) Close missing wave jobs ONLY when p_state = 'succeeded' and owned by this wave/source
  if p_state = 'succeeded' and coalesce(array_length(p_close_ids, 1), 0) > 0 then
    update public.radar_jobs
       set is_closed = true,
           closure_evidence = 'missing_in_' || coalesce(p_run_key, r.idempotency_key)
     where id = any(p_close_ids)
       and coalesce(source_claims ->> 'wave', '') = p_wave
       and (preferred_source_id is null or preferred_source_id = r.source_id)
       and not is_closed;
    get diagnostics v_closed = row_count;
  end if;

  select count(*) into v_count from public.radar_job_observations where run_id = r.id;

  update public.radar_collection_runs
     set state = p_state,
         returned_count = p_returned,
         accepted_count = v_count,
         actual_cost_usd = p_cost,
         metrics = p_metrics,
         completed_at = now()
   where id = r.id;

  return jsonb_build_object(
    'id', r.id,
    'state', p_state,
    'accepted', v_count,
    'touched', v_touched,
    'closed', v_closed,
    'returned', p_returned
  );
end;
$$;

revoke all on function public.radar_ingest_wave_atomic(
  uuid, text, text, jsonb, uuid[], uuid[], integer, text, numeric, jsonb
) from public, anon, authenticated;

grant execute on function public.radar_ingest_wave_atomic(
  uuid, text, text, jsonb, uuid[], uuid[], integer, text, numeric, jsonb
) to service_role;

-- Dedicated per-wave circuit breaker RPC (preserves existing 2-arg radar_check_circuit_breaker untouched for rollback safety)
create or replace function public.radar_check_wave_circuit_breaker(
  p_edge_invocations_30d integer default 0,
  p_mode text default 'cron',
  p_wave text default null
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

  -- Count consecutive recent failures SCOPED to p_wave when provided so one broken wave cannot block healthy waves
  if p_wave is not null and length(trim(p_wave)) > 0 then
    select count(*)
      into v_recent_failures
    from (
      select state
      from public.radar_collection_runs
      where coalesce(metrics ->> 'wave', '') = p_wave
         or idempotency_key like ('ats-' || p_wave || '-%')
         or (p_wave = 'wave1' and idempotency_key like 'ashby-wave1-%')
      order by coalesce(started_at, created_at) desc
      limit 3
    ) recent
    where recent.state = 'failed';
  else
    select count(*)
      into v_recent_failures
    from (
      select state
      from public.radar_collection_runs
      order by coalesce(started_at, created_at) desc
      limit 3
    ) recent
    where recent.state = 'failed';
  end if;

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
    'wave', p_wave,
    'cron_enabled', v_cron_enabled,
    'db_bytes', v_db_bytes,
    'paid_sources_enabled', v_paid_enabled,
    'recent_consecutive_failures', v_recent_failures,
    'edge_invocations_30d', coalesce(p_edge_invocations_30d, 0),
    'trip_reasons', to_jsonb(v_reasons)
  );
end;
$$;

revoke all on function public.radar_check_wave_circuit_breaker(integer, text, text) from public, anon, authenticated;
grant execute on function public.radar_check_wave_circuit_breaker(integer, text, text) to service_role;

commit;
