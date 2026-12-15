// Cron security, Vault S2S auth, advisory lock, circuit breaker, rate-limit backoff & rollback guards.
// Zero paid/external actors. Single-use manual nonces are REJECTED for automated Cron mode.
import { createHash, timingSafeEqual } from 'node:crypto';
import { BLOCKED_PAID_SOURCES, sanitizeLog } from './ats-boards.mjs';

export const FREE_TIER_THRESHOLDS = Object.freeze({
  MAX_DB_BYTES: 400 * 1024 * 1024,          // 80% of 500 MB Supabase Free limit
  MAX_EDGE_INVOCATIONS_30D: 400_000,        // 80% of 500,000/month Free limit
  MAX_EGRESS_BYTES_30D: 4 * 1024 ** 3,      // 80% of 5 GB/month Free limit
  MAX_CONSECUTIVE_FAILURES: 3,
  MAX_ENABLED_PAID_SOURCES: 0,
  MAX_WALL_MS_PER_WAVE: 45_000,
  PER_BOARD_TIMEOUT_MS: 10_000,
  INTER_BOARD_DELAY_MS: 350,
});

export const EXTRA_BLOCKED_SOURCES = new Set([...BLOCKED_PAID_SOURCES, 'himalayas', 'remotive']);

export function sha256Buffer(value) {
  return createHash('sha256').update(String(value ?? ''), 'utf8').digest();
}

export function verifyCronS2SAuth({ headerSecret, vaultSecret, authMode = 'cron', nonceProvided = false }) {
  // Explicitly reject single-use manual nonces for automated Cron invocations
  if (authMode === 'cron' && nonceProvided) {
    return { ok: false, status: 401, reason: 'manual_nonce_disallowed_for_cron' };
  }
  const h = String(headerSecret || '');
  const v = String(vaultSecret || '');
  if (h.length < 32 || h.length > 256 || v.length < 32 || v.length > 256) {
    return { ok: false, status: 401, reason: 'missing_or_short_s2s_secret' };
  }
  const ok = timingSafeEqual(sha256Buffer(h), sha256Buffer(v));
  return ok ? { ok: true, status: 200, reason: 'vault_s2s_verified' } : { ok: false, status: 401, reason: 'invalid_s2s_secret' };
}

export function assertZeroPaidSources(sources = []) {
  const violations = [];
  for (const s of sources) {
    if (s?.enabled && EXTRA_BLOCKED_SOURCES.has(String(s.id || '').toLowerCase())) {
      violations.push(s.id);
    }
  }
  return { ok: violations.length === 0, violations };
}

export function evaluateCircuitBreaker(metrics = {}) {
  const reasons = [];
  if (metrics.cronEnabled !== true) reasons.push('cron_kill_switch_off');
  if (Number(metrics.paidSourcesEnabled || 0) > FREE_TIER_THRESHOLDS.MAX_ENABLED_PAID_SOURCES) {
    reasons.push('paid_sources_enabled');
  }
  if (Number(metrics.dbBytes || 0) >= FREE_TIER_THRESHOLDS.MAX_DB_BYTES) {
    reasons.push('db_quota_80pct_exceeded');
  }
  if (Number(metrics.edgeInvocations30d || 0) >= FREE_TIER_THRESHOLDS.MAX_EDGE_INVOCATIONS_30D) {
    reasons.push('edge_quota_80pct_exceeded');
  }
  if (Number(metrics.egressBytes30d || 0) >= FREE_TIER_THRESHOLDS.MAX_EGRESS_BYTES_30D) {
    reasons.push('egress_quota_80pct_exceeded');
  }
  if (Number(metrics.consecutiveFailures || 0) >= FREE_TIER_THRESHOLDS.MAX_CONSECUTIVE_FAILURES) {
    reasons.push('consecutive_failures_limit');
  }
  return {
    allowRun: reasons.length === 0,
    reasons,
    recommendedAction: reasons.length === 0 ? 'PROCEED' : 'HALT_AND_PAUSE_CRON',
  };
}

export class InMemoryAdvisoryLock {
  constructor() {
    this.locks = new Map();
  }
  acquire(lockName, nowMs = Date.now(), ttlMs = 15 * 60_000) {
    const existing = this.locks.get(lockName);
    if (existing && nowMs - existing.acquiredAt < ttlMs) {
      return { acquired: false, reason: 'advisory_lock_held', holderRunId: existing.runId };
    }
    const runId = `lock-${nowMs}`;
    this.locks.set(lockName, { acquiredAt: nowMs, runId });
    return { acquired: true, runId };
  }
  release(lockName) {
    return this.locks.delete(lockName);
  }
}

export async function runWithBackoffAndIsolation(boards, collectFn, options = {}) {
  const {
    maxRetries = 1,
    baseDelayMs = 50,
    sleepImpl = ms => new Promise(r => setTimeout(r, ms)),
  } = options;

  const boardResults = [];
  for (const board of boards) {
    let attempt = 0;
    let lastError = null;
    let jobs = null;
    while (attempt <= maxRetries) {
      attempt++;
      try {
        jobs = await collectFn(board);
        lastError = null;
        break;
      } catch (err) {
        lastError = err;
        const retryable = err?.code === 'RATE_LIMITED' || err?.status === 429 || (err?.status >= 500 && err?.status < 600);
        if (!retryable || attempt > maxRetries) break;
        const waitMs = err?.retryAfterSec ? Math.min(2000, err.retryAfterSec * 1000) : baseDelayMs * attempt;
        await sleepImpl(waitMs);
      }
    }
    if (lastError) {
      boardResults.push({
        company: board.company,
        provider: board.provider,
        slug: board.slug,
        ok: false,
        attempts: attempt,
        code: lastError.code || 'ERROR',
        error: sanitizeLog(lastError.message),
        jobs: [],
      });
    } else {
      boardResults.push({
        company: board.company,
        provider: board.provider,
        slug: board.slug,
        ok: true,
        attempts: attempt,
        jobs,
      });
    }
  }

  const okCount = boardResults.filter(r => r.ok).length;
  const state = okCount === boards.length ? 'succeeded' : okCount > 0 ? 'partial' : 'failed';
  return { state, okCount, failedCount: boards.length - okCount, boardResults, paidCalls: 0, actualCostUsd: 0 };
}

export function buildRollbackPlan(jobNames = ['radar_wave1_ashby']) {
  return {
    cron_enabled: false,
    unschedule_jobs: jobNames,
    disable_paid_sources: [...EXTRA_BLOCKED_SOURCES],
    unlock_advisory_locks: true,
    sql_script: 'supabase/migrations/rollback_cron_security.sql',
  };
}
