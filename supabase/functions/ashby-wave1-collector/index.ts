// Wave 1 (6 Ashby boards) hardened production collector (v2).
// Upgraded with Vault S2S authentication, PostgreSQL advisory lock, Free-tier circuit breaker,
// 429/5xx backoff, source-level isolation, content_hash delta guard & zero paid actors.
import "jsr:@supabase/functions-js/edge-runtime.d.ts";

const WAVE_1_BOARDS = [
  { company: "Bigger Games", slug: "biggergames" },
  { company: "IdeaSoft", slug: "ideasoft" },
  { company: "Codeway", slug: "codeway" },
  { company: "Photoroom", slug: "photoroom" },
  { company: "Zapier", slug: "zapier" },
  { company: "Good Job Games", slug: "good-job-games" },
] as const;

const LOCK_NAME = "collector_wave1_ashby";

const jsonResponse = (body: unknown, status = 200) =>
  Response.json(body, { status, headers: { "Cache-Control": "no-store" } });

function sanitizeLog(value: unknown): string {
  return String(value ?? "")
    .replace(/Bearer\s+[A-Za-z0-9._-]+/gi, "Bearer [REDACTED]")
    .replace(/(apikey|api_key|token|secret|password|authorization)=([^&\s]+)/gi, "$1=[REDACTED]")
    .replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, "[REDACTED_EMAIL]")
    .replace(/\+?\d[\d\s-]{8,}\d/g, "[REDACTED_PHONE]")
    .slice(0, 300);
}

async function sha256Hex(value: string): Promise<string> {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return Array.from(new Uint8Array(buf)).map((b) => b.toString(16).padStart(2, "0")).join("");
}

async function constantTimeEqual(a: string, b: string): Promise<boolean> {
  if (!a || !b || a.length < 32 || a.length > 256 || b.length < 32 || b.length > 256) return false;
  const [ha, hb] = await Promise.all([sha256Hex(a), sha256Hex(b)]);
  let diff = 0;
  for (let i = 0; i < ha.length; i++) diff |= ha.charCodeAt(i) ^ hb.charCodeAt(i);
  return diff === 0;
}

function normText(value: unknown): string {
  return String(value ?? "").normalize("NFKD").replace(/ı/g, "i").replace(/İ/g, "i")
    .replace(/[\u0300-\u036f]/g, "").toLowerCase();
}

function isEligibleLocation(location: string): boolean {
  const loc = normText(location).replace(/[^a-z0-9]/g, "");
  if (loc.includes("istanbul")) return true;
  const isRemote = loc.includes("remote") || loc.includes("uzaktan");
  const allowsTr = ["turkey", "turkiye", "worldwide", "anywhereintheworld", "dunyageneli"].some((t) => loc.includes(t));
  return isRemote && allowsTr;
}

function isFreshRevision(revision: string): boolean {
  const m = String(revision || "").trim().match(/^(\d{4})-/);
  return !m || Number(m[1]) >= 2025;
}

function isEligibleRole(title: string, department: string): boolean {
  const t = normText(`${title} ${department}`);
  const studentPattern = /\b(intern(ship)?s?|staj\w*|smart start|working student|part.?time|trainee\w*|graduate program\w*|career days|gelisim program\w*|case competition|vaka yaris\w*)\b/;
  if (!studentPattern.test(normText(title))) return false;
  if (/\b20(?:0\d|1\d|2[0-5])\b/.test(title)) return false;
  if (/\b(accounting|accountant|muhasebe\w*|audit\w*|denetim\w*|fp&a|treasury|hazine|tax|vergi|payroll|bordro|talent acquisition|legal|hukuk|videographer|web design|design internship|software engineer\w*|backend|frontend|devops|qa engineer\w*|full.?stack)\b|\/\s*design\b/.test(t)) {
    return false;
  }
  const financeOrHr = /\b(financ(e|ial)|finans\w*|hr|human resources|insan kaynaklari|people experience|people operations)\b/;
  const targetBusiness = /\b(product|urun|growth|buyume|marketing|pazarlama|strategy|strateji|consulting|danismanlik|commercial|ticari|business development|is gelistirme|supply chain|tedarik|operations|operasyon|analytics|analitik|pricing|fiyatlandirma|revenue|customer|cx|brand|marka|category|e.?commerce|project|digital)\b/;
  if (financeOrHr.test(t) && !targetBusiness.test(t)) return false;
  return true;
}

function assessGraduation(text: string): { status: string; manual_review_required: boolean } {
  const t = normText(text);
  const years = new Set(t.match(/20(?:2[4-9]|3[0-1])/g) || []);
  const strict = /\b(only|yalnizca|must graduate|mezuniyet sarti)\b/.test(t);
  if (strict && years.size > 0 && !years.has("2028") && /(graduat|mezun)/.test(t)) {
    return { status: "conflict", manual_review_required: true };
  }
  if (years.has("2028") && /(business administration|isletme)/.test(t) && /(graduat|mezun)/.test(t)) {
    return { status: "compatible", manual_review_required: false };
  }
  return { status: "uncertain", manual_review_required: true };
}

function safeAshbyUrl(value: unknown): string | null {
  try {
    const u = new URL(String(value || ""));
    if (u.protocol !== "https:" || u.hostname !== "jobs.ashbyhq.com" || u.username || u.password) return null;
    u.hash = "";
    return u.toString();
  } catch {
    return null;
  }
}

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

  const cb = (await db("rpc/radar_check_circuit_breaker", {
    p_edge_invocations_30d: 0,
    p_mode: mode,
  })) as { allow_run: boolean; trip_reasons: string[]; db_bytes: number; paid_sources_enabled: number; cron_enabled: boolean };
  if (!cb?.allow_run) {
    return jsonResponse({ error: "circuit_breaker_tripped", circuit_breaker: cb }, 503);
  }

  const lock = (await db("rpc/radar_acquire_collector_lock", {
    p_lock_name: LOCK_NAME,
    p_stale_minutes: 15,
  })) as { acquired: boolean; reason?: string };
  if (!lock?.acquired) {
    return jsonResponse({ error: "lock_not_acquired", lock }, 409);
  }

  try {
    const today = new Date().toISOString().slice(0, 10);
    const runKey = mode === "manual" ? `ashby-wave1-v2:${slot}` : `ashby-wave1-cron:${today}`;
    const existingRun = (await db(
      `radar_collection_runs?select=id,state,returned_count,accepted_count,metrics&idempotency_key=eq.${encodeURIComponent(runKey)}`,
    )) as Array<Record<string, unknown>>;
    if (existingRun.length) return jsonResponse({ replay: true, run: existingRun[0] });

    const now = new Date().toISOString();
    const [run] = (await db("radar_collection_runs?select=id", {
      source_id: "ashby",
      idempotency_key: runKey,
      scheduled_for: now,
      started_at: now,
      state: "running",
      reserved_cost_usd: 0,
    })) as Array<{ id: string }>;

    try {
      const existingJobs = (await db("radar_jobs?select=id,identity_key,source_claims,is_closed")) as Array<{
        id: string; identity_key: string; source_claims: Record<string, unknown> | null; is_closed: boolean;
      }>;
      const byIdentity = new Map(existingJobs.map((j) => [j.identity_key, j]));
      const decisions = (await db("radar_user_decisions?select=job_id,status")) as Array<{ job_id: string; status: string }>;
      const suppressedIds = new Set(decisions.filter((d) => ["applied", "dismissed", "rejected", "offer"].includes(d.status)).map((d) => d.job_id));

      const boardStats: Array<Record<string, unknown>> = [];
      const itemsToIngest: Array<Record<string, unknown>> = [];
      let rawTotal = 0;
      let eligibleTotal = 0;
      let newCount = 0;
      let updatedCount = 0;
      let unchangedSkipped = 0;
      let suppressedCount = 0;
      let manualGradCount = 0;
      let okBoards = 0;

      for (const board of WAVE_1_BOARDS) {
        try {
          let res: Response | null = null;
          for (let attempt = 1; attempt <= 2; attempt++) {
            res = await fetch(`https://api.ashbyhq.com/posting-api/job-board/${board.slug}`, {
              headers: { Accept: "application/json", "User-Agent": "JobHunterWave1/2.0" },
              redirect: "manual",
              signal: AbortSignal.timeout(10000),
            });
            if ((res.status === 429 || res.status >= 500) && attempt === 1) {
              await new Promise((r) => setTimeout(r, 800));
              continue;
            }
            break;
          }
          if (!res || !res.ok) throw new Error(`http_${res?.status ?? 0}`);
          const payload = (await res.json()) as { jobs?: Array<Record<string, unknown>> };
          const jobs = Array.isArray(payload?.jobs) ? payload.jobs : [];
          okBoards++;
          rawTotal += jobs.length;
          let boardEligible = 0;

          for (const raw of jobs) {
            if (raw.isListed === false) continue;
            const title = String(raw.title || "").replace(/\s+/g, " ").trim();
            const locBase = String(raw.location || "").trim();
            const location = raw.isRemote && !/remote/i.test(locBase) ? `${locBase ? `${locBase}, ` : ""}Remote` : locBase;
            const department = String(raw.department || raw.team || "").trim();
            const revision = String(raw.publishedAt || raw.updatedAt || "");
            const cleanUrl = safeAshbyUrl(raw.jobUrl);
            if (!title || !cleanUrl) continue;
            if (!isEligibleLocation(location) || !isFreshRevision(revision) || !isEligibleRole(title, department)) continue;

            boardEligible++;
            eligibleTotal++;
            const grad = assessGraduation(`${title} ${department}`);
            if (grad.manual_review_required) manualGradCount++;

            const identityKey = `ats:${cleanUrl}`;
            const waveHash = await sha256Hex(JSON.stringify({ title, company: board.company, location, source_url: cleanUrl, department }));
            const prev = byIdentity.get(identityKey);
            if (prev && suppressedIds.has(prev.id)) {
              suppressedCount++;
              continue;
            }
            const prevHash = typeof prev?.source_claims?.wave_hash === "string"
              ? prev.source_claims.wave_hash
              : (typeof prev?.source_claims?.wave1_hash === "string" ? prev.source_claims.wave1_hash : "");

            if (prev && prevHash === waveHash) {
              unchangedSkipped++;
              await db(`radar_jobs?id=eq.${prev.id}`, { last_seen_at: now, is_closed: false }, "PATCH");
              continue;
            }
            if (prev) updatedCount++; else newCount++;

            itemsToIngest.push({
              provider_job_id: String(raw.id || cleanUrl.split("/").pop() || ""),
              raw: { provider: "ashby", slug: board.slug, id: raw.id, title, location, url: cleanUrl },
              job: {
                identity_key: identityKey,
                title,
                company: board.company,
                location,
                work_type: /remote/i.test(location) ? "remote" : "onsite",
                source_url: cleanUrl,
                apply_url: cleanUrl,
                description: `${board.company} — ${title} (${location})`,
                country_restrictions: null,
                source_claims: {
                  wave: "wave1",
                  board_key: `ashby/${board.slug}`,
                  provider: "ashby",
                  wave_hash: waveHash,
                  wave1_hash: waveHash,
                  graduation_status: grad.status,
                  manual_review_required: grad.manual_review_required,
                },
                published_at: /^\d{4}-\d{2}-\d{2}/.test(revision) ? revision : null,
                expires_at: null,
                is_closed: false,
                closure_evidence: null,
              },
            });
          }
          boardStats.push({ company: board.company, slug: board.slug, ok: true, raw: jobs.length, eligible: boardEligible });
        } catch (err) {
          boardStats.push({ company: board.company, slug: board.slug, ok: false, error: sanitizeLog((err as Error)?.message) });
        }
      }

      const state = okBoards === WAVE_1_BOARDS.length ? "succeeded" : (okBoards > 0 ? "partial" : "failed");
      const metrics = {
        wave: "wave1",
        mode,
        boards_ok: okBoards,
        boards_failed: WAVE_1_BOARDS.length - okBoards,
        raw_total: rawTotal,
        eligible_total: eligibleTotal,
        new_count: newCount,
        updated_count: updatedCount,
        closed_count: 0,
        unchanged_skipped_observations: unchangedSkipped,
        suppressed_applied: suppressedCount,
        manual_graduation_queue: manualGradCount,
        paid_calls: 0,
        actual_cost_usd: 0,
        boards: boardStats,
      };

      if (state === "failed") {
        await db(`radar_collection_runs?id=eq.${run.id}`, { state: "failed", completed_at: new Date().toISOString(), error_code: "all_boards_failed", metrics }, "PATCH");
        return jsonResponse({ error: "all_boards_failed", metrics }, 502);
      }

      const receipt = await db("rpc/radar_ingest_run", {
        p_run_id: run.id,
        p_items: itemsToIngest,
        p_returned: rawTotal,
        p_state: state,
        p_cost: 0,
        p_metrics: metrics,
      });

      return jsonResponse({ ok: true, wave: "wave1", mode, run_key: runKey, state, receipt, metrics, circuit_breaker: cb });
    } catch (err) {
      await db(`radar_collection_runs?id=eq.${run.id}`, { state: "failed", completed_at: new Date().toISOString(), error_code: sanitizeLog((err as Error)?.message) }, "PATCH").catch(() => {});
      return jsonResponse({ error: "collector_failed", detail: sanitizeLog((err as Error)?.message) }, 500);
    }
  } finally {
    await db("rpc/radar_release_collector_lock", { p_lock_name: LOCK_NAME }).catch(() => {});
  }
});
