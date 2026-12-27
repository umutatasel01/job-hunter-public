-- Real PostgreSQL runtime verification for 20261227000100_atomic_wave_ingest_and_retry_draft.sql
-- Verifies: atomic upsert+touch+close, full transaction rollback on error, preferred_source_id ownership,
-- closure forbidden on partial state, idempotency replay, legacy 2-arg circuit breaker preserved,
-- per-wave circuit breaker isolation, and strict RLS/service_role privilege enforcement.

\set ON_ERROR_STOP on

-- Ensure test sources exist
insert into public.radar_sources (id, label, method, stage, enabled)
values
  ('ashby', 'Ashby test', 'company_board_json', 'active', true),
  ('greenhouse', 'Greenhouse test', 'company_board_json', 'active', true),
  ('lever', 'Lever test', 'company_board_json', 'active', true)
on conflict (id) do nothing;

-- 1) Privilege check: anon and authenticated MUST NOT have EXECUTE on new RPCs; service_role MUST
do $$
begin
  if has_function_privilege('anon', 'public.radar_ingest_wave_atomic(uuid,text,text,jsonb,uuid[],uuid[],integer,text,numeric,jsonb)', 'execute') then
    raise exception 'FAIL: anon can execute radar_ingest_wave_atomic';
  end if;
  if has_function_privilege('authenticated', 'public.radar_ingest_wave_atomic(uuid,text,text,jsonb,uuid[],uuid[],integer,text,numeric,jsonb)', 'execute') then
    raise exception 'FAIL: authenticated can execute radar_ingest_wave_atomic';
  end if;
  if not has_function_privilege('service_role', 'public.radar_ingest_wave_atomic(uuid,text,text,jsonb,uuid[],uuid[],integer,text,numeric,jsonb)', 'execute') then
    raise exception 'FAIL: service_role cannot execute radar_ingest_wave_atomic';
  end if;
  if has_function_privilege('anon', 'public.radar_check_wave_circuit_breaker(integer,text,text)', 'execute') then
    raise exception 'FAIL: anon can execute radar_check_wave_circuit_breaker';
  end if;
  if not has_function_privilege('service_role', 'public.radar_check_wave_circuit_breaker(integer,text,text)', 'execute') then
    raise exception 'FAIL: service_role cannot execute radar_check_wave_circuit_breaker';
  end if;
  -- Verify legacy 2-arg radar_check_circuit_breaker(integer, text) is STILL intact!
  if to_regprocedure('public.radar_check_circuit_breaker(integer,text)') is null then
    raise exception 'FAIL: legacy 2-arg radar_check_circuit_breaker was dropped';
  end if;
  raise notice 'PASS: privileges and legacy 2-arg circuit breaker preserved';
end $$;

-- 2) Atomic upsert + touch + complete-wave closure + idempotency replay
do $$
declare
  v_run1 uuid;
  v_run2 uuid;
  v_job_keep uuid;
  v_job_close uuid;
  v_res jsonb;
  v_replay jsonb;
begin
  -- Seed two existing wave2 jobs owned by greenhouse
  insert into public.radar_jobs (identity_key, title, company, location, source_url, apply_url, description, source_claims, preferred_source_id, is_closed)
  values
    ('ats:greenhouse:wolt:keep1', 'Product Intern', 'Wolt', 'Istanbul', 'https://boards.greenhouse.io/wolt/jobs/keep1', 'https://boards.greenhouse.io/wolt/jobs/keep1', 'desc', '{"wave":"wave2"}'::jsonb, 'greenhouse', false),
    ('ats:greenhouse:wolt:close1', 'Old Intern', 'Wolt', 'Istanbul', 'https://boards.greenhouse.io/wolt/jobs/close1', 'https://boards.greenhouse.io/wolt/jobs/close1', 'desc', '{"wave":"wave2"}'::jsonb, 'greenhouse', false);

  select id into v_job_keep from public.radar_jobs where identity_key = 'ats:greenhouse:wolt:keep1';
  select id into v_job_close from public.radar_jobs where identity_key = 'ats:greenhouse:wolt:close1';

  insert into public.radar_collection_runs (source_id, idempotency_key, scheduled_for, started_at, state, reserved_cost_usd)
  values ('greenhouse', 'ats-wave2-cron:2026-12-27', now(), now(), 'running', 0)
  returning id into v_run1;

  v_res := public.radar_ingest_wave_atomic(
    v_run1,
    'wave2',
    'ats-wave2-cron:2026-12-27',
    jsonb_build_array(jsonb_build_object(
      'provider_job_id', 'new1',
      'raw', jsonb_build_object('id', 'new1'),
      'job', jsonb_build_object(
        'identity_key', 'ats:greenhouse:wolt:new1',
        'title', 'Growth Intern',
        'company', 'Wolt',
        'location', 'Istanbul',
        'work_type', 'onsite',
        'source_url', 'https://boards.greenhouse.io/wolt/jobs/new1',
        'apply_url', 'https://boards.greenhouse.io/wolt/jobs/new1',
        'description', 'New growth intern role',
        'source_claims', jsonb_build_object('wave', 'wave2')
      )
    )),
    array[v_job_keep],
    array[v_job_close],
    3,
    'succeeded',
    0,
    jsonb_build_object('wave', 'wave2')
  );

  if (v_res ->> 'accepted')::int <> 1 or (v_res ->> 'touched')::int <> 1 or (v_res ->> 'closed')::int <> 1 then
    raise exception 'FAIL: unexpected atomic ingest counts: %', v_res;
  end if;
  if not (select is_closed from public.radar_jobs where id = v_job_close) then
    raise exception 'FAIL: v_job_close was not closed';
  end if;
  if (select is_closed from public.radar_jobs where id = v_job_keep) then
    raise exception 'FAIL: v_job_keep was unexpectedly closed';
  end if;

  -- Idempotency replay on succeeded run
  v_replay := public.radar_ingest_wave_atomic(v_run1, 'wave2', 'ats-wave2-cron:2026-12-27', '[]'::jsonb, '{}', '{}', 0, 'succeeded', 0, '{}'::jsonb);
  if coalesce((v_replay ->> 'replayed')::boolean, false) <> true then
    raise exception 'FAIL: expected replayed=true, got %', v_replay;
  end if;

  -- 3) Partial state MUST reject non-empty close_ids and leave DB untouched
  insert into public.radar_collection_runs (source_id, idempotency_key, scheduled_for, started_at, state, reserved_cost_usd)
  values ('greenhouse', 'ats-wave2-cron:2026-12-28', now(), now(), 'running', 0)
  returning id into v_run2;

  begin
    perform public.radar_ingest_wave_atomic(v_run2, 'wave2', 'ats-wave2-cron:2026-12-28', '[]'::jsonb, '{}', array[v_job_keep], 1, 'partial', 0, '{}'::jsonb);
    raise exception 'FAIL: partial state with close_ids should have failed';
  exception when others then
    if sqlerrm not like '%closure forbidden on non-succeeded wave state%' then
      raise exception 'FAIL: unexpected error on partial closure: %', sqlerrm;
    end if;
  end;

  if (select is_closed from public.radar_jobs where id = v_job_keep) then
    raise exception 'FAIL: v_job_keep closed despite rejected partial state';
  end if;
  raise notice 'PASS: atomic upsert/touch/close, replay idempotency, and partial closure guard';
end $$;

-- 4) Full transaction rollback on invalid item mid-batch
do $$
declare
  v_run uuid;
  v_before_count integer;
  v_after_count integer;
begin
  select count(*) into v_before_count from public.radar_jobs;
  insert into public.radar_collection_runs (source_id, idempotency_key, scheduled_for, started_at, state, reserved_cost_usd)
  values ('greenhouse', 'ats-wave2-rollback-test', now(), now(), 'running', 0)
  returning id into v_run;

  begin
    perform public.radar_ingest_wave_atomic(
      v_run,
      'wave2',
      'ats-wave2-rollback-test',
      jsonb_build_array(
        jsonb_build_object(
          'provider_job_id', 'ok-before-fail',
          'raw', jsonb_build_object('id', 'ok-before-fail'),
          'job', jsonb_build_object(
            'identity_key', 'ats:greenhouse:wolt:rollback-canary',
            'title', 'Canary Intern',
            'company', 'Wolt',
            'location', 'Istanbul',
            'source_url', 'https://boards.greenhouse.io/wolt/jobs/canary',
            'apply_url', 'https://boards.greenhouse.io/wolt/jobs/canary',
            'description', 'canary'
          )
        ),
        jsonb_build_object(
          'provider_job_id', 'bad-item',
          'raw', 'not-an-object',
          'job', jsonb_build_object('identity_key', 'bad')
        )
      ),
      '{}',
      '{}',
      2,
      'succeeded',
      0,
      '{}'::jsonb
    );
    raise exception 'FAIL: invalid second item should have aborted transaction';
  exception when others then
    if sqlerrm not like '%invalid item%' then
      raise exception 'FAIL: unexpected rollback error: %', sqlerrm;
    end if;
  end;

  select count(*) into v_after_count from public.radar_jobs;
  if v_after_count <> v_before_count then
    raise exception 'FAIL: canary row was NOT rolled back (% -> %)', v_before_count, v_after_count;
  end if;
  if (select state from public.radar_collection_runs where id = v_run) <> 'running' then
    raise exception 'FAIL: run state changed despite rollback';
  end if;
  raise notice 'PASS: full transaction rollback on mid-batch error';
end $$;

-- 5) preferred_source_id ownership protection (lever run CANNOT overwrite greenhouse-owned job)
do $$
declare
  v_run uuid;
  v_title text;
  v_closed boolean;
  v_job_id uuid;
begin
  select id into v_job_id from public.radar_jobs where identity_key = 'ats:greenhouse:wolt:keep1';
  insert into public.radar_collection_runs (source_id, idempotency_key, scheduled_for, started_at, state, reserved_cost_usd)
  values ('lever', 'ats-wave3a-ownership-test', now(), now(), 'running', 0)
  returning id into v_run;

  perform public.radar_ingest_wave_atomic(
    v_run,
    'wave2',
    'ats-wave3a-ownership-test',
    jsonb_build_array(jsonb_build_object(
      'provider_job_id', 'keep1',
      'raw', jsonb_build_object('id', 'keep1'),
      'job', jsonb_build_object(
        'identity_key', 'ats:greenhouse:wolt:keep1',
        'title', 'HIJACKED TITLE',
        'company', 'Wolt',
        'location', 'Istanbul',
        'source_url', 'https://boards.greenhouse.io/wolt/jobs/keep1',
        'apply_url', 'https://boards.greenhouse.io/wolt/jobs/keep1',
        'description', 'hijack'
      )
    )),
    '{}',
    array[v_job_id],
    1,
    'succeeded',
    0,
    '{}'::jsonb
  );

  select title, is_closed into v_title, v_closed from public.radar_jobs where id = v_job_id;
  if v_title <> 'Product Intern' or v_closed <> false then
    raise exception 'FAIL: preferred_source_id ownership violated (title=%, closed=%)', v_title, v_closed;
  end if;
  raise notice 'PASS: preferred_source_id ownership protection';
end $$;

-- 6) Per-wave circuit breaker isolation (3 wave2 failures MUST NOT block wave1)
do $$
declare
  v_cb_w2 jsonb;
  v_cb_w1 jsonb;
  v_cb_legacy jsonb;
begin
  insert into public.radar_collection_runs (source_id, idempotency_key, scheduled_for, started_at, state, reserved_cost_usd, metrics)
  values
    ('greenhouse', 'ats-wave2-cron:2026-12-29', now() - interval '3 minutes', now() - interval '3 minutes', 'failed', 0, '{"wave":"wave2"}'::jsonb),
    ('greenhouse', 'ats-wave2-cron:2026-12-29:retry-1', now() - interval '2 minutes', now() - interval '2 minutes', 'failed', 0, '{"wave":"wave2"}'::jsonb),
    ('greenhouse', 'ats-wave2-cron:2026-12-29:retry-2', now() - interval '1 minute', now() - interval '1 minute', 'failed', 0, '{"wave":"wave2"}'::jsonb);

  v_cb_w2 := public.radar_check_wave_circuit_breaker(0, 'manual', 'wave2');
  v_cb_w1 := public.radar_check_wave_circuit_breaker(0, 'manual', 'wave1');
  v_cb_legacy := public.radar_check_circuit_breaker(0, 'manual');

  if (v_cb_w2 ->> 'allow_run')::boolean <> false then
    raise exception 'FAIL: wave2 should be tripped after 3 failures: %', v_cb_w2;
  end if;
  if (v_cb_w1 ->> 'allow_run')::boolean <> true then
    raise exception 'FAIL: healthy wave1 was wrongly locked by wave2 failures: %', v_cb_w1;
  end if;
  if v_cb_legacy is null then
    raise exception 'FAIL: legacy 2-arg radar_check_circuit_breaker failed';
  end if;
  raise notice 'PASS: per-wave circuit breaker isolation and legacy 2-arg compatibility';
end $$;
