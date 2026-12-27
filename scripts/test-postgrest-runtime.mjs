// Real PostgREST HTTP runtime verification (run in disposable CI container against disposable Postgres).
// Zero production URLs, zero real secrets. Uses synthetic local JWT signed with disposable test secret.
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { dbSelectAll, resolveRunIdempotencyKey } from '../supabase/functions/_shared/collector-engine.mjs';

const BASE = process.env.POSTGREST_URL || 'http://127.0.0.1:3000';
const SECRET = process.env.POSTGREST_JWT_SECRET || 'disposable-ci-jwt-secret-minimum-32-chars-ok';

function makeJwt(role) {
  const b64 = (obj) => Buffer.from(JSON.stringify(obj)).toString('base64url');
  const h = b64({ alg: 'HS256', typ: 'JWT' });
  const p = b64({ role, iat: Math.floor(Date.now() / 1000), exp: Math.floor(Date.now() / 1000) + 3600 });
  const sig = createHmac('sha256', SECRET).update(`${h}.${p}`).digest('base64url');
  return `${h}.${p}.${sig}`;
}

const SERVICE_JWT = makeJwt('service_role');
const ANON_JWT = makeJwt('anon');

async function rest(path, { method = 'GET', body, jwt = SERVICE_JWT } = {}) {
  const res = await fetch(`${BASE}/${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${jwt}`,
      'Content-Type': 'application/json',
      Prefer: 'return=representation',
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const txt = await res.text();
  return { status: res.status, data: txt ? JSON.parse(txt) : null };
}

async function dbFn(path, body, method) {
  const r = await rest(path, { method: method || (body !== undefined ? 'POST' : 'GET'), body });
  if (r.status < 200 || r.status >= 300) {
    throw new Error(`postgrest_http_${r.status}: ${JSON.stringify(r.data)}`);
  }
  return r.data;
}

// 1) Real PostgREST literal '*' like filter via resolveRunIdempotencyKey
const idem = await resolveRunIdempotencyKey(dbFn, 'wave2', 'cron', 1, new Date('2026-12-27T10:00:00Z'));
assert.equal(idem.replay, true, 'Expected seeded succeeded run for 2026-12-27 to replay via real PostgREST like.*');
console.log('PASS: PostgREST literal * like filter (replay=true)');

const idemRetry = await resolveRunIdempotencyKey(dbFn, 'wave2', 'cron', 1, new Date('2026-12-29T10:00:00Z'));
assert.equal(idemRetry.retryLimitExceeded, true, 'Expected 3 failed runs on 2026-12-29 to hit retry limit via real PostgREST like.*');
console.log('PASS: PostgREST literal * like filter (failed retry count=3)');

// 2) Real PostgREST >1,000 rows pagination (1,250 seeded rows fetched via dbSelectAll)
const allJobs = await dbSelectAll(dbFn, 'radar_jobs?select=id,identity_key&order=id.asc', 500);
assert.ok(allJobs.length >= 1250, `Expected >=1250 rows via PostgREST pagination, got ${allJobs.length}`);
console.log(`PASS: PostgREST >1,000 rows pagination (${allJobs.length} rows)`);

// 3) Real PostgREST RPC calls: per-wave circuit breaker + legacy 2-arg circuit breaker
const cbW1 = await rest('rpc/radar_check_wave_circuit_breaker', {
  method: 'POST',
  body: { p_edge_invocations_30d: 0, p_mode: 'manual', p_wave: 'wave1' },
});
assert.equal(cbW1.status, 200);
assert.equal(cbW1.data.allow_run, true);

const cbW2 = await rest('rpc/radar_check_wave_circuit_breaker', {
  method: 'POST',
  body: { p_edge_invocations_30d: 0, p_mode: 'manual', p_wave: 'wave2' },
});
assert.equal(cbW2.status, 200);
assert.equal(cbW2.data.allow_run, false);

const cbLegacy = await rest('rpc/radar_check_circuit_breaker', {
  method: 'POST',
  body: { p_edge_invocations_30d: 0, p_mode: 'manual' },
});
assert.equal(cbLegacy.status, 200);
console.log('PASS: PostgREST RPC per-wave isolation + legacy 2-arg compatibility');

// 4) Real PostgREST RLS/Privilege check: anon MUST be rejected (401/403)
const anonRpc = await rest('rpc/radar_check_wave_circuit_breaker', {
  method: 'POST',
  jwt: ANON_JWT,
  body: { p_edge_invocations_30d: 0, p_mode: 'manual', p_wave: 'wave1' },
});
assert.ok([401, 403].includes(anonRpc.status), `Expected anon 401/403, got ${anonRpc.status}`);
console.log(`PASS: PostgREST anon privilege denial (HTTP ${anonRpc.status})`);
