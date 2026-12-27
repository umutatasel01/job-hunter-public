// Wave 1 (6 Ashby boards) hardened production collector (v3 — unified collector-engine core).
// Uses the exact same hardened collector-engine, evaluateEligibilityV6 (SGK + Istanbul TZ),
// legacy identity preservation, >1,000 pagination, Retry-After compliance, atomic ingest RPC,
// Vault S2S auth, per-wave circuit breaker & PostgreSQL advisory lock as ats-wave-collector.
import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { evaluateEligibilityV6 } from "../ats-wave-collector/eligibility_v6_candidate.ts";
import {
  WAVES,
  constantTimeEqual,
  executeWaveCollection,
  sanitizeLog,
} from "../_shared/collector-engine.mjs";

const WAVE_KEY = "wave1";
const WAVE = WAVES.wave1;

const jsonResponse = (body: unknown, status = 200) =>
  Response.json(body, { status, headers: { "Cache-Control": "no-store" } });

async function db(path: string, body?: unknown, method?: string): Promise<unknown> {
  const url = Deno.env.get("SUPABASE_URL");
  const key = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
  if (!url || !key) throw new Error("db_config");
  const res = await fetch(`${url}/rest/v1/${path}`, {
    method: method || (body !== undefined ? "POST" : "GET"),
    headers: {
      apikey: key,
      Authorization: `Bearer ${key}`,
      "Content-Type": "application/json",
      Prefer: "return=representation",
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(12000),
  });
  if (!res.ok) throw new Error(`db_http_${res.status}`);
  const txt = await res.text();
  return txt ? JSON.parse(txt) : null;
}

Deno.serve(async (req: Request) => {
  if (req.method !== "POST") return jsonResponse({ error: "method_not_allowed" }, 405);

  let body: { run?: number; mode?: string };
  try {
    const raw = await req.text();
    if (raw.length > 250) return jsonResponse({ error: "invalid_body" }, 400);
    body = JSON.parse(raw);
  } catch {
    return jsonResponse({ error: "invalid_body" }, 400);
  }

  const mode = body.mode === "cron" ? "cron" : "manual";
  const slot = Number(body.run ?? 0);
  if (mode === "manual" && slot !== 1 && slot !== 2) return jsonResponse({ error: "invalid_run_slot" }, 400);

  // Vault S2S authentication (rejects legacy single-use x-wave1-token in cron mode)
  if (mode === "cron" && req.headers.get("x-wave1-token")) {
    return jsonResponse({ error: "manual_nonce_disallowed_for_cron" }, 401);
  }
  const headerSecret = req.headers.get("x-cron-secret") || "";
  const vaultSecret = (await db("rpc/radar_get_cron_secret", { p_secret_name: "job_hunter_cron_s2s_secret" })) as string | null;
  if (!vaultSecret || !(await constantTimeEqual(headerSecret, vaultSecret))) {
    return jsonResponse({ error: "unauthorized" }, 401);
  }

  // Per-wave circuit breaker (uses dedicated RPC; preserves legacy 2-arg radar_check_circuit_breaker untouched)
  const cb = (await db("rpc/radar_check_wave_circuit_breaker", {
    p_edge_invocations_30d: 0,
    p_mode: mode,
    p_wave: WAVE_KEY,
  })) as { allow_run: boolean; trip_reasons: string[]; db_bytes: number; paid_sources_enabled: number; cron_enabled: boolean };
  if (!cb?.allow_run) {
    return jsonResponse({ error: "circuit_breaker_tripped", circuit_breaker: cb }, 503);
  }

  const lock = (await db("rpc/radar_acquire_collector_lock", {
    p_lock_name: WAVE.lockName,
    p_stale_minutes: 15,
  })) as { acquired: boolean; reason?: string };
  if (!lock?.acquired) {
    return jsonResponse({ error: "lock_not_acquired", lock }, 409);
  }

  try {
    const result = await executeWaveCollection({
      waveKey: WAVE_KEY,
      wave: WAVE,
      mode,
      slot,
      dbFn: db,
      evaluateEligibilityFn: evaluateEligibilityV6,
    });
    return jsonResponse({ ...result.body, circuit_breaker: cb }, result.status);
  } catch (err) {
    return jsonResponse({ ok: false, state: "failed", error: "collector_failed", detail: sanitizeLog((err as Error)?.message) }, 500);
  } finally {
    await db("rpc/radar_release_collector_lock", { p_lock_name: WAVE.lockName }).catch(() => {});
  }
});
