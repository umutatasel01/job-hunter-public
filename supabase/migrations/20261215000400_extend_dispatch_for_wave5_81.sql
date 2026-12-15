-- Extend public.radar_dispatch_cron_wave allowlist to cover Waves 5A-5E (total 81 automated ATS/RSS sources).
-- Uses Vault secret 'job_hunter_supabase_url' and 'job_hunter_cron_secret' (zero hardcoded secrets or project URLs).

CREATE OR REPLACE FUNCTION public.radar_dispatch_cron_wave(p_wave text)
RETURNS bigint
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, vault, net
AS $$
DECLARE
  v_url text;
  v_secret text;
  v_fn text;
  v_req_id bigint;
  v_cron_enabled boolean;
BEGIN
  IF p_wave NOT IN (
    'wave1', 'wave2', 'wave3a', 'wave3b', 'wave4',
    'wave5a', 'wave5b', 'wave5c', 'wave5d', 'wave5e'
  ) THEN
    RAISE EXCEPTION 'Invalid wave identifier: %', p_wave;
  END IF;

  SELECT COALESCE((value)::boolean, false)
    INTO v_cron_enabled
    FROM public.radar_settings
   WHERE key = 'cron_enabled';

  IF NOT COALESCE(v_cron_enabled, false) THEN
    RETURN -1;
  END IF;

  SELECT decrypted_secret INTO v_url
    FROM vault.decrypted_secrets
   WHERE name = 'job_hunter_supabase_url'
   LIMIT 1;

  SELECT decrypted_secret INTO v_secret
    FROM vault.decrypted_secrets
   WHERE name = 'job_hunter_cron_secret'
   LIMIT 1;

  IF v_url IS NULL OR v_secret IS NULL THEN
    RAISE EXCEPTION 'Missing Vault S2S configuration (job_hunter_supabase_url / job_hunter_cron_secret)';
  END IF;

  v_fn := CASE WHEN p_wave = 'wave1' THEN 'ashby-wave1-collector' ELSE 'ats-wave-collector' END;

  SELECT net.http_post(
    url := rtrim(v_url, '/') || '/functions/v1/' || v_fn,
    headers := jsonb_build_object(
      'Content-Type', 'application/json',
      'x-cron-secret', v_secret
    ),
    body := jsonb_build_object(
      'wave', p_wave,
      'mode', 'cron',
      'trigger', 'pg_cron'
    ),
    timeout_milliseconds := 55000
  ) INTO v_req_id;

  RETURN v_req_id;
END;
$$;

REVOKE ALL ON FUNCTION public.radar_dispatch_cron_wave(text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.radar_dispatch_cron_wave(text) TO service_role;
