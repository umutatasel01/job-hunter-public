import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  WAVES,
  dbSelectAll,
  executeWaveCollection,
  fetchBoard,
  normalizeRaw,
} from '../supabase/functions/_shared/collector-engine.mjs';
import {
  collectBoard,
  evaluateJob,
  isDeadlineExpiredIstanbul,
  parseRetryAfterSec,
} from '../supabase/functions/_shared/ats-boards.mjs';
import {
  ALL_81_BOARDS,
  validateWaveConfig,
} from '../supabase/functions/_shared/ats-waves-config.mjs';
import { evaluateCircuitBreaker, runWithBackoffAndIsolation } from '../supabase/functions/_shared/cron-guards.mjs';
import { identityKey, safeUrl } from '../supabase/functions/_shared/normalize.mjs';
import { evaluateEligibilityV6, expectedClassAtStart } from '../supabase/functions/ats-wave-collector/eligibility_v6_candidate.ts';

function jsonRes(body, status = 200, headers = {}) {
  const map = Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]));
  return {
    status,
    headers: { get: (k) => map[String(k).toLowerCase()] ?? null },
    async json() { return body; },
    async text() { return typeof body === 'string' ? body : JSON.stringify(body); },
  };
}

function createMockDb({ existingJobs = [], existingRuns = [], decisions = [], failAtomicIngest = false } = {}) {
  const state = {
    jobs: existingJobs.map((j) => ({ ...j, source_claims: { ...(j.source_claims || {}) } })),
    runs: existingRuns.map((r) => ({ ...r })),
    decisions: decisions.map((d) => ({ ...d })),
    atomicCalls: [],
    patches: [],
  };

  const dbFn = async (reqPath, body, method) => {
    const verb = method || (body !== undefined ? 'POST' : 'GET');

    if (verb === 'GET' && reqPath.startsWith('radar_collection_runs?')) {
      const m = reqPath.match(/idempotency_key=like\.([^&]+)/);
      const prefix = m ? decodeURIComponent(m[1]).replace(/\*$/, '') : '';
      return state.runs
        .filter((r) => !prefix || String(r.idempotency_key || '').startsWith(prefix))
        .sort((a, b) => String(b.started_at || '').localeCompare(String(a.started_at || '')));
    }

    if (verb === 'POST' && reqPath.startsWith('radar_collection_runs?')) {
      const id = `run-${state.runs.length + 1}`;
      const row = { id, ...body };
      state.runs.push(row);
      return [{ id }];
    }

    if (verb === 'PATCH' && reqPath.startsWith('radar_collection_runs?id=eq.')) {
      const id = reqPath.split('id=eq.')[1];
      const target = state.runs.find((r) => r.id === id);
      if (target) Object.assign(target, body);
      state.patches.push({ reqPath, body });
      return target ? [target] : [];
    }

    if (verb === 'GET' && reqPath.startsWith('radar_jobs?')) {
      const lm = reqPath.match(/limit=(\d+)/);
      const om = reqPath.match(/offset=(\d+)/);
      const limit = lm ? Number(lm[1]) : 1000;
      const offset = om ? Number(om[1]) : 0;
      return state.jobs.slice(offset, offset + limit);
    }

    if (verb === 'GET' && reqPath.startsWith('radar_user_decisions?')) {
      const lm = reqPath.match(/limit=(\d+)/);
      const om = reqPath.match(/offset=(\d+)/);
      const limit = lm ? Number(lm[1]) : 1000;
      const offset = om ? Number(om[1]) : 0;
      return state.decisions.slice(offset, offset + limit);
    }

    if (verb === 'POST' && reqPath === 'rpc/radar_ingest_wave_atomic') {
      state.atomicCalls.push(body);
      if (failAtomicIngest) {
        throw new Error('db_http_500_simulated_write_failure');
      }
      // Apply atomic transaction in-memory
      if (body.p_state !== 'succeeded' && (body.p_close_ids || []).length > 0) {
        throw new Error('closure_forbidden_on_non_succeeded');
      }
      for (const item of body.p_items || []) {
        const j = item.job;
        const idx = state.jobs.findIndex((x) => x.identity_key === j.identity_key);
        if (idx >= 0) {
          state.jobs[idx] = { ...state.jobs[idx], ...j, is_closed: false, closure_evidence: null };
        } else {
          state.jobs.push({ id: `job-${state.jobs.length + 1}`, ...j, is_closed: false });
        }
      }
      for (const id of body.p_touch_ids || []) {
        const row = state.jobs.find((x) => x.id === id);
        if (row) row.is_closed = false;
      }
      if (body.p_state === 'succeeded') {
        for (const id of body.p_close_ids || []) {
          const row = state.jobs.find((x) => x.id === id);
          if (row) {
            row.is_closed = true;
            row.closure_evidence = `missing_in_${body.p_run_key}`;
          }
        }
      }
      const run = state.runs.find((r) => r.id === body.p_run_id);
      if (run) {
        run.state = body.p_state;
        run.returned_count = body.p_returned;
        run.accepted_count = (body.p_items || []).length;
        run.metrics = body.p_metrics;
      }
      return {
        id: body.p_run_id,
        state: body.p_state,
        accepted: (body.p_items || []).length,
        touched: (body.p_touch_ids || []).length,
        closed: body.p_state === 'succeeded' ? (body.p_close_ids || []).length : 0,
      };
    }

    throw new Error(`Unexpected mock db call: ${verb} ${reqPath}`);
  };

  return { state, dbFn };
}

test('1) Greenhouse 42 reported / 0 returned fails closed and NEVER closes existing jobs', async () => {
  const board = { company: 'Wolt', provider: 'greenhouse', slug: 'wolt' };
  const ghFetch = async () => jsonRes({ jobs: [], meta: { total: 42 } });

  await assert.rejects(() => fetchBoard(board, { fetchImpl: ghFetch }), /incomplete_greenhouse_feed/);
  await assert.rejects(() => collectBoard(board, { fetchImpl: ghFetch }), /Incomplete Greenhouse feed/);

  const mock = createMockDb({
    existingJobs: [{
      id: 'job-existing-1',
      identity_key: 'ats:greenhouse:wolt:101',
      source_claims: { wave: 'wave2', board_key: 'greenhouse/wolt' },
      is_closed: false,
    }],
  });

  const res = await executeWaveCollection({
    waveKey: 'wave2',
    wave: { sourceId: 'greenhouse', lockName: 'lock_gh', boards: [board] },
    mode: 'cron',
    slot: 1,
    dbFn: mock.dbFn,
    evaluateEligibilityFn: evaluateEligibilityV6,
    fetchImpl: ghFetch,
    sleepImpl: async () => {},
    nowDate: new Date('2026-12-27T10:00:00Z'),
  });

  assert.equal(res.status, 502);
  assert.equal(res.body.state, 'failed');
  assert.equal(res.body.metrics.boards_ok, 0);
  assert.equal(res.body.metrics.closed_count, 0);
  assert.equal(mock.state.jobs[0].is_closed, false);
  assert.equal(mock.state.runs[0].state, 'failed');
});

test('2) Lever 301 jobs paginates completely across 7 pages (limit=50) without silent truncation', async () => {
  const board = { company: 'Trendyol', provider: 'lever', slug: 'trendyol' };
  const all301 = Array.from({ length: 301 }, (_, i) => ({
    id: `lv-${i + 1}`,
    text: `Product Intern ${i + 1}`,
    categories: { location: 'Istanbul', department: 'Product' },
    hostedUrl: `https://jobs.lever.co/trendyol/lv-${i + 1}`,
    updatedAt: '2026-12-20T00:00:00Z',
  }));
  const fetchImpl = async (url) => {
    const u = new URL(url);
    const limit = Number(u.searchParams.get('limit') || 50);
    const skip = Number(u.searchParams.get('skip') || 0);
    return jsonRes(all301.slice(skip, skip + limit));
  };

  const collectorJobs = await fetchBoard(board, { fetchImpl });
  assert.equal(collectorJobs.length, 301);

  const sharedJobs = await collectBoard(board, { fetchImpl });
  assert.equal(sharedJobs.length, 301);

  // If page budget is artificially small (e.g. 6 pages = 300 max), MUST throw PAGE_BUDGET instead of returning 300!
  await assert.rejects(() => fetchBoard(board, { fetchImpl, maxPages: 6 }), /page_budget_exceeded/);
});

test('3) SmartRecruiters 102 reported with incomplete paginated results throws INCOMPLETE_FEED', async () => {
  const board = { company: 'Bosch Türkiye', provider: 'smartrecruiters_tr', slug: 'BoschGroup' };
  const page1 = Array.from({ length: 100 }, (_, i) => ({
    id: `sr-${i + 1}`,
    name: `Commercial Intern ${i + 1}`,
    location: { city: 'Istanbul', country: 'tr' },
    releasedDate: '2026-12-10T00:00:00Z',
  }));
  const fetchImpl = async (url) => {
    const offset = Number(new URL(url).searchParams.get('offset') || 0);
    // Reports totalFound=102, returns 100 on page 1 and only 1 on page 2 (101 < 102)
    return jsonRes({ content: offset === 0 ? page1 : [{ id: 'sr-101', name: 'Growth Intern', location: { city: 'Istanbul', country: 'tr' }, releasedDate: '2026-12-10T00:00:00Z' }], totalFound: 102 });
  };

  await assert.rejects(() => fetchBoard(board, { fetchImpl }), /incomplete_paginated_feed/);
  await assert.rejects(() => collectBoard(board, { fetchImpl }), /Incomplete paginated ATS feed/);
});

test('4) DB write failure during ingest preserves ALL existing active jobs and NEVER reports succeeded', async () => {
  const board = { company: 'Wolt', provider: 'greenhouse', slug: 'wolt' };
  const mock = createMockDb({
    existingJobs: [{
      id: 'job-existing-keep',
      identity_key: 'ats:greenhouse:wolt:999',
      source_claims: { wave: 'wave2', board_key: 'greenhouse/wolt' },
      is_closed: false,
    }],
    failAtomicIngest: true,
  });

  const res = await executeWaveCollection({
    waveKey: 'wave2',
    wave: { sourceId: 'greenhouse', lockName: 'lock_gh', boards: [board] },
    mode: 'cron',
    slot: 1,
    dbFn: mock.dbFn,
    evaluateEligibilityFn: evaluateEligibilityV6,
    fetchImpl: async () => jsonRes({
      jobs: [{
        id: 102,
        title: 'Product Intern',
        location: { name: 'Istanbul, Turkey' },
        absolute_url: 'https://boards.greenhouse.io/wolt/jobs/102',
        content: 'We are looking for a 3rd-year Business Administration student graduating June 2028 for a 20 business days summer internship in Istanbul.',
        updated_at: '2026-12-20T00:00:00Z',
      }],
      meta: { total: 1 },
    }),
    sleepImpl: async () => {},
    nowDate: new Date('2026-12-27T10:00:00Z'),
  });

  assert.equal(res.status, 500);
  assert.equal(res.body.ok, false);
  assert.equal(res.body.state, 'failed');
  assert.equal(mock.state.runs[0].state, 'failed');
  // Existing job MUST remain open (zero pre-ingest closures!)
  assert.equal(mock.state.jobs[0].is_closed, false);
});

test('5) Failed/partial daily cron run can be cleanly retried; succeeded run replays idempotently', async () => {
  const board = { company: 'Wolt', provider: 'greenhouse', slug: 'wolt' };
  const nowDate = new Date('2026-12-27T10:00:00Z'); // 2026-12-27 in Europe/Istanbul
  const mock = createMockDb({
    existingRuns: [{
      id: 'run-failed-1',
      idempotency_key: 'ats-wave2-cron:2026-12-27',
      state: 'failed',
      started_at: '2026-12-27T04:00:00Z',
    }],
  });

  const healthyFetch = async () => jsonRes({
    jobs: [{
      id: 201,
      title: 'Product Intern',
      location: { name: 'Istanbul' },
      absolute_url: 'https://boards.greenhouse.io/wolt/jobs/201',
      content: 'Open to 3rd-year Business Administration students graduating June 2028 in Istanbul for 20 business days.',
      updated_at: '2026-12-25T00:00:00Z',
    }],
    meta: { total: 1 },
  });

  // Retry after failed run MUST execute with :retry-1 and succeed
  const retryRes = await executeWaveCollection({
    waveKey: 'wave2',
    wave: { sourceId: 'greenhouse', lockName: 'lock_gh', boards: [board] },
    mode: 'cron',
    slot: 1,
    dbFn: mock.dbFn,
    evaluateEligibilityFn: evaluateEligibilityV6,
    fetchImpl: healthyFetch,
    sleepImpl: async () => {},
    nowDate,
  });
  assert.equal(retryRes.status, 200);
  assert.equal(retryRes.body.state, 'succeeded');
  assert.equal(retryRes.body.run_key, 'ats-wave2-cron:2026-12-27:retry-1');

  // Subsequent run on same day after succeeded MUST replay without running again
  let fetchCalled = false;
  const replayRes = await executeWaveCollection({
    waveKey: 'wave2',
    wave: { sourceId: 'greenhouse', lockName: 'lock_gh', boards: [board] },
    mode: 'cron',
    slot: 1,
    dbFn: mock.dbFn,
    evaluateEligibilityFn: evaluateEligibilityV6,
    fetchImpl: async () => { fetchCalled = true; return healthyFetch(); },
    sleepImpl: async () => {},
    nowDate,
  });
  assert.equal(replayRes.status, 200);
  assert.equal(replayRes.body.replay, true);
  assert.equal(fetchCalled, false);
});

test('6) Tracking query parameters never create duplicate job identities while keeping app IDs', () => {
  const board = { company: 'Wolt', provider: 'greenhouse', slug: 'wolt' };
  const a = normalizeRaw(board, {
    id: 555,
    title: 'Growth Intern',
    location: { name: 'Istanbul' },
    absolute_url: 'https://boards.greenhouse.io/wolt/jobs/555?gh_src=linkedin&utm_source=social&ref=abc',
  });
  const b = normalizeRaw(board, {
    id: 555,
    title: 'Growth Intern',
    location: { name: 'Istanbul' },
    absolute_url: 'https://job-boards.greenhouse.io/wolt/jobs/555?fbclid=xyz&utm_campaign=spring&lever-source=x',
  });
  assert.equal(a.identity_key, 'ats:greenhouse:wolt:555');
  assert.equal(a.identity_key, b.identity_key);
  assert.equal(safeUrl('https://boards.greenhouse.io/wolt/jobs/555?gh_jid=555&gh_src=li&utm_medium=cpc'), 'https://boards.greenhouse.io/wolt/jobs/555?gh_jid=555');
  assert.equal(
    identityKey({ url: 'https://jobs.lever.co/trendyol/id-1?lever-source=LinkedIn&utm_source=x' }),
    identityKey({ url: 'https://jobs.lever.co/trendyol/id-1?ref=career&gclid=99' }),
  );
});

test('7) July 2027 start date + June 2028 graduation is ELIGIBLE; YTÜ SGK 10-30d vs 40+d/unclear -> MANUAL_VERIFY_SGK', () => {
  const july2027Start = evaluateEligibilityV6({
    title: 'Product Management Summer Intern',
    department: 'Product',
    location: 'Istanbul',
    descriptionText: 'Starts July 2027 (Temmuz 2027 başlangıçlı, 20 iş günü). Open to 3rd-year Business Administration students graduating in June 2028.',
    descriptionAccessible: true,
    nowTimestamp: '2026-12-27T12:00:00+03:00',
  });
  assert.equal(july2027Start.status, 'ELIGIBLE');
  assert.equal(july2027Start.sgk_status, 'YTU_VOLUNTARY_ELIGIBLE_10_30_DAYS');
  assert.match(july2027Start.sgk_note, /10–30 iş günü/);
  assert.match(july2027Start.sgk_note, /10 gün önce/);

  // Graduating in July 2027 remains INELIGIBLE
  const july2027Grad = evaluateEligibilityV6({
    title: 'Product Intern',
    department: 'Product',
    location: 'Istanbul',
    descriptionText: 'We are looking for a Product Intern graduating in July 2027 to join our Istanbul studio.',
    descriptionAccessible: true,
    nowTimestamp: '2026-12-27T12:00:00+03:00',
  });
  assert.equal(july2027Grad.status, 'INELIGIBLE');

  // 40+ business days / long-term without explicit company SGK -> NEVER auto-INELIGIBLE, routes to MANUAL_VERIFY_SGK
  const longTermSgk = evaluateEligibilityV6({
    title: 'Growth Working Student',
    department: 'Growth',
    location: 'Istanbul',
    descriptionText: 'Long-term 60 business days (uzun dönem) program for 3rd-year Business Administration students (Class of 2028) in Istanbul.',
    descriptionAccessible: true,
    nowTimestamp: '2026-12-27T12:00:00+03:00',
  });
  assert.equal(longTermSgk.status, 'ELIGIBLE');
  assert.equal(longTermSgk.sgk_status, 'MANUAL_VERIFY_SGK');
  assert.equal(longTermSgk.manual_review_required, true);

  // Unclear SGK -> MANUAL_VERIFY_SGK (never INELIGIBLE)
  const unclearSgk = evaluateEligibilityV6({
    title: 'Commercial Strategy Intern',
    department: 'Strategy',
    location: 'Istanbul',
    descriptionText: 'Open to Business Administration students graduating June 2028 in Istanbul. Rolling applications accepted.',
    descriptionAccessible: true,
    nowTimestamp: '2026-12-27T12:00:00+03:00',
  });
  assert.equal(unclearSgk.status, 'ELIGIBLE');
  assert.equal(unclearSgk.sgk_status, 'MANUAL_VERIFY_SGK');
  assert.equal(unclearSgk.deadline_status, 'ROLLING');
});

test('8) Istanbul (UTC+3) deadline boundary & reopened job transitions work cleanly', async () => {
  // 2027-01-15T20:59:00Z is 2027-01-15T23:59:00+03:00 -> STILL OPEN
  assert.equal(isDeadlineExpiredIstanbul('2027-01-15', '2027-01-15T20:59:00Z'), false);
  // 2027-01-15T21:00:01Z is 2027-01-16T00:00:01+03:00 -> EXPIRED
  assert.equal(isDeadlineExpiredIstanbul('2027-01-15', '2027-01-15T21:00:01Z'), true);

  const openEval = evaluateEligibilityV6({
    title: 'Product Intern',
    department: 'Product',
    location: 'Istanbul',
    descriptionText: 'Business Administration student graduating June 2028 in Istanbul. Deadline: 2027-01-15.',
    descriptionAccessible: true,
    nowTimestamp: '2027-01-15T20:59:00Z',
  });
  assert.equal(openEval.deadline_status, 'EXPLICIT_DATE');
  assert.equal(openEval.status, 'ELIGIBLE');

  const expiredEval = evaluateEligibilityV6({
    title: 'Product Intern',
    department: 'Product',
    location: 'Istanbul',
    descriptionText: 'Business Administration student graduating June 2028 in Istanbul. Deadline: 2027-01-15.',
    descriptionAccessible: true,
    nowTimestamp: '2027-01-15T21:00:01Z',
  });
  assert.equal(expiredEval.deadline_status, 'EXPIRED');
  assert.equal(expiredEval.status, 'INELIGIBLE');

  // Reopened job transitions cleanly from is_closed=true back to is_closed=false
  const board = { company: 'Wolt', provider: 'greenhouse', slug: 'wolt' };
  const mock = createMockDb({
    existingJobs: [{
      id: 'job-closed-1',
      identity_key: 'ats:greenhouse:wolt:777',
      source_claims: { wave: 'wave2', board_key: 'greenhouse/wolt' },
      is_closed: true,
    }],
  });
  const reopenRes = await executeWaveCollection({
    waveKey: 'wave2',
    wave: { sourceId: 'greenhouse', lockName: 'lock_gh', boards: [board] },
    mode: 'cron',
    slot: 1,
    dbFn: mock.dbFn,
    evaluateEligibilityFn: evaluateEligibilityV6,
    fetchImpl: async () => jsonRes({
      jobs: [{
        id: 777,
        title: 'Product Intern',
        location: { name: 'Istanbul' },
        absolute_url: 'https://boards.greenhouse.io/wolt/jobs/777',
        content: 'Open to 3rd-year Business Administration students (2028) in Istanbul for 20 business days.',
        updated_at: '2026-12-26T00:00:00Z',
      }],
      meta: { total: 1 },
    }),
    sleepImpl: async () => {},
    nowDate: new Date('2026-12-27T10:00:00Z'),
  });
  assert.equal(reopenRes.status, 200);
  assert.equal(reopenRes.body.metrics.reopened_count, 1);
  assert.equal(mock.state.jobs[0].is_closed, false);
});

test('9) HTTP 429 strictly honors Retry-After (seconds and HTTP-date) without premature retry', async () => {
  const nowMs = Date.parse('2026-12-27T10:00:00Z');
  assert.equal(parseRetryAfterSec('120', nowMs), 120);
  assert.equal(parseRetryAfterSec('Sun, 27 Dec 2026 10:01:30 GMT', nowMs), 90);

  // Short Retry-After (2s <= 5s cap): waits EXACT 2000ms and retries once
  const board = { company: 'Wolt', provider: 'greenhouse', slug: 'wolt' };
  const sleeps = [];
  let calls = 0;
  const jobs = await fetchBoard(board, {
    fetchImpl: async () => {
      calls++;
      if (calls === 1) return jsonRes({}, 429, { 'retry-after': '2' });
      return jsonRes({ jobs: [{ id: 1, title: 'Product Intern', location: { name: 'Istanbul' }, absolute_url: 'https://boards.greenhouse.io/wolt/jobs/1' }], meta: { total: 1 } });
    },
    sleepImpl: async (ms) => { sleeps.push(ms); },
    nowMs,
    maxInlineRetryWaitMs: 5000,
  });
  assert.equal(calls, 2);
  assert.deepEqual(sleeps, [2000]);
  assert.equal(jobs.length, 1);

  // Long Retry-After (120s > 5s cap): MUST NOT retry after 800ms; fails immediately with RATE_LIMITED + retryAfterSec=120
  const longSleeps = [];
  let longCalls = 0;
  await assert.rejects(
    () => fetchBoard(board, {
      fetchImpl: async () => {
        longCalls++;
        return jsonRes({}, 429, { 'retry-after': '120' });
      },
      sleepImpl: async (ms) => { longSleeps.push(ms); },
      nowMs,
      maxInlineRetryWaitMs: 5000,
    }),
    (err) => err.code === 'RATE_LIMITED' && err.retryAfterSec === 120,
  );
  assert.equal(longCalls, 1);
  assert.deepEqual(longSleeps, []);

  // cron-guards runWithBackoffAndIsolation also respects long Retry-After without premature retry
  const guardSleeps = [];
  const guardOut = await runWithBackoffAndIsolation(
    [board],
    async () => {
      const e = new Error('rate limited');
      e.code = 'RATE_LIMITED';
      e.status = 429;
      e.retryAfterSec = 1800;
      throw e;
    },
    { maxRetries: 2, maxRetryWaitMs: 5000, sleepImpl: async (ms) => guardSleeps.push(ms) },
  );
  assert.equal(guardOut.boardResults[0].attempts, 1);
  assert.equal(guardOut.boardResults[0].retryAfterSec, 1800);
  assert.deepEqual(guardSleeps, []);
});

test('10) >1,000 PostgREST rows paginate cleanly via dbSelectAll and 81-board Wave config + atomic SQL draft validate', async () => {
  const rows1250 = Array.from({ length: 1250 }, (_, i) => ({
    id: `j-${i + 1}`,
    identity_key: `ats:lever:test:j-${i + 1}`,
    source_claims: {},
    is_closed: false,
  }));
  let pageCalls = 0;
  const loaded = await dbSelectAll(async (reqPath) => {
    pageCalls++;
    const limit = Number(reqPath.match(/limit=(\d+)/)[1]);
    const offset = Number(reqPath.match(/offset=(\d+)/)[1]);
    return rows1250.slice(offset, offset + limit);
  }, 'radar_jobs?select=id&order=id.asc', 1000);
  assert.equal(loaded.length, 1250);
  assert.equal(pageCalls, 2);

  // Reproducible 81-board config across Waves 1-5E
  const v = validateWaveConfig(ALL_81_BOARDS);
  assert.equal(v.valid, true);
  assert.equal(v.totalBoards, 81);
  assert.equal(Object.values(WAVES).flatMap((w) => w.boards).length, 81);

  // Verify local atomic SQL migration draft preserves existing 2-arg radar_check_circuit_breaker untouched (zero DROP)
  const sqlPath = path.resolve(import.meta.dirname, '..', 'supabase', 'migrations', '20261227000100_atomic_wave_ingest_and_retry_draft.sql');
  const sql = fs.readFileSync(sqlPath, 'utf8');
  assert.match(sql, /radar_ingest_wave_atomic/);
  assert.match(sql, /closure forbidden on non-succeeded wave state/);
  assert.match(sql, /radar_jobs\.preferred_source_id = excluded\.preferred_source_id/);
  assert.doesNotMatch(sql, /drop\s+function.*radar_check_circuit_breaker/i);
  assert.match(sql, /create or replace function public\.radar_check_wave_circuit_breaker/);
  assert.match(sql, /p_wave text default null/);
  assert.doesNotMatch(sql, /cron_enabled.*true/i);
});

test('11) Legacy tracking URL and alternate host safely match existing UUID & preserve applied suppression with zero duplicates/closures', async () => {
  const board = { company: 'Wolt', provider: 'greenhouse', slug: 'wolt' };
  const mock = createMockDb({
    existingJobs: [{
      id: 'legacy-uuid-1',
      identity_key: 'ats:https://boards.greenhouse.io/wolt/jobs/101?gh_src=linkedin',
      source_url: 'https://boards.greenhouse.io/wolt/jobs/101?gh_src=linkedin',
      source_claims: { wave: 'wave2', board_key: 'greenhouse/wolt' },
      is_closed: false,
    }],
    decisions: [{ job_id: 'legacy-uuid-1', status: 'applied' }],
  });

  const res = await executeWaveCollection({
    waveKey: 'wave2',
    wave: { sourceId: 'greenhouse', lockName: 'lock_gh', boards: [board] },
    mode: 'cron',
    slot: 1,
    dbFn: mock.dbFn,
    evaluateEligibilityFn: evaluateEligibilityV6,
    fetchImpl: async () => jsonRes({
      jobs: [{
        id: 101,
        title: 'Product Intern',
        location: { name: 'Istanbul' },
        // Alternate Greenhouse host + different tracking params!
        absolute_url: 'https://job-boards.greenhouse.io/wolt/jobs/101?utm_campaign=spring&ref=portal',
        content: '3rd-year Business Administration student graduating June 2028 in Istanbul (20 business days).',
        updated_at: '2026-12-26T00:00:00Z',
      }],
      meta: { total: 1 },
    }),
    sleepImpl: async () => {},
    nowDate: new Date('2026-12-27T10:00:00Z'),
  });

  assert.equal(res.status, 200);
  assert.equal(res.body.metrics.new_count, 0);
  assert.equal(res.body.metrics.suppressed_applied, 1);
  assert.equal(res.body.metrics.closed_count, 0);
  assert.equal(res.body.metrics.identity_conflict_count, 0);
  assert.equal(mock.state.jobs.length, 1);
  assert.equal(mock.state.jobs[0].id, 'legacy-uuid-1');
  assert.equal(mock.state.jobs[0].is_closed, false);
});

test('12) Multiple legacy rows mapping to same canonical identity are NEVER overwritten or closed; conflict is reported', async () => {
  const board = { company: 'Wolt', provider: 'greenhouse', slug: 'wolt' };
  const mock = createMockDb({
    existingJobs: [
      {
        id: 'legacy-uuid-a',
        identity_key: 'ats:https://boards.greenhouse.io/wolt/jobs/505?gh_src=a',
        source_claims: { wave: 'wave2', board_key: 'greenhouse/wolt' },
        is_closed: false,
      },
      {
        id: 'legacy-uuid-b',
        identity_key: 'ats:https://job-boards.greenhouse.io/wolt/jobs/505?utm_source=b',
        source_claims: { wave: 'wave2', board_key: 'greenhouse/wolt' },
        is_closed: false,
      },
    ],
    decisions: [{ job_id: 'legacy-uuid-b', status: 'applied' }],
  });

  const res = await executeWaveCollection({
    waveKey: 'wave2',
    wave: { sourceId: 'greenhouse', lockName: 'lock_gh', boards: [board] },
    mode: 'cron',
    slot: 1,
    dbFn: mock.dbFn,
    evaluateEligibilityFn: evaluateEligibilityV6,
    fetchImpl: async () => jsonRes({
      jobs: [{
        id: 505,
        title: 'Growth Intern',
        location: { name: 'Istanbul' },
        absolute_url: 'https://boards.greenhouse.io/wolt/jobs/505',
        content: '3rd-year Business Administration student graduating June 2028 in Istanbul (20 business days).',
        updated_at: '2026-12-26T00:00:00Z',
      }],
      meta: { total: 1 },
    }),
    sleepImpl: async () => {},
    nowDate: new Date('2026-12-27T10:00:00Z'),
  });

  assert.equal(res.status, 200);
  assert.equal(res.body.metrics.identity_conflict_count, 1);
  assert.equal(res.body.metrics.identity_conflicts[0].action, 'preserved_manual_review');
  assert.deepEqual(res.body.metrics.identity_conflicts[0].conflicting_job_ids.sort(), ['legacy-uuid-a', 'legacy-uuid-b']);
  assert.equal(res.body.metrics.identity_conflicts[0].has_applied_or_decision, true);
  assert.equal(res.body.metrics.new_count, 0);
  assert.equal(res.body.metrics.closed_count, 0);
  assert.equal(mock.state.jobs.length, 2);
  assert.equal(mock.state.jobs.every((j) => j.is_closed === false), true);
});

test('13) Wave 1 (6 Ashby boards) + Edge import graph have zero node:* imports, literal PostgREST *, and per-wave circuit breaker isolation', async () => {
  assert.equal(WAVES.wave1.boards.length, 6);
  const fnRoot = path.resolve(import.meta.dirname, '..', 'supabase', 'functions');
  const denoEdgeFiles = [
    path.join(fnRoot, 'ats-wave-collector', 'index.ts'),
    path.join(fnRoot, 'ashby-wave1-collector', 'index.ts'),
    path.join(fnRoot, 'ats-wave-collector', 'eligibility_v6_candidate.ts'),
    path.join(fnRoot, '_shared', 'collector-engine.mjs'),
    path.join(fnRoot, '_shared', 'ats-waves-config.mjs'),
    path.join(fnRoot, '_shared', 'time-retry.mjs'),
    path.join(fnRoot, '_shared', 'normalize.mjs'),
  ];
  for (const fp of denoEdgeFiles) {
    const src = fs.readFileSync(fp, 'utf8');
    assert.doesNotMatch(src, /from\s+['"]node:/, `node:* import found in Deno Edge dependency ${path.basename(fp)}`);
  }
  const wave1Src = fs.readFileSync(path.join(fnRoot, 'ashby-wave1-collector', 'index.ts'), 'utf8');
  const atsWaveSrc = fs.readFileSync(path.join(fnRoot, 'ats-wave-collector', 'index.ts'), 'utf8');
  assert.match(wave1Src, /executeWaveCollection/);
  assert.match(wave1Src, /evaluateEligibilityV6/);
  assert.match(wave1Src, /rpc\/radar_check_wave_circuit_breaker/);
  assert.match(atsWaveSrc, /rpc\/radar_check_wave_circuit_breaker/);

  // Verify literal '*' in PostgREST like query (not %2A)
  let capturedLikePath = '';
  await executeWaveCollection({
    waveKey: 'wave1',
    wave: WAVES.wave1,
    mode: 'cron',
    slot: 1,
    dbFn: async (p) => {
      if (p.startsWith('radar_collection_runs?')) {
        capturedLikePath = p;
        return [{ id: 'done-1', idempotency_key: 'ats-wave1-cron:2026-12-27', state: 'succeeded' }];
      }
      return [];
    },
    evaluateEligibilityFn: evaluateEligibilityV6,
    nowDate: new Date('2026-12-27T10:00:00Z'),
  });
  assert.match(capturedLikePath, /idempotency_key=like\.[^&]+\*&/);
  assert.doesNotMatch(capturedLikePath, /%2A/);

  // Per-wave circuit breaker: 3 consecutive failures in wave2 MUST NOT lock healthy wave1 or wave3a!
  const recentRuns = [
    { wave: 'wave2', idempotency_key: 'ats-wave2-cron:2026-12-27:retry-2', state: 'failed' },
    { wave: 'wave2', idempotency_key: 'ats-wave2-cron:2026-12-27:retry-1', state: 'failed' },
    { wave: 'wave2', idempotency_key: 'ats-wave2-cron:2026-12-27', state: 'failed' },
    { wave: 'wave1', idempotency_key: 'ats-wave1-cron:2026-12-27', state: 'succeeded' },
    { wave: 'wave3a', idempotency_key: 'ats-wave3a-cron:2026-12-27', state: 'succeeded' },
  ];
  const cbWave2 = evaluateCircuitBreaker({ cronEnabled: true, wave: 'wave2', recentRuns });
  const cbWave1 = evaluateCircuitBreaker({ cronEnabled: true, wave: 'wave1', recentRuns });
  const cbWave3a = evaluateCircuitBreaker({ cronEnabled: true, wave: 'wave3a', recentRuns });
  assert.equal(cbWave2.allowRun, false);
  assert.ok(cbWave2.reasons.includes('consecutive_failures_limit'));
  assert.equal(cbWave1.allowRun, true);
  assert.equal(cbWave3a.allowRun, true);
});

test('14) Graduation vs start-date separation and SGK boundary bands (<10, 10-30, 31-39, 40+, unclear)', () => {
  // "Haziran 2028 mezunlarına uygun" MUST stay expected_class_at_start = 3 (NOT 4!)
  const r35 = evaluateEligibilityV6({
    title: 'Product Intern',
    department: 'Product',
    location: 'Istanbul',
    descriptionText: '35 iş günü (7 hafta) yaz stajı, Haziran 2028 mezunlarına uygun işletme öğrencisi.',
    descriptionAccessible: true,
    nowTimestamp: '2026-12-27T12:00:00+03:00',
  });
  assert.equal(r35.status, 'ELIGIBLE');
  assert.equal(r35.expected_class_at_start, 3);
  assert.equal(r35.sgk_status, 'MANUAL_VERIFY_SGK');
  assert.match(r35.sgk_note, /31–39 iş günü/);
  assert.doesNotMatch(r35.sgk_note, /süresi metinde belirsiz/);

  // <10 business days -> MANUAL_VERIFY_SGK with explicit minimum note
  const r5 = evaluateEligibilityV6({
    title: 'Strategy Intern',
    department: 'Strategy',
    location: 'Istanbul',
    descriptionText: '5 iş günü kısa program, Haziran 2028 mezunlarına uygun işletme öğrencisi.',
    descriptionAccessible: true,
    nowTimestamp: '2026-12-27T12:00:00+03:00',
  });
  assert.equal(r5.status, 'ELIGIBLE');
  assert.equal(r5.expected_class_at_start, 3);
  assert.equal(r5.sgk_status, 'MANUAL_VERIFY_SGK');
  assert.match(r5.sgk_note, /alt sınırının/);

  // Exact boundary 10 and 30 business days -> YTU_VOLUNTARY_ELIGIBLE_10_30_DAYS
  for (const days of [10, 30]) {
    const rd = evaluateEligibilityV6({
      title: 'Commercial Intern',
      department: 'Commercial',
      location: 'Istanbul',
      descriptionText: `${days} iş günü yaz stajı, Haziran 2028 mezunlarına uygun işletme öğrencisi.`,
      descriptionAccessible: true,
      nowTimestamp: '2026-12-27T12:00:00+03:00',
    });
    assert.equal(rd.sgk_status, 'YTU_VOLUNTARY_ELIGIBLE_10_30_DAYS');
    assert.equal(rd.expected_class_at_start, 3);
  }

  // True Fall 2027 start -> expected_class_at_start = 4
  assert.equal(expectedClassAtStart('fall 2027 start program for 4th-year students graduating june 2028'), 4);
  assert.equal(expectedClassAtStart('july 2027 start summer internship for june 2028 graduates'), 3);
});
