-- Schedules 5 daily ATS waves at 07:00, 07:02, 07:04, 07:06, 07:08 Europe/Istanbul (04:00-04:08 UTC).
-- Zero plaintext secrets in cron.job; paid/external radar_sources remain enabled=false.

update public.radar_settings
   set value = 'true'::jsonb,
       updated_at = now()
 where key = 'cron_enabled';

do $$
declare v_job record;
begin
  for v_job in select jobid from cron.job where jobname like 'radar_07%' loop
    perform cron.unschedule(v_job.jobid);
  end loop;
end $$;

select cron.schedule('radar_0700_wave1_ashby', '0 4 * * *', $$select public.radar_dispatch_cron_wave('wave1');$$);
select cron.schedule('radar_0702_wave2_greenhouse', '2 4 * * *', $$select public.radar_dispatch_cron_wave('wave2');$$);
select cron.schedule('radar_0704_wave3a_lever', '4 4 * * *', $$select public.radar_dispatch_cron_wave('wave3a');$$);
select cron.schedule('radar_0706_wave3b_smartrecruiters', '6 4 * * *', $$select public.radar_dispatch_cron_wave('wave3b');$$);
select cron.schedule('radar_0708_wave4_other', '8 4 * * *', $$select public.radar_dispatch_cron_wave('wave4');$$);
