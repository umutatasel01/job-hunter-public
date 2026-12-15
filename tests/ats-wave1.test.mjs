import test from 'node:test';
import assert from 'node:assert/strict';
import {
  WAVE_1_ASHBY_BOARDS,
  assertAllowedProvider,
  collectBoard,
  endpoint,
  evaluateJob,
  normalizeAtsRecord,
  reconcileBoard,
  runWave,
  sanitizeLog,
} from '../src/ats-boards.mjs';

function jsonRes(body, status = 200, headers = {}) {
  return {
    status,
    headers: { get: k => headers[k.toLowerCase()] ?? null },
    async json() { return body; },
  };
}

test('blocks paid/external actors and sanitizes secrets/PII from logs', () => {
  for (const blocked of ['apify_bebity', 'brightdata', 'wellfound']) {
    assert.throws(() => assertAllowedProvider(blocked), /Free-tier safety policy/);
    assert.throws(() => endpoint(blocked, 'test'), /Free-tier safety policy/);
  }
  const clean = sanitizeLog('Bearer secret_tok_123 apikey=abc123 user@example.com +90 555 000 00 00');
  assert.doesNotMatch(clean, /secret_tok_123|abc123|user@example\.com|555 000/);
});

test('all 7 official public ATS JSON adapters normalize cleanly', async () => {
  const fixtures = [
    [{ company: 'Bigger Games', provider: 'ashby', slug: 'biggergames' }, { jobs: [{ title: 'Product Intern', location: 'Istanbul', jobUrl: 'https://jobs.ashbyhq.com/biggergames/1', isListed: true, publishedAt: '2026-09-23T00:00:00Z' }] }],
    [{ company: 'Wolt', provider: 'greenhouse', slug: 'wolt' }, { jobs: [{ id: 101, title: 'Growth Intern', location: { name: 'Istanbul, Turkey' }, absolute_url: 'https://boards.greenhouse.io/wolt/jobs/101', updated_at: '2026-12-10T00:00:00Z' }], meta: { total: 1 } }],
    [{ company: 'Commencis', provider: 'lever', slug: 'commencis' }, [{ id: 'lv1', text: 'Future Commencer Summer Internship Program', categories: { location: 'Istanbul, Turkey', department: 'Product' }, hostedUrl: 'https://jobs.lever.co/commencis/lv1' }]],
    [{ company: 'Yemeksepeti', provider: 'smartrecruiters_tr', slug: 'DeliveryHero' }, { content: [{ id: 'sr1', name: 'Commercial Intern', location: { city: 'Istanbul', country: 'tr' }, releasedDate: '2026-11-01T00:00:00Z' }], totalFound: 1 }],
    [{ company: 'Obilet', provider: 'recruitee', slug: 'obilet' }, { offers: [{ id: 55, title: 'Product Intern', city: 'Istanbul', country: 'Türkiye', remote: true, careers_url: 'https://obilet.recruitee.com/o/product-intern', updated_at: '2026-12-01' }] }],
    [{ company: 'Wingie Enuygun', provider: 'workable', slug: 'wingieenuygun' }, { jobs: [{ shortcode: 'WK1', title: 'Marketing Intern', city: 'İstanbul', country: 'Turkey', telecommuting: false, url: 'https://apply.workable.com/j/WK1', published_on: '2026-10-01' }] }],
    [{ company: 'Fugo Games', provider: 'breezy', slug: 'fugo-games' }, [{ id: 'bz1', name: 'Analytics Intern', location: { name: 'İstanbul, TR', is_remote: false }, url: 'https://fugo-games.breezy.hr/p/bz1-analytics', published_date: '2026-11-19T14:32:57Z' }]],
  ];
  for (const [board, payload] of fixtures) {
    const items = await collectBoard(board, { fetchImpl: async () => jsonRes(payload) });
    assert.equal(items.length, 1, board.provider);
    assert.ok(items[0].identity_key && items[0].content_hash.length === 64);
  }
});

test('filters enforce location, fintech-safe department, freshness, and route uncertain graduation to manual review', () => {
  const mk = (ov) => normalizeAtsRecord('ashby', 'biggergames', 'Midas Fintech', {
    title: 'Product Intern', location: 'Istanbul', jobUrl: 'https://jobs.ashbyhq.com/biggergames/x1',
    publishedAt: '2026-10-01T00:00:00Z', ...ov,
  });
  // Uncertain graduation -> accepted AND routed to manual verification queue (never dropped)
  const uncertain = evaluateJob(mk({}), { description: 'Active university student in Istanbul.' });
  assert.equal(uncertain.accepted, true);
  assert.equal(uncertain.manual_review_required, true);
  assert.equal(uncertain.graduation.status, 'uncertain');
  // Explicit June 2028 + Business -> compatible
  const compat = evaluateJob(mk({}), { description: 'Business Administration student graduating June 2028.' });
  assert.equal(compat.accepted, true);
  assert.equal(compat.manual_review_required, false);
  // Fintech non-finance role allowed; HR/Finance/Software Eng/Design/Stale/Wrong city rejected
  assert.equal(evaluateJob(mk({ title: 'Financial Products Growth Intern' })).accepted, true);
  assert.equal(evaluateJob(mk({ title: 'People Experience Intern' })).reason, 'excluded_finance_or_hr');
  assert.equal(evaluateJob(mk({ title: 'Internal Audit Intern' })).reason, 'excluded_function');
  assert.equal(evaluateJob(mk({ title: 'Software Engineering Intern' })).reason, 'excluded_function');
  assert.equal(evaluateJob(mk({ title: 'Summer Internship / Design' })).reason, 'excluded_function');
  assert.equal(evaluateJob(mk({ publishedAt: '2014-06-02T09:41:57Z' })).reason, 'stale_revision');
  assert.equal(evaluateJob(mk({ location: 'Remote' })).reason, 'location_mismatch');
  assert.equal(evaluateJob(mk({ location: 'Remote, Turkey' })).accepted, true);
  // Already applied suppressed
  const job = mk({});
  assert.equal(evaluateJob(job, { appliedKeys: new Set([job.identity_key]) }).reason, 'already_applied');
});

test('reconcileBoard skips unchanged content_hash observations and separates updated, missing_once, closed_candidate, reopened', () => {
  const j1 = normalizeAtsRecord('ashby', 'biggergames', 'Bigger Games', { title: 'Product Intern', location: 'Istanbul', jobUrl: 'https://jobs.ashbyhq.com/biggergames/1', publishedAt: '2026-09-23' });
  const j1Updated = normalizeAtsRecord('ashby', 'biggergames', 'Bigger Games', { title: 'Product Intern (Hybrid)', location: 'Istanbul', jobUrl: 'https://jobs.ashbyhq.com/biggergames/1', publishedAt: '2026-09-23' });

  // Run 1: new -> 1 observation
  const r1 = reconcileBoard({}, [j1]);
  assert.equal(r1.observationsToCreate.length, 1);
  assert.equal(r1.events[0].type, 'new');
  assert.equal(r1.manualVerificationQueue.length, 1);

  // Run 2: identical content_hash -> 0 observations!
  const r2 = reconcileBoard(r1.state, [j1]);
  assert.equal(r2.observationsToCreate.length, 0);
  assert.equal(r2.events[0].type, 'unchanged');

  // Run 3: updated title -> 1 observation
  const r3 = reconcileBoard(r2.state, [j1Updated]);
  assert.equal(r3.observationsToCreate.length, 1);
  assert.equal(r3.events[0].type, 'updated');

  // Run 4: absent once -> missing_once (not closed yet)
  const r4 = reconcileBoard(r3.state, []);
  assert.equal(r4.events[0].type, 'missing_once');
  assert.equal(Object.keys(r4.state.retired).length, 0);

  // Run 5: absent twice -> closed_candidate (moved to retired)
  const r5 = reconcileBoard(r4.state, []);
  assert.equal(r5.events[0].type, 'closed_candidate');
  assert.equal(Object.keys(r5.state.retired).length, 1);

  // Run 6: reappears -> reopened + 1 observation
  const r6 = reconcileBoard(r5.state, [j1Updated]);
  assert.equal(r6.events[0].type, 'reopened');
  assert.equal(r6.observationsToCreate.length, 1);
});

test('Wave 1 (6 Ashby boards) isolates timeout, HTTP 429 rate-limit backoff, HTTP 500, and partial feeds without losing prior state', async () => {
  assert.equal(WAVE_1_ASHBY_BOARDS.length, 6);
  const priorJob = normalizeAtsRecord('ashby', 'codeway', 'Codeway', { title: 'Growth Intern', location: 'Istanbul', jobUrl: 'https://jobs.ashbyhq.com/codeway/9', publishedAt: '2026-10-01' });
  const prevStates = { 'ashby/codeway': { active: { [priorJob.identity_key]: priorJob }, missing: {}, retired: {} } };

  const fetchImpl = async (url) => {
    if (url.endsWith('/biggergames')) return jsonRes({ jobs: [{ title: 'Product Intern', location: 'Istanbul', jobUrl: 'https://jobs.ashbyhq.com/biggergames/1', isListed: true, publishedAt: '2026-09-23' }] });
    if (url.endsWith('/ideasoft')) return jsonRes({}, 429, { 'retry-after': '1800' });
    if (url.endsWith('/codeway')) return jsonRes({}, 500);
    if (url.endsWith('/photoroom')) { const e = new Error('Request timeout'); e.name = 'AbortError'; throw e; }
    if (url.endsWith('/zapier')) return jsonRes({ jobs: 'not-an-array' });
    return jsonRes({ jobs: [] });
  };

  const out = await runWave(WAVE_1_ASHBY_BOARDS, prevStates, { fetchImpl, nowMs: 1_000_000 });
  const byBoard = Object.fromEntries(out.results.map(r => [r.board, r]));
  assert.equal(byBoard['ashby/biggergames'].status, 'ok');
  assert.equal(byBoard['ashby/biggergames'].observations, 1);
  assert.equal(byBoard['ashby/ideasoft'].status, 'rate_limited');
  assert.equal(out.states['ashby/ideasoft'].backoffUntilMs, 1_000_000 + 1800 * 1000);
  assert.equal(byBoard['ashby/codeway'].status, 'error');
  // Prior active job preserved intact despite HTTP 500!
  assert.ok(out.states['ashby/codeway'].active[priorJob.identity_key]);
  assert.equal(byBoard['ashby/photoroom'].errorCode, 'TIMEOUT');
  assert.equal(byBoard['ashby/zapier'].errorCode, 'BAD_SCHEMA');
  assert.equal(byBoard['ashby/good-job-games'].status, 'ok');

  // Re-running during backoff window skips ideasoft without calling fetch!
  let calledIdeasoft = false;
  const out2 = await runWave([WAVE_1_ASHBY_BOARDS[1]], out.states, {
    fetchImpl: async () => { calledIdeasoft = true; return jsonRes({ jobs: [] }); },
    nowMs: 1_000_000 + 60_000,
  });
  assert.equal(calledIdeasoft, false);
  assert.equal(out2.results[0].status, 'backoff_skipped');
});
