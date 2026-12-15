-- EMERGENCY ROLLBACK SCRIPT FOR SUPABASE CRON & COLLECTOR LOCKS
-- Immediately disables automated Cron, unschedules all radar_*/ashby_* cron jobs,
-- forces all paid/external radar_sources to enabled=false, and clears collector locks.

update public.radar_settings
   set value = 'false'::jsonb,
       updated_at = now()
 where key = 'cron_enabled';

update public.radar_sources
   set enabled = false
 where id in ('apify_bebity', 'himalayas', 'remotive', 'brightdata', 'wellfound');

do $$
declare
  v_job record;
begin
  if to_regclass('cron.job') is not null then
    for v_job in select jobid from cron.job where jobname like 'radar_%' or jobname like 'ashby_%' loop
      perform cron.unschedule(v_job.jobid);
    end loop;
  end if;
end;
$$;

delete from public.radar_collector_locks;
select pg_advisory_unlock_all();
