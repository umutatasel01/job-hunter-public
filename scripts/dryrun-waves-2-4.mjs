// Read-only local dry-run feasibility check for Waves 2-4 (25 remaining official ATS boards).
// ZERO Supabase writes, ZERO production deployment, ZERO paid calls.
import {
  collectBoard,
  isEligibleLocation,
  isEligibleRole,
  isFreshRevision,
} from '../supabase/functions/_shared/ats-boards.mjs';
import { estimateFreeTierMonthlyBudget, WAVES } from '../supabase/functions/_shared/ats-waves-config.mjs';

const targetWaves = ['wave2', 'wave3a', 'wave3b', 'wave4'];
const summary = [];

for (const wKey of targetWaves) {
  const wave = WAVES[wKey];
  const waveStart = Date.now();
  let ok = 0;
  let failed = 0;
  let rawTotal = 0;
  let eligibleTotal = 0;
  const eligibleSamples = [];
  const errors = [];

  for (const board of wave.boards) {
    const t0 = Date.now();
    try {
      const jobs = await collectBoard(board, { timeoutMs: 12000, maxPages: 6 });
      ok++;
      rawTotal += jobs.length;
      for (const j of jobs) {
        if (isEligibleLocation(j.location) && isFreshRevision(j.revision) && isEligibleRole(j.title, j.department).ok) {
          eligibleTotal++;
          eligibleSamples.push(`${j.company} — ${j.title} (${j.location})`);
        }
      }
      console.log(`  [OK] ${wKey} | ${board.provider}/${board.slug} | raw=${jobs.length} | ${Date.now() - t0}ms`);
    } catch (err) {
      failed++;
      errors.push(`${board.company} (${board.provider}/${board.slug}): ${err.code || err.message}`);
      console.log(`  [ERR] ${wKey} | ${board.provider}/${board.slug} | ${err.code || err.message}`);
    }
  }
  summary.push({
    wave: wave.name,
    boards: wave.boards.length,
    ok,
    failed,
    rawTotal,
    eligibleTotal,
    elapsedMs: Date.now() - waveStart,
    eligibleSamples,
    errors,
  });
}

console.log('\n=== WAVES 2-4 LIVE DRY-RUN SUMMARY (READ-ONLY, 0 PROD WRITES) ===');
console.log(JSON.stringify(summary, null, 2));
console.log('\n=== ESTIMATED FREE-TIER MONTHLY BUDGET (31 BOARDS, 1 RUN/DAY, ESTIMATE ONLY) ===');
console.log(JSON.stringify(estimateFreeTierMonthlyBudget({ runsPerDay: 1, waveFunctions: 5 }), null, 2));
