import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  assertZeroPaidSources,
  buildRollbackPlan,
  evaluateCircuitBreaker,
  FREE_TIER_THRESHOLDS,
  InMemoryAdvisoryLock,
  runWithBackoffAndIsolation,
  verifyCronS2SAuth,
} from '../supabase/functions/_shared/cron-guards.mjs';
import { WAVE_1_ASHBY_BOARDS } from '../supabase/functions/_shared/ats-boards.mjs';

const VALID_SECRET = 'vault-s2s-secret-2026-example-only-not-production-9f8e7d6c';

test('Cron S2S auth requires Vault secret and explicitly rejects manual single-use nonces', () => {
  const nonceAttempt = verifyCronS2SAuth({
    headerSecret: VALID_SECRET,
    vaultSecret: VALID_SECRET,
    authMode: 'cron',
    nonceProvided: true,
  });
  assert.equal(nonceAttempt.ok, false);
  assert.equal(nonceAttempt.status, 401);
  assert.equal(nonceAttempt.reason, 'manual_nonce_disallowed_for_cron');

  const shortSecret = verifyCronS2SAuth({ headerSecret: 'short', vaultSecret: VALID_SECRET });
  assert.equal(shortSecret.ok, false);

  const mismatch = verifyCronS2SAuth({
    headerSecret: VALID_SECRET.replace('9f8e', '0000'),
    vaultSecret: VALID_SECRET,
  });
  assert.equal(mismatch.ok, false);

  const ok = verifyCronS2SAuth({ headerSecret: VALID_SECRET, vaultSecret: VALID_SECRET });
  assert.equal(ok.ok, true);
  assert.equal(ok.status, 200);
});

test('Advisory lock prevents overlapping runs and auto-recovers after stale TTL', () => {
  const lock = new InMemoryAdvisoryLock();
  const first = lock.acquire('wave1_ashby', 1000, 15 * 60_000);
  assert.equal(first.acquired, true);

  const overlap = lock.acquire('wave1_ashby', 2000, 15 * 60_000);
  assert.equal(overlap.acquired, false);
  assert.equal(overlap.reason, 'advisory_lock_held');

  // After TTL expires, stale lock is recovered safely
  const afterTtl = lock.acquire('wave1_ashby', 1000 + 16 * 60_000, 15 * 60_000);
  assert.equal(afterTtl.acquired, true);

  assert.equal(lock.release('wave1_ashby'), true);
  const reacquired = lock.acquire('wave1_ashby', 1000 + 17 * 60_000, 15 * 60_000);
  assert.equal(reacquired.acquired, true);
});

test('Circuit breaker halts on kill-switch off, paid source enabled, 80% quota, or 3 failures', () => {
  const off = evaluateCircuitBreaker({ cronEnabled: false, dbBytes: 12_056_243, edgeInvocations30d: 8 });
  assert.equal(off.allowRun, false);
  assert.ok(off.reasons.includes('cron_kill_switch_off'));

  const paid = evaluateCircuitBreaker({ cronEnabled: true, paidSourcesEnabled: 1, dbBytes: 12_056_243 });
  assert.equal(paid.allowRun, false);
  assert.ok(paid.reasons.includes('paid_sources_enabled'));

  const dbFull = evaluateCircuitBreaker({ cronEnabled: true, dbBytes: FREE_TIER_THRESHOLDS.MAX_DB_BYTES });
  assert.equal(dbFull.allowRun, false);
  assert.ok(dbFull.reasons.includes('db_quota_80pct_exceeded'));

  const edgeFull = evaluateCircuitBreaker({ cronEnabled: true, edgeInvocations30d: 400_000 });
  assert.equal(edgeFull.allowRun, false);
  assert.ok(edgeFull.reasons.includes('edge_quota_80pct_exceeded'));

  const failLoop = evaluateCircuitBreaker({ cronEnabled: true, consecutiveFailures: 3 });
  assert.equal(failLoop.allowRun, false);
  assert.ok(failLoop.reasons.includes('consecutive_failures_limit'));

  const healthy = evaluateCircuitBreaker({
    cronEnabled: true,
    paidSourcesEnabled: 0,
    dbBytes: 12_056_243,
    edgeInvocations30d: 8,
    egressBytes30d: 15_360,
    consecutiveFailures: 0,
  });
  assert.equal(healthy.allowRun, true);
  assert.equal(healthy.recommendedAction, 'PROCEED');
});

test('Cost guard rejects any enabled paid/external actor source', () => {
  const bad = assertZeroPaidSources([
    { id: 'ashby', enabled: true },
    { id: 'apify_bebity', enabled: true },
    { id: 'himalayas', enabled: true },
  ]);
  assert.equal(bad.ok, false);
  assert.deepEqual(bad.violations, ['apify_bebity', 'himalayas']);

  const clean = assertZeroPaidSources([
    { id: 'apify_bebity', enabled: false },
    { id: 'himalayas', enabled: false },
    { id: 'remotive', enabled: false },
  ]);
  assert.equal(clean.ok, true);
});

test('Wave 1 (6 Ashby boards) isolates transient 429 retry and permanent 500 error without failing healthy boards', async () => {
  const calls = new Map();
  const res = await runWithBackoffAndIsolation(
    WAVE_1_ASHBY_BOARDS,
    async (b) => {
      const n = (calls.get(b.slug) || 0) + 1;
      calls.set(b.slug, n);
      if (b.slug === 'codeway' && n === 1) {
        const e = new Error('HTTP 429 rate limited Bearer secret-token-123');
        e.code = 'RATE_LIMITED'; e.status = 429; e.retryAfterSec = 0.01;
        throw e;
      }
      if (b.slug === 'zapier') {
        const e = new Error('HTTP 500 upstream failure token=secret999');
        e.code = 'HTTP_ERROR'; e.status = 500;
        throw e;
      }
      return [{ company: b.company, title: 'Product Intern' }];
    },
    { maxRetries: 1, baseDelayMs: 1, sleepImpl: async () => {} },
  );
  assert.equal(res.state, 'partial');
  assert.equal(res.okCount, 5);
  assert.equal(res.failedCount, 1);
  assert.equal(res.paidCalls, 0);
  assert.equal(res.actualCostUsd, 0);
  const codeway = res.boardResults.find(r => r.slug === 'codeway');
  assert.equal(codeway.ok, true);
  assert.equal(codeway.attempts, 2);
  const zapier = res.boardResults.find(r => r.slug === 'zapier');
  assert.equal(zapier.ok, false);
  assert.ok(!zapier.error.includes('secret999'), 'Secret leaked in error log');
});

test('SQL migration and rollback scripts enforce default cron_enabled=false, Vault, advisory lock, and zero hardcoded secrets', () => {
  const mig = readFileSync(new URL('../supabase/migrations/20261215000100_cron_security_guards.sql', import.meta.url), 'utf8');
  const rb = readFileSync(new URL('../supabase/migrations/rollback_cron_security.sql', import.meta.url), 'utf8');
  assert.ok(mig.includes("('cron_enabled', 'false'::jsonb)"));
  assert.ok(mig.includes('vault.decrypted_secrets'));
  assert.ok(mig.includes('pg_try_advisory_lock'));
  assert.ok(mig.includes('radar_check_circuit_breaker'));
  assert.ok(mig.includes('revoke all on function'));
  assert.ok(!/eyJhbGciOi|sb_secret_|sbp_/.test(mig));
  assert.ok(rb.includes("set value = 'false'::jsonb"));
  assert.ok(rb.includes('cron.unschedule'));
  assert.ok(rb.includes('pg_advisory_unlock_all'));
  const plan = buildRollbackPlan();
  assert.equal(plan.cron_enabled, false);
});
