import test from 'node:test';
import assert from 'node:assert/strict';
import {
  ALL_31_ATS_BOARDS,
  estimateFreeTierMonthlyBudget,
  REMAINING_25_WAVES_2_4,
  validateWaveConfig,
  WAVES,
} from '../supabase/functions/_shared/ats-waves-config.mjs';
import { collectBoard, isEligibleLocation, isEligibleRole } from '../supabase/functions/_shared/ats-boards.mjs';
import { runWithBackoffAndIsolation } from '../supabase/functions/_shared/cron-guards.mjs';

test('Waves 2-4 cover exactly 25 remaining ATS boards (31 total) with zero duplicates or paid providers', () => {
  assert.equal(WAVES.wave1.boards.length, 6);
  assert.equal(WAVES.wave2.boards.length, 8);
  assert.equal(WAVES.wave3a.boards.length, 7);
  assert.equal(WAVES.wave3b.boards.length, 5);
  assert.equal(WAVES.wave4.boards.length, 5);
  assert.equal(REMAINING_25_WAVES_2_4.length, 25);
  assert.equal(ALL_31_ATS_BOARDS.length, 31);
  const v = validateWaveConfig(ALL_31_ATS_BOARDS);
  assert.equal(v.valid, true);
  assert.equal(v.uniqueKeys, 31);
  // Confirm Waves 2-4 are marked not deployed yet
  assert.equal(WAVES.wave2.deployed, false);
  assert.equal(WAVES.wave3a.deployed, false);
  assert.equal(WAVES.wave3b.deployed, false);
  assert.equal(WAVES.wave4.deployed, false);
});

test('All Waves 2-4 adapters normalize mock official payloads and enforce profile/location filters cleanly', async () => {
  const mockByProvider = {
    greenhouse: { jobs: [{ id: 'g1', title: 'Business Analytics Intern', location: { name: 'Istanbul' }, absolute_url: 'https://boards.greenhouse.io/wolt/jobs/1', updated_at: '2026-12-01' }], meta: { total: 1 } },
    lever: [{ id: 'l1', text: 'Product & Marketing Career Days 2027', categories: { location: 'Istanbul', department: 'Product' }, hostedUrl: 'https://jobs.lever.co/dreamgames/1', updatedAt: '2026-11-11' }],
    smartrecruiters: { content: [{ id: 's1', name: 'Marketing Intern', location: { city: 'Istanbul', country: 'tr' }, releasedDate: '2026-12-01' }], totalFound: 1 },
    smartrecruiters_tr: { content: [{ id: 's2', name: 'Smart Start Business Analyst', location: { city: 'Istanbul', country: 'tr' }, releasedDate: '2026-12-02' }], totalFound: 1 },
    recruitee: { offers: [{ id: 'r1', title: 'Growth Intern', city: 'Istanbul', country: 'Turkey', careers_url: 'https://obilet.recruitee.com/o/growth-intern', published_at: '2026-12-01' }] },
    workable: { jobs: [{ shortcode: 'w1', title: 'Commercial Operations Intern', city: 'Istanbul', country: 'Turkey', url: 'https://apply.workable.com/j/w1', published_on: '2026-12-01' }] },
    breezy: [{ id: 'b1', name: 'Product Intern', location: { name: 'Istanbul' }, url: 'https://fugo-games.breezy.hr/p/b1', published_date: '2026-12-01' }],
  };

  const res = await runWithBackoffAndIsolation(
    REMAINING_25_WAVES_2_4,
    async (board) => collectBoard(board, {
      fetchImpl: async () => ({ status: 200, json: async () => mockByProvider[board.provider] }),
    }),
    { maxRetries: 0 },
  );
  assert.equal(res.state, 'succeeded');
  assert.equal(res.okCount, 25);
  assert.equal(res.failedCount, 0);
  assert.equal(res.paidCalls, 0);
  for (const br of res.boardResults) {
    assert.equal(br.jobs.length, 1);
    assert.equal(isEligibleLocation(br.jobs[0].location), true);
    assert.equal(isEligibleRole(br.jobs[0].title, br.jobs[0].department).ok, true);
  }
});

test('Estimated Free-tier monthly budget stays far below Supabase Free limits', () => {
  const est = estimateFreeTierMonthlyBudget({ runsPerDay: 1, waveFunctions: 5 });
  assert.equal(est.is_estimate, true);
  assert.equal(est.paid_api_calls_per_month, 0);
  assert.equal(est.estimated_cost_usd, 0);
  assert.ok(est.edge_pct_of_500k_limit < 1, 'Edge invocations must remain <1% of Free limit');
  assert.ok(est.db_growth_mb_per_month < 5, 'Monthly DB growth must remain <5 MB');
  assert.ok(est.egress_pct_of_5gb_limit < 1, 'Monthly egress must remain <1% of 5 GB Free limit');
});


test('Lever chunked pagination (limit=50) preserves Istanbul, Istanbul Turkiye, hybrid, and remote roles without location filter loss', async () => {
  const requestedUrls = [];
  const jobs = await collectBoard(
    { company: 'Insider One', provider: 'lever', slug: 'insiderone' },
    {
      fetchImpl: async (url) => {
        requestedUrls.push(url);
        return {
          status: 200,
          json: async () => [
            { id: 'in1', text: 'Product Intern', workplaceType: 'hybrid', categories: { location: 'Istanbul, Turkiye', department: 'Product' }, hostedUrl: 'https://jobs.lever.co/insiderone/in1', updatedAt: '2026-12-10' },
            { id: 'in2', text: 'Growth Intern', workplaceType: 'remote', categories: { location: 'Istanbul', department: 'Growth' }, hostedUrl: 'https://jobs.lever.co/insiderone/in2', updatedAt: '2026-12-10' },
            { id: 'in3', text: 'Business Analytics Intern', workplaceType: 'remote', categories: { location: 'Turkey', department: 'Analytics' }, hostedUrl: 'https://jobs.lever.co/insiderone/in3', updatedAt: '2026-12-10' },
          ],
        };
      },
    },
  );
  assert.equal(requestedUrls.length, 1);
  assert.match(requestedUrls[0], /limit=50&skip=0/);
  assert.doesNotMatch(requestedUrls[0], /location=Istanbul/i);
  assert.equal(jobs.length, 3);
  for (const j of jobs) {
    assert.equal(isEligibleLocation(j.location), true, `Expected eligible location for ${j.location}`);
    assert.equal(isEligibleRole(j.title, j.department).ok, true);
  }
});

test('Pure mobile/game developer intern titles are excluded while business/product/community interns remain eligible', () => {
  assert.equal(isEligibleRole('Android Developer Intern', 'Engineering').ok, false);
  assert.equal(isEligibleRole('Game Developer - Intern', 'Engineering').ok, false);
  assert.equal(isEligibleRole('Unity Developer Intern', 'Games').ok, false);
  assert.equal(isEligibleRole('Product Intern', 'Product').ok, true);
  assert.equal(isEligibleRole('Community Intern', 'Marketing').ok, true);
});
