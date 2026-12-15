-- Schedule Waves 5A-5E (50 verified free ATS/RSS sources) at 04:10-04:18 UTC (07:10-07:18 Europe/Istanbul).
-- Preserves Waves 1-4 (04:00-04:08 UTC / 07:00-07:08 TR) untouched.
-- Total automated production coverage: 81 free ATS/RSS sources across 10 isolated daily waves.

DO $$
DECLARE
  v_jobs jsonb := '[
    {"name": "radar_0710_wave5a_ashby_gh",        "schedule": "10 4 * * *", "wave": "wave5a"},
    {"name": "radar_0712_wave5b_lever",           "schedule": "12 4 * * *", "wave": "wave5b"},
    {"name": "radar_0714_wave5c_workable",        "schedule": "14 4 * * *", "wave": "wave5c"},
    {"name": "radar_0716_wave5d_breezy_recruitee","schedule": "16 4 * * *", "wave": "wave5d"},
    {"name": "radar_0718_wave5e_sr_rss_xml",      "schedule": "18 4 * * *", "wave": "wave5e"}
  ]'::jsonb;
  v_item jsonb;
  v_existing_id bigint;
BEGIN
  FOR v_item IN SELECT * FROM jsonb_array_elements(v_jobs) LOOP
    SELECT jobid INTO v_existing_id FROM cron.job WHERE jobname = v_item->>'name';
    IF v_existing_id IS NOT NULL THEN
      PERFORM cron.unschedule(v_existing_id);
    END IF;
    PERFORM cron.schedule(
      v_item->>'name',
      v_item->>'schedule',
      format('select public.radar_dispatch_cron_wave(%L);', v_item->>'wave')
    );
  END LOOP;
END;
$$;
